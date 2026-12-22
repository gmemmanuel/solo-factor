// What a ticket took: elapsed time, the agents' working time, their tokens,
// and what those tokens would cost at API list prices. Shown on the change
// note. Only the ticket's own stage threads count, not
// the standing agents. The founder pays subscriptions, not API rates: the
// cost is a yardstick, not a bill.

import type { UsageScan } from "./performance.js";

export interface ThreadFacts {
  stage: string | null;
  sessions?: readonly string[];
  /** Turn start and end times, ms; an unfinished turn has end null. */
  turns: { start: number; end: number | null }[];
  /** What woke the thread, at each turn request (see wakeKind). */
  wakes?: { at: number; kind: WaitKind }[];
}

/**
 * Where a ticket's elapsed time went (founder: "Can we explain the
 * waits too?"). A gap between two turns of a stage thread takes the kind of
 * whatever started the next turn; a stretch with no stage thread working or
 * waiting is between stages.
 */
export type WaitKind = "founder" | "ci" | "devqa" | "tests" | "agent" | "stalled";
export type TimeKind = "working" | WaitKind | "between";

/** What started a turn, from bb's `client/turn/requested` event. */
export function wakeKind(initiator: string | null | undefined, originPluginId: string | null | undefined, text: string): WaitKind {
  if (initiator === "user" && (originPluginId ?? null) === null) return "founder";
  if (text.startsWith("Your background command finished")) {
    const command = text.slice(0, 400);
    if (/ship-turn|gh pr (checks|merge)|gh run watch|ci:local|wait-for-ci/.test(command)) return "ci";
    if (/\bturn\.mjs\b|\bdeploy\b|deploy-/.test(command)) return "devqa";
    return "tests";
  }
  if (text.startsWith("The independent assessor finished")) return "tests";
  if (/^You stopped without/.test(text)) return "stalled";
  return "agent";
}

/** Earlier kinds win where a ticket's threads overlap: someone working beats anyone waiting. */
const TIME_ORDER: TimeKind[] = ["working", "founder", "ci", "devqa", "tests", "agent", "stalled"];

/** Milliseconds of `[from, to]` in each kind; the rest is between stages. */
export function explainTime(threads: readonly ThreadFacts[], from: number, to: number): Partial<Record<TimeKind, number>> {
  if (!(to > from)) return {};
  const spans: { start: number; end: number; rank: number }[] = [];
  const add = (start: number, end: number, kind: TimeKind) => {
    const a = Math.max(start, from), b = Math.min(end, to);
    if (b > a) spans.push({ start: a, end: b, rank: TIME_ORDER.indexOf(kind) });
  };
  for (const thread of threads) {
    const turns = [...thread.turns].sort((x, y) => x.start - y.start);
    const wakes = [...(thread.wakes ?? [])].sort((x, y) => x.at - y.at);
    turns.forEach((turn, index) => {
      add(turn.start, turn.end ?? to, "working");
      const previous = turns[index - 1];
      if (previous?.end == null) return;
      // The wake just before this turn says what the thread was waiting for.
      const wake = [...wakes].reverse().find((candidate) => candidate.at <= turn.start + 1000 && candidate.at >= previous.end! - 1000);
      add(previous.end, turn.start, wake?.kind ?? "agent");
    });
  }
  const cuts = [...new Set([from, to, ...spans.flatMap((span) => [span.start, span.end])])].sort((a, b) => a - b);
  const out: Partial<Record<TimeKind, number>> = {};
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i]!, b = cuts[i + 1]!;
    const covering = spans.filter((span) => span.start <= a && span.end >= b);
    const kind: TimeKind = covering.length === 0 ? "between" : TIME_ORDER[Math.min(...covering.map((span) => span.rank))]!;
    out[kind] = (out[kind] ?? 0) + (b - a);
  }
  return out;
}

interface Price {
  /** USD per million tokens. */
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

/**
 * Standard list prices, USD per million tokens, short context. Checked 7 Dec
 * 2026: Claude from Anthropic's model table (cache writes at 1.25x input, the
 * five-minute rate), OpenAI from developers.openai.com/api/docs/pricing.
 * A model not listed has no cost; its tokens still count.
 */
export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, cachedInput: 0.2, cacheWrite: 10, output: 40 },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 },
  "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  // Added 14 Dec 2026 when execution moved to Astra; third-party listings agree
  // on $8/$0.40/$40 (OpenAI's page unchecked). Codex reports no cache writes.
  "gpt-6.3-astra": { input: 8, cachedInput: 0.4, cacheWrite: 0, output: 40 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 0, output: 10 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, cacheWrite: 0, output: 5 },
};

