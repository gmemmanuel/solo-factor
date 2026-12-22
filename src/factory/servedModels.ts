// Which models really answered in an agent session, read from the log its
// provider keeps on this machine. bb records only the model that was asked for.
// Message text is never returned.
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ServedModel } from "./assess.js";

interface LogLine {
  type?: string;
  message?: { id?: string; model?: string; modelId?: string; apiProvider?: string };
  payload?: { model?: string };
}

/** Where each provider keeps sessions, and how one log line names its model. */
const LOGS: Record<string, { dirs: string[]; model: (line: LogLine) => { model?: string; servedBy?: string; call?: string } }> = {
  "acp-droid": { dirs: [".factory/sessions"], model: (line) => ({ model: line.message?.modelId, servedBy: line.message?.apiProvider }) },
  // Claude Code writes one line per content block of a message, all with its id.
  "claude-code": { dirs: [".claude/projects"], model: (line) => ({ model: line.message?.model === "<synthetic>" ? undefined : line.message?.model, call: line.message?.id }) },
  // Codex moves a session here when its thread is archived.
  codex: { dirs: [".codex/sessions", ".codex/archived_sessions"], model: (line) => ({ model: line.type === "turn_context" ? line.payload?.model : undefined }) },
};

export async function servedModels(providerId: string, sessionIds: readonly string[], home = process.env.SOLO_FACTOR_USAGE_HOME ?? os.homedir()): Promise<ServedModel[]> {
  const log = LOGS[providerId];
  if (log === undefined || sessionIds.length === 0) return [];
  const files = (await Promise.all(log.dirs.map(async (dir) => (await readdir(path.join(home, dir), { recursive: true }).catch(() => []))
    .filter((name) => sessionIds.some((id) => name.endsWith(`${id}.jsonl`)))
    .map((name) => path.join(home, dir, name))))).flat();
  const found = new Map<string, ServedModel>();
  const calls = new Set<string>();
  for (const file of files) {
    for (const text of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
      let line: LogLine;
      try {
        line = JSON.parse(text) as LogLine;
      } catch {
        continue;
      }
      const { model, servedBy, call } = log.model(line);
      if (model === undefined || (call !== undefined && calls.has(call))) continue;
      if (call !== undefined) calls.add(call);
      const key = `${model}|${servedBy ?? ""}`;
      const entry = found.get(key) ?? { model, ...(servedBy === undefined ? {} : { servedBy }), calls: 0 };
      entry.calls += 1;
      found.set(key, entry);
    }
  }
  return [...found.values()];
}
