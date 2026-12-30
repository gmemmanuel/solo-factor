// Behavioural tests for the factory, driven through the same surfaces bb uses:
// agent tools, thread lifecycle events, RPC and the CLI, against the SDK's fake
// plugin host (real SQLite, recorded bb.sdk calls).
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { slackCurl, type FactoryState } from "../server.js";

// Most tests escalate a twice-stopped thread at once; the grace has its own tests.
process.env.SOLO_FACTOR_STALL_GRACE_MS = "0";
process.env.SOLO_FACTOR_TICKET_SYNC_MS = "0";
process.env.SOLO_FACTOR_TRANSIENT_RETRY_MS = "0";
process.env.SOLO_FACTOR_FAILED_SETTLE_MS = "0";
process.env.SOLO_FACTOR_BACKGROUND_POLL_MS = "25";
process.env.SOLO_FACTOR_USAGE_POLL_MS = "25";
process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
process.env.SOLO_FACTOR_DOCKER = "off";
process.env.SOLO_FACTOR_WATCH_MS = "25";
import { parsePreRun, parseRunCommand, parseRunLink, preRunPrefix } from "../src/factory/runScript.js";
import { DEFAULT_CONFIG } from "../src/factory/defaults.js";
import { backgroundOverdueMs, capacityNudge, CAPACITY_LOW_MS, CAPACITY_NUDGE_MS, queueTime, remapStage } from "../src/factory/engine.js";

const PROJECT = "proj_1";

interface Spawned {
  id: string;
  title: string;
  prompt: string;
  environment: { type: string; environmentId?: string; workspace?: { type: string } };
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  pinned?: boolean;
  pluginMetadata: { binding: Record<string, string> };
}

/** A last review's note on what changed; any stage may pass one. */
const NOTE = { before: "Users saw the old greeting.", after: "They see the new one.", why: "The founder asked for it." };

function setup() {
  const spawned: Spawned[] = [];
  const sent: { threadId: string; text: string; senderThreadId?: string; mode?: string; attachments?: unknown[] }[] = [];
  const retried: string[] = [];
  const quotaRetries: { threadId: string; turnRequestId?: string; sendAt?: number; reason: string }[] = [];
  const stopped: string[] = [];
  const releasedQuotaRows: string[] = [];
  const threadOverrides = new Map<string, Partial<ReturnType<typeof makeThreadResponse>>>();
  const quotaRows = new Map<string, { id: string }>();
  // Turn events per thread, served the way bb does: at most 100 a page.
  const turnRows = new Map<string, { type: string; seq: number; createdAt: number; data: unknown }[]>();
  // Each thread's latest context size, served as bb's thread/contextWindowUsage/updated event.
  const contextTokens = new Map<string, number>();
  const agentMetadata = new Map<string, unknown>();
  const archived: string[] = [];
  const updated: { threadId: string; model?: string; reasoningLevel?: string; title?: string }[] = [];
  const renamed: { environmentId: string; name: string }[] = [];
  const archivedWorkspaces: string[] = [];
  let failSpawn = false;
  const terminals: { id: string; command: string; threadId: string }[] = [];
  const closedTerminals: string[] = [];
  const terminalState = new Map<string, { status: string; exitCode: number | null; text: string }>();
  /** Who started each thread's latest turn. */
  const quotaFailures = new Map<string, { requestId: string; detail: string }>();
  const lastTurn = new Map<string, "user" | "agent" | "plugin">();
  /** What the founder's latest message in a thread carried. */
  const lastInput = new Map<string, unknown>();
  const host = createFakePluginHost({
    pluginId: "solo-factor",
    agentSkillIds: ["solo-factor", "factory-architect", "factory-issue-owner", "factory-deployer", "factory-mechanic", "factory-observer", "factory-cleaner", "factory-integrator", "factory-contacts", "factory-onboarding", "factory-debug", "factory-plan", "factory-review-plan", "factory-build", "factory-review-code", "factory-ship", "factory-tracker", "factory-sequence"],
    sdk: {
      projects: {
        list: async () => [{ id: PROJECT, name: "Acme", sources: [{ path: process.cwd() }] }],
        attachments: {
          upload: async (args: { filename: string; mimeType?: string; clientFile: Uint8Array }) => ({
            type: "localImage", path: `/attachments/${args.filename}`, name: args.filename, mimeType: args.mimeType, sizeBytes: args.clientFile.length,
          }),
        },
      },
      system: { config: async () => ({ primaryHostId: "host_local" }) },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          if (failSpawn) throw new Error("provider unavailable");
          const id = `th_${spawned.length + 1}`;
          const environment = args.environment as Spawned["environment"];
          spawned.push({ ...(args as unknown as Spawned), id });
          // Like bb, a new worktree is not known yet when spawn returns.
          return makeThreadResponse({
            id,
            projectId: PROJECT,
            environmentId: environment.type === "reuse" ? environment.environmentId! : null,
          });
        },
        get: async ({ threadId }: { threadId: string }) => {
          const thread = spawned.find((candidate) => candidate.id === threadId);
          return makeThreadResponse({
            id: threadId,
            projectId: PROJECT,
            providerId: thread?.providerId ?? "echo-agent",
            environmentId: thread?.environment.type === "reuse" ? thread.environment.environmentId! : `env_${threadId}`,
            ...threadOverrides.get(threadId),
          });
        },
        defaultExecutionOptions: async ({ threadId }: { threadId: string }) => ({
          model: updated.filter((entry) => entry.threadId === threadId && entry.model).at(-1)?.model ??
            spawned.find((thread) => thread.id === threadId)?.model,
        }),
        updatePluginMetadata: async ({ threadId, set, remove }: { threadId: string; set?: { binding: unknown }; remove?: string[] }) => {
          if (remove?.includes("binding")) agentMetadata.delete(threadId);
          if (set !== undefined) agentMetadata.set(threadId, set.binding);
          return {};
        },
        stop: async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          return {};
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => {
            const row = quotaRows.get(threadId);
            return row === undefined ? [] : [row];
          },
          send: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
            quotaRows.delete(threadId);
            releasedQuotaRows.push(queuedMessageId);
            return {};
          },
          delete: async ({ threadId }: { threadId: string }) => {
            quotaRows.delete(threadId);
            return {};
          },
        },
        events: {
          list: async (args: { threadId: string; types?: string[]; limit?: string; afterSeq?: string }) => {
            if (args.types?.includes("thread/contextWindowUsage/updated")) {
              const used = contextTokens.get(args.threadId);
              return used === undefined ? [] : [{ type: "thread/contextWindowUsage/updated", seq: 1, createdAt: Date.now(), data: { contextWindowUsage: { usedTokens: used, estimated: true, modelContextWindow: 1_000_000 } } }];
            }
            if (args.types?.includes("turn/started") || (turnRows.has(args.threadId) && (args.types?.includes("client/turn/requested") || args.types?.includes("thread/identity")))) {
              if (Number(args.limit ?? "0") > 100) throw new Error("Thread event limit cannot exceed 100");
              const after = Number(args.afterSeq ?? "0");
              return (turnRows.get(args.threadId) ?? []).filter((row) => row.seq > after && args.types!.includes(row.type)).slice(0, Number(args.limit ?? "100"));
            }
            const failure = quotaFailures.get(args.threadId);
            if (failure && args.types?.includes("provider/error")) {
              return [{ type: "provider/error", seq: 2, data: { detail: failure.detail, errorInfo: { category: "rate-limit" } } }];
            }
            if (failure && args.types?.includes("client/turn/requested")) {
              return [{ type: "client/turn/requested", seq: 1, data: { requestId: failure.requestId } }];
            }
            return lastTurn.has(args.threadId)
              ? [{ type: "client/turn/requested", createdAt: Date.now(), data: { initiator: lastTurn.get(args.threadId) === "agent" ? "agent" : "user", senderThreadId: null, originPluginId: lastTurn.get(args.threadId) === "plugin" ? "solo-factor" : null, input: lastInput.get(args.threadId) ?? [] } }]
              : [];
          },
        },
        send: async (args: { threadId: string; input: { text: string }[]; senderThreadId?: string; sendAt?: number; permissionMode?: string; mode?: string }) => {
          lastTurn.set(args.threadId, "agent");
          sent.push({ threadId: args.threadId, text: args.input[0]!.text, senderThreadId: args.senderThreadId, ...(args.input[0]!.text.startsWith("The founder addressed you") ? { mode: args.mode } : {}), ...(args.sendAt === undefined ? {} : { sendAt: args.sendAt }), ...(args.permissionMode === undefined ? {} : { permissionMode: args.permissionMode }), ...(args.input.length > 1 ? { attachments: args.input.slice(1) } : {}) });
          return { ok: true, delivery: "sent" };
        },
        retry: async (args: (typeof quotaRetries)[number]) => {
          retried.push(args.threadId);
          if (args.turnRequestId !== undefined) quotaRetries.push(args);
          if (args.sendAt === undefined) return { delivery: "sent" };
          const queuedMessageId = `queued_${quotaRetries.length}`;
          quotaRows.set(args.threadId, { id: queuedMessageId });
          return { delivery: "queued", queuedMessageId };
        },
        unpin: async () => ({}),
        archive: async (args: { threadId: string }) => {
          archived.push(args.threadId);
          return {};
        },
        update: async (args: { threadId: string; model?: string; reasoningLevel?: string; title?: string }) => {
          updated.push(args);
          return {};
        },
        interactions: { list: async () => [] },
      },
      environments: {
        // The main checkout, where standing agents run, is not a worktree.
        get: async (args: { environmentId: string }) => ({ id: args.environmentId, name: null, isWorktree: args.environmentId !== "env_main", path: `/worktrees/${args.environmentId}` }),
        archiveThreads: async (args: { environmentId: string }) => {
          archivedWorkspaces.push(args.environmentId);
          return {};
        },
        update: async (args: { environmentId: string; name: string }) => {
          renamed.push(args);
          return {};
        },
      },
      plugins: { callRpc: async () => ({ ok: true, channels: [] }) },
      terminals: {
        create: async (args: { scope: { threadId: string }; start: { command: string } }) => {
          const id = `term_${terminals.length + 1}`;
          terminals.push({ id, command: args.start.command, threadId: args.scope.threadId });
          return { id };
        },
        close: async (args: { terminalId: string }) => {
          closedTerminals.push(args.terminalId);
          return {};
        },
        output: async (args: { terminalId: string }) => {
          const state = terminalState.get(args.terminalId) ?? { status: "running", exitCode: null, text: "" };
          return { chunks: [{ dataBase64: Buffer.from(state.text).toString("base64"), seq: 1 }], status: state.status, exitCode: state.exitCode, closeReason: null, nextSeq: 2, truncated: false };
        },
      },
    } as never,
  });
  const { harness } = host;
  const rpc = <T>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>;
  const state = () => rpc<FactoryState>("state", { projectId: PROJECT });
  const enqueue = (key: string, lane: string, pipeline = "full") =>
    rpc("enqueue", { projectId: PROJECT, key, title: `Title of ${key}`, brief: "", lane, pipeline });
  const tool = async (name: string, threadId: string, input: unknown) => {
    const result = await harness.behavior.callAgentTool(name, input, { threadId, projectId: PROJECT });
    return typeof result === "string" ? result : JSON.stringify(result);
  };
  /**
   * The founder typing in a thread themselves, as bb reports it: a turn they
   * started shows in the thread's log; a message that queued behind a running
   * turn raises an event when it is dispatched.
   */
  const founderTypes = (threadId: string, queued = false, content: unknown[] = []) => {
    lastInput.set(threadId, content);
    if (!queued) lastTurn.set(threadId, "user");
    return harness.behavior
      .emitThreadEvent((queued ? "message.dispatched" : "thread.active") as never, (queued ? { entry: { threadId, initiator: "user", senderThreadId: null, originPluginId: null, content } } : { thread: makeThreadResponse({ id: threadId, projectId: PROJECT }) }) as never)
      .then(() => new Promise((resolve) => setTimeout(resolve, 20)));
  };
  const emit = (event: "thread.idle" | "thread.active" | "thread.failed" | "thread.archived", threadId: string, extra = {}) =>
    harness.behavior
      .emitThreadEvent(event, { thread: makeThreadResponse({ id: threadId, projectId: PROJECT }), ...extra } as never)
      // Handlers are fire-and-forget; let the engine's queue drain.
      .then(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const item = async (key: string) => (await state()).items.find((candidate) => candidate.key === key)!;
  return {
    host,
    harness,
    spawned,
    turnRows,
    contextTokens,
    terminals,
    closedTerminals,
    terminalState,
    sent,
    retried,
    quotaRetries,
    quotaFailures,
    stopped,
    releasedQuotaRows,
    threadOverrides,
    agentMetadata,
    archived,
    archivedWorkspaces,
    renamed,
    updated,
    rpc,
    state,
    enqueue,
    tool,
    emit,
    founderTypes,
    pluginTurn: (threadId: string) => lastTurn.set(threadId, "plugin"),
    item,
    breakSpawn: (broken: boolean) => (failSpawn = broken),
  };
}

let t: ReturnType<typeof setup>;
beforeEach(async () => {
  process.env.SOLO_FACTOR_ASSESS_DIR = mkdtempSync(join(tmpdir(), "assess-registry-"));
  vi.stubEnv("SOLO_FACTOR_USAGE_HOME", join(process.env.SOLO_FACTOR_ASSESS_DIR, "usage"));
  t = setup();
  await plugin(t.host.bb);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await t.harness.lifecycle.dispose();
  rmSync(process.env.SOLO_FACTOR_ASSESS_DIR!, { recursive: true, force: true });
});

/** Room for `max` running agents, so later tickets wait: lanes no longer make them wait. */
const capAt = async (max: number) => {
  const config = ((await t.state()) as FactoryState).config;
  await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, maxRunningStages: max } });
};

describe("swimlanes", () => {
  it("starts every free ticket, in a lane and across lanes (founder: lanes do not limit work in flight)", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Checkout", "reviewed");
    await t.enqueue("APP-3", "Plan");

    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.item("APP-2")).status).toBe("running");
    expect((await t.item("APP-3")).status).toBe("running");
    // A thread is titled with its role; the ticket is the workspace's name.
    expect(t.spawned.map((thread) => thread.title)).toEqual(["Execution", "Execution", "Plan"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.renamed).toEqual([{ environmentId: "env_th_1", name: "APP-1" }, { environmentId: "env_th_2", name: "APP-2" }, { environmentId: "env_th_3", name: "APP-3" }]);
  });

  it("prices each logged model across restarts, excluding unrelated work in the same folder", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const threadId = t.spawned[0]!.id;
    const root = process.env.SOLO_FACTOR_USAGE_HOME!;
    const dir = join(root, ".claude/projects/test");
    mkdirSync(dir, { recursive: true });
    const timestamp = "2026-12-20T12:00:00Z";
    for (const sessionId of ["first", "second", "standing"]) {
      const message = {
        id: sessionId, model: sessionId === "first" ? "claude-opus-5-5" : "claude-sonnet-5-5",
        usage: { input_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e5 },
      };
      const line = JSON.stringify({ type: "assistant", cwd: "/repo", timestamp, sessionId, message });
      writeFileSync(join(dir, sessionId + ".jsonl"), line + "\n" + line + "\n");
    }
    const rows = Array.from({ length: 101 }, (_, seq) => ({
      type: "thread/identity", seq: seq + 1, createdAt: 1, data: { providerThreadId: seq === 100 ? "second" : "first" },
    }));
    t.turnRows.set(threadId, rows);
    const ref = { itemId: (await t.item("APP-1")).id };
    const stats = await t.rpc<{ costUsd: number }>("ticketStats", ref);
    expect(stats).toMatchObject({ tokens: { total: 4.2e6, cacheRead: 2e6, cacheWrite: 2e5 }, stages: [{ threads: 1, tokens: 4.2e6 }] });
    expect(stats.costUsd).toBeCloseTo(7.05);
    rows.push({ type: "thread/identity", seq: 102, createdAt: 2, data: { providerThreadId: "missing" } });
    expect(await t.rpc("ticketStats", ref)).toMatchObject({ usageState: "partial", tokens: { total: 4.2e6 } });
  });

  it("counts every turn in what a ticket took, past bb's 100-event page", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const threadId = t.spawned[0]!.id;
    const start = Date.parse("2026-12-07T09:00:00Z");
    const rows = [];
    for (let turn = 0; turn < 150; turn++) {
      rows.push({ type: "turn/started", seq: turn * 2 + 1, createdAt: start + turn * 120_000, data: {} });
      rows.push({ type: "turn/completed", seq: turn * 2 + 2, createdAt: start + turn * 120_000 + 60_000, data: {} });
    }
    t.turnRows.set(threadId, rows);
    const stats = await t.rpc<{ activeMs: number } | null>("ticketStats", { itemId: (await t.item("APP-1")).id });
    expect(stats?.activeMs).toBe(150 * 60_000);
  });

  it("explains a ticket's waits by what woke its thread", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const threadId = t.spawned[0]!.id;
    const m = 60_000;
    const start = Date.parse("2026-12-07T09:00:00Z");
    const ci = { initiator: "user", originPluginId: "solo-factor", input: [{ type: "text", text: "Your background command finished: npm run ci:local" }] };
    const founder = { initiator: "user", originPluginId: null, input: [{ type: "text", text: "go on" }] };
    t.turnRows.set(threadId, [
      { type: "turn/started", seq: 1, createdAt: start, data: {} },
      { type: "turn/completed", seq: 2, createdAt: start + 10 * m, data: {} },
      { type: "client/turn/requested", seq: 3, createdAt: start + 40 * m, data: ci },
      { type: "turn/started", seq: 4, createdAt: start + 40 * m, data: {} },
      { type: "turn/completed", seq: 5, createdAt: start + 50 * m, data: {} },
      { type: "client/turn/requested", seq: 6, createdAt: start + 70 * m, data: founder },
      { type: "turn/started", seq: 7, createdAt: start + 70 * m, data: {} },
      { type: "turn/completed", seq: 8, createdAt: start + 75 * m, data: {} },
    ]);
    const stats = await t.rpc<{ time: Record<string, number> } | null>("ticketStats", { itemId: (await t.item("APP-1")).id });
    expect(stats?.time.working).toBe(25 * m);
    expect(stats?.time.ci).toBe(30 * m);
    expect(stats?.time.founder).toBe(20 * m);
  });

  it("gives each ticket its own new worktree", async () => {
    await t.enqueue("APP-1", "Checkout");
    expect(t.spawned[0]!.environment).toEqual({
      type: "host",
      hostId: "host_local",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });
  });

  it("runs at most the backstop's number of agents in total", async () => {
    await capAt(6);
    for (const lane of ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"]) {
      await t.enqueue(`APP-${lane}1`, lane, "reviewed");
      await t.enqueue(`APP-${lane}2`, lane, "reviewed");
    }
    const items = (await t.state()).items;
    expect(items.filter((item) => item.status === "running")).toHaveLength(6);
    expect(items.filter((item) => item.status === "queued")).toHaveLength(14);
  });

  it("runs small bugs and the Urgent lane outside the six-agent cap", async () => {
    await capAt(6);
    for (const lane of ["A", "B", "C", "D", "E", "F", "G"]) await t.enqueue(`APP-${lane}1`, lane, "reviewed");
    expect((await t.state()).items.filter((item) => item.status === "running")).toHaveLength(6);
    expect((await t.item("APP-G1")).status).toBe("queued");
    // As APP-1106: an urgent ticket starts although six stages are running.
    await t.enqueue("APP-1106", "Urgent", "planned");
    expect((await t.item("APP-1106")).status).toBe("running");
    // A small bug on its own starts too, and neither takes a regular ticket's slot.
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-1102", title: "Title", brief: "", lane: "Fixes", pipeline: "small-bug", alone: true });
    expect((await t.item("APP-1102")).status).toBe("running");
    expect((await t.item("APP-G1")).status).toBe("queued");
  });

  it("lets the founder drag a waiting ticket to a new place in its lane", async () => {
    await capAt(1);
    for (const key of ["APP-1", "APP-2", "APP-3", "APP-4"]) await t.enqueue(key, "Checkout", "reviewed");
    const order = async () => (await t.state()).items.filter((item) => item.lane === "Checkout").map((item) => item.key);
    const id = async (key: string) => (await t.item(key)).id;
    await t.rpc("reorderBefore", { itemId: await id("APP-4"), beforeId: await id("APP-2") });
    expect(await order()).toEqual(["APP-1", "APP-4", "APP-2", "APP-3"]);
    await t.rpc("reorderBefore", { itemId: await id("APP-4"), beforeId: null });
    expect(await order()).toEqual(["APP-1", "APP-2", "APP-3", "APP-4"]);
    await expect(t.rpc("reorderBefore", { itemId: await id("APP-1"), beforeId: null })).rejects.toThrow(/cannot be reordered/);
  });

  it("marks a ticket as working while its thread is in a turn", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    expect((await t.item("APP-1")).working).toBe(true);
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Paused." });
    expect((await t.item("APP-1")).working).toBe(false);
    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).working).toBe(true);
  });

  it("lets the founder reorder the tickets waiting in a lane, and never the one in flight", async () => {
    await capAt(1);
    for (const key of ["APP-1", "APP-2", "APP-3", "APP-4"]) await t.enqueue(key, "Checkout", "reviewed");
    const order = async () =>
      (await t.state()).items.filter((item) => item.lane === "Checkout").map((item) => item.key);
    const reorder = async (key: string, direction: "up" | "down") =>
      t.rpc("reorder", { itemId: (await t.item(key)).id, direction });

    await reorder("APP-4", "up");
    expect(await order()).toEqual(["APP-1", "APP-2", "APP-4", "APP-3"]);
    await reorder("APP-4", "up");
    expect(await order()).toEqual(["APP-1", "APP-4", "APP-2", "APP-3"]);
    // Already first among the waiting tickets: nothing moves, and it cannot pass the one in flight.
    await reorder("APP-4", "up");
    expect(await order()).toEqual(["APP-1", "APP-4", "APP-2", "APP-3"]);
    await expect(reorder("APP-1", "down")).rejects.toThrow(/has started/);

    // The new order is what runs next, and a schedule sync does not undo it.
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Checkout", items: ["APP-1", "APP-2", "APP-3", "APP-4"].map((key) => ({ key, title: key, pipeline: "reviewed" })) }] })], { projectId: PROJECT });
    await t.rpc("cancel", { itemId: (await t.item("APP-1")).id });
    expect((await t.item("APP-4")).status).toBe("running");
    expect(await order()).toEqual(["APP-1", "APP-4", "APP-2", "APP-3"]);
  });

  it("starts the next ticket in a lane when the one ahead of it is cancelled", async () => {
    await t.enqueue("APP-1", "Checkout");
    await t.enqueue("APP-2", "Checkout");
    await t.rpc("cancel", { itemId: (await t.item("APP-1")).id });
    expect((await t.item("APP-2")).status).toBe("running");
  });

  it("refuses a ticket that is already in the factory", async () => {
    await t.enqueue("APP-1", "Checkout");
    await expect(t.enqueue("app-1", "Other")).rejects.toThrow(/already in the factory/);
  });
});

describe("pipeline handoffs", () => {
  it("runs one ticket's pinned stage on the named model, and every other ticket on its tier's", async () => {
    await t.harness.behavior.runCli(["pin", "app-1", "--stage", "build", "--provider", "acp-droid", "--model", "gemini-4-neon", "--reasoning", "high"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Plan", "reviewed");
    const build = (key: string) => t.spawned.find((spawn) => spawn.title === "Execution" && spawn.prompt.includes(key));
    expect(build("APP-1")).toMatchObject({ providerId: "acp-droid", model: "gemini-4-neon", reasoningLevel: "high" });
    expect(build("APP-2")).not.toMatchObject({ model: "gemini-4-neon" });
    await t.harness.behavior.runCli(["pin", "APP-1", "--stage", "build", "--when-exhausted", "wait"], { projectId: PROJECT });
    expect((await t.state()).config.ticketRoles["APP-1"]?.build).toMatchObject({ model: "gemini-4-neon", waitForReset: true });
    await t.harness.behavior.runCli(["pin", "APP-1", "--stage", "build", "--when-exhausted", "ask"], { projectId: PROJECT });
    expect((await t.state()).config.ticketRoles["APP-1"]?.build).toMatchObject({ waitForReset: false });
    await t.harness.behavior.runCli(["pin", "APP-1", "--stage", "build", "--clear"], { projectId: PROJECT });
    expect((await t.state()).config.ticketRoles).toEqual({});
  });

  it("runs each stage in a fresh thread, in the same worktree, on that role's model", async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          "plan-review": { ...config.roles["plan-review"], providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
          build: { ...config.roles.build, providerId: "codex", model: "gpt-terra" },
        },
      },
    });
    await t.enqueue("APP-1", "Checkout");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan is at Plans/APP-1.md." });

    const review = t.spawned[1]!;
    expect(review.title).toBe("Issue owner");
    expect(review.environment).toEqual({ type: "reuse", environmentId: "env_th_1" });
    expect(review).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" });
    expect(review.prompt).toContain("Use the `factory-review-plan` skill");
    expect(review.prompt).toContain("Plan is at Plans/APP-1.md.");
    expect(review.prompt).toContain("factory_stage_done");

    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed; two corrections landed." });
    expect(t.spawned[2]).toMatchObject({ title: "Execution", providerId: "codex", model: "gpt-terra" });
    // Unset role fields are left to the project default rather than sent empty.
    expect(t.spawned[0]).not.toHaveProperty("providerId");
  });

  it("finishes the ticket after the last stage and frees its slot", async () => {
    await capAt(1);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete." });
    const final = await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Merged." });

    expect(final).toContain("APP-1 is done");
    expect((await t.item("APP-1")).status).toBe("done");
    expect((await t.item("APP-2")).status).toBe("running");
  });

  it("sends review findings to the author's thread, then moves past the review once fixed", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "changes_requested", change_note: NOTE, summary: "Scope question: should rest days count?" });

    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", senderThreadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("should rest days count?");
    expect((await t.item("APP-1")).stageIndex).toBe(0);
    expect(t.spawned).toHaveLength(2);

    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Findings folded in." });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("runs the review again, in a new thread, only when the author asks for it", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "changes_requested", change_note: NOTE, summary: "Change X." });
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Changed scope.", rereview: true });

    expect(t.spawned.at(-1)).toMatchObject({ id: "th_3", title: "Code review" });
  });

  it("starts a standing agent working on its memory instead of waiting", async () => {
    // 5 Dec 2026: a rotated Architect told to "wait" sat idle with urgent work in its handoff.
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    const prompt = t.spawned.at(-1)!.prompt;
    expect(prompt).toContain("carry on with the most urgent work in your memory file without waiting");
    expect(prompt).not.toMatch(/, and wait\./);
  });

  it("returns findings to the thread that queued the ticket when the pipeline has no author stage", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.tool("factory_enqueue", architect.threadId, { key: "APP-1", title: "Rest days", lane: "Checkout", pipeline: "planned" });
    await t.tool("factory_stage_done", "th_2", { outcome: "changes_requested", change_note: NOTE, summary: "Plan misses migration." });

    expect(t.sent.at(-1)!.threadId).toBe(architect.threadId);
    expect(t.sent.at(-1)!.text).toContain("bb solo-factor advance APP-1");
    expect((await t.item("APP-1")).status).toBe("returned");

    const cli = await t.harness.behavior.runCli(["advance", "APP-1"], { projectId: PROJECT, threadId: architect.threadId });
    expect(cli.exitCode).toBe(0);
    expect(t.spawned.at(-1)!.title).toBe("Execution");
  });

  it("rejects a report from a thread whose stage is no longer current", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    const late = await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Again." });
    expect(late).toContain("not the current stage");
    expect(t.spawned).toHaveLength(2);
  });

  it("does not let a non-review stage request changes", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const result = await t.tool("factory_stage_done", "th_1", { outcome: "changes_requested", change_note: NOTE, summary: "x" });
    expect(result).toContain("not a review stage");
  });
});

