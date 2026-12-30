import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unstable_dev } from "wrangler";

const projectDir = fileURLToPath(new URL(".", import.meta.url));
const execute = promisify(execFile);

test("authenticated MCP tool forwards exactly one message through the local relay", async () => {
  const key = () => randomBytes(32).toString("base64url");
  const claudeKey = key();
  const relayKey = key();
  const dir = await mkdtemp(join(tmpdir(), "architect-mcp-test-"));
  const worker = await unstable_dev(join(projectDir, "worker.mjs"), {
    config: join(projectDir, "wrangler.jsonc"),
    persistTo: join(dir, "worker-state"),
    logLevel: "error",
    vars: { CLAUDE_KEY: claudeKey, RELAY_KEY: relayKey },
    experimental: { disableExperimentalWarning: true },
  });
  const url = `http://127.0.0.1:${worker.port}`;
  const mcpUrl = new URL("/mcp", url);
  const request = (path, credential, body = {}, headers = {}) => fetch(new URL(path, url), {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", authorization: `Bearer ${credential}`, ...headers },
  });
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers: { authorization: `Bearer ${claudeKey}` } },
  });
  const client = new Client({ name: "scratch-client", version: "1.0.0" });

  try {
    assert.equal((await request("/mcp", "")).status, 401);
    assert.equal((await request("/mcp", relayKey)).status, 401);
    assert.equal((await request("/mcp", claudeKey, {}, { origin: "https://other.example" })).status, 403);
    assert.equal((await request("/mcp", claudeKey, "x".repeat(33_000))).status, 413);
    assert.equal((await request("/relay/claim", claudeKey)).status, 401);
    assert.equal((await request("/relay/ack", relayKey, { id: "wrong" })).status, 400);
    assert.equal((await request("/relay/claim", relayKey)).status, 204);

    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name), ["message_architect"]);
    assert.equal(tools[0].annotations.readOnlyHint, false);
    const invalid = await client.callTool({ name: "message_architect", arguments: { message: " " } });
    assert.equal(invalid.isError, true);
    const denied = await client.callTool({ name: "read_architect", arguments: {} });
    assert.equal(denied.isError, true);
    const claimed = await client.callTool({ name: "message_architect", arguments: { message: "lease exercise" } });
    const reservedResponse = await request("/relay/claim", relayKey);
    const reserved = await reservedResponse.json();
    assert.match(claimed.content[0].text, new RegExp(reserved.id));
    assert.equal(reserved.message, "lease exercise");
    assert.equal((await request("/relay/ack", relayKey, { ...reserved, claim: crypto.randomUUID() })).status, 204);
    assert.equal((await request("/relay/claim", relayKey)).status, 204);
    assert.equal((await request("/relay/ack", relayKey, reserved)).status, 204);
    const delivered = await client.callTool({ name: "message_architect", arguments: { message: "synthetic MCP delivery" } });
    assert.match(delivered.content[0].text, /^Queued for your factory's Architect/);

    await copyFile(join(projectDir, "relay.mjs"), join(dir, "relay.mjs"));
    await writeFile(join(dir, "relay.key"), relayKey, { mode: 0o600 });
    const scratch = process.env.ARCHITECT_MCP_SCRATCH ? JSON.parse(process.env.ARCHITECT_MCP_SCRATCH) : null;
    const bb = join(dir, "fake-bb");
    await writeFile(bb, '#!/usr/bin/env node\nrequire("node:fs").appendFileSync("received.txt", process.argv.slice(2).join("\\n") + "\\n");\n', { mode: 0o700 });
    await writeFile(join(dir, "relay.json"), JSON.stringify({
      url, localTest: true, bb: scratch?.bb ?? bb, cwd: scratch?.cwd ?? dir, project: scratch?.project ?? "scratch",
    }));
    const relay = () => execute(process.execPath, [join(dir, "relay.mjs")], {
      env: { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    const first = await relay();
    assert.match(first.stdout, /^Delivered /);
    const second = await relay();
    assert.equal(second.stdout, "");
    if (!scratch) {
      const receipt = await readFile(join(dir, "received.txt"), "utf8");
      assert.match(receipt, /^solo-factor\nprompt\narchitect\n/);
      assert.match(receipt, /synthetic MCP delivery\n--project\nscratch\n$/);
      assert.equal(receipt.match(/synthetic MCP delivery/g).length, 1);
      assert.equal(receipt.includes(relayKey), false);
    }

    for (let index = 0; index < 20; index++) {
      const queued = await client.callTool({ name: "message_architect", arguments: { message: `sample ${index}` } });
      assert.equal(queued.isError, undefined);
    }
    const full = await client.callTool({ name: "message_architect", arguments: { message: "over capacity" } });
    assert.equal(full.isError, true);
  } finally {
    await client.close();
    await worker.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
