import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const day = 86_400_000;
const lease = 120_000;
const json = (value, status = 200) => Response.json(value, { status });
const empty = (status) => new Response(null, { status });
const validId = (id) => /^[a-f0-9-]{36}$/.test(id ?? "");
const messageShape = z.string().trim().min(1).max(4000);

function authorized(request, secret) {
  if (typeof secret !== "string" || secret.length < 32) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

// Bound the body before passing it to either the JSON parser or the MCP SDK.
async function readBounded(request) {
  const reader = request.body?.getReader();
  if (!reader) return { error: 400 };
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 32_768) {
      await reader.cancel();
      return { error: 413 };
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    return { value: JSON.parse(body + decoder.decode()) };
  } catch {
    return { error: 400 };
  }
}

export default {
  async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    const isMcp = pathname === "/mcp";
    if (!isMcp && !["/relay/claim", "/relay/ack"].includes(pathname)) return empty(404);
    const origin = request.headers.get("origin");
    if (origin && origin !== "https://claude.ai") return empty(403);
    if (!authorized(request, isMcp ? env.CLAUDE_KEY : env.RELAY_KEY)) {
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="Solo Factor Architect"' } });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const body = await readBounded(request);
    if (body.error) return empty(body.error);
    const inbox = env.INBOX.getByName("architect");
    if (!isMcp) {
      if (pathname === "/relay/claim") return inbox.fetch("https://inbox/claim", { method: "POST" });
      if (!validId(body.value?.id) || !validId(body.value?.claim)) return empty(400);
      return inbox.fetch("https://inbox/ack", { method: "POST", body: JSON.stringify(body.value) });
    }

    const server = new McpServer({ name: "Solo Factor Architect", version: "1.0.0" });
    server.registerTool("message_architect", {
      title: "Message your factory's Architect",
      description: "Queue a message for your factory's Architect. Show the user the draft and send only after they confirm. A queued receipt means the factory will pick it up when the Mac is online.",
      inputSchema: { message: messageShape },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async ({ message }) => {
      const result = await inbox.fetch("https://inbox/enqueue", { method: "POST", body: message });
      if (!result.ok) {
        return { isError: true, content: [{ type: "text", text: result.status === 429 ? "The Architect queue is full. Try again later." : "The message could not be queued." }] };
      }
      const { id } = await result.json();
      return { content: [{ type: "text", text: `Queued for your factory's Architect. Receipt ${id}.` }] };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { parsedBody: body.value });
    } finally {
      context.waitUntil(server.close());
    }
  },
};

export class ArchitectInbox extends DurableObject {
  constructor(context, env) {
    super(context, env);
    this.storage = context.storage;
    this.sql = context.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, message TEXT NOT NULL, created INTEGER NOT NULL, claim TEXT, until INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS submissions (created INTEGER NOT NULL)");
  }

  prune(now) {
    this.sql.exec("DELETE FROM pending WHERE created <= ?", now - day);
    this.sql.exec("DELETE FROM submissions WHERE created <= ?", now - day);
  }

  async scheduleExpiry() {
    const { first } = this.sql.exec("SELECT MIN(created) AS first FROM submissions").one();
    if (first !== null) await this.storage.setAlarm(first + day);
  }

  async alarm() {
    this.prune(Date.now());
    await this.scheduleExpiry();
  }

  async fetch(request) {
    const now = Date.now();
    this.prune(now);
    switch (new URL(request.url).pathname) {
      case "/enqueue": {
        const message = await request.text();
        if (this.sql.exec("SELECT COUNT(*) AS count FROM submissions").one().count >= 40 ||
            this.sql.exec("SELECT COUNT(*) AS count FROM pending").one().count >= 20) return empty(429);
        const id = crypto.randomUUID();
        this.storage.transactionSync(() => {
          this.sql.exec("INSERT INTO pending (id, message, created) VALUES (?, ?, ?)", id, message, now);
          this.sql.exec("INSERT INTO submissions (created) VALUES (?)", now);
        });
        await this.scheduleExpiry();
        return json({ id }, 201);
      }
      case "/claim": {
        const claim = crypto.randomUUID();
        const [job] = this.sql.exec(
          "UPDATE pending SET claim = ?, until = ? WHERE id = (SELECT id FROM pending WHERE until <= ? ORDER BY created, rowid LIMIT 1) RETURNING id, claim, message",
          claim, now + lease, now,
        ).toArray();
        return job ? json(job) : empty(204);
      }
      case "/ack": {
        const { id, claim } = await request.json();
        this.sql.exec("DELETE FROM pending WHERE id = ? AND claim = ?", id, claim);
        return empty(204);
      }
      default:
        return empty(404);
    }
  }
}