describe("a ticket's issue owner fields everything about it", () => {
  // th_1 reviews the plan and so owns APP-1; th_2 builds it.
  const start = async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    expect(t.spawned[0]!.prompt).toContain("You are the issue owner for APP-1");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Execution" });
  };

  it("sends the builder's question to the owner, and resumes on its reply", async () => {
    await start();
    const asked = await t.tool("factory_ask_owner", "th_2", { question: "PLANNER INPUT REQUIRED: the replay contract cannot requalify." });
    expect(asked).toContain("issue owner");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", senderThreadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("the replay contract cannot requalify");
    expect(t.sent.at(-1)!.text).toContain('to: "APP-1:build"');
    expect((await t.item("APP-1")).status).toBe("with-owner");
    expect((await t.state()).inbox).toEqual([]);

    // The builder ending its turn while it waits is not a stall.
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Waiting on the owner." });
    expect(t.sent.at(-1)!.threadId).toBe("th_1");

    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Requalify against v5.12.0; plan updated." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2", senderThreadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("Message from the issue owner for APP-1");
    expect((await t.item("APP-1")).status).toBe("running");

    // Round two works the same way, and the build then finishes normally.
    await t.tool("factory_ask_owner", "th_2", { question: "One more: which fixture?" });
    await t.tool("factory_message", "th_1", { to: "APP-1", message: "The hand-log one." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("keeps every other thread on the ticket out of the founder's inbox: a builder's question or blocker goes to the owner", async () => {
    await start();
    const reply = await t.tool("factory_ask_founder", "th_2", { kind: "decision", question: "May I raise the QA call budget from 10 to 20?", context: "The replay needs 20 calls." });
    expect(reply).toContain("issue owner");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", senderThreadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("raise the QA call budget");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");
    // The owner settles it without the founder.
    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Yes, 20 calls. Record it in the plan." });
    expect((await t.item("APP-1")).status).toBe("running");

    await t.tool("factory_stage_done", "th_2", { outcome: "blocked", summary: "Dev database is down." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("Dev database is down.");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");
  });

  it("lets the owner ask the founder, and after their answer the ticket waits on the owner to pass it on", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_2", { kind: "decision", question: "Rest day or missed?", context: "long agent text" });
    await t.tool("factory_ask_founder", "th_1", {
      kind: "decision",
      question: "Should a skipped run count as a rest day?",
      context: "Sam skipped Tuesday; today the app counts it as rest.",
      options: ["Count it as rest", "Count it as missed"],
      recommendation: "Count it as missed.",
    });
    const before = await t.state();
    expect(before.inbox).toHaveLength(1);
    expect(before.inbox[0]).toMatchObject({ kind: "question", from: "Issue owner · APP-1", threadId: "th_1", question: "Should a skipped run count as a rest day?" });
    expect((await t.item("APP-1")).status).toBe("needs-founder");

    await t.rpc("answer", { entryId: before.inbox[0]!.id, answer: "Count it as missed." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain('The founder was asked: "Should a skipped run count as a rest day?"');
    expect(t.sent.at(-1)!.text).toContain("Sam skipped Tuesday; today the app counts it as rest.");
    expect(t.sent.at(-1)!.text).toContain("Count it as missed.");
    expect((await t.state()).inbox).toHaveLength(0);
    // The builder is still waiting, so this is not "running" with nobody on it.
    expect((await t.item("APP-1")).status).toBe("with-owner");
    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Count it as missed." });
    expect((await t.item("APP-1")).status).toBe("running");
  });

  it("routes an inbox answer to the asking thread with its context, and an answer the founder sent themselves is not sent again", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_1", {
      kind: "decision",
      question: "Should a skipped run count as a rest day?",
      context: "Sam skipped Tuesday; today the app counts it as rest.",
    });
    const entry = (await t.state()).inbox[0]!;
    const route = await t.rpc("answerRoute", { entryId: entry.id });
    expect(route).toMatchObject({ threadId: "th_1", mentionId: entry.id });
    const sentBefore = t.sent.length;
    await t.rpc("answer", { entryId: entry.id, answer: "Count it as missed.", delivered: true });
    expect(t.sent.length).toBe(sentBefore);
    expect((await t.state()).inbox).toHaveLength(0);
    expect((await t.item("APP-1")).status).not.toBe("needs-founder");
  });

  it("links a mockup they should open, and refuses one named only in the text (APP-838)", async () => {
    await start();
    const refused = await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Does the flow make sense?", context: "File: Tickets/APP-1/mockups/V10 prototype.html." });
    expect(refused).toContain("Pass its absolute path in files");
    expect((await t.state()).inbox).toHaveLength(0);
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Does the flow make sense?", context: "Tap through the prototype.", files: ["/Users/x/vault/Tickets/APP-1 - T/mockups/V10 prototype.html"] });
    expect((await t.state()).inbox[0]!.context).toContain("[Open V10 prototype.html](</Users/x/vault/Tickets/APP-1 - T/mockups/V10 prototype.html>)");
  });

  it("accepts an answer the founder sent from the composer after the thread already counted it as their reply", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Rest day or missed?" });
    const entry = (await t.state()).inbox[0]!;
    await t.founderTypes("th_1");
    expect((await t.state()).inbox).toHaveLength(0);
    const sentBefore = t.sent.length;
    const saved = await t.rpc("answer", { entryId: entry.id, answer: "Count it as missed.", delivered: true });
    expect(saved).toMatchObject({ status: "answered", answer: "Count it as missed." });
    expect(t.sent.length).toBe(sentBefore);
  });

  it("accepts an inbox answer whose own pill already closed the entry when it reached the thread", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_1", { kind: "todo", question: "Install the VPN on Friday." });
    const entry = (await t.state()).inbox[0]!;
    const hook = t.harness.registrations.hooks["message.dispatch"]!;
    await hook(makeMessageDispatchHookContext({
      thread: { id: "th_1", projectId: PROJECT },
      initiator: "user", senderThreadId: null, originPluginId: null,
      input: { text: "Done.", blocks: [{ type: "text", text: "Done.", mentions: [{ start: 0, end: 0, resource: { kind: "plugin", pluginId: "solo-factor", itemId: entry.id, label: "Inbox answer" } }] } as never] },
    }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await t.state()).inbox).toHaveLength(0);
    const saved = await t.rpc("answer", { entryId: entry.id, answer: "Done.", delivered: true });
    expect(saved).toMatchObject({ status: "answered", answer: "Done." });
  });

  it("reminds an owner that goes quiet, then tells the founder", async () => {
    await start();
    await t.tool("factory_ask_owner", "th_2", { question: "Blocked on X." });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Thinking." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("still waiting on you");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Still thinking." });
    expect((await t.state()).inbox[0]).toMatchObject({ kind: "stalled", from: "Issue owner · APP-1" });
  });

  it("starts an owner for a ticket whose plan was reviewed elsewhere, the first time one is needed", async () => {
    await t.enqueue("APP-9", "Checkout", "reviewed");
    expect(t.spawned).toHaveLength(1);
    await t.tool("factory_ask_owner", "th_1", { question: "Blocked." });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Issue owner", environment: { type: "reuse", environmentId: "env_th_1" } });
    expect(t.spawned.at(-1)!.prompt).toContain("Its plan was reviewed before it reached the factory");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2", senderThreadId: "th_1" });
    // The same owner is used from then on.
    await t.tool("factory_message", "th_2", { to: "APP-9:build", message: "Do X." });
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "And Y?" });
    expect(t.spawned).toHaveLength(2);
    expect(t.sent.at(-1)!.threadId).toBe("th_2");
  });

  it("keeps the owner's ticket note and sends it back with everything handed to the owner", async () => {
    await start();
    expect(await t.tool("factory_ticket_note", "th_2", { note: "Mine." })).toContain("Only a ticket's issue owner");
    await t.tool("factory_ticket_note", "th_1", { note: "Founder wants missed, not rest. Open: copy for the banner." });
    await t.tool("factory_ask_owner", "th_2", { question: "Which copy?" });
    expect(t.sent.at(-1)!.text).toContain("Your ticket note for APP-1:\nFounder wants missed, not rest. Open: copy for the banner.");
  });

  it("clears an inbox entry when the founder answers in the thread instead", async () => {
    await start();
    await t.tool("factory_ask_owner", "th_2", { question: "Which copy?" });
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Banner copy A or B?" });
    expect((await t.state()).inbox).toHaveLength(1);
    await t.founderTypes("th_2");
    expect((await t.state()).inbox).toHaveLength(1);
    // A turn an agent's message started is not their answer, and neither is one
    // a plugin started, which bb records as the user's.
    await t.emit("thread.active", "th_1");
    expect((await t.state()).inbox).toHaveLength(1);
    t.pluginTurn("th_1");
    await t.emit("thread.active", "th_1");
    expect((await t.state()).inbox).toHaveLength(1);
    await t.founderTypes("th_1");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");

    // The same when their message had to wait behind a running turn.
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "And the colour?" });
    await t.founderTypes("th_1", true);
    expect((await t.state()).inbox).toEqual([]);
  });

  it("closes only the question they replied to, however their message reaches the owner, and keeps no made-up answer", async () => {
    await start();
    const ask = (question: string) => t.tool("factory_ask_founder", "th_1", { kind: "decision", question });
    const ids = async () => (await t.state()).inbox.map((entry) => entry.id);
    await ask("Merge?");
    await ask("Club session?");
    const [merge, club] = await ids();
    const pill = [{ type: "text", text: "Yes.", mentions: [{ start: 0, end: 0, resource: { kind: "plugin", pluginId: "solo-factor", itemId: `inbox-answer:${merge}`, label: "Inbox answer" } }] }];
    // While both are open: a message that started a turn, then one that queued.
    await t.founderTypes("th_1", false, pill);
    await t.founderTypes("th_1", true, pill);
    expect(await ids()).toEqual([merge, club]);
    // The inbox saves their words, and then the message reaches the thread all three ways.
    expect(await t.rpc("answer", { entryId: merge, answer: "Yes.", delivered: true })).toMatchObject({ status: "answered", answer: "Yes." });
    await Promise.resolve(t.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread: { id: "th_1", projectId: PROJECT },
      initiator: "user", senderThreadId: null, originPluginId: null,
      input: { text: "Yes.", blocks: pill as never },
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await t.founderTypes("th_1", false, pill);
    await t.founderTypes("th_1", true, pill);
    expect(await ids()).toEqual([club]);
    expect((await t.item("APP-1")).status).toBe("needs-founder");
  });

  it("closes nothing when they write freely to an owner with two questions open, and stores no answer when it closes the only one", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "One?" });
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Two?" });
    const [one, two] = (await t.state()).inbox;
    await t.founderTypes("th_1");
    await t.founderTypes("th_1", true);
    expect((await t.state()).inbox).toHaveLength(2);
    await t.rpc("answer", { entryId: one!.id, answer: "First.", delivered: true });
    await t.founderTypes("th_1");
    expect((await t.state()).inbox).toEqual([]);
    const row = t.host.bb.storage.database().prepare("SELECT status, data FROM inbox WHERE id = ?").get(two!.id) as { status: string; data: string };
    expect(row.status).toBe("closed");
    expect(JSON.parse(row.data).answer).toBe("");
  });

  it("an urgent ask also pings the founder in Slack, once a link is set, and an ordinary ask never does", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    const posts: { url: string; body: string }[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      posts.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    });
    try {
      // No link yet: the ask lands in the inbox and says so.
      expect(await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Renew the model provider key.", urgent: true })).toMatch(/No Slack link is set/);
      await t.rpc("saveSlackLink", { url: "https://hooks.slack.com/services/T0/B0/x" });
      expect(await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Top up the model credit.", context: "Checkout replies are failing for every user.", urgent: true })).toMatch(/pinged in Slack/);
      expect(await t.tool("factory_ask_founder", architect, { kind: "decision", question: "Which copy?", options: ["A", "B"] })).not.toMatch(/Slack/);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("https://hooks.slack.com/services/T0/B0/x");
      expect(JSON.parse(posts[0]!.body).text).toContain("Top up the model credit.\nCheckout replies are failing for every user.");
      expect((await t.state()).inbox).toHaveLength(3);
      // A link that is not a Slack webhook is refused, and nothing is posted to it.
      await expect(t.rpc("saveSlackLink", { url: "https://example.com/hook" })).rejects.toThrow(/not a Slack incoming webhook/);
      expect(posts).toHaveLength(1);
      // Removing the link stops the pings.
      await t.rpc("saveSlackLink", { url: null });
      expect(await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Approve the rollback.", urgent: true })).toMatch(/No Slack link is set/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("Full access for every agent reaches new threads and running ones", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    expect((t.spawned.at(-1) as unknown as { permissionMode?: string }).permissionMode).toBeUndefined();
    const config = (await t.state()).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, fullAccess: true } });
    await t.harness.behavior.runCli(["prompt", "mechanic", "Retro."], { projectId: PROJECT });
    expect((t.spawned.at(-1) as unknown as { permissionMode?: string }).permissionMode).toBe("full");
    await t.harness.behavior.runCli(["prompt", "architect", "Again."], { projectId: PROJECT });
    expect((t.sent.at(-1) as unknown as { permissionMode?: string }).permissionMode).toBe("full");
  });

  it("a failed urgent Slack ping retries in the background until Slack takes it", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    await t.rpc("saveSlackLink", { url: "https://hooks.slack.com/services/T0/B0/x" });
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      // The network is not up yet for the first two tries, as after a restart.
      if (calls <= 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
      return new Response("ok", { status: 200 });
    });
    // curl fails too, as when the network is down for everything.
    const curlSpy = vi.spyOn(slackCurl, "run").mockResolvedValue("curl: (6) Could not resolve host");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Check the AI gateway key.", urgent: true });
      expect(reply).toMatch(/Slack ping failed \(fetch failed \(ENOTFOUND\); curl: .*\).*retrying Slack for 10 minutes/);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(3);
      // Delivered: no more tries.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      curlSpy.mockRestore();
    }
  });

  it("when bb's own fetch fails, the urgent ping goes through curl (14 Dec 2026, EBADF)", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    await t.rpc("saveSlackLink", { url: "https://hooks.slack.com/services/T0/B0/x" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause: { code: "EBADF" } }));
    const sent: string[] = [];
    const curlSpy = vi.spyOn(slackCurl, "run").mockImplementation(async (url, text) => {
      sent.push(`${url} ${text}`);
      return null;
    });
    try {
      expect(await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Check the AI gateway key.", urgent: true })).toMatch(/pinged in Slack/);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("https://hooks.slack.com/services/T0/B0/x Urgent from the Factory: Check the AI gateway key.");
    } finally {
      fetchSpy.mockRestore();
      curlSpy.mockRestore();
    }
  });

  it("lets the Architect and the Mechanic post an FYI, and nobody else", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    expect(await t.tool("factory_tell_founder", architect, { title: "Sentry is back on preview.", body: "Errors arrive again since the allowance reset." })).toMatch(/FYI section \(inb_/);
    const [entry] = (await t.state()).inbox;
    expect(entry).toMatchObject({ kind: "fyi", from: "Architect", question: "Sentry is back on preview.", itemId: null });
    await t.harness.behavior.runCli(["prompt", "observer", "Morning."], { projectId: PROJECT });
    const observer = t.spawned.at(-1)!.id;
    expect(await t.tool("factory_tell_founder", observer, { title: "Quiet day." })).toMatch(/Only the Architect and the Mechanic/);
    expect((await t.state()).inbox).toHaveLength(1);
    await t.rpc("dismiss", { entryId: entry!.id });
    expect((await t.state()).inbox).toEqual([]);
  });

  it("keeps a standing agent's questions open when they write about something else, closes one they replie to, and lets the agent close its own", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const agent = t.spawned.at(-1)!.id;
    const ask = (question: string) => t.tool("factory_ask_founder", agent, { kind: "decision", question, options: ["A", "B"] });
    expect(await ask("Ship A or B?")).toMatch(/Asked \(inb_/);
    await ask("Which lane for APP-9?");
    const [first, second] = (await t.state()).inbox;
    const hook = t.harness.registrations.hooks["message.dispatch"]!;
    const send = (text: string, mentions: unknown[] = []) =>
      Promise.resolve(hook(makeMessageDispatchHookContext({
        thread: { id: agent, projectId: PROJECT },
        initiator: "user", senderThreadId: null, originPluginId: null,
        input: { text, blocks: [{ type: "text", text, mentions } as never] },
      }))).then(() => new Promise((resolve) => setTimeout(resolve, 30)));
    // About something else: both stay open.
    await send("Also, can you look at the Observer's report?");
    expect((await t.state()).inbox).toHaveLength(2);
    // A Reply from the banner carries one question's pill: that one closes.
    await send("B.", [{ start: 0, end: 0, resource: { kind: "plugin", pluginId: "solo-factor", itemId: first!.id, label: "Reply" } }]);
    expect((await t.state()).inbox.map((entry) => entry.id)).toEqual([second!.id]);
    // The agent closes the other once it is settled in conversation.
    expect(await t.tool("factory_close_ask", agent, { entry_id: second!.id })).toContain("Closed");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("clears it when their reply joins a turn already running, and never delays or blocks their send", async () => {
    await start();
    await t.tool("factory_ask_founder", "th_1", { kind: "todo", question: "Open the thread and answer there." });
    expect((await t.state()).inbox).toHaveLength(1);
    const hook = t.harness.registrations.hooks["message.dispatch"]!;
    const dispatch = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0]) =>
      Promise.resolve(hook(makeMessageDispatchHookContext({ thread: { id: "th_1", projectId: PROJECT }, attempt: "join-turn", ...overrides })));
    // An agent's message, or one a plugin sent, is not their answer; both proceed.
    expect(await dispatch({ initiator: "agent", senderThreadId: "th_9", originPluginId: null })).toEqual({ action: "proceed" });
    expect(await dispatch({ initiator: "user", senderThreadId: null, originPluginId: "solo-factor" })).toEqual({ action: "proceed" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await t.state()).inbox).toHaveLength(1);
    // Their own message, steered into the running turn.
    expect(await dispatch({ initiator: "user", senderThreadId: null, originPluginId: null })).toEqual({ action: "proceed" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await t.state()).inbox).toEqual([]);
  });

  it("briefs an owner whose thread predates owners, the first time the founder writes to it", async () => {
    await start();
    // As saved by a version before owners: the thread was never told what it is.
    t.host.bb.storage.database().prepare(`UPDATE items SET data = json_remove(data, '$.ownerBriefed')`).run();
    await t.founderTypes("th_1");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("this thread is the issue owner for APP-1");
    expect(t.sent.at(-1)!.text).toContain("factory_follow_up");
    // Once is enough.
    const count = t.sent.length;
    await t.founderTypes("th_1");
    expect(t.sent).toHaveLength(count);
  });

  it("retitles threads and workspaces named the old way", async () => {
    await start();
    const report = await t.harness.behavior.runCli(["retitle"], { projectId: PROJECT });
    expect(JSON.stringify(report)).toContain("APP-1: 2 threads");
    expect(t.updated).toEqual(expect.arrayContaining([{ threadId: "th_1", title: "Issue owner" }, { threadId: "th_2", title: "Execution" }]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.renamed.at(-1)).toEqual({ environmentId: "env_th_1", name: "APP-1" });
  });

  it("lets any other thread in a project with a factory reach the standing agents, and threads elsewhere get nothing", async () => {
    const side = () => t.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: {}, project: { id: PROJECT, kind: "standard", name: "Acme", gitRemoteUrl: null } } as never),
    );
    expect(((await side())?.tools ?? []).length).toBe(0);
    const { config } = await t.state();
    await t.rpc("saveConfig", { projectId: PROJECT, config });
    const tools = ((await side())?.tools ?? []).map((tool: { name: string }) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["factory_message", "factory_status"]));
  });

  it("offers the tools and the owner's charter to every stage thread", async () => {
    const config = await t.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { binding: { kind: "stage", itemId: "itm_1", stage: "build" } } } as never),
    );
    const tools = (config?.tools ?? []).map((tool: { name: string }) => tool.name);
    expect(tools).toContain("factory_ask_owner");
    expect(tools).toContain("factory_ticket_note");
  });
});

describe("small bugs ride with a planned ticket", () => {
  it("attaches a small bug to the next planned ticket in its lane, and tells every stage about it", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    // APP-1 is being built (th_2); APP-2's plan review starts beside it (th_3).
    await t.enqueue("APP-2", "Checkout", "planned");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_3", title: "Issue owner" });
    // APP-1's build has started, so the bug rides with APP-2, whose build has not.
    const queued = await t.tool("factory_enqueue", "th_1", { key: "APP-50", title: "Skip button misaligned", lane: "Checkout", pipeline: "small-bug" });
    expect(queued).toContain("APP-50 rides with APP-2");
    const state = await t.state();
    expect(state.items.map((item) => item.key)).toEqual(["APP-1", "APP-2"]);
    expect((await t.item("APP-2")).riders).toEqual([{ key: "APP-50", title: "Skip button misaligned", brief: "" }]);
    // Its owner, already at work, is told.
    expect(t.sent.some((m) => m.threadId === "th_3" && m.text.includes("APP-50: Skip button misaligned"))).toBe(true);
    // No workspace or thread of its own.
    expect(t.spawned).toHaveLength(3);
    await expect(t.enqueue("APP-50", "Checkout", "small-bug")).rejects.toThrow(/riding with APP-2/);
    // APP-2's builder is told about the bug.
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_4", title: "Execution" });
    expect(t.spawned.at(-1)!.prompt).toContain("Small bugs ride with this ticket");
    expect(t.spawned.at(-1)!.prompt).toContain("- APP-50: Skip button misaligned");
  });

  it("tells an owner already at work when a small bug joins its ticket", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-51", "", "small-bug");
    expect((await t.item("APP-1")).riders.map((rider) => rider.key)).toEqual(["APP-51"]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("A small bug now rides with APP-1: APP-51");
  });

  it("takes an urgent small bug off its ride and runs it on its own with --alone", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-2", "Checkout", "planned");
    await t.enqueue("APP-72", "", "small-bug");
    expect((await t.item("APP-1")).riders.map((rider) => rider.key)).toEqual(["APP-72"]);
    // As APP-1072 on 28 Nov: riding with a queued ticket, it could not start that night.
    const refused = await t.harness.behavior.runCli(["enqueue", "APP-72", "Fallback", "week", "--pipeline", "small-bug", "--lane", "Urgent"], { projectId: PROJECT });
    expect(refused.stderr).toMatch(/--alone/);
    await t.harness.behavior.runCli(["enqueue", "APP-72", "Fallback", "week", "--pipeline", "small-bug", "--lane", "Urgent", "--alone"], { projectId: PROJECT });
    expect((await t.item("APP-1")).riders).toEqual([]);
    expect(await t.item("APP-72")).toMatchObject({ status: "running", lane: "Urgent", pipeline: "small-bug" });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Fix" });
    expect(t.spawned.at(-1)!.prompt).toContain("Never type a slash command such as /ship");
    // Nothing runs after Fix, so it merges before reporting (APP-1072 reported "ready for Ship" and stayed unmerged).
    expect(t.spawned.at(-1)!.prompt).toContain("This is the last stage: nothing runs after it");
    expect(t.spawned.find((s) => s.title === "Issue owner")!.prompt).not.toContain("This is the last stage");
  });

  it("runs a small bug on its own only when no planned ticket is coming up, and moves it if its ticket is cancelled", async () => {
    await t.enqueue("APP-60", "Checkout", "small-bug");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Fix" });

    await t.enqueue("APP-1", "Other", "planned");
    await t.enqueue("APP-2", "Other", "planned");
    await t.enqueue("APP-61", "Other", "small-bug");
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.enqueue("APP-62", "Other", "small-bug");
    expect((await t.item("APP-2")).riders.map((rider) => rider.key)).toEqual(["APP-62"]);
    await t.rpc("cancel", { itemId: (await t.item("APP-2")).id });
    // Nothing planned is left to ride with in that lane, so it queues alone.
    expect((await t.item("APP-62")).pipeline).toBe("small-bug");
    expect((await t.item("APP-1")).riders.map((rider) => rider.key)).toEqual(["APP-61"]);
  });
});

describe("founder inbox", () => {
  it("signals open windows to chime when something lands in the inbox", async () => {
    const arrivals = () => t.harness.inspection.realtimeSignals.filter((signal) => signal.channel === "factory-inbox-arrived").length;
    const planner = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    expect(arrivals()).toBe(0);
    await t.tool("factory_ask_founder", planner.threadId, { kind: "decision", question: "Create a ticket?" });
    expect(arrivals()).toBe(1);
  });

  it("keeps the issue owner's question to the founder open when a stage reports, and closes it only when the ticket ends", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    // th_1 now owns APP-1 and asks the founder, as APP-991's owner did.
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Fix the repeats first or ship now?", options: ["Fix first", "Ship now"] });
    const asked = (await t.state()).inbox.find((entry) => entry.question.startsWith("Fix the repeats"))!;
    expect(asked).toBeDefined();
    // The builder reports; that is not their answer.
    await t.tool("factory_stage_done", "th_2", { outcome: "blocked", change_note: NOTE, summary: "Waiting on the founder." });
    expect((await t.state()).inbox.some((entry) => entry.id === asked.id)).toBe(true);
    await t.harness.behavior.runCli(["cancel", "APP-1"], { projectId: PROJECT });
    expect((await t.state()).inbox.some((entry) => entry.id === asked.id)).toBe(false);
  });

  it("sends a blocked report with no other owner to the Architect, never the founder's inbox", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    // As APP-1102: a small bug's fix stage is its own owner, and CI broke.
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-1102", title: "Club session week", brief: "", lane: "Fixes", pipeline: "small-bug", alone: true });
    const fix = (await t.item("APP-1102")).threads.fix!;
    const reply = await t.tool("factory_stage_done", fix, { outcome: "blocked", summary: "CI's Jest suite runs out of memory." });
    expect(reply).toContain("sent to the Architect");
    expect((await t.state()).inbox).toEqual([]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: architect.threadId, senderThreadId: fix });
    expect(t.sent.at(-1)!.text).toContain("CI's Jest suite runs out of memory.");
    // It is a declared wait, not a stall, and the Architect's reply reaches the stage.
    expect(await t.item("APP-1102")).toMatchObject({ status: "running", waitingNote: "blocked; with the Architect (about 240 min)" });
    await t.tool("factory_message", architect.threadId, { to: "APP-1102:fix", message: "The CI fix is on main; merge main and ship." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: fix });
  });

  it("refuses a test account email too long to type on a phone", async () => {
    await t.enqueue("APP-1", "Checkout", "small-bug");
    await expect(t.tool("factory_ask_founder", "th_1", { kind: "test", question: "Try it", account: "qa-app406-phone-7f8d63e2@example.test / pw", steps: ["Open it."] })).rejects.toThrow(/at most 20 characters/);
  });

  it("files a request to try something already shipped as a test, not a decision", async () => {
    await t.enqueue("APP-1", "Checkout", "small-bug");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Fixed and merged." });
    await t.tool("factory_ask_founder", "th_1", { kind: "test", question: "Try the skip button", context: "Skip now works for upcoming sessions.", account: "1006@t.qa / pw", steps: ["Open Park Loop.", "Tap Skip."], options: ["ignored"] });
    const entry = (await t.state()).inbox[0]!;
    expect(entry).toMatchObject({ kind: "test", threadId: "th_1" });
    // A test carries an account and steps, never options.
    expect(entry.context).toBe("Skip now works for upcoming sessions.\n\nTest account: 1006@t.qa / pw\n\n**Steps**\n- Open Park Loop.\n- Tap Skip.");
    expect(entry.options).toEqual([]);
    // Their notes still go to the thread that built it.
    await t.rpc("answer", { entryId: entry.id, answer: "Undo is missing." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });

    // Something they simply has to do is a to-do, including when the chief of staff files it.
    await t.tool("factory_ask_founder", "th_1", { kind: "todo", question: "Record the menu transition on your phone", steps: ["Open the menu."], options: ["Done", "Not now"], recommendation: "Do it." });
    expect((await t.state()).inbox.map((item) => item.kind)).toContain("todo");
    // "Do it" and "not now" are not options: a to-do never shows a choice.
    expect((await t.state()).inbox.find((item) => item.kind === "todo")).toMatchObject({ options: [], recommendation: "" });

    // An entry filed under the wrong kind can be corrected.
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Try it again" });
    const find = async () => (await t.state()).inbox.find((item) => item.question === "Try it again")!;
    expect((await find()).kind).toBe("question");
    await t.harness.behavior.runCli(["retag", (await find()).id, "test"], { projectId: PROJECT });
    expect((await find()).kind).toBe("test");
  });

  it("sends the files the founder attached to an answer along with it, and lets a file be the whole answer", async () => {
    const planner = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.tool("factory_ask_founder", planner.threadId, { kind: "todo", question: "Record the menu on your phone" });
    const entry = (await t.state()).inbox[0]!;
    const video = { type: "localFile", path: "uploads/menu.mov", name: "menu.mov", mimeType: "video/quicktime", sizeBytes: 1200 };
    await t.rpc("answer", { entryId: entry.id, answer: "", attachments: [video] });
    expect(t.sent.at(-1)).toMatchObject({ threadId: entry.threadId, attachments: [video] });
    expect(t.sent.at(-1)!.text).toContain("See the attached.");
    expect((await t.state()).inbox).toEqual([]);

    // With neither words nor a file there is nothing to send.
    await t.tool("factory_ask_founder", planner.threadId, { kind: "todo", question: "Record it again" });
    const again = (await t.state()).inbox[0]!;
    await expect(t.rpc("answer", { entryId: again.id, answer: "  " })).rejects.toThrow();
  });

  it("lets a standing agent ask the founder directly", async () => {
    const planner = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.tool("factory_ask_founder", planner.threadId, { kind: "decision", question: "Create a ticket for the new error class?" });
    expect((await t.state()).inbox[0]).toMatchObject({ kind: "question", from: "Architect" });
  });

  it("does not remind a thread that is waiting on its own background work", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const waiting = (extra: object) =>
      t.harness.behavior
        .emitThreadEvent("thread.idle", { thread: { ...makeThreadResponse({ id: "th_1", projectId: PROJECT }), ...extra }, lastAssistantText: "Local CI is still running." } as never)
        .then(() => new Promise((resolve) => setTimeout(resolve, 20)));
    await waiting({ activeBackgroundCommandCount: 1 });
    await waiting({ activeBackgroundAgentCount: 1 });
    expect(t.sent).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("running");
    // With nothing running in the background, the usual reminder applies.
    await waiting({});
    expect(t.sent).toHaveLength(1);
  });

  it("nudges a thread that stops without reporting, then escalates the second time", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "All done!" });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toContain("factory_stage_done");
    expect((await t.state()).inbox).toHaveLength(0);

    await t.emit("thread.idle", "th_1", { lastAssistantText: "Really done." });
    const { inbox } = await t.state();
    expect(inbox[0]).toMatchObject({ kind: "stalled", context: "Really done." });
    expect((await t.item("APP-1")).status).toBe("stalled");

    // Typing in the thread by hand clears the stall.
    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.state()).inbox).toHaveLength(0);
  });

  it("sends a twice-stopped stage to its issue owner first, and to the founder only if it stays quiet", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Build paused." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("factory_wait");
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Still paused." });
    // The owner hears first, with the stage's last words; the founder does not.
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("APP-1's build stage stopped twice");
    expect(t.sent.at(-1)!.text).toContain("Still paused.");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("running");
    // It stops again without the owner getting it moving: now the founder hears.
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Paused again." });
    expect((await t.state()).inbox[0]).toMatchObject({ kind: "stalled", context: "Paused again." });
  });

  it("with a grace, tells the owner after one quiet grace and the founder after another, unless the stage wakes", async () => {
    // Wide margins: with a 60 ms grace and 100 ms waits the second grace fired
    // before the first check on a loaded machine, on main as well.
    process.env.SOLO_FACTOR_STALL_GRACE_MS = "250";
    try {
      await t.enqueue("APP-1", "Checkout", "planned");
      await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
      await t.emit("thread.idle", "th_2", { lastAssistantText: "Paused." });
      await t.emit("thread.idle", "th_2", { lastAssistantText: "Paused." });
      expect(t.sent.at(-1)!.threadId).toBe("th_2");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(t.sent.at(-1)!.threadId).toBe("th_1");
      expect((await t.state()).inbox).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect((await t.state()).inbox[0]).toMatchObject({ kind: "stalled" });
    } finally {
      process.env.SOLO_FACTOR_STALL_GRACE_MS = "0";
    }
  });

  it("wakes a waiting stage when the ticket its wait names closes, however long it said it would wait", async () => {
    const checkWaits = async () => (await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT })).stdout;
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-12", "Plan", "planned");
    await t.enqueue("APP-3", "Goals", "planned");
    const stageThread = Object.values((await t.item("APP-1")).threads).at(-1)!;
    const said = await t.tool("factory_wait", stageThread, { reason: "SHIP HOLD for APP-1: APP-12 to merge; the log is UTF-8", expected_minutes: 150 });
    expect(said).toContain("or APP-12 closing, wakes you");
    await t.emit("thread.idle", stageThread, { lastAssistantText: "Waiting." });

    // Another ticket closing is not what it waits for.
    await t.harness.behavior.runCli(["cancel", "APP-3"], { projectId: PROJECT });
    expect(await checkWaits()).toContain("No stage has waited");

    await t.harness.behavior.runCli(["cancel", "APP-12"], { projectId: PROJECT });
    const before = t.sent.length;
    expect(await checkWaits()).toContain("APP-1: woken because APP-12 closed");
    expect(t.sent.slice(before).find((m) => m.threadId === stageThread)?.text).toContain("carry on with the stage now");
    expect((await t.item("APP-1")).waitingNote).toBeNull();

    // Told it is already closed, and a wait that mentions it again is not cut short.
    expect(await t.tool("factory_wait", stageThread, { reason: "CI, now that APP-12 is in", expected_minutes: 60 })).toContain("APP-12 already closed");
    await t.emit("thread.idle", stageThread, { lastAssistantText: "Waiting on CI." });
    expect(await checkWaits()).toContain("No stage has waited");
  });

  it("leaves a stage alone for a wait of days, then checks on it (APP-1227)", async () => {
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const checkWaits = async () => (await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT })).stdout;
    try {
      await t.enqueue("APP-1", "Checkout", "planned");
      const stageThread = Object.values((await t.item("APP-1")).threads).at(-1)!;
      expect(await t.tool("factory_wait", stageThread, { reason: "the export opens on 21 December", expected_minutes: 3000 })).toContain("(about 3000 min)");
      await t.emit("thread.idle", stageThread, { lastAssistantText: "Waiting." });
      now = start + 3005 * 60_000;
      expect(await checkWaits()).toContain("No stage has waited");
      now = start + 3011 * 60_000;
      expect(await checkWaits()).toContain("APP-1: nudged after waiting");
    } finally {
      clock.mockRestore();
    }
  });

  it("nudges a stage whose declared wait has run long past its stated length, and tells the Architect", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." }).catch(() => undefined);
    const item = await t.item("APP-1");
    const stageThread = Object.values(item.threads).at(-1)!;
    // As APP-1069's reviewer did on 27 Nov: it waits on a background QA job.
    await t.tool("factory_wait", stageThread, { reason: "a 45-minute background QA job (bndxplfem)" });
    await t.emit("thread.idle", stageThread, { lastAssistantText: "Waiting on QA." });
    expect((await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT })).stdout).toContain("No stage has waited");
    process.env.SOLO_FACTOR_STALE_WAIT_MS = "0";
    try {
      const before = t.sent.length;
      const cli = await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT });
      expect(cli.stdout).toContain("APP-1: nudged after waiting");
      const sent = t.sent.slice(before);
      expect(sent.find((m) => m.threadId === stageThread)?.text).toContain("Check on it now");
      expect(sent.find((m) => m.threadId === architect.threadId)?.text).toContain("nudged it to check and carry on");
      expect((await t.item("APP-1")).waitingNote).toBeNull();
      // Once nudged, it is not nudged again for the same wait.
      expect((await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT })).stdout).toContain("No stage has waited");
    } finally {
      delete process.env.SOLO_FACTOR_STALE_WAIT_MS;
    }
  });

  it("reads the expected length of a wait from what the stage said", async () => {
    const { staleWaitMs } = await import("../src/factory/engine.js");
    // Stated length plus ten minutes, else half an hour.
    expect(staleWaitMs("a 45-minute background QA job")).toBe(55 * 60_000);
    expect(staleWaitMs("CI, about 2 hours")).toBe(130 * 60_000);
    expect(staleWaitMs("code review of the F/G delta")).toBe(30 * 60_000);
    expect(staleWaitMs("a 5 min check")).toBe(15 * 60_000);
    // A number inside an identifier is not a duration.
    expect(staleWaitMs("export opens 21 December when automation auto_uyogmtddx2m wakes this thread (about 600 min)")).toBe(610 * 60_000);
    expect(staleWaitMs("waiting for run qa-7m3 to settle")).toBe(30 * 60_000);
  });

  it("does not treat a stage that declared a wait as stalled, until it wakes", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    // As APP-991's ship stage should have: it waits on a re-review its owner started.
    expect(await t.tool("factory_wait", "th_2", { reason: "code review of the F/G delta" })).toContain("Waiting on: code review of the F/G delta");
    expect((await t.item("APP-1")).waitingNote).toBe("code review of the F/G delta");
    const before = t.sent.length;
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Waiting on review." });
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Still waiting on review." });
    expect(t.sent.length).toBe(before);
    expect((await t.state()).inbox).toEqual([]);
    // A message wakes it; the wait ends, and ending its turn again needs a report or a new wait.
    await t.emit("thread.active", "th_2");
    expect((await t.item("APP-1")).waitingNote).toBeNull();
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Hm." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("You stopped without reporting");
  });

  it("waits out a grace before calling a twice-stopped thread stalled, and a thread that wakes is never raised", async () => {
    process.env.SOLO_FACTOR_STALL_GRACE_MS = "60";
    try {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      await t.emit("thread.idle", "th_1", { lastAssistantText: "Running local CI." });
      // As APP-1009's owner did: it ends its turn while a background job runs.
      await t.emit("thread.idle", "th_1", { lastAssistantText: "CI still running; back when it passes." });
      expect((await t.state()).inbox).toHaveLength(0);
      // The job finishes and wakes it within the grace: nothing reaches the founder.
      await t.emit("thread.active", "th_1");
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect((await t.state()).inbox).toHaveLength(0);
      expect((await t.item("APP-1")).status).toBe("running");
      // Quiet for the whole grace: now they hear of it.
      await t.emit("thread.idle", "th_1", { lastAssistantText: "Stopped." });
      expect((await t.state()).inbox).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect((await t.state()).inbox[0]).toMatchObject({ kind: "stalled", context: "Stopped." });
      expect((await t.item("APP-1")).status).toBe("stalled");
    } finally {
      process.env.SOLO_FACTOR_STALL_GRACE_MS = "0";
    }
  });

  it("clears a stall notice when a stalled agent then asks for a decision", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Hm." });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Hm." });
    expect((await t.item("APP-1")).status).toBe("stalled");

    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Which unit?" });
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");
  });

  it("routes a failed turn to the Architect and clears the failure when the same thread resumes", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.emit("thread.failed", "th_1", { error: "provider stopped" });
    expect(t.sent.at(-1)).toMatchObject({
      threadId: architect.threadId, text: expect.stringContaining("provider stopped"),
    });
    expect(t.sent.at(-1)?.text).toContain("bb thread retry th_1");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("failed");

    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).status).toBe("running");
  });

  it("reports a stage that could not start and starts it on an Architect restart", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    t.breakSpawn(true);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    expect(t.sent.at(-1)).toMatchObject({
      threadId: architect.threadId, text: expect.stringContaining("provider unavailable"),
    });
    expect((await t.state()).inbox).toEqual([]);

    t.breakSpawn(false);
    await t.harness.behavior.runCli(["restart", "APP-1"], { projectId: PROJECT });
    expect(t.spawned.at(-1)!.title).toBe("Execution");
    expect((await t.item("APP-1")).status).toBe("running");
  });

  it("alerts the Architect when a stage thread is archived out from under its ticket", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.emit("thread.archived", "th_1");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Architect", prompt: expect.stringContaining("bb solo-factor restart APP-1") });
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("failed");
  });
});

