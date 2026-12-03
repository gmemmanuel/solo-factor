// What the Backlog page and the ticket panel show beside a ticket's own
// fields: its live state in the factory (never stored in the file) and links.
// Pure, so the page can import it.
import { z } from "zod";
import type { Config, Item } from "./model.js";
import { ticketFieldsSchema } from "./tickets.js";

/** A ticket's place in the factory right now. "In progress" is this, never a stored status. */
export const liveSchema = z.object({
  state: z.enum(["queued", "in-progress", "merged"]),
  lane: z.string(),
  /** "Execution", "Founder QA", "Waiting for you"… */
  label: z.string(),
  /** The thread the founder talks to for it, when it has one. */
  threadId: z.string().nullable(),
});
export type Live = z.infer<typeof liveSchema>;

export const ticketRowSchema = ticketFieldsSchema.extend({ folder: z.string() });
export type TicketRow = z.infer<typeof ticketRowSchema>;

const CLOSED_ITEM = new Set(["archived", "cancelled"]);

/** The live state of every ticket the factory holds (riders included), by key. */
export function liveTickets(items: Item[], config: Config): Record<string, Live> {
  const live: Record<string, Live> = {};
  for (const item of items) {
    if (CLOSED_ITEM.has(item.status)) continue;
    const stages = config.pipelines[item.pipeline] ?? [];
    const stageId = stages[item.stageIndex];
    const stage = stageId === undefined ? "" : (config.stages[stageId]?.label ?? stageId);
    const ownerThread =
      item.ownerThreadId ??
      stages.filter((id) => config.stages[id]?.owner === true).map((id) => item.threads[id]).find((id) => id !== undefined) ??
      (stageId === undefined ? undefined : item.threads[stageId]) ??
      null;
    let entry: Live;
    if (item.status === "done") entry = { state: "merged", lane: item.lane, label: "Merged", threadId: ownerThread };
    else if (item.status === "queued") entry = { state: "queued", lane: item.lane, label: item.parked ? `Later in ${item.lane}` : `Next up in ${item.lane}`, threadId: null };
    else {
      const label =
        item.status === "needs-founder"
          ? item.founderCheck !== null && !item.founderCheck.approved
            ? "Founder QA"
            : "Waiting for you"
          : stage || "In progress";
      entry = { state: "in-progress", lane: item.lane, label, threadId: ownerThread };
    }
    live[item.key.toUpperCase()] = entry;
    for (const rider of item.riders) live[rider.key.toUpperCase()] = { ...entry, label: `With ${item.key}: ${entry.label}` };
  }
  return live;
}

/** `https://github.com/o/r/pull/` from a project's git remote, or null. */
export function pullRequestBase(remote: string | null | undefined): string | null {
  if (typeof remote !== "string") return null;
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match === null ? null : `https://github.com/${match[1]}/${match[2]}/pull/`;
}
