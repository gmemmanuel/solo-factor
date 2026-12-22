// Reads what every agent session spent, per day, from the logs Codex and Claude
// Code keep on this machine, and prints one JSON object. The Performance page's
// source.
//
// Why not bb's own counter: `thread/tokenUsage/updated` restarts at zero when a
// Claude session's process restarts, and bb keeps only the latest one. A standing
// agent's thread showed 9 million tokens there and 725 million in its log.
//
// Run apart from the plugin (`node usage-scan.mjs <cache.json>`): the first read
// covers gigabytes. Later runs read only what was appended. Only counts, times,
// models, session ids and working folders are kept; never any text.
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, setPriority } from "node:os";
import { basename, dirname, join } from "node:path";
import * as zlib from "node:zlib";

const VERSION = 1;
const WINDOW = 4 << 20;
const READERS = 3;
/** A stopped first read picks up from its last save. */
const SAVE_EVERY = 400;
const RECENT = 64;

const localDay = (ms) => {
  const at = new Date(ms);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
};

/** A session file's stable name: Codex compresses and archives a file under the same name. */
export const fileKey = (path) => (path.includes("rollout-") ? basename(path).replace(/\.jsonl(\.gz|\.zst)?$/, "") : path);

export const freshRecord = (provider) => ({ provider, size: 0, mtime: 0, offset: 0, session: null, parent: null, cwd: null, branch: null, model: null, last: null, recent: [], days: {} });

function add(record, at, model, split, sign = 1) {
  const day = localDay(at);
  if (!Number.isFinite(at)) return;
  const key = `${day}|${model ?? "unknown"}`;
  const row = (record.days[key] ??= [0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) row[i] += sign * split[i];
}

/** One Codex log line. Token counts there are running totals; a repeat of the same total adds nothing. */
export function readCodexLine(record, line) {
  const payload = line.payload ?? {};
  if (line.type === "session_meta") {
    // A fork replays its parent's lines, headers included; the file's own header is the first.
    if (record.session !== null) return;
    record.session = payload.id ?? null;
    record.parent = payload.parent_thread_id ?? null;
    record.cwd = payload.cwd ?? null;
    record.branch = payload.git?.branch ?? null;
    return;
  }
  if (line.type === "turn_context") {
    if (typeof payload.model === "string") record.model = payload.model;
    return;
  }
  if (line.type !== "event_msg" || payload.type !== "token_count" || !payload.info) return;
  const totals = (usage) => [usage.input_tokens ?? 0, usage.cached_input_tokens ?? 0, usage.cache_write_input_tokens ?? 0, usage.output_tokens ?? 0];
  const now = totals(payload.info.total_token_usage ?? {});
  const last = totals(payload.info.last_token_usage ?? {});
  // The first total can carry an earlier session's history; only the last step is this file's.
  let step = record.last === null ? last : now.map((value, i) => value - record.last[i]);
  // A total that went down was restarted.
  if (step[0] < 0 || step[3] < 0) step = last;
  record.last = now;
  const [input, cached, written, output] = step.map((value) => Math.max(0, value));
  add(record, Date.parse(line.timestamp), record.model, [Math.max(0, input - cached), cached, written, output]);
}

/** One Claude Code log line. A message is written once per content block, each time with its usage so far. */
export function readClaudeLine(record, line) {
  const message = line.message;
  if (line.type !== "assistant" || !message?.usage || typeof message.id !== "string") return;
  record.session ??= line.sessionId ?? null;
  record.cwd ??= line.cwd ?? null;
  // A session often starts on a placeholder branch and moves to the ticket's.
  if (typeof line.gitBranch === "string" && line.gitBranch !== "HEAD") record.branch = line.gitBranch;
  if (message.model === "<synthetic>") return;
  const usage = message.usage;
  const split = [usage.input_tokens ?? 0, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0, usage.output_tokens ?? 0];
  const seen = record.recent.find((entry) => entry.id === message.id);
  if (seen !== undefined) {
    add(record, seen.at, seen.model, seen.split, -1);
    seen.split = split;
    add(record, seen.at, seen.model, split);
    return;
  }
  const entry = { id: message.id, at: Date.parse(line.timestamp), model: message.model ?? null, split };
  record.recent.push(entry);
  if (record.recent.length > RECENT) record.recent.shift();
  add(record, entry.at, entry.model, split);
}

const NEEDLES = { codex: ['"token_count"', '"turn_context"', '"session_meta"'], claude: ['"usage"'] };

function readWindow(record, buffer) {
  const starts = new Set();
  for (const needle of NEEDLES[record.provider]) {
    for (let at = buffer.indexOf(needle); at !== -1; ) {
      const start = buffer.lastIndexOf(10, at) + 1;
      starts.add(start);
      const end = buffer.indexOf(10, at);
      if (end === -1) break;
      at = buffer.indexOf(needle, end);
    }
  }
  for (const start of [...starts].sort((a, b) => a - b)) {
    const end = buffer.indexOf(10, start);
    let line;
    try {
      line = JSON.parse(buffer.toString("utf8", start, end === -1 ? buffer.length : end));
    } catch {
      continue;
    }
    if (record.provider === "codex") readCodexLine(record, line);
    else readClaudeLine(record, line);
  }
}

/** Read a file from the record's offset. Only whole lines are consumed, so a line still being written waits for the next run. */
export async function readFile(record, path) {
  let stream = createReadStream(path, { start: /\.(gz|zst)$/.test(path) ? 0 : record.offset, highWaterMark: 1 << 20 });
  const raw = stream;
  if (path.endsWith(".gz")) stream = stream.pipe(zlib.createGunzip());
  else if (path.endsWith(".zst")) {
    if (typeof zlib.createZstdDecompress !== "function") throw new Error("this Node cannot read zstd");
    stream = stream.pipe(zlib.createZstdDecompress());
  }
  raw.on("error", (error) => stream.destroy(error));
  let held = [];
  let size = 0;
  const flush = (final) => {
    const buffer = held.length === 1 ? held[0] : Buffer.concat(held);
    const cut = buffer.lastIndexOf(10) + 1;
    if (cut > 0) {
      readWindow(record, buffer.subarray(0, cut));
      record.offset += cut;
    }
    const rest = Buffer.from(buffer.subarray(cut));
    if (final) return;
    held = [rest];
    size = rest.length;
  };
  for await (const chunk of stream) {
    held.push(chunk);
    size += chunk.length;
    if (size >= WINDOW) flush(false);
  }
  if (size > 0) flush(true);
}

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (/\.jsonl(\.gz|\.zst)?$/.test(entry.name)) yield path;
  }
}