describe("standing agents and messaging", () => {
  it("starts an agent once, unpinned, in the main checkout, on its role's model", async () => {
    const first = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    const second = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });

    expect(second.threadId).toBe(first.threadId);
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0]).toMatchObject({
      pinned: false,
      environment: { type: "host", hostId: "host_local", workspace: { type: "unmanaged", path: null } },
    });
    expect(t.spawned[0]!.prompt).toContain("factory-architect");
    expect(t.spawned[0]!.prompt).toContain("docs/agents/architect/MEMORY.md");
  });

  it("rotates an agent: the old thread writes its memory, then a fresh thread takes over", async () => {
    const first = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.rpc("rotateAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.sent.at(-1)!.text).toContain("docs/agents/architect/MEMORY.md");
    expect(t.spawned).toHaveLength(1);

    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Memory updated." });
    expect(t.spawned).toHaveLength(2);
    const agent = (await t.state()).agents.find((state) => state.agentId === "architect")!;
    expect(agent).toMatchObject({ threadId: "th_2", rotating: false });
  });

  it("rotates a standing agent that has outgrown its context when it goes idle, but not mid-conversation or with work pending", async () => {
    const first = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    const handoffs = () => t.sent.filter((entry) => entry.threadId === first.threadId && entry.text.includes("You are about to be replaced")).length;
    // Off unless a limit is set.
    t.contextTokens.set(first.threadId, 900_000);
    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Done." });
    expect(handoffs()).toBe(0);
    await t.harness.behavior.runCli(["config", "--rotate-agents-at", "200k"], { projectId: PROJECT });
    // Under the limit: nothing happens.
    t.contextTokens.set(first.threadId, 150_000);
    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Done." });
    expect(handoffs()).toBe(0);
    // Over it, but a background command will wake it: not yet.
    t.contextTokens.set(first.threadId, 260_000);
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...makeThreadResponse({ id: first.threadId, projectId: PROJECT }), activeBackgroundCommandCount: 1 }, lastAssistantText: "Waiting on CI." } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handoffs()).toBe(0);
    // Over it, and the founder wrote to it a minute ago: not while they are talking to it.
    await t.harness.behavior.runCli(["config", "--rotate-agents-at", "250k"], { projectId: PROJECT });
    expect(((await t.state()) as FactoryState).config.rotateAgentsAtTokens).toBe(250_000);
    await t.founderTypes(first.threadId, true);
    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Answered them." });
    expect(handoffs()).toBe(0);
    // An hour later, idle and over the limit: it writes its handoff, then a fresh thread starts.
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61 * 60_000);
    try {
      await t.emit("thread.idle", first.threadId, { lastAssistantText: "Done." });
      expect(handoffs()).toBe(1);
      expect(t.spawned).toHaveLength(1);
      await t.emit("thread.idle", first.threadId, { lastAssistantText: "Memory updated." });
      expect(t.spawned).toHaveLength(2);
      expect((await t.state()).agents.find((state) => state.agentId === "architect")).toMatchObject({ threadId: "th_2", rotating: false });
    } finally {
      clock.mockRestore();
    }
    // 0 turns it off.
    await t.harness.behavior.runCli(["config", "--rotate-agents-at", "0"], { projectId: PROJECT });
    t.contextTokens.set("th_2", 900_000);
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Done." });
    expect(t.sent.filter((entry) => entry.threadId === "th_2" && entry.text.includes("You are about to be replaced"))).toHaveLength(0);
  });

  it("lets a chat on the new provider take over the role without asking the old agent to hand off", async () => {
    await t.harness.behavior.runCli(["role", "mechanic", "--provider", "claude-code", "--model", "opus"], { projectId: PROJECT });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "mechanic" });
    await t.harness.behavior.runCli(["role", "mechanic", "--provider", "codex", "--model", "sol"], { projectId: PROJECT });
    t.threadOverrides.set("th_1", { status: "error", environmentId: "env_main" });
    t.threadOverrides.set("handoff", { status: "active", providerId: "codex", environmentId: "env_other" });
    const adopt = () => t.harness.behavior.runCli(["agent", "adopt", "mechanic", "--json"], { projectId: PROJECT, threadId: "handoff" });
    expect((await adopt()).exitCode).toBe(1);
    t.threadOverrides.set("handoff", { status: "active", providerId: "codex", environmentId: "env_main" });
    const adopted = await adopt();
    expect(adopted.exitCode).toBe(0);
    expect(JSON.parse(adopted.stdout!)).toMatchObject({ previousThreadId: "th_1", memoryPath: expect.any(String), state: { threadId: "handoff" } });
    expect(t.agentMetadata.get("handoff")).toEqual({ kind: "agent", projectId: PROJECT, agentId: "mechanic" });
    expect(t.sent).toHaveLength(0);
    await t.harness.behavior.runCli(["prompt", "mechanic", "Scheduled maintenance"], { projectId: PROJECT });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "handoff", text: "Scheduled maintenance" });
  });

  it("lets a rotated-out chat return to its own role, and to no other", async () => {
    await t.harness.behavior.runCli(["role", "mechanic", "--provider", "claude-code", "--model", "opus"], { projectId: PROJECT });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "mechanic" });
    await t.harness.behavior.runCli(["role", "mechanic", "--provider", "codex", "--model", "sol"], { projectId: PROJECT });
    await t.rpc("rotateAgent", { projectId: PROJECT, agentId: "mechanic" });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Memory updated." });
    expect((await t.state()).agents.find((agent) => agent.agentId === "mechanic")).toMatchObject({ threadId: "th_2" });
    await t.harness.behavior.runCli(["role", "mechanic", "--provider", "claude-code", "--model", "opus"], { projectId: PROJECT });
    t.threadOverrides.set("th_2", { status: "idle", providerId: "codex", environmentId: "env_main" });
    t.threadOverrides.set("th_1", { status: "active", providerId: "claude-code", environmentId: "env_main" });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    const other = await t.harness.behavior.runCli(["agent", "adopt", "architect"], { projectId: PROJECT, threadId: "th_1" });
    expect(other.exitCode).toBe(1);
    expect(other.stderr).toContain("already registered");
    const back = await t.harness.behavior.runCli(["agent", "adopt", "mechanic", "--json"], { projectId: PROJECT, threadId: "th_1" });
    expect(back.exitCode).toBe(0);
    expect(JSON.parse(back.stdout!)).toMatchObject({ previousThreadId: "th_2", state: { threadId: "th_1" } });
    await t.harness.behavior.runCli(["prompt", "mechanic", "Scheduled maintenance"], { projectId: PROJECT });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: "Scheduled maintenance" });
  });

  it("asks a standing agent to trim a memory file past 150 lines, on start and at handoff", async () => {
    const memory = join(mkdtempSync(join(tmpdir(), "memory-")), "Architect memory.md");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, agents: { ...config.agents, architect: { ...config.agents.architect!, memoryPath: memory } } } });
    writeFileSync(memory, "line\n".repeat(150));
    const first = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.spawned[0]!.prompt).not.toContain("past the 150-line limit");
    writeFileSync(memory, "line\n".repeat(342));
    await t.rpc("rotateAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.sent.at(-1)!.text).toContain("is 342 lines, past the 150-line limit. Trim it below 150 now");
    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Memory updated." });
    expect(t.spawned[1]!.prompt).toContain("is 342 lines, past the 150-line limit");
  });

  it("asks a standing agent to trim a memory file of few but very long lines (Mechanic)", async () => {
    const memory = join(mkdtempSync(join(tmpdir(), "memory-")), "Watch memory.md");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, agents: { ...config.agents, architect: { ...config.agents.architect!, memoryPath: memory } } } });
    writeFileSync(memory, "x".repeat(20_000));
    const first = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.spawned[0]!.prompt).not.toContain("KB limit");
    writeFileSync(memory, `${"x".repeat(409)}\n`.repeat(100));
    await t.rpc("rotateAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.sent.at(-1)!.text).toContain("is 41 KB, past the 20 KB limit. Trim it below 20 KB now");
    await t.emit("thread.idle", first.threadId, { lastAssistantText: "Memory updated." });
    expect(t.spawned[1]!.prompt).toContain("is 41 KB, past the 20 KB limit");
  });

  it("lets a scheduled prompt start a standing agent and reuse its thread afterwards", async () => {
    const first = await t.harness.behavior.runCli(["prompt", "observer", "Daily", "check."], { projectId: PROJECT });
    expect(first.exitCode).toBe(0);
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0]!.prompt).toContain("factory-observer");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: "Daily check." });

    await t.harness.behavior.runCli(["prompt", "observer", "Again."], { projectId: PROJECT });
    expect(t.spawned).toHaveLength(1);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: "Again." });
  });

  it("adds the Cleaner to a saved configuration that predates it, beside the other agents' memory files", async () => {
    const { config } = await t.state();
    const { cleaner: _agent, integrator: _integrator, ...agents } = config.agents;
    const { cleaner: _role, integrator: _integratorRole, ...roles } = config.roles;
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: { ...config, roles, agents: { ...agents, architect: { ...agents.architect!, memoryPath: "/vault/Factory agents/Orchestrator memory.md" } } },
    });
    const upgraded = (await t.state()).config;
    expect(upgraded.agents.cleaner).toMatchObject({ label: "Compute Wizard", role: "cleaner", skill: "factory-cleaner", memoryPath: "/vault/Factory agents/Cleaner memory.md" });
    expect(upgraded.roles.cleaner).toMatchObject({ label: "Compute Wizard" });

    expect(upgraded.agents.integrator).toMatchObject({ label: "Integrator", role: "integrator", skill: "factory-integrator", memoryPath: "/vault/Factory agents/Integrator memory.md" });
    const started = await t.harness.behavior.runCli(["prompt", "cleaner", "Computer", "cleanup."], { projectId: PROJECT });
    expect(started.exitCode).toBe(0);
    expect(t.spawned.at(-1)!.prompt).toContain("factory-cleaner");
    expect(t.spawned.at(-1)!.prompt).toContain("Cleaner memory.md");
    // Standing agents share the main checkout: they make changes in their own worktree.
    expect(t.spawned.at(-1)!.prompt).toContain("Never switch its branch");
    expect(t.spawned.at(-1)!.prompt).toContain("never with your own interactive question");
  });

  it("lets an outside service wake a standing agent through the inbound hook", async () => {
    const response = await t.harness.behavior.fetchHttp("POST", "/prompt", {
      body: JSON.stringify({ projectId: PROJECT, agent: "observer", text: "New feedback row 123" }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("New feedback row 123");
    expect(t.sent.at(-1)!.text).toContain("not from the founder");

    const unknown = await t.harness.behavior.fetchHttp("POST", "/prompt", {
      body: JSON.stringify({ projectId: PROJECT, agent: "nobody", text: "x" }),
      headers: { "content-type": "application/json" },
    });
    expect(unknown.status).toBe(400);

    const malformed = await t.harness.behavior.fetchHttp("POST", "/prompt", {
      body: JSON.stringify({ agent: "observer" }),
      headers: { "content-type": "application/json" },
    });
    expect(malformed.status).toBe(400);
  });

  it("starts the Architect when the Observer hands it findings before it was ever started", async () => {
    await t.harness.behavior.runCli(["prompt", "observer", "Daily check."], { projectId: PROJECT });
    const result = await t.tool("factory_message", "th_1", { to: "architect", message: "Two new error classes." });
    expect(result).toContain("Delivered to Architect");
    expect(t.spawned.map((thread) => thread.title)).toEqual(["Observer", "Architect"]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2", senderThreadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("Message from Observer");
  });

  it("offers a deployer as a standing agent with its own model and charter", async () => {
    const { config } = await t.state();
    expect(config.agents.deployer).toMatchObject({ label: "Deployer", role: "deployer", skill: "factory-deployer" });
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, roles: { ...config.roles, deployer: { ...config.roles.deployer, providerId: "codex", model: "gpt-luna" } } } });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "deployer" });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Deployer", providerId: "codex", model: "gpt-luna", pinned: false });
    expect(t.spawned.at(-1)!.prompt).toContain("factory-deployer");
  });

  it("delivers messages between a worker and the architect", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_message", "th_2", { to: "architect", message: "Plan and code disagree on units." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: architect.threadId, senderThreadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("Message from Execution for APP-1");

    await t.tool("factory_message", architect.threadId, { to: "APP-1", message: "Use miles." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2" });
  });

  it("lets a side thread talk with a standing agent, and the agent answer it", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    await t.tool("factory_message", "thr_side1", { to: "architect", message: "The founder wants your view on this proposal." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: architect });
    expect(t.sent.at(-1)!.text).toContain('reply with factory_message to "thr_side1"');
    await t.tool("factory_message", architect, { to: "thr_side1", message: "Agreed on the first two; not the third." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "thr_side1", senderThreadId: architect });
    expect(t.sent.at(-1)!.text).toContain("Message from Architect");
  });

  it("gives factory tools only to factory threads", async () => {
    const configure = (pluginMetadata: Record<string, unknown>) =>
      t.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata } as never));

    const names = (tools: readonly { name: string }[] | undefined) => (tools ?? []).map((tool) => tool.name);

    const outsider = await configure({});
    expect(names(outsider?.tools)).toEqual([]);

    const worker = await configure({ binding: { kind: "stage", itemId: "itm_1", stage: "build" } });
    expect(names(worker?.tools)).toEqual(["factory_stage_done", "factory_ask_founder", "factory_ask_owner", "factory_check_images", "factory_assess", "factory_background", "factory_wait", "factory_ticket_note", "factory_follow_up", "factory_reply_to_discussion", "factory_message"]);
    expect(JSON.stringify(worker?.skills)).toContain("factory-issue-owner");

    const architect = await configure({ binding: { kind: "agent", agentId: "architect", projectId: PROJECT } });
    expect(names(architect?.tools)).toContain("factory_enqueue");
    expect(JSON.stringify(architect?.skills)).toContain("factory-architect");
  });
});

describe("the last review writes what changed", () => {
  it("refuses the last review's report without a change note, records nothing, and keeps the note once given", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", summary: "Built." });
    const refused = await t.tool("factory_stage_done", "th_2", { outcome: "complete", summary: "Reviewed." });
    expect(refused).toContain("pass change_note");
    expect(t.spawned).toHaveLength(2);
    expect((await t.item("APP-1")).changeNote).toBeNull();

    await t.tool("factory_stage_done", "th_2", { outcome: "complete", summary: "Reviewed.", change_note: { before: " Old copy. ", after: "New copy.", why: "Clearer." } });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    expect((await t.item("APP-1")).changeNote).toMatchObject({ before: "Old copy.", after: "New copy.", why: "Clearer.", by: "Code review" });
    // Shipping does not need another note.
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", summary: "Merged." });
    expect((await t.item("APP-1")).status).toBe("done");
  });

  it("lets earlier stages report without one, and takes the note from a founder check when one is given", async () => {
    await t.enqueue("APP-1", "Checkout");
    // Plan, then plan review: a later review follows, so no note is needed.
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", summary: "Planned." });
    expect(await t.tool("factory_stage_done", "th_2", { outcome: "complete", summary: "Plan reviewed." })).not.toContain("change_note");
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", summary: "Built." });
    await t.tool("factory_stage_done", "th_4", {
      outcome: "complete",
      summary: "Reviewed.",
      founder_check: { before: "Sets took two taps.", why: "Too slow mid-session.", now: "One tap checks a set off.", account: "1006@t.qa / pw", steps: ["Open a session"], no_screenshots: "Behaviour only." },
    });
    expect((await t.item("APP-1")).changeNote).toMatchObject({ before: "Sets took two taps.", after: "One tap checks a set off.", why: "Too slow mid-session." });
    // The test account is kept on its own, so a Run script can sign the dev build into it.
    expect((await t.item("APP-1")).founderCheck).toMatchObject({ account: "1006@t.qa / pw" });
  });
});