/** The price for a model id, ignoring a context suffix such as `[1m]` and a date. */
export function priceFor(model: string | null): Price | null {
  if (model === null) return null;
  const id = model.toLowerCase().replace(/\[.*\]$/, "").trim();
  const key = Object.keys(PRICES).find((name) => id === name || id.startsWith(`${name}-`) || id.endsWith(`/${name}`));
  return key === undefined ? null : PRICES[key]!;
}

export interface TokenSplit {
  /** Fresh input, read from cache, written to cache, and output (reasoning included). */
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
}

export function costUsd(split: TokenSplit, price: Price): number {
  return (split.fresh * price.input + split.cacheRead * price.cachedInput + split.cacheWrite * price.cacheWrite + split.output * price.output) / 1e6;
}

/** Working time: each turn from its start to its end; an open turn counts to `now`. */
export function activeMs(turns: ThreadFacts["turns"], now: number): number {
  return turns.reduce((sum, turn) => sum + Math.max(0, (turn.end ?? now) - turn.start), 0);
}

/** Pair `turn/started` and `turn/completed` times, in order, into turns. */
export function pairTurns(events: { type: "start" | "end"; at: number }[]): ThreadFacts["turns"] {
  const turns: ThreadFacts["turns"] = [];
  let open: number | null = null;
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (event.type === "start") {
      if (open !== null) turns.push({ start: open, end: event.at });
      open = event.at;
    } else if (open !== null) {
      turns.push({ start: open, end: event.at });
      open = null;
    }
  }
  if (open !== null) turns.push({ start: open, end: null });
  return turns;
}

export interface StageStats {
  stage: string;
  threads: number;
  activeMs: number;
  tokens: number;
  costUsd: number | null;
}

export interface TicketStats {
  usageState: "complete" | "partial" | "unavailable" | "reading";
  activeMs: number;
  tokens: TokenSplit;
  /** Null when no thread's model has a price. */
  costUsd: number | null;
  /** Threads whose tokens counted but whose model has no price. */
  unpricedThreads: number;
  stages: StageStats[];
}

/** Several stages share one checkout. Only provider identities and their descendants
 * can link a log to a stage. Never add a whole checkout to a thread's own count. */
export function summarize(threads: readonly ThreadFacts[], now: number, scan: UsageScan | null): TicketStats {
  const owners = new Map<string, ThreadFacts>();
  for (const thread of threads) for (const id of thread.sessions ?? []) owners.set(id, thread);
  const parents = new Map<string, string | null>();
  for (const log of scan?.sessions ?? []) if (log.session !== null) parents.set(log.session, log.parent);
  const logs = new Map<ThreadFacts, UsageScan["sessions"]>();
  for (const log of scan?.sessions ?? []) {
    let id = log.session ?? log.parent;
    const seen = new Set<string>();
    while (id && !owners.has(id) && !seen.has(id)) {
      seen.add(id);
      id = parents.get(id) ?? null;
    }
    const owner = id && owners.get(id);
    if (!owner) continue;
    const rows = logs.get(owner) ?? [];
    rows.push(log);
    logs.set(owner, rows);
  }
  const missing = threads.some((thread) => (!thread.sessions?.length && thread.turns.length > 0)
    || thread.sessions?.some((id) => !parents.has(id)));
  const usageState = !logs.size ? "unavailable" : missing || scan?.failed.length ? "partial" : "complete";
  const tokens: TokenSplit = { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
  let cost: number | null = null;
  let unpriced = 0;
  let active = 0;
  const stages = new Map<string, StageStats>();
  for (const thread of threads) {
    const threadActive = activeMs(thread.turns, now);
    let threadCost: number | null = null;
    let threadTokens = 0;
    let unknown = false;
    for (const log of logs.get(thread) ?? []) {
      for (const [key, [fresh, cacheRead, cacheWrite, output]] of Object.entries(log.days)) {
        const total = fresh + cacheRead + cacheWrite + output;
        if (total === 0) continue;
        const split = { fresh, cacheRead, cacheWrite, output, total };
        for (const field of ["fresh", "cacheRead", "cacheWrite", "output", "total"] as const) tokens[field] += split[field];
        threadTokens += total;
        const price = priceFor(key.slice(key.indexOf("|") + 1));
        if (price === null) unknown = true;
        else threadCost = (threadCost ?? 0) + costUsd(split, price);
      }
    }
    if (unknown) unpriced++;
    if (threadCost !== null) cost = (cost ?? 0) + threadCost;
    active += threadActive;
    const name = thread.stage ?? "other";
    const stage = stages.get(name) ?? { stage: name, threads: 0, activeMs: 0, tokens: 0, costUsd: null };
    stage.threads += 1;
    stage.activeMs += threadActive;
    stage.tokens += threadTokens;
    if (threadCost !== null) stage.costUsd = (stage.costUsd ?? 0) + threadCost;
    stages.set(name, stage);
  }
  return { usageState, activeMs: active, tokens, costUsd: cost, unpricedThreads: unpriced, stages: [...stages.values()] };
}
