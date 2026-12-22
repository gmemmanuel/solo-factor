// Blinded assessment as a factory service. Builders and
// reviewers may not start judges from their own sessions (bb's auto-mode
// classifier refuses it, and a builder must never judge its own packets), so
// the factory does it: it copies a packets directory's brief and the packets
// still without a verdict into a folder of their own, away from any answer
// key, starts one fresh assessor thread there with no factory tools, and when
// that thread finishes copies the verdicts back and tells the requester.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { FactoryError } from "./engine.js";

/** A model chosen to read one batch, instead of the assessor role's. */
export interface Reader {
  providerId: string;
  model: string;
  effort: string;
}

/** A model that answered in the assessor's session, from the provider's own log. */
export interface ServedModel {
  model: string;
  /** The company that served it, when the log names one. */
  servedBy?: string;
  calls: number;
}

export interface Assessment {
  id: string;
  projectId: string;
  /** The packets directory the requester named; verdicts are copied back to its verdicts/. */
  source: string;
  /** The isolated copy the assessor works in. */
  workDir: string;
  packets: string[];
  requesterThreadId: string | null;
  threadId: string | null;
  done: boolean;
  /** The reader the requester chose; absent when the assessor role's own model reads. */
  reader?: Reader;
  /** The exact failed turn already granted this assessment’s one automatic retry. */
  quotaRetryRequestId?: string;
}

/** Where assessments live; checks point it elsewhere. */
export function assessRoot(env = process.env): string {
  return env.SOLO_FACTOR_ASSESS_DIR ?? path.join(os.homedir(), ".local/share/solo-factor/assessments");
}

const recordPath = (id: string) => path.join(assessRoot(), `${id}.json`);

export function saveAssessment(assessment: Assessment): void {
  mkdirSync(assessRoot(), { recursive: true });
  writeFileSync(recordPath(assessment.id), JSON.stringify(assessment, null, 2));
}

export function findAssessmentByThread(threadId: string): Assessment | null {
  if (!existsSync(assessRoot())) return null;
  for (const name of readdirSync(assessRoot())) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(readFileSync(path.join(assessRoot(), name), "utf8")) as Assessment;
      if (record.threadId === threadId) return record;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Copy the brief (README.md) and every packet (*.md) that has no verdict yet
 * into a fresh folder. Nothing else crosses: no answer keys, no run files.
 */
export function prepareAssessment(input: { id: string; projectId: string; source: string; requesterThreadId: string | null; workRoot: string; reader?: Reader }): Assessment {
  const source = path.resolve(input.source);
  const brief = path.join(source, "README.md");
  if (!existsSync(brief)) throw new FactoryError(`${source} has no README.md: the assessor brief must be in the packets directory.`);
  const judged = new Set(
    existsSync(path.join(source, "verdicts"))
      ? readdirSync(path.join(source, "verdicts")).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length))
      : [],
  );
  const packets = readdirSync(source)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .map((name) => name.slice(0, -".md".length))
    .filter((packet) => !judged.has(packet))
    .sort();
  if (packets.length === 0) throw new FactoryError(`Every packet in ${source} already has a verdict. For a second reader, copy README.md and the packets to a folder of its own.`);
  // Inside the project's main checkout (.context is ignored by git), where the
  // assessor's agent is allowed to write.
  const workDir = path.join(input.workRoot, ".context", "assessments", input.id, "packets");
  mkdirSync(path.join(workDir, "verdicts"), { recursive: true });
  copyFileSync(brief, path.join(workDir, "README.md"));
  for (const packet of packets) copyFileSync(path.join(source, `${packet}.md`), path.join(workDir, `${packet}.md`));
  const { workRoot: _root, ...rest } = input;
  const assessment: Assessment = { ...rest, source, workDir, packets, threadId: null, done: false };
  saveAssessment(assessment);
  return assessment;
}

export function assessorPrompt(assessment: Assessment): string {
  return [
    `You are an independent assessor with a fresh context. Your working folder is ${assessment.workDir}.`,
    `Read ${path.join(assessment.workDir, "README.md")} and follow it exactly. It names the packets and the answer format.`,
    `Read only files inside ${assessment.workDir}. Do not open anything outside it: not the repository, not other folders, not answer keys. Write only to ${path.join(assessment.workDir, "verdicts")}/, one <packet_id>.json per packet, and do not edit the packets.`,
    `These packets need a verdict: ${assessment.packets.join(", ")}.`,
    `When every one has a verdict file, end your turn with one line saying how many you wrote.`,
  ].join("\n\n");
}

/**
 * Copy the assessor's verdicts back to the requester's verdicts/ folder. A
 * verdict already there is never overwritten. Returns what was copied and
 * which packets are still without one.
 */
export function collectVerdicts(assessment: Assessment): { copied: string[]; missing: string[] } {
  const target = path.join(assessment.source, "verdicts");
  mkdirSync(target, { recursive: true });
  const copied: string[] = [];
  const missing: string[] = [];
  for (const packet of assessment.packets) {
    const from = path.join(assessment.workDir, "verdicts", `${packet}.json`);
    const to = path.join(target, `${packet}.json`);
    if (!existsSync(from)) {
      missing.push(packet);
      continue;
    }
    if (!existsSync(to)) {
      copyFileSync(from, to);
      copied.push(packet);
    }
  }
  return { copied, missing };
}

/** Whether the log's model is the one asked for; a provider may add a date to the name. */
const sameModel = (asked: string, served: string) => served === asked || new RegExp(`^${asked.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{8}$`).test(served);

/**
 * Who read a batch, for the requester's report and as one line of
 * `readers.jsonl` beside the packets. The asked-for model is not proof: only
 * the provider's own log says what answered, so a different or unknown model
 * is said plainly.
 */
export function recordReader(assessment: Assessment, asked: Reader, served: ServedModel[], verdicts: string[]): string {
  const confirmed = served.length > 0 && served.every((entry) => sameModel(asked.model, entry.model));
  appendFileSync(path.join(assessment.source, "readers.jsonl"), `${JSON.stringify({
    assessment: assessment.id, threadId: assessment.threadId, asked, served, confirmed, verdicts, finishedAt: new Date().toISOString(),
  })}\n`);
  const names = served.map((entry) => `${entry.model}${entry.servedBy === undefined ? "" : ` (${entry.servedBy})`}`).join(", ");
  if (confirmed) return `Read by ${names} through ${asked.providerId}.`;
  const what = served.length === 0 ? "its log does not show which model answered" : `its log shows ${names}`;
  return `Reader not confirmed: ${asked.model || "the default model"} was asked for through ${asked.providerId}, but ${what}.${assessment.reader === undefined ? "" : " Do not count these verdicts as that reader's."}`;
}