describe("the founder tries a visible change before it ships", () => {
  const SHOT = join(mkdtempSync(join(tmpdir(), "factory-shots-")), "before-after.png");
  writeFileSync(SHOT, Buffer.from("89504e470d0a1a0a", "hex"));
  const CHECK = {
    before: "Checking off a set took two taps.",
    why: "Users mid-checkout want one tap.",
    now: "One tap checks a set off.",
    account: "1006@t.qa / pw",
    steps: ["Open today's strength session.", "Tap the first set: it shows a check."],
    before_after: SHOT,
  };

  it("carries the before/after screenshots to the inbox, and refuses a check with neither screenshots nor a reason", async () => {
    await t.enqueue("APP-1", "Checkout");
    for (const thread of ["th_1", "th_2", "th_3"]) await t.tool("factory_stage_done", thread, { outcome: "complete", summary: "Done." });
    const { before_after: _shot, ...bare } = CHECK;
    await expect(t.tool("factory_stage_done", "th_4", { outcome: "complete", summary: "Reviewed.", change_note: NOTE, founder_check: bare })).rejects.toThrow(/side-by-side before\/after image/);
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", summary: "Reviewed.", change_note: NOTE, founder_check: CHECK });
    expect((await t.item("APP-1")).founderCheck?.screenshots).toEqual([expect.objectContaining({ type: "localImage", path: "/attachments/before-after.png", mimeType: "image/png" })]);
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    expect(await t.rpc("checkScreenshots", { entryId: entry.id })).toHaveLength(1);
    const missing = await t.tool("factory_stage_done", "th_4", { outcome: "complete", summary: "Again.", change_note: NOTE, founder_check: { ...CHECK, before_after: "/nowhere/after.png" } });
    expect(String(missing)).toMatch(/could not be read/);
    // A check already waiting gets its image from any of the ticket's threads.
    expect(await t.tool("factory_check_images", "th_1", { before_after: SHOT, screenshots: [SHOT] })).toMatch(/Added 2 image/);
    expect((await t.item("APP-1")).founderCheck?.screenshots).toHaveLength(2);
    // Another thread (the Mechanic, a fresh session) names the ticket from the CLI.
    const cli = await t.harness.behavior.runCli(["check-images", "--before-after", SHOT, "--key", "APP-1"], { projectId: PROJECT, threadId: "th_9" });
    expect(cli.stdout).toMatch(/Added 1 image/);
    expect((await t.item("APP-1")).founderCheck?.screenshots).toHaveLength(1);
  });
  const RENDERED = [
    "**Before:** Checking off a set took two taps.",
    "**Why:** Users mid-checkout want one tap.",
    "**Now:** One tap checks a set off.",
    "**Needs your review: try it on your phone**",
    "Test account: 1006@t.qa / pw",
    "**Steps to test**\n- Open today's strength session.\n- Tap the first set: it shows a check.",
  ].join("\n\n");
  const toGate = async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete.", founder_check: CHECK });
  };

  it("asks for screenshots alone by default, with no account or steps", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    const image = join(mkdtempSync(join(tmpdir(), "ba-")), "before-after.png");
    writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"));
    // Founder: most checks are before/after screenshots; a phone test is for big changes.
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete.", founder_check: { before: "Old card.", why: "Clearer.", now: "New card.", before_after: image } });
    const { inbox } = await t.state();
    expect(inbox[0]!.context).toContain("**Needs your review: look at the screenshots**");
    expect(inbox[0]!.context).not.toContain("Test account");
    await expect(t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Again.", founder_check: { before: "a", why: "b", now: "c", kind: "phone", before_after: image } })).rejects.toThrow(/needs the test account and the steps/);
  });

  it("holds before ship with the check in the inbox, and ships when they approves", async () => {
    await toGate();
    expect(t.spawned).toHaveLength(2);
    const { inbox } = await t.state();
    expect(inbox[0]).toMatchObject({ kind: "check", from: "Founder QA · APP-1", context: RENDERED });
    expect((await t.item("APP-1")).status).toBe("needs-founder");

    await t.rpc("approve", { entryId: inbox[0]!.id });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("refuses an approval when dev ran another branch's server code while they tested, and approves when the check cannot run", async () => {
    await toGate();
    const argsFile = join(mkdtempSync(join(tmpdir(), "verify-")), "args");
    const setVerify = (body: string) => t.harness.behavior.runCli(["config", "--check-verify-command", `f() { echo "$@" > ${argsFile}; ${body}; }; f`], { projectId: PROJECT });
    await setVerify(`echo "Dev ran APP-2's server while you tested. Tap Run, retest, then approve."; exit 3`);
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await expect(t.rpc("approve", { entryId: entry.id })).rejects.toThrow(/Dev ran APP-2's server while you tested/);
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    expect((await t.state()).inbox.some((candidate) => candidate.id === entry.id)).toBe(true);
    // The command hears the build's worktree (code review reuses the builder's), when the check was posted, and the key.
    expect(readFileSync(argsFile, "utf8").trim()).toBe(`--checkout /worktrees/env_th_1 --since ${new Date(entry.createdAt).toISOString()} --key APP-1`);
    // A broken check never blocks them: it approves.
    await setVerify("exit 1");
    await t.rpc("approve", { entryId: entry.id });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("warns whoever gets their notes on a check when their test ran another ticket's server code", async () => {
    await toGate();
    await t.harness.behavior.runCli(["config", "--check-verify-command", `f() { echo "APP-1065 deployed its own server to dev at 6:20 pm, after you pressed Run."; exit 3; }; f`], { projectId: PROJECT });
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("answer", { entryId: entry.id, answer: "Sunday was skipped." });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const warning = t.sent.find((m) => m.text.startsWith("Before acting on the founder's notes"));
    expect(warning?.text).toContain("APP-1065 deployed its own server");
  });

  it("runs the check-done command when they send a check back with notes", async () => {
    // Their test is over either way, so the project can give back the dev
    // functions their Run held.
    const argsFile = join(mkdtempSync(join(tmpdir(), "done-")), "args");
    await t.harness.behavior.runCli(["config", "--check-done-command", `f() { echo "$@" >> ${argsFile}; }; f`], { projectId: PROJECT });
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("answer", { entryId: entry.id, answer: "The tap target is too small." });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(argsFile, "utf8").trim()).toBe("--checkout /worktrees/env_th_1 --key APP-1 --outcome returned");
  });

  it("runs the check-done command when the ticket leaves the check without their tap", async () => {
    // one ticket: dev stays held for their test until this runs.
    await toGate();
    const argsFile = join(mkdtempSync(join(tmpdir(), "done-")), "args");
    await t.harness.behavior.runCli(["config", "--check-done-command", `f() { echo "$@" >> ${argsFile}; }; f`], { projectId: PROJECT });
    const lines = () => (existsSync(argsFile) ? readFileSync(argsFile, "utf8").trim().split("\n") : []);
    // They told the owner in chat, and the owner sent the ticket back for review.
    const sent = await t.harness.behavior.runCli(["rereview", "APP-1"], { projectId: PROJECT });
    expect(sent.stderr).toBe("");
    await vi.waitFor(() => expect(lines()).toHaveLength(1), { timeout: 5_000 });
    expect(lines()[0]).toMatch(/--key APP-1 --outcome returned/);
  });

  it("runs the check-done command when they approve a check", async () => {
    const argsFile = join(mkdtempSync(join(tmpdir(), "done-")), "args");
    await t.harness.behavior.runCli(["config", "--check-done-command", `f() { echo "$@" >> ${argsFile}; }; f`], { projectId: PROJECT });
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(argsFile, "utf8").trim()).toBe("--checkout /worktrees/env_th_1 --key APP-1 --outcome approved");
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("asks before approving a build they never tried, and ships only on their explicit choice", async () => {
    await toGate();
    await t.harness.behavior.runCli(["config", "--check-verify-command", `f() { echo "You have not pressed Run on this build since its check arrived."; exit 4; }; f`], { projectId: PROJECT });
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    // As APP-1064 on 28 Nov: an approval with no sign of a test does not ship by itself.
    expect(await t.rpc("approve", { entryId: entry.id })).toEqual({ needsConfirm: "You have not pressed Run on this build since its check arrived." });
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    const cli = await t.harness.behavior.runCli(["approve", entry.id], { projectId: PROJECT });
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toMatch(/--untested/);
    await t.rpc("approve", { entryId: entry.id, untested: true });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("holds at the gate when the ship stage itself sends a check, and reruns ship once they approves", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete." });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    // As APP-1037's ship stage did: it prepared the PR and sent a check instead of merging.
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Ship prepared, sent for the phone check.", founder_check: CHECK });
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    expect(entry).toBeDefined();
    const sentBefore = t.sent.length;
    const spawnedBefore = t.spawned.length;
    await t.rpc("approve", { entryId: entry.id });
    // Ship runs again: its thread is told to carry on, or a new one starts.
    expect(t.sent.length > sentBefore || t.spawned.length > spawnedBefore).toBe(true);
    expect((await t.item("APP-1")).status).toBe("running");
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads.ship!, { outcome: "complete", change_note: NOTE, summary: "Merged." });
    expect((await t.item("APP-1")).status).toBe("done");
  });

  it("starts the next ticket as soon as the one ahead reaches their phone check", async () => {
    await capAt(1);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Checkout", "reviewed");
    expect((await t.item("APP-2")).status).toBe("queued");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete.", founder_check: CHECK });
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    expect((await t.item("APP-2")).status).toBe("running");
  });

  it("starts the lane's next ticket while one waits only on their phone check", async () => {
    await toGate();
    await t.enqueue("APP-2", "Checkout", "reviewed");
    // As on 28 Nov: APP-1 waits on their check; the lane no longer idles behind it.
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    expect((await t.item("APP-2")).status).toBe("running");
  });

  it("ships an approved ticket ahead of new work, waiting for a free slot when six agents run", async () => {
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, maxRunningStages: 6 } });
    await toGate();
    // Five other lanes plus APP-2 behind APP-1 fill all six running slots.
    for (const lane of ["B", "C", "D", "E", "F"]) await t.enqueue(`APP-${lane}`, lane, "reviewed");
    await t.enqueue("APP-2", "Checkout", "reviewed");
    await t.enqueue("APP-G", "G", "reviewed");
    const running = async () => ((await t.state()) as FactoryState).items.filter((i) => i.status === "running").map((i) => i.key).sort();
    expect(await running()).toHaveLength(6);
    expect((await t.item("APP-G")).status).toBe("queued");
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    // Full: the approved ship waits for a slot, ahead of APP-G.
    expect((await t.item("APP-1")).status).toBe("queued");
    expect((await t.item("APP-1")).resumePending).toBe(true);
    await t.harness.behavior.runCli(["cancel", "APP-B"], { projectId: PROJECT });
    expect((await t.item("APP-1")).status).toBe("running");
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    expect((await t.item("APP-G")).status).toBe("queued");
  });

  it("keeps their approval when the ship stage re-sends its check after merging", async () => {
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    // As APP-999's ship stage did on 25 Nov: merged, then reported with the check attached again.
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads.ship!, { outcome: "complete", change_note: NOTE, summary: "Merged in PR #2217.", founder_check: CHECK });
    expect((await t.item("APP-1")).status).toBe("done");
    expect((await t.item("APP-1")).founderCheck?.approved).toBe(true);
    expect((await t.state()).inbox.filter((candidate) => candidate.kind === "check")).toEqual([]);
  });

  it("holds again when the ship stage sends a different check after their approval", async () => {
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    // As APP-1045's ship stage did on 28 Nov: their test ran another ticket's code, so it sent a fresh check.
    const retry = { ...CHECK, now: "The reply names any day that could not change, and why." };
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads.ship!, { outcome: "complete", change_note: NOTE, summary: "Preflight done; the founder must retry before merging.", founder_check: retry });
    const item = await t.item("APP-1");
    expect(item.status).toBe("needs-founder");
    expect(item.founderCheck?.approved).toBe(false);
    expect((await t.state()).inbox.filter((candidate) => candidate.kind === "check")).toHaveLength(1);
  });

  it("withdraws an approval that no longer counts, even on an archived ticket", async () => {
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    const item = await t.item("APP-1");
    t.host.bb.storage.database().prepare(`UPDATE items SET data = json_set(data, '$.status', 'archived') WHERE id = ?`).run(item.id);
    const refused = await t.harness.behavior.runCli(["reopen-check", "APP-1"], { projectId: PROJECT });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toMatch(/--void/);
    await t.harness.behavior.runCli(["reopen-check", "APP-1", "--void"], { projectId: PROJECT });
    const back = await t.item("APP-1");
    expect(back.status).toBe("needs-founder");
    expect(back.founderCheck?.approved).toBe(false);
    expect((await t.state()).inbox.filter((candidate) => candidate.kind === "check")).toHaveLength(1);
  });

  it("lets no stage withdraw their approval, and tells the ship stage it stands", async () => {
    await toGate();
    const entry = (await t.state()).inbox.find((candidate) => candidate.kind === "check")!;
    await t.rpc("approve", { entryId: entry.id });
    const ship = (await t.item("APP-1")).threads.ship!;
    // As one ticket's ship stage did on 15 Dec, on a handoff written before they approved.
    expect(t.spawned.at(-1)!.prompt).toMatch(/already tried APP-1 and approved its check/);
    const refused = await t.harness.behavior.runCli(["reopen-check", "APP-1", "--void"], { projectId: PROJECT, threadId: ship });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toMatch(/Only the founder, the Architect or the Mechanic/);
    expect((await t.item("APP-1")).founderCheck?.approved).toBe(true);
    expect((await t.state()).inbox.filter((candidate) => candidate.kind === "check" && candidate.status === "open")).toHaveLength(0);
  });

  it("puts a ticket that left with an unapproved check back at the gate", async () => {
    await toGate();
    const item = await t.item("APP-1");
    // As the factory left APP-1037 before the gate held: archived, check unapproved.
    t.host.bb.storage.database().prepare(`UPDATE items SET data = json_set(data, '$.status', 'archived') WHERE id = ?`).run(item.id);
    for (const entry of (await t.state()).inbox) await t.rpc("dismiss", { entryId: entry.id });
    const result = await t.harness.behavior.runCli(["reopen-check", "APP-1"], { projectId: PROJECT });
    expect(result.stdout).toMatch(/back at the founder gate/);
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    expect((await t.state()).inbox.some((entry) => entry.kind === "check")).toBe(true);
    // They approved it in another question: --approved sends it straight to ship.
    for (const entry of (await t.state()).inbox) await t.rpc("dismiss", { entryId: entry.id });
    t.host.bb.storage.database().prepare(`UPDATE items SET data = json_set(data, '$.status', 'archived') WHERE id = ?`).run(item.id);
    const approved = await t.harness.behavior.runCli(["reopen-check", "APP-1", "--approved"], { projectId: PROJECT });
    expect(approved.stdout + (approved.stderr ?? "")).toMatch(/approved and back in its ship stage/);
    expect((await t.item("APP-1")).status).toBe("running");
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  // th_1 owns APP-1 (it reviewed the plan), th_2 builds, th_3 reviews the code.
  const ownedToGate = async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built.", founder_check: CHECK });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Review complete." });
    const entry = (await t.state()).inbox[0]!;
    // The check lives in the owner's thread: that is where they talk about this ticket.
    expect(entry).toMatchObject({ kind: "check", threadId: "th_1" });
    return entry;
  };

  it("routes notes on a check to the issue owner, and notes they sent themselves still hand the ticket to the owner", async () => {
    const first = await ownedToGate();
    const route = await t.rpc("answerRoute", { entryId: first.id });
    expect(route).toMatchObject({ threadId: "th_1" });
    const sentBefore = t.sent.length;
    await t.rpc("answer", { entryId: first.id, answer: "The check mark is too small.", delivered: true });
    expect(t.sent.length).toBe(sentBefore);
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");
  });

  it("a ticket reworking the founder's check notes is not paused for memory, however long the round takes", async () => {
    const first = await ownedToGate();
    await t.enqueue("APP-2", "Plan", "reviewed");
    expect((await t.item("APP-2")).status).toBe("running");
    await t.rpc("answer", { entryId: first.id, answer: "The check mark is too small." });
    // Their notes reach the builder last, so without the rule APP-1 is the newest stage and the first to pause.
    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Make the check mark 24pt." });
    expect(await t.item("APP-1")).toMatchObject({ status: "running", founderCheck: expect.objectContaining({ returned: true }) });
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    const realNow = Date.now;
    // Five hours on: well past the two-hour window that once covered them.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5 * 60 * 60_000);
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-2")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-2")).status).toBe("queued");
      expect((await t.item("APP-1")).status).toBe("running");
    } finally {
      clock.mockRestore();
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("sends their notes to the issue owner, who sends the builder the work; they are asked again after the fix", async () => {
    const first = await ownedToGate();
    await t.rpc("answer", { entryId: first.id, answer: "The check mark is too small." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("The check mark is too small.");
    expect(t.sent.at(-1)!.text).toContain('to: "APP-1:build"');
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");

    // An owner that sits on their notes is reminded.
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Hm." });
    expect(t.sent.at(-1)!.text).toContain("The founder's notes on APP-1 are still with you");

    const sent = await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Make the check mark 24pt. Plan updated." });
    expect(sent).toContain("APP-1 is back in that stage");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2" });
    expect(t.sent.at(-1)!.text).toContain("call factory_stage_done again");
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 1 });

    // A re-sent check must answer their notes first.
    const bare = await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Bigger check mark.", founder_check: { ...CHECK, now: "One tap checks a set off, with a 24pt mark." } });
    expect(bare).toContain("since_last");
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Bigger check mark.", founder_check: { ...CHECK, now: "One tap checks a set off, with a 24pt mark.", since_last: "Check mark: now 24pt.\nStill to check from before: dragging a set to reorder." } });
    // Rework is new code: it is reviewed again, in a fresh thread, before they are asked.
    expect(t.spawned).toHaveLength(4);
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    expect((await t.state()).inbox).toEqual([]);
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Rework reviewed." });
    // Still no ship until they have tried it again.
    expect((await t.state()).inbox[0]).toMatchObject({ kind: "check", threadId: "th_1" });
    expect((await t.state()).inbox[0]!.context).toContain("with a 24pt mark.");
    // It reads as a reply: their notes, then what changed, then the rest.
    const again = (await t.state()).inbox[0]!;
    expect(again.question).toBe("Your notes are addressed. Try it again.");
    expect(again.context.indexOf("**You said:** The check mark is too small.")).toBeLessThan(again.context.indexOf("**What changed since your last try:**"));
    expect(again.context.indexOf("**What changed since your last try:**")).toBeLessThan(again.context.indexOf("**Before:**"));
    expect(again.context).toContain("Still to check from before: dragging a set to reorder.");
  });

  it("keeps their approval through rework that sends the same check, and asks again only for a different one (APP-1202)", async () => {
    const first = await ownedToGate();
    await t.rpc("approve", { entryId: first.id });
    expect((await t.item("APP-1")).founderCheck?.approved).toBe(true);
    // Ship hits merge conflicts and sends it back to build; the screen is unchanged.
    const ship = (await t.item("APP-1")).threads.ship!;
    await t.tool("factory_message", ship, { to: "APP-1:build", message: "Merge conflicts in styles.ts; resolve and report." });
    const build = (await t.item("APP-1")).threads.build!;
    await t.tool("factory_stage_done", build, { outcome: "complete", change_note: NOTE, summary: "Conflicts resolved.", founder_check: CHECK });
    const review = (await t.item("APP-1")).threads["code-review"]!;
    await t.tool("factory_stage_done", review, { outcome: "complete", change_note: NOTE, summary: "Delta reviewed." });
    expect((await t.state()).inbox.filter((entry) => entry.kind === "check")).toEqual([]);
    expect((await t.item("APP-1")).founderCheck?.approved).toBe(true);
  });

  it("never shows them the old check after their notes: the builder replaces it or withdraws it", async () => {
    const first = await ownedToGate();
    await t.rpc("answer", { entryId: first.id, answer: "Drop the notification; just retry twice and alert me." });
    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "No user notification now. Plan updated." });
    // Reporting without either is refused, and nothing is recorded.
    const refused = await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Reworked." });
    expect(refused).toContain("founder_check_withdrawn");
    expect((await t.state()).inbox).toEqual([]);
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 1 });
    // Nothing they can see changes any more: the check goes, and the ticket ships.
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Reworked.", founder_check_withdrawn: "The user notification was removed; nothing on screen changes." });
    expect((await t.item("APP-1")).founderCheck).toBeNull();
    expect((await t.state()).inbox).toEqual([]);
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Rework reviewed." });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("sends a ticket back to review in a fresh thread when its work changed after review", async () => {
    const entry = await ownedToGate();
    await t.rpc("approve", { entryId: entry.id });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    const result = await t.harness.behavior.runCli(["rereview", "APP-1"], { projectId: PROJECT });
    expect(result.exitCode).toBe(0);
    expect(t.spawned.at(-1)).toMatchObject({ title: "Code review" });
    expect(t.spawned.at(-1)!.prompt).toContain("changed after its last review");
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 2 });
    // The ship thread that was running is no longer the ticket's stage.
    expect(await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Merged." })).toContain("not the current stage");
  });

  it("narrows a rereview to the brief ship gives it after a conflicted main sync (APP-1208)", async () => {
    const entry = await ownedToGate();
    await t.rpc("approve", { entryId: entry.id });
    const result = await t.harness.behavior.runCli(["rereview", "APP-1", "--brief", "Integration review only: audit the merge's conflict resolutions."], { projectId: PROJECT });
    expect(result.exitCode).toBe(0);
    expect(t.spawned.at(-1)!.prompt).toContain("Integration review only");
    expect(t.spawned.at(-1)!.prompt).not.toContain("from scratch");
    // Their approval stands: the merge review goes straight back to ship.
    await t.tool("factory_stage_done", t.spawned.at(-1)!.id, { outcome: "complete", change_note: NOTE, summary: "Merge audited." });
    const currentShip = t.spawned.at(-1)!;
    expect(currentShip.title).toBe("Ship");
    expect(t.sent.filter(({ threadId, text }) => threadId === "th_4" && text.includes("has been retired")))
      .toEqual([expect.objectContaining({ text: expect.stringContaining(`@thread:${currentShip.id}`) })]);

    await t.tool("factory_wait", currentShip.id, { reason: "the current deploy", expected_minutes: 1 });
    await t.emit("thread.idle", currentShip.id, { lastAssistantText: "Waiting." });
    const waitClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    try {
      const before = t.sent.length;
      await t.harness.behavior.runCli(["check-waits"], { projectId: PROJECT });
      const nudges = t.sent.slice(before).filter(({ text }) => text.includes("Check on it now"));
      expect(nudges.map(({ threadId }) => threadId)).toEqual([currentShip.id]);
    } finally {
      waitClock.mockRestore();
    }
  });

  it("returns a stopped ship to the builder's existing thread, keeps their approval, and reviews the rework (APP-986)", async () => {
    const entry = await ownedToGate();
    await t.rpc("approve", { entryId: entry.id });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    await t.tool("factory_stage_done", "th_4", { outcome: "blocked", summary: "Found a defect." });
    const told = await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Fix the defect." });
    expect(told).toContain("bb solo-factor return APP-1 --stage build");
    await t.tool("factory_message", "th_1", { to: "APP-1:ship", message: "Stand down." });
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 3 });
    const back = (...args: string[]) => t.harness.behavior.runCli(["return", "APP-1", ...args], { projectId: PROJECT });
    expect((await back("--stage", "code-review")).stderr).toContain("rereview");
    expect((await back("--stage", "ship")).stderr).toContain("only goes back");
    expect((await back("--stage", "build")).stderr).toContain("is working");
    await t.tool("factory_wait", "th_4", { reason: "builder rework", expected_minutes: 120 });
    await t.emit("thread.idle", "th_4", { lastAssistantText: "Standing down." });
    t.threadOverrides.set("th_2", { status: "idle", archivedAt: Date.now() });
    expect((await back("--stage", "build")).stderr).toContain("restart");
    t.threadOverrides.set("th_2", { status: "active" });
    const [spawned, sent] = [t.spawned.length, t.sent.length];
    expect((await back("--stage", "build")).exitCode).toBe(0);
    // Nothing is started or interrupted, and their approval stands.
    expect([t.spawned.length, t.sent.length]).toEqual([spawned, sent]);
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 1, working: true, waitingNote: null, reworked: true });
    expect((await t.item("APP-1")).founderCheck).toMatchObject({ approved: true });
    expect(await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Merged." })).toContain("not the current stage");
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Fixed." });
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    await t.tool("factory_stage_done", t.spawned.at(-1)!.id, { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("takes notes they type in the owner's thread the same way, and lets the owner hand the check back unchanged", async () => {
    await ownedToGate();
    await t.founderTypes("th_1");
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("with-owner");

    expect(await t.tool("factory_stage_done", "th_1", { outcome: "blocked", summary: "x" })).toContain('Only outcome \\"complete\\" applies here');
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "The mark is already 24pt; your phone has Larger Text on." });
    const again = (await t.state()).inbox[0]!;
    expect(again).toMatchObject({ kind: "check", threadId: "th_1" });
    expect(again.context).toContain("**From the issue owner:** The mark is already 24pt; your phone has Larger Text on.");
    expect(again.context).toContain("**Now:** One tap checks a set off.");
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    await t.rpc("approve", { entryId: again.id });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("reopens a shipped ticket when its owner sends the builder follow-up work", async () => {
    const entry = await ownedToGate();
    await t.rpc("approve", { entryId: entry.id });
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Merged." });
    expect((await t.item("APP-1")).status).toBe("done");

    // They give feedback after it shipped; the owner plans the fix and sends it on.
    await t.tool("factory_message", "th_1", { to: "APP-1:build", message: "Follow-up: the mark overlaps long exercise names." });
    expect(await t.item("APP-1")).toMatchObject({ status: "running", stageIndex: 1 });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Fixed the overlap.", founder_check: CHECK });
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    await t.tool("factory_stage_done", t.spawned.at(-1)!.id, { outcome: "complete", change_note: NOTE, summary: "Follow-up reviewed." });
    // It comes back to them to try before it ships again.
    expect((await t.state()).inbox[0]).toMatchObject({ kind: "check", threadId: "th_1" });
  });

  it("lets the owner continue a shipped ticket under a new ticket, in the same workspace and the same owner thread", async () => {
    const entry = await ownedToGate();
    await t.rpc("approve", { entryId: entry.id });
    expect(await t.tool("factory_follow_up", "th_1", { key: "APP-20", title: "Round two", handoff: "Fix the overlap." })).toContain("has not shipped");
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", change_note: NOTE, summary: "Merged." });
    expect(await t.tool("factory_follow_up", "th_2", { key: "APP-20", title: "Round two", handoff: "x" })).toContain("Only a ticket's issue owner");

    const reply = await t.tool("factory_follow_up", "th_1", { key: "APP-20", title: "Round two", handoff: "Fix the overlap with long names." });
    expect(reply).toContain("APP-20 has taken over this workspace");
    // A builder starts on the handoff in the shipped ticket's workspace: no new worktree.
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_5", title: "Execution", environment: { type: "reuse", environmentId: "env_th_1" } });
    expect(t.spawned.at(-1)!.prompt).toContain("Fix the overlap with long names.");
    expect(t.renamed.at(-1)).toEqual({ environmentId: "env_th_1", name: "APP-20" });
    // The shipped ticket leaves the board; nothing is done and in progress at once.
    const board = (await t.state()).items.filter((item) => item.status !== "archived");
    expect(board.map((item) => [item.key, item.status, item.pipeline])).toEqual([["APP-20", "running", "reviewed"]]);
    // The same thread owns the new ticket: the builder's questions come to it.
    await t.tool("factory_ask_owner", "th_5", { question: "Which names?" });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", senderThreadId: "th_5" });
    expect((await t.item("APP-20")).status).toBe("with-owner");
  });

  it("sends their notes straight to the builder of a small bug running alone, which owns itself", async () => {
    await t.enqueue("APP-7", "Checkout", "small-bug");
    await t.tool("factory_ask_founder", "th_1", { kind: "todo", question: "Record the menu" });
    const entry = (await t.state()).inbox[0]!;
    // Its builder is its owner, so it reaches the inbox itself.
    expect(entry).toMatchObject({ kind: "todo", threadId: "th_1", from: "Fix · APP-7" });
    await t.rpc("answer", { entryId: entry.id, answer: "Done." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.spawned).toHaveLength(1);
  });

  it("starts an owner for their notes on a ticket whose plan was reviewed elsewhere", async () => {
    await toGate();
    const first = (await t.state()).inbox[0]!;
    await t.rpc("answer", { entryId: first.id, answer: "The check mark is too small." });
    // A ticket reviewed elsewhere gets its owner now, and the notes go there.
    expect(t.spawned.at(-1)!.title).toBe("Issue owner");
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_3" });
    expect(t.sent.at(-1)!.text).toContain("The check mark is too small.");
  });

  it("ships straight through when no stage recorded a check", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Review complete." });
    expect(t.spawned.at(-1)!.title).toBe("Ship");
  });

  it("keeps a merged ticket under Done until the founder archives its workspace, and never archives for them", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Merged." });
    expect(t.archived).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("done");

    await t.emit("thread.archived", "th_1");
    await t.emit("thread.archived", "th_2");
    expect((await t.item("APP-1")).status).toBe("done");
    await t.emit("thread.archived", "th_3");
    expect((await t.item("APP-1")).status).toBe("archived");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("never shows a merged ticket as working, even before its ship thread goes idle", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    await t.emit("thread.active", "th_3");
    expect((await t.item("APP-1")).working).toBe(true);
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Merged." });
    expect((await t.item("APP-1")).working).toBe(false);
    // The idle that follows finds no current stage; the ticket stays at rest.
    await t.emit("thread.idle", "th_3");
    expect((await t.item("APP-1")).working).toBe(false);
  });

  it("archives a merged ticket's workspace from its Done card and takes it off the board", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await expect(t.rpc("archiveDone", { itemId: (await t.item("APP-1")).id })).rejects.toThrow(/not merged/);
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Merged." });
    await t.rpc("archiveDone", { itemId: (await t.item("APP-1")).id });
    // Every stage shares one worktree, so it is archived once.
    expect(t.archivedWorkspaces).toEqual(["env_th_1"]);
    expect((await t.item("APP-1")).status).toBe("archived");
  });

  it("archives a canceled ticket's workspace, unless another open ticket still works in it", async () => {
    // 5 Dec 2026: canceled tickets leave the board, and their "Issue owner" threads stayed open with no way to clear them.
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Other", "reviewed");
    await t.enqueue("APP-3", "Third", "reviewed");
    t.threadOverrides.set("th_3", { environmentId: "env_th_2" });
    await t.harness.behavior.runCli(["cancel", "APP-1"], { projectId: PROJECT });
    expect(t.archivedWorkspaces).toEqual(["env_th_1"]);
    // APP-3 still works in APP-2's workspace, so canceling APP-2 leaves it open.
    await t.harness.behavior.runCli(["cancel", "APP-2"], { projectId: PROJECT });
    expect(t.archivedWorkspaces).toEqual(["env_th_1"]);
  });

  it("archives a Done ticket that never had a thread of its own", async () => {
    // As one ticket: merged in another ticket's thread, Done through its ticket, no card button.
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Late", items: [{ key: "APP-9", title: "Shipped elsewhere", pipeline: "small-bug", parked: true }] }] })], { projectId: PROJECT });
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, trackerStatesCommand: `printf '%s' '{"APP-9":"done"}'; true` } });
    await t.harness.behavior.runCli(["tracker-sync"], { projectId: PROJECT });
    const item = await t.item("APP-9");
    expect(item).toMatchObject({ status: "done", threads: {} });
    const before = t.archivedWorkspaces.length;
    await t.rpc("archiveDone", { itemId: item.id });
    expect((await t.item("APP-9")).status).toBe("archived");
    expect(t.archivedWorkspaces.length).toBe(before);
  });

  it("leaves the Integrator's Maintenance lane alone when the schedule syncs", async () => {
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Checkout", items: [{ key: "APP-1", title: "One", pipeline: "planned", waitingOn: ["APP-9"] }] }] })], { projectId: PROJECT });
    await t.harness.behavior.runCli(["enqueue", "APP-1039", "PostHog SDK current", "--lane", "Maintenance", "--pipeline", "reviewed"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["enqueue", "APP-1040", "Expo patch", "--lane", "Maintenance", "--pipeline", "reviewed"], { projectId: PROJECT });
    // A later schedule that does not list them cancels neither.
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Checkout", items: [{ key: "APP-1", title: "One", pipeline: "planned", waitingOn: ["APP-9"] }] }] })], { projectId: PROJECT });
    expect((await t.item("APP-1039")).status).toBe("running");
    expect((await t.item("APP-1040")).status).toBe("running");
  });

  it("reviews a waiting ticket's plan at once, holds its build until the wait is gone, and lets wait-set change the wait", async () => {
    // Founder: one ticket and another ticket waited on build-time overlaps and sat at plan review all week.
    const sync = (items: unknown[]) =>
      t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Checkout", items }] })], { projectId: PROJECT });
    await sync([{ key: "APP-964", title: "Team note", pipeline: "planned", waitingOn: ["APP-406"] }]);
    expect(await t.item("APP-964")).toMatchObject({ status: "running", stageIndex: 0, waitingOn: ["APP-406"] });
    const review = (await t.item("APP-964")).threads["plan-review"]!;
    await t.tool("factory_stage_done", review, { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    expect(await t.item("APP-964")).toMatchObject({ status: "queued", stageIndex: 1 });
    expect((await t.item("APP-964")).threads.build).toBeUndefined();
    expect(t.sent.some((m) => m.threadId === review && m.text.includes("build waits until APP-406 is done"))).toBe(true);
    // A queued ticket's wait changes without cancelling it; clearing it starts the build.
    expect((await t.harness.behavior.runCli(["wait-set", "APP-964", "--on", "APP-406", "--on", "APP-407"], { projectId: PROJECT })).stdout).toContain("waits on APP-406, APP-407");
    expect((await t.item("APP-964")).threads.build).toBeUndefined();
    expect((await t.harness.behavior.runCli(["wait-set", "APP-964"], { projectId: PROJECT })).stdout).toContain("waits on nothing");
    expect(await t.item("APP-964")).toMatchObject({ status: "running", stageIndex: 1, waitingOn: [] });
    expect((await t.item("APP-964")).threads.build).toBeDefined();
  });

  it("starts a waiting ticket when its blocker finishes here, and holds a later ticket that reaches the front with its blocker open", async () => {
    const sync = () =>
      t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [
        { name: "Weekly", items: [{ key: "APP-1047", title: "Checker", pipeline: "reviewed" }] },
        // As Lane 1 on 25 Nov: APP-1052 is not the lead, but is blocked by APP-1047 in another lane.
        { name: "Onboarding", items: [{ key: "APP-1054", title: "Cap", pipeline: "reviewed" }, { key: "APP-1052", title: "Plan change", pipeline: "reviewed", waitingOn: ["APP-1047"] }] },
      ] })], { projectId: PROJECT });
    await sync();
    const finish = async (key: string) => {
      for (let step = 0; step < 6 && (await t.item(key)).status !== "done"; step++) {
        await t.harness.behavior.runCli(["advance", key, "--summary", "Shipped."], { projectId: PROJECT });
      }
    };
    // APP-1054 finishes first: APP-1052 reaches the front and is held, since APP-1047 is still open.
    await finish("APP-1054");
    expect((await t.item("APP-1054")).status).toBe("done");
    expect((await t.item("APP-1052")).status).toBe("queued");
    // APP-1047 merges: APP-1052 starts without waiting for another sync.
    await finish("APP-1047");
    expect((await t.item("APP-1052")).status).toBe("running");
  });

  it("skips a lane's blocked ticket and starts the free ones", async () => {
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [
      { name: "Goals", items: [{ key: "APP-982", title: "Checker", pipeline: "reviewed" }] },
      // As Lane 3 on 25 Nov: its first ticket waits on another lane; the rest are free.
      { name: "Weekly", items: [
        { key: "APP-1047", title: "Blocked", pipeline: "reviewed", waitingOn: ["APP-982"] },
        { key: "APP-1048", title: "Free", pipeline: "reviewed" },
        { key: "APP-1049", title: "Also free", pipeline: "reviewed" },
      ] },
    ] })], { projectId: PROJECT });
    expect((await t.item("APP-1047")).status).toBe("queued");
    expect((await t.item("APP-1048")).status).toBe("running");
    expect((await t.item("APP-1049")).status).toBe("running");
    const finish = async (key: string) => {
      for (let step = 0; step < 6 && (await t.item(key)).status !== "done"; step++) {
        await t.harness.behavior.runCli(["advance", key, "--summary", "Shipped."], { projectId: PROJECT });
      }
    };
    // Its blocker lands: it starts beside the others.
    await finish("APP-982");
    expect((await t.item("APP-1047")).status).toBe("running");
  });

  it("keeps Later tickets at the bottom of their lane, wherever the schedule put them", async () => {
    // As Lane 1 on 26 Nov: one ticket was scheduled after two Later tickets and could not move past them.
    await capAt(1);
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Onboarding", items: [
      { key: "APP-406", title: "Running", pipeline: "reviewed" },
      { key: "APP-1052", title: "Waiting", pipeline: "reviewed" },
      { key: "APP-838", title: "Later one", pipeline: "reviewed", parked: true },
      { key: "APP-840", title: "Later two", pipeline: "reviewed", parked: true },
      { key: "APP-964", title: "Team note", pipeline: "reviewed" },
    ] }] })], { projectId: PROJECT });
    const order = async () => ((await t.state()) as FactoryState).items.filter((i) => i.lane === "Onboarding").map((i) => i.key);
    expect(await order()).toEqual(["APP-406", "APP-1052", "APP-964", "APP-838", "APP-840"]);
    // Moving it up now passes the ticket above it, not a Later ticket.
    await t.rpc("reorder", { itemId: (await t.item("APP-964")).id, direction: "up" });
    expect(await order()).toEqual(["APP-406", "APP-964", "APP-1052", "APP-838", "APP-840"]);
  });

  it("shows a ticket parked for later in its lane and never starts it", async () => {
    const sync = (items: unknown[]) =>
      t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Checkout", items }] })], { projectId: PROJECT });
    await sync([
      { key: "APP-1", title: "Parked", pipeline: "planned", parked: true },
      { key: "APP-2", title: "Ready", pipeline: "small-bug" },
    ]);
    // The parked ticket does not hold the lane up.
    expect(await t.item("APP-1")).toMatchObject({ status: "queued", parked: true });
    expect((await t.item("APP-2")).status).toBe("running");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Fixed." });
    expect(t.spawned).toHaveLength(1);

    // The founder removes the Later label: the next schedule starts it.
    await sync([{ key: "APP-1", title: "Parked", pipeline: "reviewed" }]);
    expect(t.spawned.at(-1)!.title).toBe("Execution");
    expect(await t.item("APP-1")).toMatchObject({ status: "running", parked: false, pipeline: "reviewed" });
  });
});

describe("builder tiers", () => {
  it("builds a ticket on the model set for its plan's tier, and tier 1 or no tier on the base builder", async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          build: { ...config.roles.build, providerId: "codex", model: "gpt-sol" },
          "build-tier-2": { ...config.roles["build-tier-2"], providerId: "claude-code", model: "claude-opus-5-5" },
          "build-tier-3": { ...config.roles["build-tier-3"], providerId: "claude-code", model: "claude-fable-5-2" },
        },
      },
    });
    const sync = JSON.stringify({
      lanes: [
        { name: "A", items: [{ key: "APP-1", title: "One", pipeline: "reviewed", tier: 1 }] },
        { name: "B", items: [{ key: "APP-2", title: "Two", pipeline: "reviewed", tier: 2 }] },
        { name: "C", items: [{ key: "APP-3", title: "Three", pipeline: "reviewed", tier: 3 }] },
        { name: "D", items: [{ key: "APP-4", title: "Four", pipeline: "reviewed" }] },
      ],
    });
    await t.harness.behavior.runCli(["sync", sync], { projectId: PROJECT });
    expect(t.spawned.map((thread) => `${thread.title} ${thread.model}`)).toEqual([
      "Execution gpt-sol",
      "Execution claude-opus-5-5",
      "Execution claude-fable-5-2",
      "Execution gpt-sol",
    ]);
    // The tier chooses the builder only; the reviewer is the same for all.
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Built." });
    expect(t.spawned.at(-1)).not.toHaveProperty("model");
  });

  it("builds a UI ticket on the UI builder for its tier, and a tier 3 UI plan on the UI tier 2 builder", async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          build: { ...config.roles.build, providerId: "codex", model: "gpt-sol" },
          "ui-build": { ...config.roles["ui-build"], providerId: "claude-code", model: "claude-opus-5-5" },
          "ui-build-tier-2": { ...config.roles["ui-build-tier-2"], providerId: "claude-code", model: "claude-fable-5-2" },
        },
      },
    });
    const sync = JSON.stringify({
      lanes: [
        { name: "A", items: [{ key: "APP-1", title: "One", pipeline: "reviewed", tier: 1, builder: "ui" }] },
        { name: "B", items: [{ key: "APP-2", title: "Two", pipeline: "reviewed", tier: 2, builder: "ui" }] },
        { name: "C", items: [{ key: "APP-3", title: "Three", pipeline: "reviewed", tier: 3, builder: "ui" }] },
        { name: "D", items: [{ key: "APP-4", title: "Four", pipeline: "reviewed", tier: 1, builder: "fullstack" }] },
      ],
    });
    await t.harness.behavior.runCli(["sync", sync], { projectId: PROJECT });
    expect(t.spawned.map((thread) => `${thread.title} ${thread.model}`)).toEqual([
      "Execution claude-opus-5-5",
      "Execution claude-fable-5-2",
      "Execution claude-fable-5-2",
      "Execution gpt-sol",
    ]);
    expect((await t.item("APP-2")).builder).toBe("ui");
    // Enqueued by hand, too.
    await t.harness.behavior.runCli(["enqueue", "APP-5", "Five", "--lane", "E", "--pipeline", "reviewed", "--tier", "1", "--builder", "ui"], { projectId: PROJECT });
    expect(t.spawned.at(-1)!.model).toBe("claude-opus-5-5");
  });
});