export async function scan(cacheFile, home = process.env.SOLO_FACTOR_USAGE_HOME ?? homedir()) {
  let cache = { version: VERSION, files: {} };
  if (existsSync(cacheFile)) {
    try {
      const read = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (read.version === VERSION) cache = read;
    } catch {
      // An unreadable cache is rebuilt from the logs.
    }
  }
  const work = [];
  const sources = [["codex", join(home, ".codex/sessions")], ["codex", join(home, ".codex/archived_sessions")], ["claude", join(home, ".claude/projects")]];
  for (const [provider, dir] of sources) {
    for (const path of walk(dir)) {
      if (provider === "codex" && !basename(path).startsWith("rollout-")) continue;
      const key = fileKey(path);
      const { size, mtimeMs } = statSync(path);
      const known = cache.files[key];
      const compressed = /\.(gz|zst)$/.test(path);
      if (known !== undefined && (compressed || (known.size === size && known.mtime === mtimeMs))) continue;
      // A file that shrank was rewritten: start it again.
      const record = known === undefined || compressed || size < known.offset ? freshRecord(provider) : known;
      work.push({ key, path, size, mtimeMs, record });
    }
  }
  const save = () => {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(`${cacheFile}.tmp`, JSON.stringify(cache));
    renameSync(`${cacheFile}.tmp`, cacheFile);
  };
  const failed = [];
  let next = 0;
  let unsaved = 0;
  const reader = async () => {
    while (next < work.length) {
      const { key, path, size, mtimeMs, record } = work[next++];
      try {
        await readFile(record, path);
        cache.files[key] = { ...record, size, mtime: mtimeMs };
        if (++unsaved >= SAVE_EVERY) {
          unsaved = 0;
          save();
        }
      } catch (error) {
        failed.push(`${path}: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: READERS }, reader));
  if (unsaved > 0) save();
  const sessions = Object.values(cache.files)
    .filter((record) => Object.keys(record.days).length > 0)
    .map(({ provider, session, parent, cwd, branch, days }) => ({ provider, session, parent, cwd, branch, days }));
  return { version: VERSION, read: work.length - failed.length, failed, sessions };
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const cacheFile = process.argv[2];
  if (!cacheFile) {
    console.error("Use: node usage-scan.mjs <cache.json>");
    process.exit(2);
  }
  try {
    setPriority(10);
  } catch {
    // Reading at normal priority is only slower for everyone else.
  }
  process.stdout.write(JSON.stringify(await scan(cacheFile)));
}