describe("falling back when a model's limit runs out", () => {
  let eventNumber = 0;
  const limit = (threadId: string, resetsAtMs: number | null = Date.now() + 3_600_000, providerKey = "seven_day_fable") =>
    t.harness.behavior
      .emitThreadEvent("turn.failed", makeTurnFailedEvent({
        threadId,
        requestId: `req_${++eventNumber}`,
        errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: null },
        rateLimits: resetsAtMs === null ? null : ({ kind: "subscription-window", windows: [{ resetsAtMs, status: "blocked", providerKey }] } as never),
      } as never) as never)
      .then(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const withFallback = async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          build: { ...config.roles.build, providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel: "medium", fallbackModel: "claude-opus-5-5" },
        },
      },
    });
  };

  it("moves the thread to the fallback model and reruns the turn, without bothering the founder", async () => {
    await withFallback();
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1");
    await t.emit("thread.failed", "th_1", { error: "usage limit reached" });
    expect(t.updated).toEqual([{ threadId: "th_1", model: "claude-opus-5-5", reasoningLevel: "medium" }]);
    // A new turn, not a retry: bb replays a retried request on its original model.
    expect(t.retried).toEqual([]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("now runs on claude-opus-5-5");

    // The rerun starts: the ticket is running again and the failure leaves the inbox.
    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("starts that role's new threads on the fallback until the limit resets", async () => {
    await withFallback();
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1", Date.now() + 3_600_000);
    await t.enqueue("APP-2", "Plan", "reviewed");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", model: "claude-opus-5-5" });
  });

  it("starts new work on the fallback when bb reads the main account as used up, and back once it has room", async () => {
    await withFallback();
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const wait = () => new Promise((resolve) => setTimeout(resolve, 80));
    try {
      // Claude's Fable window is used up; the weekly limit still has room. Fable roles fall back, others would not.
      process.env.SOLO_FACTOR_USAGE = JSON.stringify({ "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: reset }, { label: "Fable", usedPercent: 100, resetsAt: reset, model: "fable" }] } });
      await wait();
      await t.enqueue("APP-1", "Checkout", "reviewed");
      expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", model: "claude-opus-5-5" });
      process.env.SOLO_FACTOR_USAGE = JSON.stringify({ "claude-code": { status: "ok", windows: [{ label: "Fable", usedPercent: 5, resetsAt: reset, model: "fable" }] } });
      await wait();
      await t.enqueue("APP-2", "Plan", "reviewed");
      expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", model: "claude-fable-5-2" });
    } finally {
      delete process.env.SOLO_FACTOR_USAGE;
    }
  });

  it("remembers a model's usage limit across a plugin reload", async () => {
    await withFallback();
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1", Date.now() + 3_600_000);
    const reloaded = await t.harness.lifecycle.reload(plugin);
    await reloaded.harness.behavior.callRpc("enqueue", { projectId: PROJECT, key: "APP-2", title: "Title of APP-2", brief: "", lane: "Plan", pipeline: "reviewed" });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", model: "claude-opus-5-5" });
  });

  it("retries a turn the connection dropped, and tells the founder only when every retry fails", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const dropped = () =>
      t.harness.behavior
        .emitThreadEvent("turn.failed", makeTurnFailedEvent({ threadId: "th_1", errorInfo: { category: "connection-failed", httpStatusCode: null, providerCode: null } } as never) as never)
        .then(() => t.emit("thread.failed", "th_1", { error: null }))
        .then(() => new Promise((resolve) => setTimeout(resolve, 20)));
    // As on 28 Nov: their internet went down; the stage is retried, not failed.
    await dropped();
    expect(t.retried).toEqual(["th_1"]);
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.state()).inbox).toEqual([]);
    for (let n = 0; n < 4; n += 1) await dropped();
    expect(t.retried).toHaveLength(5);
    // Once the transient retry budget is exhausted, the Architect takes over.
    await dropped();
    expect(t.retried).toHaveLength(5);
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("failed");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Architect", prompt: expect.stringContaining("bb thread retry th_1") });
  });

  it("fails a turn at once when the error is not a dropped connection", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.harness.behavior.emitThreadEvent("turn.failed", makeTurnFailedEvent({ threadId: "th_1", errorInfo: { category: "bad-request", httpStatusCode: 400, providerCode: null } } as never) as never);
    await t.emit("thread.failed", "th_1", { error: "bad request" });
    expect(t.retried).toEqual([]);
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("failed");
  });

  it("switches a thread once and routes an unhandled fallback failure to the Architect", async () => {
    await withFallback();
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1");
    await limit("th_1");
    expect(t.updated).toHaveLength(1);
    await t.emit("thread.failed", "th_1", { error: "usage limit reached" });
    expect((await t.state()).inbox).toEqual([]);
    expect((await t.item("APP-1")).status).toBe("failed");
  });

  it("hands a stage to a new thread on another provider, in the same worktree, with a handover", async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          build: { ...config.roles.build, providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high", fallbackProviderId: "codex", fallbackModel: "gpt-sol" },
        },
      },
    });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1");
    await t.emit("thread.failed", "th_1", { error: "usage limit reached" });

    // A thread cannot change provider: nothing is switched in place.
    expect(t.updated).toEqual([]);
    expect(t.retried).toEqual([]);
    const replacement = t.spawned.at(-1)!;
    expect(replacement).toMatchObject({ id: "th_2", title: "Execution", providerId: "codex", model: "gpt-sol" });
    expect(replacement).not.toHaveProperty("reasoningLevel");
    expect(replacement.environment).toEqual({ type: "reuse", environmentId: "env_th_1" });
    expect(replacement.prompt).toContain("bb thread log th_1");
    expect(replacement.prompt).toContain("do not redo finished work");
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.state()).inbox).toEqual([]);

    // The new thread reports for the stage; the old one no longer can.
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    // New work starts on the available backup until the primary reset.
    await t.enqueue("APP-2", "Plan", "reviewed");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", providerId: "codex" });
  });

  it("moves a standing agent to a new thread on another provider when its limit runs out", async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          architect: { ...config.roles.architect, providerId: "claude-code", model: "claude-opus-5-5", fallbackProviderId: "codex", fallbackModel: "gpt-sol" },
        },
      },
    });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    await limit("th_1");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Architect", providerId: "codex", model: "gpt-sol", pinned: false });
    expect(t.spawned.at(-1)!.prompt).toContain("bb thread log th_1");
    expect((await t.state()).agents.find((agent) => agent.agentId === "architect")!.threadId).toBe("th_2");
  });

  it("runs roles on model 2 when the founder switches them, with model 1 as the backup", async () => {
    await t.harness.behavior.runCli(["role", "build", "--provider", "claude-code", "--model", "claude-opus-5-5", "--fallback-provider", "codex", "--fallback-model", "gpt-sol"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--model", "fable", "--fallback-provider", "codex", "--fallback-model", "gpt-astra"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["use-model", "2", "--except", "architect"], { projectId: PROJECT });
    const { config } = await t.state();
    expect(config.roles.build!.useModel2).toBe(true);
    expect(config.roles.architect!.useModel2).toBe(false);
    // A role with no model 2 stays on model 1.
    expect(config.roles["code-review"]!.useModel2).toBe(false);

    await t.enqueue("APP-1", "Checkout", "reviewed");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_1", title: "Execution", providerId: "codex", model: "gpt-sol" });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Architect", providerId: "claude-code", model: "fable" });

    // Model 2 runs out: the ticket moves to model 1.
    await limit("th_1");
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", providerId: "claude-code", model: "claude-opus-5-5" });
    expect((await t.state()).inbox).toEqual([]);
  });

  it("moves a ticket that started on model 1 to model 2 when model 1 runs out after the switch", async () => {
    await t.harness.behavior.runCli(["role", "build", "--provider", "claude-code", "--model", "claude-opus-5-5", "--fallback-provider", "codex", "--fallback-model", "gpt-sol"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_1", providerId: "claude-code", model: "claude-opus-5-5" });
    await t.harness.behavior.runCli(["role", "build", "--active", "2"], { projectId: PROJECT });
    await limit("th_1");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Execution", providerId: "codex", model: "gpt-sol" });
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.state()).inbox).toEqual([]);
  });

  it("moves a running standing agent to model 2 at the end of its turn, with a handoff", async () => {
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--model", "fable", "--fallback-provider", "codex", "--fallback-model", "gpt-astra"], { projectId: PROJECT });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_1", providerId: "claude-code" });
    await t.harness.behavior.runCli(["role", "architect", "--active", "2"], { projectId: PROJECT });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Done." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: expect.stringContaining("about to be replaced") });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Memory updated." });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Architect", providerId: "codex", model: "gpt-astra" });
  });

  it("moves every role onto one account, whichever of its models is there", async () => {
    await t.harness.behavior.runCli(["role", "build", "--provider", "codex", "--model", "gpt-sol", "--fallback-provider", "claude-code", "--fallback-model", "claude-opus-5-5"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["role", "code-review", "--provider", "claude-code", "--model", "claude-opus-5-5", "--fallback-provider", "codex", "--fallback-model", "gpt-sol"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--model", "fable", "--fallback-provider", "codex", "--fallback-model", "gpt-astra"], { projectId: PROJECT });
    const result = await t.harness.behavior.runCli(["use-model", "codex", "--except", "architect"], { projectId: PROJECT });
    expect(result.exitCode).toBe(0);
    const { config } = await t.state();
    expect(config.roles.build!.useModel2).toBe(false);
    expect(config.roles["code-review"]!.useModel2).toBe(true);
    expect(config.roles.architect!.useModel2).toBe(false);
  });

  it("refuses model 2 for a role that has none", async () => {
    expect(await t.harness.behavior.runCli(["role", "build", "--active", "2"], { projectId: PROJECT })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("has no model 2") });
    expect((await t.state()).config.roles.build!.useModel2).toBe(false);
  });

  const deployerOnClaude = async () => {
    const { config } = await t.state();
    await t.rpc("saveConfig", {
      projectId: PROJECT,
      config: {
        ...config,
        roles: {
          ...config.roles,
          architect: { ...config.roles.architect, providerId: "claude-code", model: "claude-opus-5-5", fallbackProviderId: "codex", fallbackModel: "gpt-sol" },
        },
      },
    });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    // Claude runs out briefly: the agent moves to Codex.
    await limit("th_1", Date.now() + 60);
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", providerId: "codex" });
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  const architect = async () => (await t.state()).agents.find((agent) => agent.agentId === "architect")!;

  it("returns a standing agent to its primary provider, with a handoff, once the primary has usage again", async () => {
    await deployerOnClaude();
    const sent = t.sent.length;
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Done." });
    expect(t.sent.slice(sent)).toHaveLength(1);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_2", text: expect.stringContaining("about to be replaced") });
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Memory updated." });
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_3", providerId: "claude-code", model: "claude-opus-5-5" });
    expect(await architect()).toMatchObject({ threadId: "th_3", rotating: false });
    // On its primary, an idle changes nothing.
    await t.emit("thread.idle", "th_3", { lastAssistantText: "Done." });
    expect(t.spawned).toHaveLength(3);
  });

  it("moves a standing agent whose fallback ran out back to its primary, which has usage again", async () => {
    await deployerOnClaude();
    await limit("th_2");
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_3", providerId: "claude-code", model: "claude-opus-5-5" });
    expect(t.spawned.at(-1)!.prompt).toContain("bb thread log th_2");
    expect(await architect()).toMatchObject({ threadId: "th_3" });
    expect(t.quotaRetries).toEqual([]);
  });

  it("rotates a standing agent whose thread stopped on an error without asking it for a handoff", async () => {
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    t.threadOverrides.set("th_1", { status: "error" });
    const sent = t.sent.length;
    await t.rpc("rotateAgent", { projectId: PROJECT, agentId: "architect" });
    expect(t.sent).toHaveLength(sent);
    expect(t.spawned.at(-1)).toMatchObject({ id: "th_2", title: "Architect" });
    expect(t.spawned.at(-1)!.prompt).toContain("bb thread log th_1");
    expect(await architect()).toMatchObject({ threadId: "th_2", rotating: false });
  });

  it("switches a standing agent back from its fallback model at the end of a turn once the limit resets", async () => {
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--model", "fable", "--fallback-model", "opus"], { projectId: PROJECT });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    await limit("th_1", Date.now() + 60);
    expect(t.updated).toContainEqual({ threadId: "th_1", model: "opus" });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Done." });
    expect(t.updated.at(-1)).toMatchObject({ model: "opus" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Done." });
    expect(t.updated.at(-1)).toMatchObject({ threadId: "th_1", model: "fable" });
    // It can fall back again if fable runs out again.
    await limit("th_1");
    expect(t.updated.at(-1)).toMatchObject({ threadId: "th_1", model: "opus" });
  });

  it("keeps the Architect on Claude, switching Fable to Opus and parking the same Opus turn at a shared limit", async () => {
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--model", "fable",
      "--fallback-model", "opus", "--when-exhausted", "wait"], { projectId: PROJECT });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "architect" });
    await limit("th_1");
    expect(t.updated).toContainEqual({ threadId: "th_1", model: "opus" });
    const reset = Date.now() + 2 * 60 * 60 * 1000;
    await limit("th_1", reset, "five_hour");
    expect(t.spawned).toHaveLength(1);
    expect(t.quotaRetries).toEqual([{ threadId: "th_1", turnRequestId: `req_${eventNumber}`,
      sendAt: reset + 30_000, reason: "Resume after the subscription limit resets" }]);
    expect((await t.state()).inbox).toHaveLength(0);
  });

  it("queues Claude's text-only five-hour reset for the exact failed turn, without switching models or opening the inbox", async () => {
    await withFallback();
    await t.harness.behavior.runCli(["role", "build", "--when-exhausted", "wait"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const now = Date.parse("2026-12-02T02:55:00Z");
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      t.quotaFailures.set("th_1", {
        requestId: `req_${eventNumber + 1}`,
        detail: "You've hit your 5-hour limit · resets 10:10pm (America/New_York)",
      });
      await limit("th_1", null);
      await t.emit("thread.failed", "th_1", { error: null });
      expect(t.updated).toHaveLength(0);
      expect(t.quotaRetries).toEqual([{
        threadId: "th_1", turnRequestId: `req_${eventNumber}`,
        sendAt: Date.parse("2026-12-02T03:10:30Z"), reason: "Resume after the subscription limit resets",
      }]);
      expect((await t.item("APP-1")).status).toBe("running");
      expect((await t.state()).inbox).toEqual([]);
    } finally {
      time.mockRestore();
    }
  });

  it("wakes only recorded Claude quota waits after an account switch, with or without a scheduled reset", async () => {
    await t.harness.behavior.runCli(["role", "build", "--provider", "claude-code", "--model", "fable",
      "--fallback-model", "opus", "--when-exhausted", "wait"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["role", "observer", "--provider", "codex", "--model", "sol", "--when-exhausted", "wait"], { projectId: PROJECT });
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-1", title: "First", pipeline: "reviewed", brief: "", lane: "A" });
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-2", title: "Second", pipeline: "reviewed", brief: "", lane: "B" });
    await t.rpc("startAgent", { projectId: PROJECT, agentId: "observer" });
    for (const id of ["th_1", "th_2", "th_3"]) t.threadOverrides.set(id, { status: "error" });
    await limit("th_1", Date.now() + 600_000, "five_hour");
    expect(t.updated).toHaveLength(0);
    await t.emit("thread.failed", "th_1", { error: "rate limit" });
    expect((await t.item("APP-1")).waitingNote).toContain("Waiting for usage to reset (retry at");
    expect((await t.state()).inbox).toHaveLength(0);
    await limit("th_2");
    await limit("th_2", null);
    const unknownRequest = `req_${eventNumber}`;
    await limit("th_3", null);
    const refused = await t.harness.behavior.runCli(["quota", "wake-claude"], { projectId: PROJECT, threadId: "th_3" });
    expect(refused.exitCode).toBe(1);
    const wake = await t.harness.behavior.runCli(["quota", "wake-claude", "--json"], { projectId: PROJECT });
    expect(JSON.parse(wake.stdout!).resumed.sort()).toEqual(["th_1", "th_2"]);
    expect(t.stopped.sort()).toEqual(["th_1", "th_2"]);
    expect(t.releasedQuotaRows).toEqual(["queued_1", "queued_2"]);
    expect(t.quotaRetries.find((retry) => retry.threadId === "th_2")).toMatchObject({ turnRequestId: unknownRequest, sendAt: expect.any(Number) });
    const remaining = await t.harness.behavior.runCli(["quota", "status", "--json"], { projectId: PROJECT });
    expect(JSON.parse(remaining.stdout!)).toEqual([expect.objectContaining({ threadId: "th_3", providerId: "codex" })]);
  });

  it("queues a failed stage report behind the Architect's own reset retry", async () => {
    await t.harness.behavior.runCli(["role", "architect", "--provider", "claude-code", "--when-exhausted", "wait"], { projectId: PROJECT });
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const reset = Date.now() + 3_600_000;
    await limit(architect.threadId, reset, "five_hour");
    await t.emit("thread.failed", "th_2", { error: "provider unavailable" });

    expect(t.quotaRetries[0]).toMatchObject({ threadId: architect.threadId, sendAt: reset + 30_000 });
    expect(t.sent.at(-1)).toMatchObject({ threadId: architect.threadId, sendAt: reset + 60_000 });
    expect((await t.state()).inbox).toEqual([]);
  });

  it("cancels a parked retry when the founder cancels its ticket", async () => {
    await t.harness.behavior.runCli(["role", "build", "--provider", "claude-code", "--when-exhausted", "wait"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1", Date.now() + 3_600_000, "five_hour");
    expect(t.quotaRetries).toHaveLength(1);
    await t.rpc("cancel", { itemId: (await t.item("APP-1")).id });
    expect(t.harness.inspection.sdk.callsTo("threads.queuedMessages.delete")).toHaveLength(1);
    const waits = await t.harness.behavior.runCli(["quota", "status", "--json"], { projectId: PROJECT });
    expect(JSON.parse(waits.stdout!)).toEqual([]);
  });

  it("leaves a role with no fallback alone", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await limit("th_1");
    expect(t.updated).toEqual([]);
    expect(t.retried).toEqual([]);
  });
});

describe("configuration and CLI", () => {
  it("points a stage at a project's own skill from the command line, and refuses an unknown stage or role", async () => {
    const prompt = "Use the `acme-plan` skill to plan {key}: {title}.";
    await t.harness.behavior.runCli(["stage", "plan", "--prompt", prompt, "--role", "plan-review"], { projectId: PROJECT });
    const { config } = await t.state();
    expect(config.stages.plan).toMatchObject({ prompt, role: "plan-review", review: false });
    expect(JSON.stringify(await t.harness.behavior.runCli(["stage", "nope", "--prompt", "x"], { projectId: PROJECT }))).toContain("Name a stage");
    expect(JSON.stringify(await t.harness.behavior.runCli(["stage", "plan", "--role", "nope"], { projectId: PROJECT }))).toContain("No role");
    expect((await t.state()).config.stages.plan.prompt).toBe(prompt);
    await t.harness.behavior.runCli(["stage", "plan", "--prompt", "Plan {key}.\\n\\n{brief}"], { projectId: PROJECT });
    expect((await t.state()).config.stages.plan.prompt).toBe("Plan {key}.\n\n{brief}");
  });

  it("records the tier a plan reviewer confirmed, so the build runs on that tier's builder", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.harness.behavior.runCli(["tier", "APP-1", "--tier", "2", "--builder", "ui"], { projectId: PROJECT });
    const item = (await t.state()).items.find((candidate) => candidate.key === "APP-1")!;
    expect(item).toMatchObject({ tier: 2, builder: "ui" });
    expect(JSON.stringify(await t.harness.behavior.runCli(["tier", "APP-1", "--tier", "4"], { projectId: PROJECT }))).toContain("1, 2 or 3");
  });

  it("gives stage threads the bundled process skills, and standing agents those plus onboarding", async () => {
    const stage = await t.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { binding: { kind: "stage", itemId: "itm_1", stage: "build" } } } as never),
    );
    expect(JSON.stringify(stage?.skills)).toContain("factory-build");
    expect(JSON.stringify(stage?.skills)).not.toContain("factory-onboarding");
    const agent = await t.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { binding: { kind: "agent", agentId: "mechanic", projectId: PROJECT } } } as never),
    );
    expect(JSON.stringify(stage?.skills)).not.toContain("factory-sequence");
    for (const skill of ["factory-mechanic", "factory-onboarding", "factory-plan", "factory-sequence", "factory-tracker"]) expect(JSON.stringify(agent?.skills)).toContain(skill);
  });

  it("gives a configuration saved before builder tiers existed tier 2 and 3 builders copied from its builder", async () => {
    const { config } = await t.state();
    const { "build-tier-2": _two, "build-tier-3": _three, "ui-build": _ui, "ui-build-tier-2": _ui2, ...roles } = config.roles;
    const old = {
      ...config,
      roles: { ...roles, build: { ...roles.build, label: "Builder", providerId: "codex", model: "gpt-sol", reasoningLevel: "medium" } },
      stages: { ...config.stages, build: { ...config.stages.build, tierRoles: {} } },
    };
    await t.rpc("saveConfig", { projectId: PROJECT, config: old });
    const upgraded = (await t.state()).config;
    // Tiers first, then the UI builders (22 Nov), which relabel the builders full-stack.
    expect(upgraded.roles.build.label).toBe("Full-stack builder, tier 1");
    expect(upgraded.roles["build-tier-3"]).toMatchObject({ label: "Full-stack builder, tier 3", providerId: "codex", model: "gpt-sol", reasoningLevel: "medium" });
    expect(upgraded.roles["ui-build"]).toMatchObject({ label: "UI builder, tier 1" });
    expect(upgraded.stages.build.tierRoles).toEqual({ "2": "build-tier-2", "3": "build-tier-3", "ui:1": "ui-build", "ui:2": "ui-build-tier-2" });
  });

  it("retires the chief of staff from a configuration saved before issue owners, and makes the plan reviewer the owner", async () => {
    const { config } = await t.state();
    const old = {
      ...config,
      roles: { ...config.roles, "plan-review": { ...config.roles["plan-review"], label: "Plan reviewer", model: "fable" }, "chief-of-staff": { ...config.roles.ship, label: "Chief of staff" } },
      agents: { ...config.agents, "chief-of-staff": { label: "Chief of staff", role: "chief-of-staff", skill: "factory-chief-of-staff", memoryPath: "docs/chief.md" } },
      stages: Object.fromEntries(Object.entries(config.stages).map(([id, stage]) => [id, { ...stage, owner: false }])),
    };
    await t.rpc("saveConfig", { projectId: PROJECT, config: old });
    const upgraded = (await t.state()).config;
    expect(upgraded.agents["chief-of-staff"]).toBeUndefined();
    expect(upgraded.roles["chief-of-staff"]).toBeUndefined();
    expect(upgraded.roles["plan-review"]).toMatchObject({ label: "Issue owner", model: "fable" });
    expect(upgraded.stages["plan-review"]!.owner).toBe(true);
    expect(upgraded.stages.build!.owner).toBe(false);
  });

  it("renames the planner and Watch to their current names in a saved configuration, and leaves a name the founder chose", async () => {
    const { config } = await t.state();
    const old = {
      ...config,
      roles: { ...config.roles, architect: { ...config.roles.architect, label: "Planner / strategist" }, observer: { ...config.roles.observer, label: "Night watch" } },
      agents: { ...config.agents, architect: { ...config.agents.architect, label: "Planner / strategist" }, observer: { ...config.agents.observer, label: "Watch" } },
    };
    await t.rpc("saveConfig", { projectId: PROJECT, config: old });
    const upgraded = (await t.state()).config;
    expect(upgraded.roles.architect!.label).toBe("Architect");
    expect(upgraded.agents.architect!.label).toBe("Architect");
    expect(upgraded.agents.observer!.label).toBe("Observer");
    expect(upgraded.roles.observer!.label).toBe("Night watch");
  });

  it("renames the CTO to Architect and the Mechanic to Mechanic in a saved configuration", async () => {
    const { config } = await t.state();
    const old = {
      ...config,
      roles: { ...config.roles, architect: { ...config.roles.architect, label: "CTO" }, "mechanic": { ...config.roles["mechanic"], label: "Harness improver" } },
      agents: { ...config.agents, architect: { ...config.agents.architect, label: "CTO" }, "mechanic": { ...config.agents["mechanic"], label: "Harness improver" } },
    };
    await t.rpc("saveConfig", { projectId: PROJECT, config: old });
    const upgraded = (await t.state()).config;
    expect(upgraded.roles.architect!.label).toBe("Architect");
    expect(upgraded.agents.architect!.label).toBe("Architect");
    expect(upgraded.roles["mechanic"]!.label).toBe("Mechanic");
    expect(upgraded.agents["mechanic"]!.label).toBe("Mechanic");
  });

  it("rejects a configuration whose stage names an undefined role", async () => {
    const { config } = await t.state();
    await expect(
      t.rpc("saveConfig", {
        projectId: PROJECT,
        config: { ...config, stages: { ...config.stages, build: { ...config.stages.build, role: "nobody" } } },
      }),
    ).rejects.toThrow(/role "nobody"/);
  });

  it("sets a role's model from the command line", async () => {
    const result = await t.harness.behavior.runCli(
      ["role", "ship", "--provider", "codex", "--model", "gpt-luna", "--reasoning", "low"],
      { projectId: PROJECT },
    );
    expect(result.stdout).toBe("ship: codex · gpt-luna · low");
    expect((await t.state()).config.roles.ship).toMatchObject({ providerId: "codex", model: "gpt-luna" });
  });

  it("queues a whole swimlane plan from JSON and prints the board", async () => {
    const plan = JSON.stringify({
      lanes: [
        { name: "Checkout", items: [{ key: "APP-1", title: "Rest days", pipeline: "reviewed" }, { key: "APP-2", title: "Units", pipeline: "reviewed" }] },
        { name: "Plan", items: [{ key: "APP-3", title: "Week sizing", pipeline: "small-bug" }] },
      ],
    });
    const queued = await t.harness.behavior.runCli(["lanes", plan], { projectId: PROJECT });
    expect(queued.exitCode).toBe(0);

    const status = await t.harness.behavior.runCli(["status"], { projectId: PROJECT });
    expect(status.stdout).toContain("APP-1  running  Execution  — Rest days");
    expect(status.stdout).toContain("APP-2  running");
    expect(status.stdout).toContain("APP-3  running  Fix");
  });

  it("syncs lanes to a schedule without reordering a lane or touching started work", async () => {
    const sync = (lanes: unknown) =>
      t.harness.behavior.runCli(["sync", JSON.stringify({ lanes })], { projectId: PROJECT });
    await capAt(1);
    await sync([
      { name: "Lane 1", items: [{ key: "APP-1", title: "One", pipeline: "reviewed" }, { key: "APP-2", title: "Two", pipeline: "reviewed" }, { key: "APP-3", title: "Three", pipeline: "reviewed" }] },
      { name: "Lane 2", items: [{ key: "APP-4", title: "Four", pipeline: "reviewed" }] },
    ]);
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.item("APP-2")).status).toBe("queued");

    // The founder puts APP-3 ahead of APP-2 inside the lane.
    await t.rpc("move", { itemId: (await t.item("APP-3")).id, lane: "Lane 1", position: 2 });

    // Next schedule: APP-5 is new, APP-2 left the board, APP-4 changed lanes,
    // and the running APP-1 is no longer listed.
    const second = await sync([
      { name: "Lane 1", items: [{ key: "APP-3", title: "Three", pipeline: "reviewed" }, { key: "APP-5", title: "Five", pipeline: "reviewed" }, { key: "APP-4", title: "Four", pipeline: "reviewed" }] },
    ]);
    expect(second.stdout).toContain('APP-5: queued in "Lane 1"');
    expect(second.stdout).toContain("APP-2: removed");
    expect(second.stdout).toContain('APP-4: moved from "Lane 2" to "Lane 1"');
    expect((await t.item("APP-1")).status).toBe("running");
    expect((await t.item("APP-4")).status).toBe("queued");
    const lane = (await t.state()).items
      .filter((item) => item.lane === "Lane 1" && item.status !== "cancelled")
      .map((item) => item.key);
    expect(lane).toEqual(["APP-1", "APP-3", "APP-5", "APP-4"]);

    // Running the same schedule again changes nothing.
    expect((await sync([{ name: "Lane 1", items: [{ key: "APP-3", title: "Three", pipeline: "reviewed" }, { key: "APP-5", title: "Five", pipeline: "reviewed" }, { key: "APP-4", title: "Four", pipeline: "reviewed" }] }])).stdout).toBe("Lanes already match.");
    expect(t.spawned).toHaveLength(1);
  });

  it("keeps tickets and configuration across a plugin reload", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const reloaded = await t.harness.lifecycle.reload(plugin);
    t.harness = reloaded.harness;
    const state = (await reloaded.harness.behavior.callRpc("state", { projectId: PROJECT })) as FactoryState;
    expect(state.items.map((item) => `${item.key} ${item.status}`)).toEqual(["APP-1 running"]);
  });
});

describe("a ticket's own blockers and plan review", () => {
  /** Ticket files in a temporary vault: key → [status, blocked_by, plan text or null]. */
  const vault = async (tickets: Record<string, [string, string[], string | null, string?, string?, string?]>) => {
    const root = join(mkdtempSync(join(tmpdir(), "vault-")), "Tickets");
    const write = (key: string, [status, blockedBy, plan, priority = "normal", shelf, type = "feature"]: [string, string[], string | null, string?, string?, string?]) => {
      const folder = join(root, `${key} - Title of ${key}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "ticket.md"), `---\nkey: ${key}\ntitle: Title of ${key}\ntype: ${type}\nstatus: ${status}\npriority: ${priority}\n${shelf === undefined ? "" : `shelf: ${shelf}\n`}rank: 1000\nblocked_by: [${blockedBy.join(", ")}]\ncreated: 2026-11-29\n---\n\n## Product impact\n\nx\n`);
      if (plan !== null) writeFileSync(join(folder, "plan.md"), plan);
    };
    for (const [key, spec] of Object.entries(tickets)) write(key, spec);
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, ticketsPath: root } });
    return write;
  };

  it("sends an experiment's report to the Architect when the build writes it, and refuses a build with none", async () => {
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await vault({ "APP-70": ["filed", [], null, "normal", undefined, "experiment"], "APP-71": ["filed", [], null] });
    await t.enqueue("APP-70", "Models", "reviewed");
    const build = (await t.item("APP-70")).threads.build!;
    expect(await t.tool("factory_stage_done", build, { outcome: "complete", summary: "Ran both arms." })).toMatch(/pass report/);
    expect(await t.tool("factory_stage_done", build, { outcome: "complete", summary: "Ran both arms.", report: "/nowhere/report.md" })).toMatch(/exists/);
    expect((await t.item("APP-70")).threads["code-review"]).toBeUndefined();
    const report = join(mkdtempSync(join(tmpdir(), "report-")), "report.md");
    writeFileSync(report, "# Ember\n");
    await t.tool("factory_stage_done", build, { outcome: "complete", summary: "Ran both arms; Ember misses two bars.", report });
    const sent = t.sent.find((message) => message.threadId === architect.threadId && message.text.includes("Experiment report"))!;
    expect(sent.text).toContain(report);
    expect(sent.text).toContain("Ember misses two bars.");
    expect(sent.text).toContain("one recommendation on what comes next");
    expect((await t.item("APP-70")).threads["code-review"]).toBeDefined();
    // Any other ticket builds as before.
    await t.enqueue("APP-71", "Plan", "reviewed");
    await t.tool("factory_stage_done", (await t.item("APP-71")).threads.build!, { outcome: "complete", summary: "Built." });
    expect(t.sent.filter((message) => message.text.includes("Experiment report"))).toHaveLength(1);
  });

  it("holds a lane at its limit while other lanes run freely (founder: Checkout chat at 2)", async () => {
    const set = await t.harness.behavior.runCli(["config", "--lane-limit", "Checkout=2"], { projectId: PROJECT });
    expect(set.stderr ?? "").toMatch(/No lane named/);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.harness.behavior.runCli(["config", "--lane-limit", "Checkout=2"], { projectId: PROJECT });
    await t.enqueue("APP-2", "Checkout", "reviewed");
    await t.enqueue("APP-3", "Checkout", "reviewed");
    await t.enqueue("APP-4", "Plan", "reviewed");
    // A stage waiting on a background command still counts: it holds memory.
    await t.tool("factory_background", (await t.item("APP-1")).threads.build!, { command: "npm run ci:local", expected_minutes: 20 });
    expect((await t.item("APP-2")).status).toBe("running");
    expect((await t.item("APP-3")).status).toBe("queued");
    expect((await t.item("APP-4")).status).toBe("running");
    await t.harness.behavior.runCli(["cancel", "APP-1"], { projectId: PROJECT });
    expect((await t.item("APP-3")).status).toBe("running");
    await t.harness.behavior.runCli(["config", "--lane-limit", "Checkout=none"], { projectId: PROJECT });
    expect(((await t.state()) as FactoryState).config.laneLimits).toEqual({});
  });

  it("adds, renames and removes a backlog category, and keeps its tickets off the no-plan list (founder: Waiting)", async () => {
    await vault({ "APP-62": ["backlog", [], null, "normal", "bugs"] });
    const cli = (...args: string[]) => t.harness.behavior.runCli(args, { projectId: PROJECT });
    const ids = async () => ((await t.state()) as FactoryState).config.backlogCategories.map((category) => category.id);
    expect((await cli("ticket", "set", "APP-62", "--shelf", "waiting")).stderr).toMatch(/category must be one of/);
    await cli("config", "--backlog-category", "waiting=Waiting");
    expect(await ids()).toEqual(["ideas", "product", "bugs", "waiting"]);
    await cli("config", "--backlog-category", "waiting=Waiting / not proven");
    expect(((await t.state()) as FactoryState).config.backlogCategories.at(-1)).toEqual({ id: "waiting", label: "Waiting / not proven" });
    expect((await cli("ticket", "set", "APP-62", "--shelf", "waiting")).exitCode).toBe(0);
    expect((await cli("config", "--backlog-category", "waiting=none")).stderr).toMatch(/APP-62/);
    await cli("ticket", "set", "APP-62", "--category", "bugs");
    await cli("config", "--backlog-category", "waiting=none");
    expect(await ids()).toEqual(["ideas", "product", "bugs"]);
    expect((await cli("config", "--backlog-category", "Bad Id=X")).exitCode).toBe(1);
  });

  it("below the memory floor pauses one stage, a backlog bug before higher priority, and resumes it with room to spare", async () => {
    await vault({ "APP-60": ["filed", [], null, "high"], "APP-61": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-60", "Checkout", "reviewed");
    await t.enqueue("APP-61", "Plan", "reviewed");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-61")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await t.item("APP-61")).toMatchObject({ status: "queued", pausedThread: expect.any(String) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      // One pause, then it waits to see the effect.
      expect((await t.item("APP-60")).status).toBe("running");
      // At the floor it stays paused; only floor plus the margin brings it back.
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "42";
      await t.harness.behavior.runCli(["config", "--min-free-memory", "40"], { projectId: PROJECT });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await t.item("APP-61")).status).toBe("queued");
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "46";
      await t.harness.behavior.runCli(["cancel", "APP-60"], { projectId: PROJECT });
      expect((await t.item("APP-61")).status).toBe("running");
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("resumes the highest-priority paused stage first, not the one paused earliest (APP-1261)", async () => {
    await vault({ "APP-90": ["filed", [], null, "low"], "APP-91": ["filed", [], null, "high"], "APP-92": ["filed", [], null, "normal"] });
    await capAt(3);
    await t.enqueue("APP-90", "Checkout", "reviewed");
    await t.enqueue("APP-91", "Plan", "reviewed");
    await t.enqueue("APP-92", "Weekly", "reviewed");
    await capAt(1);
    // The low one is paused first, so it is the older of the two waiting to resume.
    await t.harness.behavior.runCli(["pause", "APP-90"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["pause", "APP-91"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["cancel", "APP-92"], { projectId: PROJECT });
    expect((await t.item("APP-91")).status).toBe("running");
    expect((await t.item("APP-90")).status).toBe("queued");
  });

  it("brings a paused stage back once memory frees, with no ticket event to prompt it", async () => {
    await vault({ "APP-64": ["filed", [], null, "high"], "APP-65": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-64", "Checkout", "reviewed");
    await t.enqueue("APP-65", "Plan", "reviewed");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-65")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-65")).status).toBe("queued");
      // one ticket sat paused at 50% free: only a ticket event used to bring it back.
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "50";
      for (let i = 0; i < 100 && (await t.item("APP-65")).status !== "running"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-65")).status).toBe("running");
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("a ticket the founder writes to comes back at once and is not paused for memory until it is finished (10)", async () => {
    await vault({ "APP-66": ["filed", [], null, "high"], "APP-67": ["backlog", [], null, "normal", "bugs"], "APP-68": ["backlog", [], null, "low", "bugs"] });
    await t.enqueue("APP-66", "Checkout", "reviewed");
    await t.enqueue("APP-67", "Plan", "reviewed");
    await t.enqueue("APP-68", "Goals", "reviewed");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-68")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      const paused = await t.item("APP-68");
      expect(paused.status).toBe("queued");
      await t.harness.behavior.runCli(["message", "APP-68", "Check the latest handoff."], { projectId: PROJECT });
      // They write in the paused thread: it runs now, still at 35% free.
      await t.founderTypes(paused.pausedThread!);
      // Saved on the ticket, so a plugin update does not forget it.
      expect(await t.item("APP-68")).toMatchObject({ status: "running", pausedThread: null, pausedMessages: [], founderAt: expect.any(Number) });
      expect(t.sent.find((entry) => entry.threadId === paused.pausedThread && entry.text.includes("Check the latest handoff."))).toBeDefined();
      // The next pause goes to another stage, never the one they are working with.
      const realNow = Date.now;
      // Five hours on, it is still their: protected until it is finished.
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5 * 60 * 60_000);
      try {
        for (let i = 0; i < 100 && (await t.item("APP-67")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
        expect((await t.item("APP-67")).status).toBe("queued");
        expect((await t.item("APP-68")).status).toBe("running");
      } finally {
        clock.mockRestore();
      }
      // Marked by hand for them: it resumes at once too.
      await t.harness.behavior.runCli(["pause", "APP-66"], { projectId: PROJECT });
      await t.harness.behavior.runCli(["founder", "APP-66"], { projectId: PROJECT });
      expect(await t.item("APP-66")).toMatchObject({ status: "running", founderAt: expect.any(Number) });
      // Marked by mistake: --off clears it.
      const off = await t.harness.behavior.runCli(["founder", "APP-66", "--off"], { projectId: PROJECT });
      expect(off.exitCode).toBe(0);
      expect(await t.item("APP-66")).toMatchObject({ status: "running", founderAt: null });
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("never pauses a stage whose background command is only waiting in a queue", async () => {
    await vault({ "APP-75": ["filed", [], null, "high"], "APP-76": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-75", "Checkout", "reviewed");
    await t.enqueue("APP-76", "Plan", "reviewed");
    // APP-76 ranks first to pause, but its QA run is queued for the dev turn, using next to no memory.
    const waiter = Object.values((await t.item("APP-76")).threads)[0]!;
    await t.tool("factory_background", waiter, { command: "scripts/qa-run-with-dev-env.sh capture", expected_minutes: 3 });
    const events = /FACTORY_QUEUE_EVENTS='([^']+)'/.exec(t.terminals.at(-1)!.command)![1]!;
    writeFileSync(events, `queued ${Date.now() - 60_000} waiting for the dev QA turn\n`);
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-75")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-75")).status).toBe("queued");
      expect(await t.item("APP-76")).toMatchObject({ status: "running", background: expect.objectContaining({ command: "scripts/qa-run-with-dev-env.sh capture" }) });
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("below the memory floor quits an idle Docker before pausing anyone's stage", async () => {
    await vault({ "APP-91": ["filed", [], null, "high"], "APP-92": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-91", "Checkout", "reviewed");
    await t.enqueue("APP-92", "Plan", "reviewed");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40, quitIdleDocker: true } });
    try {
      process.env.SOLO_FACTOR_DOCKER = "idle";
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && process.env.SOLO_FACTOR_DOCKER === "idle"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(process.env.SOLO_FACTOR_DOCKER).toBe("off");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await t.item("APP-91")).status).toBe("running");
      expect((await t.item("APP-92")).status).toBe("running");
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
      process.env.SOLO_FACTOR_DOCKER = "off";
    }
  });

  it("never pauses a stage whose QA replay is running, so the replay is not killed mid-run (APP-1257)", async () => {
    await vault({ "APP-77": ["filed", [], null, "high"], "APP-78": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-77", "Checkout", "reviewed");
    await t.enqueue("APP-78", "Plan", "reviewed");
    // APP-78 ranks first to pause, but its live replay holds the dev turn and is making model calls.
    const runner = Object.values((await t.item("APP-78")).threads)[0]!;
    await t.tool("factory_background", runner, { command: "scripts/qa-run-with-dev-env.sh --expected-calls 200 replay J1", expected_minutes: 60 });
    const closedBefore = t.closedTerminals.length;
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-77")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-77")).status).toBe("queued");
      expect(await t.item("APP-78")).toMatchObject({ status: "running", pausedThread: null, background: expect.objectContaining({ command: expect.stringContaining("replay J1") }) });
      expect(t.closedTerminals.length).toBe(closedBefore);
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("near the memory floor starts one stage a minute, not every one that fits a single reading", async () => {
    await vault({ "APP-71": ["filed", [], null], "APP-72": ["filed", [], null], "APP-73": ["filed", [], null] });
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "42";
      await t.enqueue("APP-71", "A", "reviewed");
      await t.enqueue("APP-72", "B", "reviewed");
      await t.enqueue("APP-73", "C", "reviewed");
      await new Promise((resolve) => setTimeout(resolve, 200));
      const running = (await Promise.all(["APP-71", "APP-72", "APP-73"].map((key) => t.item(key)))).filter((item) => item.status === "running");
      expect(running).toHaveLength(1);
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("never pauses the last working stage, and with nothing running resumes one at the floor itself", async () => {
    await vault({ "APP-62": ["filed", [], null, "high"], "APP-63": ["backlog", [], null, "normal", "bugs"] });
    await t.enqueue("APP-62", "Checkout", "reviewed");
    await t.enqueue("APP-63", "Plan", "reviewed");
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, minFreeMemoryPercent: 40 } });
    try {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "35";
      for (let i = 0; i < 100 && (await t.item("APP-63")).pausedThread === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await t.item("APP-63")).status).toBe("queued");
      // The engine's two-minute spacing is per pass; even past it, the last one keeps working.
      const realNow = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10 * 60_000);
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect((await t.item("APP-62")).status).toBe("running");
      } finally {
        clock.mockRestore();
      }
      // The idle Mac sat at 43%: under floor plus margin, but nothing else runs, so one comes back.
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "43";
      await t.harness.behavior.runCli(["cancel", "APP-62"], { projectId: PROJECT });
      expect((await t.item("APP-63")).status).toBe("running");
    } finally {
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("starts the highest-priority ticket first when room is short", async () => {
    await vault({ "APP-50": ["filed", [], null], "APP-51": ["filed", [], null], "APP-52": ["filed", [], null, "high"] });
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, maxRunningStages: 1 } });
    await t.enqueue("APP-50", "Z", "reviewed");
    await t.enqueue("APP-51", "A", "reviewed");
    await t.enqueue("APP-52", "B", "reviewed");
    expect((await t.item("APP-51")).status).toBe("queued");
    // As one ticket (normal) and another ticket (high) on 5 Dec: the high one goes first, whatever the lane order.
    await t.harness.behavior.runCli(["cancel", "APP-50"], { projectId: PROJECT });
    expect((await t.item("APP-52")).status).toBe("running");
    expect((await t.item("APP-51")).status).toBe("queued");
  });

  it("holds a ticket with open blockers before any stage, skips plan review for a reviewed plan, and holds a build for a blocker added later", async () => {
    const write = await vault({
      "APP-10": ["backlog", ["APP-11", "APP-12"], "# Plan\n\n**PLAN REVIEWED**\n"],
      "APP-11": ["backlog", [], null],
      "APP-12": ["done", [], null],
      "APP-20": ["backlog", ["APP-11"], "# Plan\n\nNot reviewed yet. The plan reviewed line comes later.\n"],
      "APP-21": ["backlog", [], "# Plan\n"],
      "APP-30": ["backlog", [], "Status: PLAN REVIEWED\n"],
    });
    // A reviewed plan starts at the build, and waits on its one open blocker (APP-1095).
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-10", title: "Title of APP-10", brief: "", lane: "A" });
    expect(await t.item("APP-10")).toMatchObject({ pipeline: "reviewed", status: "queued", waitingOn: ["APP-11"] });
    // A reviewed plan with no blockers builds at once.
    await t.rpc("enqueue", { projectId: PROJECT, key: "APP-30", title: "Title of APP-30", brief: "", lane: "C" });
    expect(await t.item("APP-30")).toMatchObject({ pipeline: "reviewed", status: "running" });
    // An open blocker holds the build, not the plan review (founder, 5 Dec 2026, replacing 30 Nov's whole-ticket hold).
    await t.enqueue("APP-20", "B", "planned");
    expect(await t.item("APP-20")).toMatchObject({ status: "running", stageIndex: 0, waitingOn: ["APP-11"] });
    expect((await t.item("APP-20")).threads["plan-review"]).toBeDefined();
    // A blocker recorded after plan review began still holds the build.
    await t.enqueue("APP-21", "D", "planned");
    const review = (await t.item("APP-21")).threads["plan-review"]!;
    write("APP-21", ["backlog", ["APP-11"], "# Plan\n"]);
    await t.tool("factory_stage_done", review, { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    expect(await t.item("APP-21")).toMatchObject({ status: "queued", stageIndex: 1, waitingOn: ["APP-11"] });
    expect((await t.item("APP-21")).threads.build).toBeUndefined();
    expect(t.sent.some((m) => m.threadId === review && m.text.includes("build waits until APP-11 is done"))).toBe(true);
    // A small bug does not ride with a ticket that is waiting; a plan review does not hold lane B, so it runs.
    await t.enqueue("APP-71", "B", "small-bug");
    expect((await t.item("APP-20")).riders).toEqual([]);
    expect((await t.item("APP-71")).status).toBe("running");
    // APP-11 closes: the waiting tickets go.
    write("APP-11", ["done", [], null]);
    await t.harness.behavior.runCli(["tracker-sync"], { projectId: PROJECT });
    expect(await t.item("APP-10")).toMatchObject({ status: "running", waitingOn: [] });
    expect(await t.item("APP-21")).toMatchObject({ status: "running", stageIndex: 1 });
    expect(await t.item("APP-20")).toMatchObject({ status: "running", stageIndex: 0, waitingOn: [] });
    expect((await t.item("APP-20")).threads["plan-review"]).toBeDefined();
  });
});

describe("following the tracker", () => {
  const tracker = async (states: Record<string, string>) => {
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, trackerStatesCommand: `printf '%s' '${JSON.stringify(states)}'; true` } });
    return t.harness.behavior.runCli(["tracker-sync"], { projectId: PROJECT });
  };

  it("never calls a ticket merged without a PR, and a finished ticket canceled in the tracker is canceled", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-71", "", "small-bug");
    expect((await t.item("APP-1")).riders.map((r) => r.key)).toEqual(["APP-71"]);
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    // As APP-1050 on 29 Nov: ship merged only its rider, APP-71, in PR #2272.
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads.ship!, { outcome: "complete", change_note: NOTE, summary: "Shipped APP-71 alone in PR #2272; APP-1 itself was canceled." });
    expect(await t.item("APP-1")).toMatchObject({ status: "done", pr: 2272 });
    // The tracker says APP-1 was canceled: it shows as canceled, and its rider is not queued again.
    const cli = await tracker({ "APP-1": "cancelled", "APP-71": "done" });
    expect(cli.stdout).toContain("APP-1: finished here but canceled in the tracker");
    expect((await t.item("APP-1")).status).toBe("cancelled");
    expect(((await t.state()) as FactoryState).items.filter((i) => i.key === "APP-71")).toEqual([]);
  });

  it("cancelling a finished ticket does not send its riders back into the queue", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-71", "", "small-bug");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads.ship!, { outcome: "complete", change_note: NOTE, summary: "Merged in PR #2300." });
    await t.harness.behavior.runCli(["cancel", "APP-1"], { projectId: PROJECT });
    expect((await t.item("APP-1")).status).toBe("cancelled");
    expect(((await t.state()) as FactoryState).items.filter((i) => i.key === "APP-71")).toEqual([]);
  });

  it("closes a ticket cancelled in the tracker, clearing what it asked the founder", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_ask_founder", "th_1", { kind: "decision", question: "Build it at all?", options: ["Yes", "No"] });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Asked the founder." });
    expect((await t.state()).inbox).toHaveLength(1);
    const cli = await tracker({ "APP-1": "cancelled" });
    expect(cli.stdout).toContain("APP-1: cancelled in the tracker");
    expect((await t.item("APP-1")).status).toBe("cancelled");
    expect((await t.state()).inbox).toEqual([]);
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("was cancelled in the tracker");
  });

  it("moves a ticket merged outside the factory to Done, but never overtakes an agent mid-turn", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.emit("thread.active", "th_1");
    expect((await tracker({ "APP-1": "done" })).stdout).toContain("still open");
    expect((await t.item("APP-1")).status).toBe("running");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Merged by hand." });
    expect((await tracker({ "APP-1": "done" })).stdout).toContain("APP-1: done in the tracker");
    expect((await t.item("APP-1")).status).toBe("done");
  });

  it("holds a wait on a ticket cancelled here until the tracker closes it", async () => {
    // As APP-1024 on 26 Nov: it waits on APP-1015, cancelled in the factory but still open in Linear.
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [
      { name: "Other", items: [{ key: "APP-1015", title: "Rides with 406", pipeline: "reviewed", parked: true }] },
      { name: "Weekly", items: [{ key: "APP-1024", title: "Aims", pipeline: "reviewed", waitingOn: ["APP-1015"] }] },
    ] })], { projectId: PROJECT });
    await t.harness.behavior.runCli(["cancel", "APP-1015"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["sync", JSON.stringify({ lanes: [{ name: "Weekly", items: [{ key: "APP-1024", title: "Aims", pipeline: "reviewed", waitingOn: ["APP-1015"] }] }] })], { projectId: PROJECT });
    expect((await t.item("APP-1024")).status).toBe("queued");
    expect((await tracker({ "APP-1015": "open" })).stdout).toContain("still open");
    expect((await t.item("APP-1024")).status).toBe("queued");
    const cli = await tracker({ "APP-1015": "done", "APP-1024": "open" });
    expect(cli.stdout).toContain("APP-1024: no longer waits on APP-1015");
    expect((await t.item("APP-1024")).status).toBe("running");
  });

  it("reads ticket files instead of the tracker command once the project keeps its tickets here", async () => {
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    mkdirSync(join(root, "Tickets"));
    await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "Tickets"), "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "bug", "--title", "One", "--priority", "high"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "bug", "--title", "Two", "--priority", "high"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.enqueue("APP-2", "Other", "planned");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Paused." });
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Paused." });
    // The command would say both are done; the files say only APP-1 is canceled.
    await t.harness.behavior.runCli(["ticket", "set", "APP-1", "--status", "canceled"], { projectId: PROJECT });
    const cli = await tracker({ "APP-1": "done", "APP-2": "done" });
    expect(cli.stdout).toContain("APP-1: cancelled in the tracker");
    expect((await t.item("APP-1")).status).toBe("cancelled");
    expect((await t.item("APP-2")).status).not.toBe("done");
  });

  it("shows a ticket merged in another ticket's thread as merged, with its file's pull request", async () => {
    // As one ticket on 5 Dec: shipped from another ticket's thread, Done through its file, shown "not merged".
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    mkdirSync(join(root, "Tickets"));
    await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "Tickets"), "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "small-bug", "--title", "Schema", "--priority", "high"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "small-bug", "--title", "Older", "--priority", "high"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "small-bug");
    await t.enqueue("APP-2", "Other", "small-bug");
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Paused." });
    await t.emit("thread.idle", "th_2", { lastAssistantText: "Paused." });
    // APP-2 closed in its file before it had a pull request: Done, still unmerged.
    await t.harness.behavior.runCli(["ticket", "set", "APP-2", "--status", "done"], { projectId: PROJECT });
    await tracker({});
    expect(await t.item("APP-2")).toMatchObject({ status: "done", pr: null });
    await t.harness.behavior.runCli(["ticket", "set", "APP-1", "--status", "done", "--pr", "2272"], { projectId: PROJECT });
    expect((await tracker({})).stdout).toContain("APP-1: done in the tracker");
    expect(await t.item("APP-1")).toMatchObject({ status: "done", pr: 2272 });
    // The PR recorded later on an already-done ticket is picked up too.
    await t.harness.behavior.runCli(["ticket", "set", "APP-2", "--pr", "2280"], { projectId: PROJECT });
    expect((await tracker({})).stdout).toContain("APP-2: merged in PR #2280");
    expect(await t.item("APP-2")).toMatchObject({ status: "done", pr: 2280 });
  });

  it("marks a ticket and the small bug riding with it done when its ship stage finishes", async () => {
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    mkdirSync(join(root, "Tickets"));
    await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "Tickets"), "--prefix", "APP"], { projectId: PROJECT });
    for (const [type, title] of [["feature", "Outcome"], ["small-bug", "Typo"], ["bug", "Untouched"]]) {
      await t.harness.behavior.runCli(["ticket", "new", "--type", type, "--title", title, "--priority", "high"], { projectId: PROJECT });
    }
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.harness.behavior.runCli(["enqueue", "APP-2", "Typo", "--lane", "Checkout", "--pipeline", "small-bug"], { projectId: PROJECT });
    expect((await t.item("APP-1")).riders.map((rider) => rider.key)).toEqual(["APP-2"]);
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Reviewed." });
    expect((await t.item("APP-1")).status).not.toBe("done");
    await t.tool("factory_stage_done", "th_4", { outcome: "complete", summary: "Merged https://github.com/acme/store/pull/2250 at abc123." });
    expect((await t.item("APP-1")).status).toBe("done");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const list = JSON.parse((await t.harness.behavior.runCli(["ticket", "list", "--all", "--json"], { projectId: PROJECT })).stdout!).tickets;
    const byKey = Object.fromEntries(list.map((ticket: { key: string; status: string; pr: number | null }) => [ticket.key, ticket]));
    expect(byKey["APP-1"]).toMatchObject({ status: "done", pr: 2250 });
    expect(byKey["APP-2"]).toMatchObject({ status: "done", pr: 2250 });
    expect(byKey["APP-3"]).toMatchObject({ status: "filed", pr: null });
    const shown = (await t.harness.behavior.runCli(["ticket", "show", "APP-1"], { projectId: PROJECT })).stdout!;
    expect(shown).toContain("Factory: status filed → done; pull request #2250.");
  });

  it("leaves a ticket open when its pipeline finishes with no pull request in the report, as a lone small bug's fix stage did", async () => {
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    mkdirSync(join(root, "Tickets"));
    await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "Tickets"), "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "small-bug", "--title", "Fallback aim", "--priority", "urgent"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "small-bug");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", summary: "Fix complete on pushed branch bb/fix at 0f09145c4. Ready for the factory Ship stage." });
    expect((await t.item("APP-1")).status).toBe("done");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const shown = (await t.harness.behavior.runCli(["ticket", "show", "APP-1"], { projectId: PROJECT })).stdout!;
    expect(shown).toContain("status: filed");
    expect(shown).toContain("names no pull request, so this ticket stays open");
  });

  it("leaves tickets alone when the tracker says open, or says nothing", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await tracker({ "APP-1": "open" });
    await tracker({});
    expect((await t.item("APP-1")).status).toBe("running");
  });
});

describe("the founder moves tickets from the ticket panel", () => {
  async function vault() {
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    mkdirSync(join(root, "Tickets"));
    await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "Tickets"), "--prefix", "APP"], { projectId: PROJECT });
    for (const [type, title] of [["feature", "Running"], ["feature", "Waiting"], ["small-bug", "Typo"], ["feature", "Also waiting"], ["small-bug", "Label"]]) {
      await t.harness.behavior.runCli(["ticket", "new", "--type", type!, "--title", title!, "--priority", "high"], { projectId: PROJECT });
    }
  }
  const status = async (key: string) => ((await t.rpc("ticket", { projectId: PROJECT, key })) as { ticket: { status: string } }).ticket.status;

  it("keeps a started ticket on the Board and says why; a waiting one leaves its lane, and its small bug finds another ride", async () => {
    await vault();
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await capAt(1);
    await t.enqueue("APP-2", "Checkout", "reviewed");
    await t.enqueue("APP-3", "Checkout", "small-bug");
    expect((await t.item("APP-2")).riders.map((rider) => rider.key)).toEqual(["APP-3"]);

    // APP-1 is being built: the panel says so in one line, and refuses the move.
    const detail = (await t.rpc("ticket", { projectId: PROJECT, key: "APP-1" })) as { hold: string | null };
    expect(detail.hold).toBe("APP-1 is in Execution in the Factory, so it stays on the Board until that finishes or is stopped from its thread.");
    await expect(t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-1", status: "backlog", shelf: "product" })).rejects.toThrow(/stays on the Board/);
    expect(await status("APP-1")).toBe("filed");
    expect((await t.item("APP-1")).status).toBe("running");
    // Moving to filed is no move off the Board, so it is allowed.
    expect(((await t.rpc("ticket", { projectId: PROJECT, key: "APP-2" })) as { hold: string | null }).hold).toBeNull();

    // APP-2 waits: parked by them, it leaves the lane at once, and APP-3 runs alone (small bugs take no slot).
    await t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-2", status: "later" });
    expect(await status("APP-2")).toBe("later");
    expect((await t.item("APP-2")).status).toBe("cancelled");
    expect(await t.item("APP-3")).toMatchObject({ pipeline: "small-bug", lane: "Checkout", status: "running" });
    const board = (await t.state()).items.filter((item) => item.status !== "cancelled").map((item) => item.key);
    expect(board).toEqual(["APP-1", "APP-3"]);
  });

  it("takes a small bug off a waiting ticket's ride, and refuses one riding with a started ticket", async () => {
    await vault();
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await capAt(1);
    await t.enqueue("APP-4", "Checkout", "reviewed");
    await t.enqueue("APP-5", "Checkout", "small-bug");
    expect((await t.item("APP-4")).riders.map((rider) => rider.key)).toEqual(["APP-5"]);
    await t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-5", status: "canceled" });
    expect((await t.item("APP-4")).riders).toEqual([]);
    expect(await status("APP-5")).toBe("canceled");

    await capAt(16);
    await t.enqueue("APP-3", "Other", "planned");
    await t.harness.behavior.runCli(["enqueue", "APP-2", "Waiting", "--lane", "Other", "--pipeline", "small-bug"], { projectId: PROJECT });
    expect((await t.item("APP-3")).riders.map((rider) => rider.key)).toEqual(["APP-2"]);
    const hold = ((await t.rpc("ticket", { projectId: PROJECT, key: "APP-2" })) as { hold: string | null }).hold;
    expect(hold).toBe("APP-2 rides with APP-3, which the Factory is working on, so it stays on the Board until that finishes.");
    await expect(t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-2", status: "done" })).rejects.toThrow(/rides with APP-3/);
  });

  it("files a ticket from the New ticket form, signed by the founder", async () => {
    await vault();
    const row = (await t.rpc("ticketCreate", {
      projectId: PROJECT,
      type: "bug",
      title: "Week tab shows last week's aim",
      priority: "urgent",
      status: "backlog",
      shelf: "bugs",
      project: "Weekly planning",
      productImpact: "Users see **last** week's aim.",
      definitionOfDone: "- This week's aim shows",
      details: "",
    })) as { key: string; status: string; shelf: string | null; project: string | null };
    expect(row).toMatchObject({ key: "APP-6", status: "backlog", shelf: "bugs", project: "Weekly planning" });
    const shown = (await t.harness.behavior.runCli(["ticket", "show", "APP-6"], { projectId: PROJECT })).stdout!;
    expect(shown).toContain("## Product impact\n\nUsers see **last** week's aim.\n\n## Definition of done\n\n- This week's aim shows\n\n## Details");
    expect(shown).toContain("Founder: Filed (bug, urgent).");
    await expect(t.rpc("ticketCreate", { projectId: PROJECT, type: "bug", title: "No category", priority: "low", status: "backlog", shelf: null, project: null, productImpact: "", definitionOfDone: "", details: "" })).rejects.toThrow();
  });
});

describe("failed assessments", () => {
  const start = async () => {
    await t.harness.behavior.runCli(["role", "code-review", "--provider", "claude-code"], { projectId: PROJECT });
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const packets = mkdtempSync(join(tmpdir(), "assessor-recovery-"));
    writeFileSync(join(packets, "README.md"), "# Assessor brief");
    writeFileSync(join(packets, "p-001.md"), "packet one");
    writeFileSync(join(packets, "p-002.md"), "packet two");
    await t.tool("factory_assess", "th_1", { packets_dir: packets });
    const assessor = t.spawned.at(-1)!;
    return { packets, assessor, workDir: /working folder is (\S+)\./.exec(assessor.prompt)![1]! };
  };

  const failOnLimit = async (threadId: string, requestId: string, attemptNumber: number) => {
    t.quotaFailures.set(threadId, { requestId, detail: "You've hit your 5-hour limit · resets 3:10am (America/New_York)" });
    await t.harness.behavior.emitThreadEvent("turn.failed", makeTurnFailedEvent({
      threadId, requestId, attemptNumber, rateLimits: null,
      errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: "rate_limit_event" },
    }));
    await t.emit("thread.failed", threadId, { error: null });
  };

  it("tells the requester when the same assessor will retry, then delivers its verdicts", async () => {
    const { packets, assessor, workDir } = await start();
    const reset = Date.parse("2026-12-02T08:10:00Z");
    const now = vi.spyOn(Date, "now").mockReturnValue(reset - 10 * 60_000);
    try {
      await failOnLimit(assessor.id, "req_assess_1", 1);
      await failOnLimit(assessor.id, "req_assess_1", 1);
      expect(t.quotaRetries).toEqual([{
        threadId: assessor.id, turnRequestId: "req_assess_1",
        sendAt: reset + 30_000, reason: "Resume after the subscription limit resets",
      }]);
      const report = t.sent.filter((message) => message.threadId === "th_1" && message.text.includes("assessor paused"));
      expect(report).toHaveLength(1);
      expect(report[0]!.text).toContain("reports a reset at");
      expect(report[0]!.text).toContain("scheduled one retry");
      expect(t.spawned).toHaveLength(2);
      expect(t.archived).toEqual([]);
      await t.emit("thread.idle", assessor.id);
      expect(t.archived).toEqual([]);

      await t.emit("thread.active", assessor.id);
      for (const id of ["p-001", "p-002"]) writeFileSync(join(workDir, "verdicts", `${id}.json`), "{}");
      await t.emit("thread.idle", assessor.id);
      expect(readdirSync(join(packets, "verdicts")).sort()).toEqual(["p-001.json", "p-002.json"]);
      expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: expect.stringContaining("2 verdict(s) copied") });
      expect(t.archived).toEqual([assessor.id]);
    } finally {
      now.mockRestore();
      rmSync(packets, { recursive: true, force: true });
    }
  });

  it("reports a second quota failure once and returns partial verdicts without another retry", async () => {
    const { packets, assessor, workDir } = await start();
    try {
      await failOnLimit(assessor.id, "req_assess_1", 1);
      await t.emit("thread.active", assessor.id);
      writeFileSync(join(workDir, "verdicts", "p-001.json"), "{}");
      await failOnLimit(assessor.id, "req_assess_2", 2);
      await t.emit("thread.failed", assessor.id, { error: "duplicate" });
      expect(t.quotaRetries).toHaveLength(1);
      expect(t.sent.filter((message) => message.text.includes("assessor stopped"))).toHaveLength(1);
      expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: expect.stringContaining("one automatic retry") });
      expect(t.sent.at(-1)!.text).toContain("Missing verdicts for p-002");
      expect(readdirSync(join(packets, "verdicts"))).toEqual(["p-001.json"]);
      expect(t.archived).toEqual([assessor.id]);
      expect((await t.state()).inbox).toEqual([]);
    } finally {
      rmSync(packets, { recursive: true, force: true });
    }
  });

  it("reports other assessor failures promptly with their own reason", async () => {
    const { packets, assessor } = await start();
    try {
      await t.emit("thread.failed", assessor.id, { error: "Provider rejected the request." });
      expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1", text: expect.stringContaining("Provider rejected the request.") });
      expect(t.retried).toEqual([]);
      expect(t.archived).toEqual([assessor.id]);
      expect((await t.item("APP-1")).status).toBe("running");
      expect((await t.state()).inbox).toEqual([]);
    } finally {
      rmSync(packets, { recursive: true, force: true });
    }
  });
});

describe("a restart with tickets in flight", () => {
  it("restarts a dead stage in a fresh thread, reruns the current review, and replaces a dead owner", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    expect(t.spawned.at(-1)!.title).toBe("Code review");
    // As APP-1024 after the 28 Nov outage: the review thread's session is gone.
    await t.harness.behavior.runCli(["restart", "APP-1"], { projectId: PROJECT });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Code review", id: "th_4" });
    expect(t.spawned.at(-1)!.prompt).toContain("previous thread for this stage stopped working");
    expect((await t.item("APP-1")).threads["code-review"]).toBe("th_4");
    // rereview at a review stage reruns that review, not plan review.
    await t.harness.behavior.runCli(["rereview", "APP-1"], { projectId: PROJECT });
    expect((await t.item("APP-1")).stageIndex).toBe(2);
    expect(t.spawned.filter((s) => s.title === "Plan review" || s.title === "Issue owner")).toHaveLength(1);
    // The owner's thread died: a new owner takes over, and anything waiting on them stays.
    await t.tool("factory_stage_done", (await t.item("APP-1")).threads["code-review"]!, { outcome: "complete", change_note: NOTE, summary: "Reviewed.", founder_check: { before: "Two taps.", why: "One is enough.", now: "One tap.", account: "1006@t.qa / pw", steps: ["Tap the set."], no_screenshots: "Test fixture." } });
    expect((await t.state()).inbox.filter((e) => e.kind === "check")).toHaveLength(1);
    await t.harness.behavior.runCli(["restart", "APP-1", "--owner"], { projectId: PROJECT });
    expect((await t.state()).inbox.filter((e) => e.kind === "check")).toHaveLength(1);
    expect(t.spawned.at(-1)!.title).toBe("Issue owner");
    expect((await t.item("APP-1")).ownerThreadId).toBe(t.spawned.at(-1)!.id);
    expect(t.sent.at(-1)!.text).toContain("previous issue owner, whose thread stopped working");
  });

  it("sends a ticket back to an earlier stage in a fresh thread with the owner's handoff", async () => {
    await t.enqueue("APP-1", "Checkout", "planned");
    await t.tool("factory_stage_done", "th_1", { outcome: "complete", change_note: NOTE, summary: "Plan reviewed." });
    await t.tool("factory_stage_done", "th_2", { outcome: "complete", change_note: NOTE, summary: "Built." });
    await t.tool("factory_stage_done", "th_3", { outcome: "complete", change_note: NOTE, summary: "Reviewed.", founder_check: { before: "Two taps.", why: "One is enough.", now: "One tap.", account: "1006@t.qa / pw", steps: ["Tap the set."], no_screenshots: "Test fixture." } });
    expect((await t.item("APP-1")).status).toBe("needs-founder");
    // As APP-1045 on 28 Nov: their notes need the build again; the build thread was archived.
    await t.harness.behavior.runCli(["restart", "APP-1", "--stage", "build", "--handoff", "The founder says the reply skipped Sunday."], { projectId: PROJECT });
    const item = await t.item("APP-1");
    expect(item).toMatchObject({ status: "running", stageIndex: 1 });
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", id: "th_4" });
    expect(t.spawned.at(-1)!.prompt).toContain("The founder says the reply skipped Sunday.");
    const refused = await t.harness.behavior.runCli(["restart", "APP-1", "--stage", "ship"], { projectId: PROJECT });
    expect(refused.stderr).toMatch(/only goes back/);
  });

  it("stops the thread a restart replaces, and ends its background command, before the new one starts", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    // As one ticket: the build is mid-run with a background QA command when the owner restarts it.
    await t.tool("factory_background", "th_1", { command: "scripts/qa-run-with-dev-env.sh replay", expected_minutes: 25 });
    const stoppedBefore = t.stopped.length;
    await t.harness.behavior.runCli(["restart", "APP-1", "--stage", "build", "--handoff", "Run it on Opus."], { projectId: PROJECT });
    expect(t.stopped.slice(stoppedBefore)).toEqual(["th_1"]);
    expect(t.closedTerminals).toEqual([t.terminals[0]!.id]);
    expect(t.spawned.at(-1)).toMatchObject({ title: "Execution", id: "th_2" });
    expect(await t.item("APP-1")).toMatchObject({ background: null, threads: { build: "th_2" } });
  });

  it("pauses a running stage to free memory and resumes the same thread when a slot frees", async () => {
    await capAt(2);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Plan", "reviewed");
    const builder = (await t.item("APP-1")).threads.build!;
    await t.tool("factory_background", builder, { command: "npm run ci:local", expected_minutes: 20 });
    // As on 9 Dec: the founder needed memory back, so the limit came down and running stages were paused.
    await capAt(1);
    const spawnedBefore = t.spawned.length;
    const out = await t.harness.behavior.runCli(["pause", "APP-1"], { projectId: PROJECT });
    expect(out.stdout).toContain("APP-1: paused");
    expect(t.stopped).toContain(builder);
    expect(t.closedTerminals).toEqual([t.terminals[0]!.id]);
    expect(await t.item("APP-1")).toMatchObject({ status: "queued", resumePending: true, pausedThread: builder, background: null });
    expect((await t.harness.behavior.runCli(["pause", "APP-1"], { projectId: PROJECT })).stderr).toMatch(/not running/);
    // A slot frees: the same thread carries on, told to rerun what the pause ended; nothing new spawns.
    await t.harness.behavior.runCli(["cancel", "APP-2"], { projectId: PROJECT });
    expect(t.spawned.length).toBe(spawnedBefore);
    expect(await t.item("APP-1")).toMatchObject({ status: "running", pausedThread: null, threads: { build: builder } });
    expect(t.sent.at(-1)).toMatchObject({ threadId: builder });
    expect(t.sent.at(-1)!.text).toContain("Carry on with APP-1");
    expect(t.sent.at(-1)!.text).toContain("npm run ci:local");
  });

  it("holds tickets so nothing starts or resumes them until released (founder: backlog bugs sit idle)", async () => {
    await capAt(1);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Plan", "reviewed");
    const builder = (await t.item("APP-1")).threads.build!;
    // A running stage is paused and held; a queued one is held where it is.
    const out = await t.harness.behavior.runCli(["hold", "APP-1", "APP-2"], { projectId: PROJECT });
    expect(out.stdout).toContain("APP-1: held");
    expect(t.stopped).toContain(builder);
    expect(await t.item("APP-1")).toMatchObject({ status: "queued", held: true, pausedThread: builder });
    expect(await t.item("APP-2")).toMatchObject({ status: "queued", held: true });
    await t.enqueue("APP-3", "Goals", "reviewed");
    expect((await t.item("APP-3")).status).toBe("running");
    await t.harness.behavior.runCli(["cancel", "APP-3"], { projectId: PROJECT });
    expect((await t.item("APP-1")).status).toBe("queued");
    expect((await t.item("APP-2")).status).toBe("queued");
    // Released, the paused one carries on in its own thread first.
    await t.harness.behavior.runCli(["hold", "APP-1", "APP-2", "--release"], { projectId: PROJECT });
    expect(await t.item("APP-1")).toMatchObject({ status: "running", held: false, threads: { build: builder } });
    expect(await t.item("APP-2")).toMatchObject({ status: "queued", held: false });
  });

  it("lifts a hold on its own after half an hour with memory at the resume mark, or after four hours (founder: holds are always temporary)", async () => {
    const floor = ((await t.state()) as FactoryState).config.minFreeMemoryPercent;
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      await t.enqueue("APP-2", "Plan", "reviewed");
      await t.harness.behavior.runCli(["hold", "APP-1", "APP-2"], { projectId: PROJECT });
      // Plenty of memory, but the squeeze was just now: it stays held.
      await t.enqueue("APP-3", "Goals", "reviewed");
      expect(await t.item("APP-1")).toMatchObject({ held: true });
      // Half an hour on, still under the resume mark: held.
      now = start + 31 * 60_000;
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = String(floor + 2);
      await t.harness.behavior.runCli(["cancel", "APP-3"], { projectId: PROJECT });
      expect(await t.item("APP-1")).toMatchObject({ held: true });
      // Back at the resume mark: both lift, and the paused stage carries on.
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
      await t.enqueue("APP-4", "Fixes", "reviewed");
      expect(await t.item("APP-1")).toMatchObject({ status: "running", held: false, heldAt: null });
      expect((await t.item("APP-2")).held).toBe(false);
      // Four hours lift a hold whatever memory says.
      await t.harness.behavior.runCli(["hold", "APP-4"], { projectId: PROJECT });
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = String(floor + 2);
      now += 4 * 60 * 60_000 + 1;
      await t.enqueue("APP-5", "Other", "reviewed");
      expect((await t.item("APP-4")).held).toBe(false);
    } finally {
      clock.mockRestore();
      process.env.SOLO_FACTOR_MEMORY_FREE_PERCENT = "80";
    }
  });

  it("keeps an explicit incident hold after the urgent ticket closes, while memory holds still expire", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      await t.enqueue("APP-2", "Plan", "reviewed");
      await t.harness.behavior.runCli(["hold", "APP-1", "--until-release"], { projectId: PROJECT });
      await t.harness.behavior.runCli(["hold", "APP-2"], { projectId: PROJECT });
      await t.enqueue("APP-9", "Urgent", "reviewed");

      clock.mockReturnValue(start + 5 * 60 * 60_000);
      await t.enqueue("APP-3", "Goals", "reviewed");
      expect(await t.item("APP-2")).toMatchObject({ held: false });
      expect(await t.item("APP-1")).toMatchObject({ status: "queued", held: true });
      await t.harness.behavior.runCli(["cancel", "APP-9"], { projectId: PROJECT });
      expect(await t.item("APP-1")).toMatchObject({ status: "queued", held: true });

      await t.harness.behavior.runCli(["hold", "APP-1", "--release"], { projectId: PROJECT });
      expect(await t.item("APP-1")).toMatchObject({ status: "running", held: false });
    } finally {
      clock.mockRestore();
    }
  });

  it("saves Factory messages for a paused thread until it has a slot again", async () => {
    await capAt(1);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const builder = (await t.item("APP-1")).threads.build!;
    await t.harness.behavior.runCli(["hold", "APP-1", "--until-release"], { projectId: PROJECT });
    await t.enqueue("APP-2", "Plan", "reviewed");
    const notify = (message: string) => t.harness.behavior.runCli(["message", "APP-1:build", message], { projectId: PROJECT });
    const sentBefore = t.sent.length;
    expect((await notify("Wait for preview promotion.")).stdout).toContain("when it resumes");
    expect(t.sent).toHaveLength(sentBefore);

    await t.harness.behavior.runCli(["hold", "APP-1", "--release"], { projectId: PROJECT });
    await notify("Preview promotion finished.");
    expect(t.sent).toHaveLength(sentBefore);
    await t.harness.behavior.runCli(["cancel", "APP-2"], { projectId: PROJECT });
    const delivered = t.sent.filter((entry) => entry.threadId === builder).at(-1);
    expect(delivered?.text).toMatch(/Carry on with APP-1[\s\S]*Wait for preview promotion\.[\s\S]*Preview promotion finished\./);
    expect(await t.item("APP-1")).toMatchObject({ status: "running", pausedMessages: [] });
  });

  it("runs blinded assessment for a builder: isolated packets, no keys, verdicts copied back", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    const packets = mkdtempSync(join(tmpdir(), "packets-"));
    writeFileSync(join(packets, "README.md"), "# Assessor brief");
    writeFileSync(join(packets, "p-001.md"), "packet one");
    writeFileSync(join(packets, "p-002.md"), "packet two");
    writeFileSync(join(packets, "..keys.json"), "{}");
    mkdirSync(join(packets, "verdicts"));
    writeFileSync(join(packets, "verdicts", "p-002.json"), '{"packet_id":"p-002"}');
    // As APP-1081 on 29 Nov: the builder asks the factory instead of starting a judge itself.
    const asked = await t.tool("factory_assess", "th_1", { packets_dir: packets });
    expect(String(asked)).toMatch(/1 packet\(s\): p-001/);
    const assessor = t.spawned.at(-1)!;
    expect(assessor).toMatchObject({ title: "Assessor" });
    expect((assessor as unknown as { pluginMetadata: { binding: { kind: string } } }).pluginMetadata.binding.kind).toBe("assessor");
    const workDir = /working folder is (\S+)\./.exec(assessor.prompt)![1]!;
    expect(readdirSync(workDir).sort()).toEqual(["README.md", "p-001.md", "verdicts"]);
    await t.emit("thread.idle", assessor.id, {
      thread: { ...makeThreadResponse({ id: assessor.id, projectId: PROJECT }), activeBackgroundCommandCount: 1 },
    });
    expect(t.archived).toEqual([]);
    expect(existsSync(join(packets, "verdicts", "p-001.json"))).toBe(false);
    // The assessor writes its verdict; when its turn ends, the factory copies it back and tells the builder.
    writeFileSync(join(workDir, "verdicts", "p-001.json"), '{"packet_id":"p-001"}');
    await t.emit("thread.idle", assessor.id);
    expect(existsSync(join(packets, "verdicts", "p-001.json"))).toBe(true);
    expect(readFileSync(join(packets, "verdicts", "p-002.json"), "utf8")).toBe('{"packet_id":"p-002"}');
    expect(t.sent.at(-1)).toMatchObject({ threadId: "th_1" });
    expect(t.sent.at(-1)!.text).toContain("1 verdict(s) copied");
    expect(t.archived).toEqual([assessor.id]);
    await t.emit("thread.idle", assessor.id);
    expect(t.archived).toEqual([assessor.id]);
    // Nothing left to judge: asking again says so.
    expect(String(await t.tool("factory_assess", "th_1", { packets_dir: packets }))).toMatch(/already has a verdict/);
  });

  describe("a reader chosen for one batch", () => {
    const packetsDir = () => {
      const packets = mkdtempSync(join(tmpdir(), "reader-"));
      writeFileSync(join(packets, "README.md"), "# Assessor brief");
      writeFileSync(join(packets, "p-001.md"), "packet one");
      return packets;
    };
    /** Write the provider's own session log, answer the packet and end the turn. */
    const finish = async (packets: string, session: string, log: { file: string; lines: unknown[] } | null) => {
      const assessor = t.spawned.at(-1)!;
      t.turnRows.set(assessor.id, [{ type: "thread/identity", seq: 1, createdAt: Date.now(), data: { providerThreadId: session } }] as never);
      if (log !== null) {
        const file = join(process.env.SOLO_FACTOR_USAGE_HOME!, log.file);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, log.lines.map((line) => JSON.stringify(line)).join("\n"));
      }
      const workDir = /working folder is (\S+)\./.exec(assessor.prompt)![1]!;
      writeFileSync(join(workDir, "verdicts", "p-001.json"), '{"packet_id":"p-001"}');
      await t.emit("thread.idle", assessor.id);
      return { said: t.sent.at(-1)!.text, record: JSON.parse(readFileSync(join(packets, "readers.jsonl"), "utf8").trim()) };
    };
    const assess = (packets: string, ...flags: string[]) =>
      t.harness.behavior.runCli(["assess", packets, ...flags], { projectId: PROJECT, threadId: "th_1" });

    it("starts exactly that model and records what its log says answered", async () => {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      await t.harness.behavior.runCli(["role", "code-review", "--provider", "claude-code", "--fallback-provider", "codex", "--fallback-model", "gpt-6.2-sol"], { projectId: PROJECT });
      const packets = packetsDir();
      const asked = await assess(packets, "--provider", "acp-droid", "--model", "gemini-4-neon", "--effort", "high", "--invented-packets");
      expect(asked.stdout).toContain("gemini-4-neon");
      expect(t.spawned.at(-1)).toMatchObject({ providerId: "acp-droid", model: "gemini-4-neon", reasoningLevel: "high" });
      const answer = { type: "message", message: { modelId: "gemini-4-neon", apiProvider: "google" } };
      const { said, record } = await finish(packets, "droid-1", { file: ".factory/sessions/-repo/droid-1.jsonl", lines: [{ type: "session_start" }, answer, answer] });
      expect(said).toContain("Read by gemini-4-neon (google) through acp-droid.");
      expect(record).toMatchObject({
        asked: { providerId: "acp-droid", model: "gemini-4-neon", effort: "high" },
        served: [{ model: "gemini-4-neon", servedBy: "google", calls: 2 }], confirmed: true, verdicts: ["p-001"],
      });
    });

    it("refuses Droid for real packets, named or as the assessor role's model 2", async () => {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      const started = t.spawned.length;
      const named = await assess(packetsDir(), "--provider", "acp-droid", "--model", "gemini-4-neon");
      expect(named.stderr).toContain("Droid may not read real packets");
      await t.harness.behavior.runCli(["role", "code-review", "--provider", "claude-code", "--fallback-provider", "acp-droid", "--fallback-model", "gemini-4-neon"], { projectId: PROJECT });
      expect((await assess(packetsDir())).stderr).toContain("Droid may not read real packets");
      expect(t.spawned).toHaveLength(started);
    });

    it("warns when another model answered, or when the log cannot say", async () => {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      const swapped = packetsDir();
      await assess(swapped, "--provider", "claude-code", "--model", "claude-opus-5-6");
      const line = (id: string, model: string) => ({ type: "assistant", message: { id, model } });
      const other = await finish(swapped, "claude-1", {
        file: ".claude/projects/-repo/claude-1.jsonl",
        lines: [line("m1", "claude-opus-5-6"), line("m1", "claude-opus-5-6"), line("m2", "claude-sonnet-5-6")],
      });
      expect(other.said).toMatch(/Reader not confirmed: claude-opus-5-6 was asked for.*claude-sonnet-5-6.*Do not count these verdicts/);
      expect(other.record).toMatchObject({ confirmed: false, served: [{ model: "claude-opus-5-6", calls: 1 }, { model: "claude-sonnet-5-6", calls: 1 }] });
      const unknown = packetsDir();
      await assess(unknown, "--provider", "codex", "--model", "gpt-6.2-sol", "--effort", "high");
      const lost = await finish(unknown, "codex-1", null);
      expect(lost.said).toContain("its log does not show which model answered");
      expect(lost.record).toMatchObject({ confirmed: false, served: [] });
    });

    it("reads the model from a Codex log and accepts a dated name", async () => {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      const packets = packetsDir();
      await assess(packets, "--provider", "codex", "--model", "gpt-6.2-sol", "--effort", "high");
      const { record } = await finish(packets, "codex-2", {
        file: ".codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-codex-2.jsonl",
        lines: [{ type: "turn_context", payload: { model: "gpt-6.2-sol-20261201" } }],
      });
      expect(record).toMatchObject({ confirmed: true, served: [{ model: "gpt-6.2-sol-20261201" }] });
    });

    it("needs the provider and model together", async () => {
      const packets = packetsDir();
      const before = t.spawned.length;
      for (const flags of [["--model", "gemini-4-neon"], ["--provider", "acp-droid"], ["--effort", "high"]]) {
        const refused = await assess(packets, ...flags);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toContain("Name both --provider and --model");
      }
      expect(t.spawned).toHaveLength(before);
    });
  });

  it("runs a stage's long command in a factory terminal and wakes the stage when it exits", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    // As APP-1084 on 28 Nov: a weekly replay started in the background died with the turn.
    const said = await t.tool("factory_background", "th_1", { command: "scripts/qa-run-with-dev-env.sh --expected-calls 40 replay", expected_minutes: 25 });
    expect(String(said)).toMatch(/keeps going after your turn ends/);
    expect(t.terminals).toHaveLength(1);
    expect(t.terminals[0]).toMatchObject({ id: "term_1", threadId: "th_1" });
    expect(t.terminals[0]!.command).toMatch(/^(?:export BB_CLI='[^']+'; )?export BB_THREAD_ID='th_1'; export FACTORY_QUEUE_EVENTS='[^']+\.log'; exec <\/dev\/null; scripts\/qa-run-with-dev-env\.sh --expected-calls 40 replay$/);
    expect((await t.item("APP-1")).waitingNote).toContain("about 25 min");
    // While it runs, nothing is stale and nothing is sent.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(t.sent.some((m) => m.text.includes("background command finished"))).toBe(false);
    t.terminalState.set("term_1", { status: "exited", exitCode: 1, text: "case 6 of 14 failed\n\u001b[31mFAIL\u001b[0m\n" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const woke = t.sent.find((m) => m.threadId === "th_1" && m.text.includes("Your background command finished"));
    expect(woke?.text).toContain("exit code 1");
    expect(woke?.text).toContain("case 6 of 14 failed");
    expect(woke?.text).not.toContain("\u001b");
    expect((await t.item("APP-1")).background).toBeNull();
  });

  it("a background command that asks a question gets no input, so it ends instead of waiting", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    // one ticket: a hidden "Allow? [y/n]" held a replay for 42 minutes.
    await t.tool("factory_background", "th_1", { command: "read answer || echo no-input", expected_minutes: 5 });
    const out = execFileSync("/bin/bash", ["-c", t.terminals.at(-1)!.command], { encoding: "utf8", input: "y\n" });
    expect(out).toContain("no-input");
  });

  it("a stage woken while its background command still runs goes back to waiting, not to stalled", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.tool("factory_background", "th_1", { command: "node scripts/ship-turn.mjs take", expected_minutes: 5 });
    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).waitingNote).toBeNull();
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Still in line." });
    await t.emit("thread.idle", "th_1", { lastAssistantText: "Still in line." });
    expect(t.sent.some((m) => m.text.includes("You stopped without reporting"))).toBe(false);
    expect((await t.item("APP-1")).waitingNote).toContain("ship-turn.mjs take");
    expect((await t.item("APP-1")).status).toBe("running");
  });

  it("wakes a stage once when its background command runs far past its expected time", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    // As one ticket on 5 Dec: the command never reported an exit and the build sat idle 13 hours.
    await t.tool("factory_background", "th_1", { command: "scripts/qa-run-with-dev-env.sh weekly", expected_minutes: 10 });
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + 41 * 60_000);
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      const woke = t.sent.filter((m) => m.threadId === "th_1" && m.text.includes("Your background command has run"));
      expect(woke).toHaveLength(1);
      expect(woke[0]!.text).toContain("against about 10 expected");
      // Nothing reported a queue, so the notice does not claim the command was let through.
      expect(woke[0]!.text).not.toContain("let through");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(t.sent.filter((m) => m.text.includes("Your background command has run"))).toHaveLength(1);
      expect((await t.item("APP-1")).background).toMatchObject({ overdueSent: true });
    } finally {
      clock.mockRestore();
    }
    expect(backgroundOverdueMs(10)).toBe(40 * 60_000);
    expect(backgroundOverdueMs(120)).toBe(240 * 60_000);
    expect(backgroundOverdueMs(null)).toBe(4 * 3600_000);
  });

  it("counts only time after a background command is let through toward overdue; queue time has its own limit", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    // As tonight (6 Dec): ten overdue notices were commands still queued for the dev QA turn or the local check gate.
    await t.tool("factory_background", "th_1", { command: "scripts/qa-run-with-dev-env.sh weekly", expected_minutes: 10 });
    const events = /FACTORY_QUEUE_EVENTS='([^']+)'/.exec(t.terminals[0]!.command)![1]!;
    const real = Date.now();
    const at = (minutes: number) => real + minutes * 60_000;
    let now = at(41);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const notices = () => t.sent.filter((m) => m.threadId === "th_1" && m.text.startsWith("Your background command"));
    try {
      // Queued 35 minutes, then working 6: not overdue, though 41 minutes have passed.
      writeFileSync(events, `queued ${at(0)} waiting for the dev QA turn\nadmitted ${at(35)}\n`);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(notices()).toHaveLength(0);
      // Still queued two hours later: within the queue limit, so still quiet.
      writeFileSync(events, `queued ${at(0)} waiting for the dev QA turn\n`);
      now = at(150);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(notices()).toHaveLength(0);
      // Past three hours queued, the stage is woken once, told what it waits for.
      now = at(181);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(notices()).toHaveLength(1);
      expect(notices()[0]!.text).toContain("has waited 181 minutes to start (waiting for the dev QA turn)");
    } finally {
      clock.mockRestore();
      rmSync(events, { force: true });
    }
    // Nested waits count once; a wait still open counts up to now.
    expect(queueTime("queued 1000 turn\nqueued 2000 memory\nadmitted 5000\nqueued 9000 ci\n", 10_000)).toEqual({ totalMs: 5000, currentMs: 1000, reason: "ci" });
    expect(queueTime("", 10_000)).toEqual({ totalMs: 0, currentMs: 0, reason: null });
    // A waiter that died in line is not still waiting.
    const only = (...pids: number[]) => (pid: number) => pids.includes(pid);
    const cutOff = "queued 1000 turn [pid 11]\n";
    expect(queueTime(cutOff, 10_000, only(11))).toEqual({ totalMs: 9000, currentMs: 9000, reason: "turn" });
    expect(queueTime(cutOff, 10_000, only())).toEqual({ totalMs: 0, currentMs: 0, reason: null });
    // Its retry queues and is let through: the first wait ends where the retry began.
    expect(queueTime(`${cutOff}queued 4000 turn [pid 12]\nadmitted 6000 [pid 12]\n`, 10_000, only(12))).toEqual({ totalMs: 5000, currentMs: 0, reason: null });
    // Another process being let through does not end a live one's wait; overlap counts once.
    expect(queueTime("queued 1000 turn [pid 11]\nqueued 2000 ci [pid 12]\nadmitted 3000 [pid 12]\n", 10_000, only(11, 12))).toEqual({ totalMs: 9000, currentMs: 9000, reason: "turn" });
  });

  it("tells the Mechanic each new line the project's watch command prints, once, and the Architect only without a Mechanic", async () => {
    // As 6 Dec 2026: the dev QA turn sat idle with eleven waiters three times and nobody saw it for minutes.
    const config = ((await t.state()) as FactoryState).config;
    const flag = join(mkdtempSync(join(tmpdir(), "watch-")), "stalled");
    writeFileSync(flag, "Dev QA turn stalled since 09:40: nothing held, 11 waiting.\n");
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, watchCommand: `cat ${flag} 2>/dev/null || true` } });
    const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const told = t.sent.filter((m) => m.text.startsWith("Factory watch:"));
    // Sent once, though the command printed the same line on every run.
    expect(told).toHaveLength(1);
    expect(told[0]!.threadId).toBe(architect.threadId);
    expect(told[0]!.text).toContain("nothing held, 11 waiting");
    // Queue traffic belongs to the Mechanic.
    const mechanic = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "mechanic" });
    writeFileSync(flag, "Dev QA turn held 70 min by a dead process.\n");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const next = t.sent.filter((m) => m.text.startsWith("Factory watch:") && m.text.includes("dead process"));
    expect(next.map((m) => m.threadId)).toEqual([mechanic.threadId]);
    rmSync(flag, { force: true });
  });

  it("shows a ticket's cost line from the project's ticket cost command, or nothing", async () => {
    // Founder: the shipped-ticket note should say what its dev QA cost.
    await t.enqueue("APP-7", "A", "reviewed");
    const item = await t.item("APP-7");
    expect(await t.rpc("ticketCost", { itemId: item.id })).toEqual({ text: null });
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, ticketCostCommand: `printf '\\n Dev QA $%s for %s\\nsecond line\\n' 4.20` } });
    expect(await t.rpc("ticketCost", { itemId: item.id })).toEqual({ text: "Dev QA $4.20 for APP-7" });
  });

  it("reads the Performance page from the agents' logs, the tickets and the project's list of fixes", async () => {
    // Founder: what merges, what it took in tokens, and how often users' data is fixed by hand.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "performance-")));
    const before = process.env.SOLO_FACTOR_USAGE_HOME;
    process.env.SOLO_FACTOR_USAGE_HOME = join(root, "home");
    try {
      const fixture = join(process.cwd(), "tests/fixtures/performance.mjs");
      execFileSync(process.execPath, [fixture, join(root, "home"), join(root, "tickets"), basename(process.cwd())]);
      await t.harness.behavior.runCli(["tickets-config", "--path", join(root, "tickets"), "--prefix", "PERF"], { projectId: PROJECT });
      type Read = { kind: string; page: { merged: { tokens: number }[]; fixes: { what: string }[] | null; problems: string[] } };
      const plain = await t.rpc<Read>("performance", { projectId: PROJECT });
      expect(plain.page.merged.map((one) => one.tokens)).toEqual(Array(24).fill(2_000_000));
      expect(plain.page.fixes).toBeNull();
      await t.harness.behavior.runCli(["config", "--fixes-command", `node '${fixture}' --fixes`], { projectId: PROJECT });
      expect((await t.rpc<Read>("performance", { projectId: PROJECT })).page.fixes?.map((fix) => fix.what)).toEqual(["cleo profile note", "ben week", "ada race date"]);
      await t.harness.behavior.runCli(["config", "--fixes-command", "exit 1"], { projectId: PROJECT });
      expect((await t.rpc<Read>("performance", { projectId: PROJECT })).page).toMatchObject({ fixes: null, qa: null, problems: ["The list of user fixes could not be read."] });
      await t.harness.behavior.runCli(["config", "--qa-spend-command", `node '${fixture}' --qa`], { projectId: PROJECT });
      const { page } = await t.rpc<{ page: { qa: { credits: number; paid: number }[] } }>("performance", { projectId: PROJECT });
      expect([page.qa.length, page.qa.at(-1)]).toEqual([41, expect.objectContaining({ credits: 1.25, paid: 3 })]);
    } finally {
      if (before === undefined) delete process.env.SOLO_FACTOR_USAGE_HOME;
      else process.env.SOLO_FACTOR_USAGE_HOME = before;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not count a stage waiting on its background command toward the running cap", async () => {
    const config = ((await t.state()) as FactoryState).config;
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, maxRunningStages: 1 } });
    await t.enqueue("APP-1", "A", "reviewed");
    await t.enqueue("APP-2", "B", "reviewed");
    expect((await t.item("APP-2")).status).toBe("queued");
    // As one ticket on 5 Dec: a stage holding a long deploy wait kept another ticket from starting.
    await t.tool("factory_background", (await t.item("APP-1")).threads.build!, { command: "scripts/deploy-edge-functions.sh orders", expected_minutes: 30 });
    expect((await t.item("APP-2")).status).toBe("running");
  });

  it("keeps a waiting ticket at the same stage by name when its pipeline changes", () => {
    // As one ticket on 5 Dec: planned's Build (index 1) became reviewed's Code review.
    expect(remapStage(DEFAULT_CONFIG, { pipeline: "planned", stageIndex: 1 }, "reviewed")).toBe(0);
    expect(remapStage(DEFAULT_CONFIG, { pipeline: "planned", stageIndex: 0 }, "reviewed")).toBe(0);
    expect(remapStage(DEFAULT_CONFIG, { pipeline: "reviewed", stageIndex: 1 }, "planned")).toBe(2);
    expect(remapStage(DEFAULT_CONFIG, { pipeline: "planned", stageIndex: 2 }, "planned")).toBe(2);
  });

  it("resumes a stage and a standing agent whose turns the restart interrupted, instead of failing them", async () => {
    process.env.SOLO_FACTOR_RESUME_DELAY_MS = "0";
    try {
      await t.enqueue("APP-1", "Checkout", "reviewed");
      await t.emit("thread.active", "th_1");
      const architect = await t.rpc<{ threadId: string }>("startAgent", { projectId: PROJECT, agentId: "architect" });
      const before = t.sent.length;
      await t.emit("thread.failed", "th_1", { error: "Thread interrupted because the host daemon disconnected" });
      await t.emit("thread.failed", architect.threadId, { error: "Thread interrupted because the host daemon disconnected" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await t.item("APP-1")).status).toBe("running");
      expect((await t.state()).inbox).toEqual([]);
      const resumed = t.sent.slice(before).filter((m) => m.text.includes("The machine restarted and cut off your last turn"));
      expect(resumed.map((m) => m.threadId).sort()).toEqual(["th_1", architect.threadId].sort());
      expect(resumed[0]!.text).toContain("restart any background job");
      // A run of interruptions (their internet down) sends one note, not one per attempt.
      for (let n = 0; n < 5; n += 1) await t.emit("thread.failed", "th_1", { error: "Thread interrupted because the host daemon disconnected" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(t.sent.slice(before).filter((m) => m.threadId === "th_1" && m.text.includes("The machine restarted"))).toHaveLength(1);
      // A real failure still fails.
      await t.emit("thread.failed", "th_1", { error: "provider crashed" });
      expect((await t.item("APP-1")).status).toBe("failed");
    } finally {
      delete process.env.SOLO_FACTOR_RESUME_DELAY_MS;
    }
  });

  it("reminds a stage whose turn the restart cut off to carry on", async () => {
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.emit("thread.active", "th_1");
    expect((await t.item("APP-1")).working).toBe(true);
    // The Mac reboots: the agent's turn is gone, bb has it idle, and no idle event ever came.
    process.env.SOLO_FACTOR_RESUME_DELAY_MS = "0";
    try {
      const before = t.sent.length;
      const reloaded = await t.harness.lifecycle.reload(plugin);
      t.harness = reloaded.harness;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(t.sent.slice(before)).toEqual([expect.objectContaining({ threadId: "th_1", text: expect.stringContaining("Otherwise continue the work") })]);
      const state = (await reloaded.harness.behavior.callRpc("state", { projectId: PROJECT })) as FactoryState;
      expect(state.items[0]).toMatchObject({ key: "APP-1", status: "running", working: false });
    } finally {
      delete process.env.SOLO_FACTOR_RESUME_DELAY_MS;
    }
  });
});

describe("the project's Run command", () => {
  it("reads the plain form and Conductor's table form, preferring the table marked default", () => {
    expect(parseRunCommand('[scripts]\nsetup = "./setup.sh"\nrun = "npm run dev"\n')).toBe("npm run dev");
    expect(
      parseRunCommand('[scripts.run.web]\ncommand = "npm run web"\n\n# the phone build\n[scripts.run.run]\ncommand = "npm run dev"\ndefault = true\n'),
    ).toBe("npm run dev");
    expect(parseRunCommand('[scripts.run.web]\ncommand = "npm run web"\n[scripts.run.ios]\ncommand = "npm run ios"\n')).toBe("npm run web");
  });

  it("reads main's pre-run step and builds the prefix that runs it in the workspace first", () => {
    expect(parsePreRun('[scripts]\nsetup = "./s.sh"\npre_run = "./scripts/run-prepare.sh"\n\n[scripts.run.run]\ncommand = "npm run dev"\n')).toBe("./scripts/run-prepare.sh");
    expect(parsePreRun('[scripts.run.run]\ncommand = "npm run dev"\n')).toBeNull();
    expect(preRunPrefix("/Users/g/app", "./scripts/run-prepare.sh")).toBe(`'/Users/g/app/scripts/run-prepare.sh' "$PWD" && export RUN_PRE_RUN_DONE=1 && `);
  });

  it("reads the phone link a Run leaves, and refuses anything that is not an app or web link", () => {
    const link = "acme-dev://expo-development-client/?url=http%3A%2F%2F100.64.0.9%3A8081";
    expect(parseRunLink(`${link}\n`)).toBe(link);
    expect(parseRunLink("https://example.test:8443/x\nsecond line")).toBe("https://example.test:8443/x");
    for (const bad of ["", "  \n", "javascript://x/%0Aalert(1)", "data://x/y", "file:///etc/passwd", "acme-dev:/no-host", "a b://c", "notalink"]) {
      expect(parseRunLink(bad)).toBeNull();
    }
  });

  it("finds nothing in a file with no run command, even when a prompt's text looks like one", () => {
    expect(parseRunCommand('[scripts]\nsetup = "./setup.sh"\n\n[prompts]\ncode_review = """Use the skill.\nrun = "not this"\n"""\n')).toBeNull();
  });
});

describe("tickets", () => {
  /** A vault with a Tickets folder, committed by a stand-in for scripts/vault-sync.sh. */
  function vault() {
    const root = mkdtempSync(join(tmpdir(), "vault-"));
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start"]);
    mkdirSync(join(root, "Tickets"));
    const sync = join(root, "..", `${root.split("/").at(-1)}-sync.sh`);
    writeFileSync(sync, '#!/bin/sh\nmsg="$2"; shift 3\ngit add -- "$@" && git -c user.email=t@t -c user.name=t commit -q -m "$msg" -- "$@"\n', { mode: 0o755 });
    return { root, tickets: join(root, "Tickets"), sync };
  }
  const log = (root: string) => execFileSync("git", ["-C", root, "log", "--format=%s", "-n", "5"], { encoding: "utf8" }).trim().split("\n");
  const toolNames = async (binding: Record<string, string>) =>
    ((await t.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata: { binding }, project: { id: PROJECT, kind: "standard", name: "Acme", gitRemoteUrl: null } } as never)))?.tools ?? []).map((tool: { name: string }) => tool.name);

  it("rejects blank lane titles before starting work", async () => {
    for (const title of ["", "  \t "]) {
      const result = await t.harness.behavior.runCli(["enqueue", "APP-1", title], { projectId: PROJECT });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/title/i);
    }
    expect((await t.state()).items).toHaveLength(0);
    expect(t.spawned).toHaveLength(0);
  });

  it("restores only a blank lane title from the ticket without touching the running stage or its clock", async () => {
    const v = vault();
    const cli = (...args: string[]) => t.harness.behavior.runCli(args, { projectId: PROJECT });
    await cli("tickets-config", "--path", v.tickets, "--prefix", "APP");
    await cli("ticket", "new", "--type", "bug", "--priority", "high", "--title", "Home keeps Send visible");
    await cli("enqueue", "APP-1", "Custom label", "--pipeline", "planned");
    const before = (await t.state()).items[0]!;
    expect(before.status).toBe("running");
    const count = t.spawned.length;
    expect((await cli("restore-title", "APP-1")).exitCode).not.toBe(0);
    expect((await t.state()).items[0]).toEqual(before);
    t.host.bb.storage.database().prepare(`UPDATE items SET data = json_set(data, '$.title', '') WHERE id = ?`).run(before.id);
    expect((await cli("restore-title", "APP-1")).exitCode).toBe(0);
    expect((await t.state()).items).toEqual([{ ...before, title: "Home keeps Send visible" }]);
    expect(t.spawned).toHaveLength(count);
  });

  it("offers the ticket tools only once the project keeps its tickets here", async () => {
    const v = vault();
    const architect = { kind: "agent", agentId: "architect", projectId: PROJECT };
    expect(await toolNames(architect)).not.toContain("factory_ticket_new");
    const cli = await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--sync-command", v.sync, "--prefix", "APP"], { projectId: PROJECT });
    expect(cli.exitCode).toBe(0);
    expect(await toolNames(architect)).toEqual(expect.arrayContaining(["factory_ticket_new", "factory_ticket_read", "factory_ticket_update", "factory_ticket_comment"]));
    expect(await toolNames({ kind: "stage", itemId: "itm_1", stage: "build" })).toContain("factory_ticket_update");
  });

  it("lets the Architect file, a stage change and note, and the CLI order tickets, signing each change and committing it to the vault", async () => {
    const v = vault();
    await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--sync-command", v.sync, "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    expect(await t.tool("factory_ticket_new", architect, { type: "bug", title: "Checkout approves for the user", priority: "high", product_impact: "Today: words approve.", project: "Coaching intelligence" })).toBe("Filed APP-1: Checkout approves for the user");
    expect(await t.tool("factory_ticket_new", architect, { type: "feature", title: "Second", priority: "high", blocked_by: ["APP-1"] })).toContain("APP-2");
    expect(await t.tool("factory_ticket_new", architect, { type: "chore", title: "Bad blocker", priority: "low", blocked_by: ["APP-99"] })).toContain("No ticket APP-99");

    await t.enqueue("APP-1", "Checkout");
    const stage = t.spawned.at(-1)!.id;
    await t.tool("factory_ticket_comment", stage, { key: "APP-1", text: "Plan written." });
    expect(await t.tool("factory_ticket_update", stage, { key: "APP-2", unblock_from: ["APP-1"], priority: "urgent" })).toContain("APP-2  filed · urgent · feature");

    const read = await t.tool("factory_ticket_read", architect, { key: "app-1" });
    expect(read).toContain("## Product impact\n\nToday: words approve.");
    expect(read).toContain("Architect: Filed (bug, high).");
    expect(read).toContain("Plan: Plan written.");
    expect(await t.tool("factory_ticket_read", architect, {})).toContain("APP-2  filed · urgent · feature  Second");
    expect((await t.tool("factory_ticket_read", architect, { key: "APP-2" }))).toContain("Plan (APP-1): no longer blocked by APP-1.");

    const made = await t.harness.behavior.runCli(["ticket", "new", "--type", "bug", "--title", "Third", "--priority", "high"], { projectId: PROJECT });
    expect(made.stdout).toBe("APP-3");
    await t.harness.behavior.runCli(["ticket", "rank", "APP-3", "--before", "APP-1"], { projectId: PROJECT });
    const list = await t.harness.behavior.runCli(["ticket", "list", "--json"], { projectId: PROJECT });
    expect(JSON.parse(list.stdout!).tickets.map((ticket: { key: string }) => ticket.key)).toEqual(["APP-2", "APP-3", "APP-1"]);
    const set = await t.harness.behavior.runCli(["ticket", "set", "APP-3", "--status", "done", "--pr", "#2240", "--as", "Founder"], { projectId: PROJECT });
    expect(set.stdout).toContain("done · high");
    expect((await t.harness.behavior.runCli(["ticket", "list"], { projectId: PROJECT })).stdout).not.toContain("APP-3");
    expect((await t.harness.behavior.runCli(["ticket", "set", "APP-3", "--status", "doing"], { projectId: PROJECT })).stderr).toContain("status must be one of");

    // The commit is batched and runs a shell; poll rather than sleep a fixed time (a loaded machine took over 300 ms).
    const clean = () => log(v.root).join("\n").includes("Tickets: ") && execFileSync("git", ["-C", v.root, "status", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }) === "";
    for (let waited = 0; waited < 10_000 && !clean(); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(clean()).toBe(true);
  });

  it("serves the Backlog page: rows without bodies, live state from the lanes, the founder's edits and drags", async () => {
    expect(await t.rpc("tickets", { projectId: PROJECT })).toMatchObject({ enabled: false, tickets: [] });
    const v = vault();
    await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--prefix", "APP"], { projectId: PROJECT });
    for (const [title, priority] of [["One", "high"], ["Two", "high"], ["Three", "normal"]] as const) {
      await t.harness.behavior.runCli(["ticket", "new", "--type", "bug", "--title", title, "--priority", priority], { projectId: PROJECT });
    }
    await capAt(1);
    await t.enqueue("APP-1", "Checkout", "reviewed");
    await t.enqueue("APP-2", "Checkout", "reviewed");
    type Rows = { tickets: { key: string; status: string; priority: string; body?: string }[]; live: Record<string, { state: string; label: string }> };
    const rows = await t.rpc<Rows>("tickets", { projectId: PROJECT });
    expect(rows.tickets.map((ticket) => ticket.key)).toEqual(["APP-1", "APP-2", "APP-3"]);
    expect(rows.tickets[0]).not.toHaveProperty("body");
    expect(rows.live["APP-1"]).toMatchObject({ state: "in-progress", label: "Execution" });
    expect(rows.live["APP-2"]).toMatchObject({ state: "queued", label: "Next up in Checkout" });
    expect(rows.live["APP-3"]).toBeUndefined();

    await t.harness.behavior.runCli(["ticket", "new", "--type", "chore", "--title", "Old", "--priority", "low", "--status", "done"], { projectId: PROJECT });
    expect((await t.rpc<Rows & { closedCounts: Record<string, number> }>("tickets", { projectId: PROJECT })).closedCounts).toEqual({ done: 1, canceled: 0 });
    expect((await t.rpc<Rows>("tickets", { projectId: PROJECT })).tickets.map((ticket) => ticket.key)).not.toContain("APP-4");
    expect((await t.rpc<Rows>("tickets", { projectId: PROJECT, closed: true })).tickets.map((ticket) => ticket.key)).toContain("APP-4");
    await t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-3", title: "Three, renamed" });
    // Dropped before APP-1, APP-3 joins its group (normal → high) and goes first.
    await t.rpc("ticketMove", { projectId: PROJECT, key: "APP-3", before: "APP-1" });
    await t.rpc("ticketMove", { projectId: PROJECT, key: "APP-2", move: "up" });
    const after = await t.rpc<Rows>("tickets", { projectId: PROJECT });
    expect(after.tickets.map((ticket) => `${ticket.key}:${ticket.priority}`)).toEqual(["APP-3:high", "APP-2:high", "APP-1:high"]);
    const detail = await t.rpc<{ ticket: { title: string; activity: string[] }; plan: string | null; live: unknown }>("ticket", { projectId: PROJECT, key: "APP-3" });
    expect(detail.ticket.title).toBe("Three, renamed");
    expect(detail.ticket.activity.slice(-2).map((entry) => entry.replace(/^\S+ /, ""))).toEqual(['Founder: title "Three, renamed".', "Founder: priority normal → high."]);
    expect(detail.plan).toBeNull();
    writeFileSync(join(v.tickets, "APP-3 - Three", "plan.md"), "# Plan\n\nBranch: `x`\n");
    expect((await t.rpc<{ plan: string }>("ticket", { projectId: PROJECT, key: "APP-3" })).plan).toContain("# Plan");
  });

  it("files backlog tickets in a configured category through the tool and the CLI, and the board's drops set category and priority", async () => {
    const v = vault();
    await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    expect(await t.tool("factory_ticket_new", architect, { type: "bug", title: "No category", priority: "low", status: "backlog" })).toContain("needs a category: ideas (Ideas), product (Product backlog), bugs (Bugs & tech debt)");
    expect(await t.tool("factory_ticket_new", architect, { type: "bug", title: "Debt", priority: "low", status: "backlog", category: "bugs" })).toContain("APP-1");
    expect((await t.harness.behavior.runCli(["ticket", "new", "--type", "feature", "--title", "Idea", "--priority", "low", "--status", "backlog", "--category", "ideas"], { projectId: PROJECT })).stdout).toBe("APP-2");
    expect((await t.harness.behavior.runCli(["ticket", "set", "APP-2", "--category", "nowhere"], { projectId: PROJECT })).stderr).toContain("category must be one of");
    // The categories come from the Factory config: a renamed or added one applies at once.
    const { config } = await t.state();
    await t.rpc("saveConfig", { projectId: PROJECT, config: { ...config, backlogCategories: [...config.backlogCategories, { id: "research", label: "Research" }] } });
    await t.tool("factory_ticket_update", architect, { key: "APP-2", category: "research" });
    // Dropped on the High row's Ideas cell, APP-1 takes that category and priority.
    await t.rpc("ticketMove", { projectId: PROJECT, key: "APP-1", into: { priority: "high", shelf: "ideas" } });
    // Dropped onto APP-1's card, APP-2 takes its category and priority, and goes before it.
    await t.rpc("ticketMove", { projectId: PROJECT, key: "APP-2", before: "APP-1" });
    type Rows = { tickets: { key: string; status: string; priority: string; shelf: string | null }[]; categories: { id: string }[] };
    const data = await t.rpc<Rows>("tickets", { projectId: PROJECT });
    expect(data.tickets.map((row) => `${row.key}:${row.status}:${row.priority}:${row.shelf}`)).toEqual(["APP-2:backlog:high:ideas", "APP-1:backlog:high:ideas"]);
    expect(data.categories.map((category) => category.id)).toEqual(["ideas", "product", "bugs", "research"]);
  });

  it("saves the founder's body edit from the panel, keeping activity added meanwhile, and refuses it when the body changed since they opened it", async () => {
    const v = vault();
    await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["ticket", "new", "--type", "bug", "--title", "Text", "--priority", "high", "--body", "## Product impact\n\nFirst."], { projectId: PROJECT });
    type Detail = { ticket: { body: string; activity: string[] } };
    const opened = (await t.rpc<Detail>("ticket", { projectId: PROJECT, key: "APP-1" })).ticket.body;
    // An agent comments while they edits: their save still goes through and the comment stays.
    await t.harness.behavior.runCli(["ticket", "note", "APP-1", "Agent note while they edits.", "--as", "Architect"], { projectId: PROJECT });
    await t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-1", body: "## Product impact\n\nSecond, from the panel.", expectedBody: opened });
    const after = (await t.rpc<Detail>("ticket", { projectId: PROJECT, key: "APP-1" })).ticket;
    expect(after.body).toBe("## Product impact\n\nSecond, from the panel.");
    expect(after.activity.join("\n")).toContain("Architect: Agent note while they edits.");
    expect(after.activity.at(-1)).toContain("Founder: body updated.");
    // An agent rewrites the body while they edit an older copy: their save is refused and nothing is lost.
    await t.harness.behavior.runCli(["ticket", "set", "APP-1", "--body", "## Product impact\n\nAgent's rewrite.", "--as", "Architect"], { projectId: PROJECT });
    await expect(t.rpc("ticketUpdate", { projectId: PROJECT, key: "APP-1", body: "## Product impact\n\nThird.", expectedBody: after.body })).rejects.toThrow(/changed since you opened it/);
    expect((await t.rpc<Detail>("ticket", { projectId: PROJECT, key: "APP-1" })).ticket.body).toBe("## Product impact\n\nAgent's rewrite.");
  });

  it("replaces a ticket's body through the tool and the CLI, and notes from a file, keeping Activity intact", async () => {
    const v = vault();
    await t.harness.behavior.runCli(["tickets-config", "--path", v.tickets, "--prefix", "APP"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "architect", "Morning."], { projectId: PROJECT });
    const architect = t.spawned.at(-1)!.id;
    await t.tool("factory_ticket_new", architect, { type: "improvement", title: "Pilots", priority: "normal", product_impact: "First." });
    expect(await t.tool("factory_ticket_update", architect, { key: "APP-1", body: "## Product impact\n\nSecond." })).toContain("APP-1");
    expect(await t.tool("factory_ticket_update", architect, { key: "APP-1", body: "x\n\n## Activity\n\n- forged" })).toContain("cannot contain an ## Activity heading");
    const file = join(v.root, "..", `${v.root.split("/").at(-1)}-body.md`);
    writeFileSync(file, "## Product impact\n\nThird, from a file.\n");
    await t.harness.behavior.runCli(["ticket", "set", "APP-1", "--body-file", file, "--as", "Trace review"], { projectId: PROJECT });
    const receipt = join(v.root, "..", `${v.root.split("/").at(-1)}-receipt.md`);
    writeFileSync(receipt, "Review complete.\n\n## Independent code review\n\n<!-- factory-review:v1 {} -->\n");
    await t.harness.behavior.runCli(["ticket", "note", "APP-1", "--text-file", receipt, "--as", "Code review"], { projectId: PROJECT });
    const shown = (await t.harness.behavior.runCli(["ticket", "show", "APP-1"], { projectId: PROJECT })).stdout!;
    expect(shown).toContain("Third, from a file.");
    expect(shown).not.toContain("Second.");
    expect(shown).toContain("Architect: body updated.");
    expect(shown).toContain("Trace review: body updated.");
    expect(shown).toContain("- 2026");
    expect(shown).toMatch(/Code review: Review complete\.\n\n  ## Independent code review\n\n  <!-- factory-review:v1 \{\} -->/);
  });

});

describe("bundled skills", () => {
  it("ships a skill folder for every skill the plugin hands to a thread, named as its frontmatter says", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const folders = readdirSync(new URL("../skills", import.meta.url)).filter((name) => !name.startsWith("."));
    for (const folder of folders) {
      const text = readFileSync(new URL(`../skills/${folder}/SKILL.md`, import.meta.url), "utf8");
      expect(text).toMatch(new RegExp(`^---\\nname: ${folder}\\n`));
    }
    // Every skill a default stage prompt names is one the plugin ships.
    const { config } = await t.state();
    for (const stage of Object.values(config.stages)) {
      for (const [, name] of stage.prompt.matchAll(/`(factory-[a-z-]+)` skill/g)) expect(folders).toContain(name);
    }
  });
});

describe("telling the Architect the factory has room", () => {
  // Monday 7 Dec 2026, 10:00 local; the low spell began just over the window ago.
  const monday = new Date(2026, 11, 7, 10).getTime();
  const base = {
    now: monday,
    running: 1,
    lowSince: monday - CAPACITY_LOW_MS - 60_000,
    nudgedAt: null,
    ready: 0,
    founderLanes: ["Checkout (APP-1134)", "Onboarding (APP-838)"],
    unplanned: [
      { key: "APP-1220", priority: "low", status: "backlog", type: "bug" },
      { key: "APP-1219", priority: "normal", status: "backlog", type: "bug" },
      { key: "APP-1221", priority: "high", status: "filed", type: "small-bug" },
    ],
  };

  it("carries the facts: running count, founder waits, ready buffer, unplanned tickets by priority", () => {
    const text = capacityNudge(base)!;
    expect(text).toContain("1 agent working for 21 min, and 0 tickets planned, queued and free to start.");
    expect(text).toContain("Waiting on the founder: Checkout (APP-1134), Onboarding (APP-838).");
    expect(text).toContain("Filed with no plan: APP-1221 (high, small bug).");
    expect(text).toContain("Backlog bugs with no plan: APP-1219 (normal), APP-1220 (low).");
  });

  it("stays quiet while the factory is busy, briefly low, fills itself, has nothing to plan, or was just told", () => {
    expect(capacityNudge({ ...base, running: 3, lowSince: null, unplanned: base.unplanned.filter((t) => t.status === "backlog") })).toBeNull();
    expect(capacityNudge({ ...base, ready: 1, lowSince: monday - CAPACITY_LOW_MS + 60_000 })).toBeNull();
    expect(capacityNudge({ ...base, ready: 3 })).toBeNull();
    // (ready: 1 above keeps these on the roomy path, away from the urgent one.)
    expect(capacityNudge({ ...base, unplanned: [] })).toBeNull();
    expect(capacityNudge({ ...base, ready: 1, nudgedAt: monday - CAPACITY_NUDGE_MS + 60_000 })).toBeNull();
    expect(capacityNudge({ ...base, nudgedAt: monday - CAPACITY_NUDGE_MS - 60_000 })).not.toBeNull();
    // However busy, nothing ready and a high filed ticket unplanned is worth a note.
    expect(capacityNudge({ ...base, running: 5, lowSince: null })).toContain("5 agents working, and 0 tickets");
    expect(capacityNudge({ ...base, running: 2, paused: 8, lowSince: monday })).toContain(
      "2 agents working (8 more stages paused on a background command such as CI, a deploy or a QA run; those hold no slot), and 0 tickets",
    );
    expect(capacityNudge({ ...base, running: 5, lowSince: null, ready: 1 })).toBeNull();
    // At the running limit (the founder lowered it for memory) nothing more can start: no note.
    expect(capacityNudge({ ...base, running: 4, cap: 4, lowSince: null })).toBeNull();
  });
});

describe("founder conversations", () => {
  it("persists channel order per project and appends new channels", async () => {
    const channelIds = async (projectId = PROJECT) =>
      (await t.rpc<{ channels: { id: string }[] }>("conversations", { projectId })).channels.map(({ id }) => id);
    const original = await channelIds();
    expect(await t.rpc("moveChannel", { projectId: PROJECT, channelId: original[0], direction: "up" })).toBe(false);
    expect(await t.rpc("moveChannel", { projectId: PROJECT, channelId: original[1], direction: "up" })).toBe(true);
    expect(await channelIds()).toEqual([original[1], original[0], ...original.slice(2)]);
    expect(await channelIds("another-project")).toEqual(original);
    const created = await t.rpc<{ id: string }>("createChannel", { projectId: PROJECT, name: "AAA new channel" });
    expect((await channelIds()).at(-1)).toBe(created.id);
    await expect(t.rpc("moveChannel", { projectId: "another-project", channelId: created.id, direction: "up" })).rejects.toThrow("Channel not found");
    expect(await t.rpc("moveChannel", { projectId: PROJECT, channelId: original[1], direction: "down" })).toBe(true);
    expect(await channelIds()).toEqual([...original, created.id]);
  });

  it("moves a channel to a drop target or the end without changing another project's order", async () => {
    const channelIds = async (projectId = PROJECT) =>
      (await t.rpc<{ channels: { id: string }[] }>("conversations", { projectId })).channels.map(({ id }) => id);
    const original = await channelIds();
    const created = await t.rpc<{ id: string }>("createChannel", { projectId: PROJECT, name: "Drag test" });
    const drop = (channelId: string, beforeId: string | null) =>
      t.rpc("moveChannelBefore", { projectId: PROJECT, channelId, beforeId });

    expect(await drop(created.id, original[0])).toBe(true);
    expect(await channelIds()).toEqual([created.id, ...original]);
    expect(await drop(created.id, original[0])).toBe(false);
    expect(await drop(created.id, created.id)).toBe(false);
    await expect(drop(created.id, "missing")).rejects.toThrow();
    expect(await channelIds()).toEqual([created.id, ...original]);
    expect(await drop(created.id, null)).toBe(true);
    expect(await channelIds()).toEqual([...original, created.id]);
    expect(await channelIds("another-project")).toEqual(original);
  });

  it("keeps threaded replies and unread state, sorts by activity, and preserves renamed titles", async () => {
    const projectId = PROJECT;
    const initial = await t.rpc<{ channels: { id: string }[]; agents: { id:string }[] }>("conversations", { projectId });
    expect(initial.channels.map(({ id }) => id)).toContain("improving-the-factory");
    expect(initial.agents.map(({ id }) => id)).toContain("adviser");
    expect(initial.agents.map(({ id }) => id)).not.toContain("deployer");
    expect(initial.agents.map(({ id }) => id)).not.toContain("integrator");
    expect((await t.state()).agents.map(agent => agent.agentId)).toEqual(expect.arrayContaining(["deployer", "integrator"]));
    const { id: channelId } = await t.rpc<{ id: string }>("createChannel", { projectId, name: "Quality" });
    const send = (text: string, agents: string[], topicId: string | null = null) =>
      t.rpc<{ topicId: string }>("sendDiscussion", { projectId, channelId, topicId, text, agents });
    await expect(send("Stale recipient selection", ["architect", "deployer"])).rejects.toThrow("recipient");
    expect(t.sent).toHaveLength(0);
    const first = await send("How much does waiting affect QA?", ["architect", "adviser"]);
    const second = await send("A separate observation.", []);
    const detail = () => t.rpc<{ title: string | null; unread: boolean; posts: { id: string; author: string; text: string }[]; deliveries: {id: string; agent: string; status: string}[] }>("discussion", { projectId, ...first });
    const pending = await detail();
    expect(pending.title).toBeNull();
    expect(pending.deliveries).toHaveLength(2);
    expect(t.sent.filter(({ text }) => text.includes("How much does waiting affect QA?"))).toHaveLength(2);
    const architect = t.spawned.find(({ title }) => title === "Architect")!.id;
    const adviser = t.spawned.find(({ title }) => title === "Adviser")!.id;
    const deliveryId = pending.deliveries[0]!.id;
    await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Open this in your Inbox.", discussionDeliveryId: deliveryId });
    expect(await detail()).toMatchObject({ unread: false, posts: [{author: "You"}, {text: "Inbox · Open this in your Inbox."}] });
    await expect(t.tool("factory_reply_to_discussion", adviser, { deliveryId, text: "Crossed wires" })).rejects.toThrow("does not match");
    await t.tool("factory_reply_to_discussion", architect, { deliveryId, title: "QA wait time", text: "I can measure it." });
    const reply = await detail();
    expect(reply).toMatchObject({ title: "QA wait time", unread: true });
    expect((await t.rpc<{topics: {id: string}[]}>("conversations", { projectId })).topics.map(({ id })=>id)).toEqual([first.topicId, second.topicId]);
    await t.rpc("markDiscussionRead", { projectId, ...first, postId: reply.posts.at(-1)!.id });
    expect((await detail()).unread).toBe(false);
    await t.rpc("renameDiscussion", { projectId, ...first, title: "QA wait and throughput" });
    const replyFile = join(process.env.SOLO_FACTOR_ASSESS_DIR!, "discussion-reply.md");
    writeFileSync(replyFile, "Compare similar tickets.");
    const command = ["reply-to-discussion", pending.deliveries[1]!.id, "--file", replyFile, "--title", "Different idea"];
    expect((await t.harness.behavior.runCli(command, {projectId,threadId:architect})).exitCode).toBe(1);
    expect((await t.harness.behavior.runCli(command, {projectId,threadId:adviser})).stdout).toBe("Reply posted to the discussion.");
    await t.tool("factory_reply_to_discussion", architect, { deliveryId, title: "Repeated title", text: "Duplicate" });
    expect(await detail()).toMatchObject({ title: "QA wait and throughput", unread: true, posts: [{author: "You"}, {text: "Inbox · Open this in your Inbox."}, {author: "Architect"}, {author: "Adviser"}] });
    await expect(t.rpc("discussion", { projectId: "another-project", ...first })).rejects.toThrow("Discussion not found");
    await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Try the test build.", discussionDeliveryId: deliveryId });
    const ask = (await t.state()).inbox.find(entry=>entry.question==="Try the test build.")!;
    expect(await t.rpc("inboxDiscussion", { entryId: ask.id })).toEqual({ projectId, ...first });
    expect(await detail()).toMatchObject({ unread: true });
    expect((await detail()).posts.at(-1)?.text).toBe("Inbox · Try the test build.");
    await t.rpc("answer", { entryId: ask.id, answer: "I tried it and it works." });
    expect((await detail()).posts.at(-1)?.text).toBe("I tried it and it works.");
  });
  it("remembers recipients, sends attachments, and steers unless Queue is chosen", async () => {
    const projectId = PROJECT;
    const channelId = "improving-the-factory";
    const { topicId } = await t.rpc<{topicId:string}>("sendDiscussion", { projectId,channelId,topicId:null,text:"Start with the Architect",agents:["architect"] });
    const file = { type:"localImage", path:"/attachments/image.png", name:"image.png", mimeType:"image/png",sizeBytes:8 };
    await t.rpc("sendDiscussion", { projectId,channelId,topicId,text:"",attachments:[file] });
    expect(t.sent.at(-1)).toMatchObject({ attachments: [file], mode: "steer-if-active" });
    await t.rpc("sendDiscussion", { projectId, channelId, topicId, text: "When you finish this turn", attachments: [file], mode: "queue" });
    expect(t.sent.at(-1)).toMatchObject({ attachments: [file], mode: "queue-if-active", text: expect.stringContaining("When you finish this turn") });
    const detail = await t.rpc<{recipients:string[];posts:{attachments:unknown[]}[]}>("discussion", { projectId,topicId });
    expect(detail.recipients).toEqual(["architect"]);
    expect(detail.posts.at(-1)?.attachments).toEqual([file]);
    const count = t.sent.length;
    await t.rpc("sendDiscussion",{projectId,channelId,topicId,text:"Save this without dispatching",agents:[]});
    await t.rpc("sendDiscussion",{projectId,channelId,topicId,text:"Keep that preference"});
    expect(t.sent).toHaveLength(count);
  });

  it("opens one Inbox follow-up discussion and asks the source agent without closing the action", async () => {
    const projectId = PROJECT;
    await t.harness.behavior.runCli(["prompt","architect","Start"],{projectId});
    const architect = t.spawned.find(({title})=>title==="Architect")!.id;
    await t.tool("factory_ask_founder",architect,{kind:"todo",question:"Try the test build.",context:"An explanation from the Inbox."});
    const entry = (await t.state()).inbox.find(entry=>entry.question==="Try the test build.")!;
    const link = await t.rpc<{projectId:string;topicId:string}>("openInboxFollowup",{entryId:entry.id});
    expect(await t.rpc("openInboxFollowup",{entryId:entry.id})).toEqual(link);
    const detail = await t.rpc<{channelId:string;posts:{text:string}[]}>("discussion",link);
    expect(detail).toMatchObject({channelId:"inbox-follow-ups",unread:false,posts:[{text:"Inbox · Try the test build."},{text:"An explanation from the Inbox."}]});
    await t.rpc("sendDiscussion",{...link,channelId:detail.channelId,text:"Which screen should I try?"});
    expect(t.sent.at(-1)).toMatchObject({threadId:architect,text:expect.stringContaining("Which screen should I try?")});
    expect((await t.state()).inbox.some(item=>item.id===entry.id)).toBe(true);
  });

  it("sends follow-ups on older release asks to the Architect", async () => {
    const projectId = PROJECT;
    await t.harness.behavior.runCli(["prompt","deployer","Start"],{projectId});
    const deployer = t.spawned.find(({title})=>title==="Deployer")!.id;
    await t.tool("factory_ask_founder",deployer,{kind:"todo",question:"Confirm the release."});
    const entry = (await t.state()).inbox.find(entry=>entry.question==="Confirm the release.")!;
    const link = await t.rpc<{projectId:string;topicId:string}>("openInboxFollowup",{entryId:entry.id});
    await t.rpc("sendDiscussion",{...link,channelId:"inbox-follow-ups",text:"Why is confirmation needed?"});
    const architect = t.spawned.find(({title})=>title==="Architect")!.id;
    expect(t.sent.at(-1)).toMatchObject({threadId:architect,text:expect.stringContaining("Why is confirmation needed?")});
  });

  it("mirrors an Inbox text answer once and routes its discussion reply and follow-up", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Start"], { projectId: PROJECT });
    const architect = t.spawned.find(({ title }) => title === "Architect")!.id;
    await t.tool("factory_ask_founder", architect, { kind: "todo", question: "Try the phone layout." });
    const entry = (await t.state()).inbox[0]!;
    await t.rpc("answerRoute", { entryId: entry.id, answer: "The composer fits." });
    await t.rpc("answer", { entryId: entry.id, answer: "The composer fits.", delivered: true });
    const link = await t.rpc<{ projectId: string; topicId: string }>("inboxDiscussion", { entryId: entry.id });
    const details = () => t.rpc<{ unread: boolean; posts: { text: string }[] }>("discussion", link);
    expect((await details()).unread).toBe(false);
    await t.tool("factory_reply_to_discussion", architect, { deliveryId: entry.id, text: "I’ll check landscape too." });
    await t.tool("factory_reply_to_discussion", architect, { deliveryId: entry.id, text: "Repeat" });
    expect((await details()).unread).toBe(true);
    expect((await details()).posts.map(({ text }) => text)).toEqual(["Inbox · Try the phone layout.", "The composer fits.", "I’ll check landscape too."]);
    await t.rpc("sendDiscussion", { ...link, channelId: "inbox-follow-ups", text: "What about a smaller phone?" });
    expect(t.sent.at(-1)).toMatchObject({ threadId: architect, text: expect.stringContaining("What about a smaller phone?") });
  });

  it("opens a discussion after a bare option only when the addressed agent replies", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Start"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "mechanic", "Start"], { projectId: PROJECT });
    const architect = t.spawned.find(({ title }) => title === "Architect")!.id;
    const mechanic = t.spawned.find(({ title }) => title === "Mechanic")!.id;
    await t.tool("factory_ask_founder", architect, { kind: "decision", question: "Which version?", options: ["Small", "Large"] });
    const entry = (await t.state()).inbox[0]!;
    await t.rpc("answer", { entryId: entry.id, answer: "A. Small" });
    expect(await t.rpc("inboxDiscussion", { entryId: entry.id })).toBeNull();
    expect(JSON.stringify(await t.tool("factory_reply_to_discussion", mechanic, { deliveryId: entry.id, text: "Wrong agent" }))).toContain("not sent");
    await t.tool("factory_reply_to_discussion", architect, { deliveryId: entry.id, text: "Small is ready." });
    expect(await t.rpc("inboxDiscussion", { entryId: entry.id })).toMatchObject({ projectId: PROJECT });
  });

  it("lets only the standing owners start an unread discussion hosted by another thread", async () => {
    await t.harness.behavior.runCli(["prompt", "architect", "Start"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "mechanic", "Start"], { projectId: PROJECT });
    await t.harness.behavior.runCli(["prompt", "deployer", "Start"], { projectId: PROJECT });
    const architect = t.spawned.find(({ title }) => title === "Architect")!.id;
    const host = t.spawned.find(({ title }) => title === "Mechanic")!.id;
    const deployer = t.spawned.find(({ title }) => title === "Deployer")!.id;
    const input = { channelId: "Food tracking", newChannel: true, title: "Talk it through", text: "How should logging work?", threadId: host };
    expect(JSON.stringify(await t.tool("factory_start_discussion", deployer, input))).toContain("Only this project");
    await t.tool("factory_start_discussion", architect, input);
    const repeated = await t.tool("factory_start_discussion", architect, { ...input, text: "This must not be lost silently." });
    expect(JSON.stringify(repeated)).toContain("Nothing was posted");
    const index = await t.rpc<{ topics: { id: string; channelId: string; unread: boolean; title: string }[] }>("conversations", { projectId: PROJECT });
    expect(index.topics).toHaveLength(1);
    const { id, channelId, unread } = index.topics[0]!;
    expect(unread).toBe(true);
    await t.rpc("sendDiscussion", { projectId: PROJECT, topicId: id, channelId, text: "Start with photos." });
    expect(t.sent.at(-1)).toMatchObject({ threadId: host, text: expect.stringContaining("Start with photos.") });
    const deliveryId = /deliveryId ([a-f0-9-]{36})/.exec(t.sent.at(-1)!.text)![1];
    await t.tool("factory_reply_to_discussion", host, { deliveryId, text: "Let’s work through photos first." });
    expect(await t.rpc("discussion", { projectId: PROJECT, topicId: id })).toMatchObject({
      posts: [{ text: input.text }, { text: "Start with photos." }, { text: "Let’s work through photos first." }],
    });
    const detail = () => t.rpc<{ unread: boolean; posts: { id: string; text: string }[] }>("discussion", { projectId: PROJECT, topicId: id });
    const beforeUpdate = await detail();
    await t.rpc("markDiscussionRead", { projectId: PROJECT, topicId: id, postId: beforeUpdate.posts.at(-1)!.id });
    await expect(t.tool("factory_reply_to_discussion", architect, { topicId: id, text: "Not my topic" })).rejects.toThrow("thread hosting");
    expect(JSON.stringify(await t.tool("factory_reply_to_discussion", deployer, { topicId: id, text: "Not a standing owner" }))).toContain("Architect or Mechanic");
    await expect(t.tool("factory_ask_founder", architect, { kind: "todo", question: "Do not create this.", discussionTopicId: id })).rejects.toThrow("thread hosting");
    await expect(t.tool("factory_reply_to_discussion", host, { topicId: id, deliveryId, text: "Ambiguous" })).rejects.toThrow();
    await t.tool("factory_ask_founder", host, { kind: "todo", question: "Try photo logging.", discussionTopicId: id });
    const ask = (await t.state()).inbox.find(entry => entry.question === "Try photo logging.")!;
    expect(await t.rpc("inboxDiscussion", { entryId: ask.id })).toEqual({ projectId: PROJECT, topicId: id });
    expect(await detail()).toMatchObject({ unread: false, posts: [...beforeUpdate.posts, { text: "Inbox · Try photo logging." }] });
    await t.tool("factory_reply_to_discussion", host, { topicId: id, text: "Photo logging is ready for your test." });
    expect((await detail()).unread).toBe(true);
    expect((await detail()).posts.at(-1)?.text).toBe("Photo logging is ready for your test.");
  });

});
