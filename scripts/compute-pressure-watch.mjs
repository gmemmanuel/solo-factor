#!/usr/bin/env node
// Host-only sampler. Saves one small local reading and wakes the Compute
// Wizard only for sustained load. It never stops a process or reads arguments.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MINUTE = 60_000;

export function assess(previous, reading, now) {
  const elapsed = now - (previous?.at ?? 0);
  const consecutive = elapsed >= 3 * MINUTE && elapsed <= 8 * MINUTE;
  const total = reading.total - (previous?.total ?? 0);
  const idle = reading.idle - (previous?.idle ?? 0);
  const busy = consecutive && total > 0 && idle >= 0 && idle <= total ? (total - idle) / total : 0;
  const hostHot = busy >= 0.65 ? (previous.hostHot ?? 0) + 1 : 0;
  const processHot = consecutive && reading.pid !== null && reading.pid === previous.pid
    ? (previous.processHot ?? 0) + 1 : reading.pid === null ? 0 : 1;
  const lastAlert = previous?.lastAlert ?? 0;
  const alert = (hostHot >= 3 || processHot >= 3) && now - lastAlert >= 90 * MINUTE;
  return { alert, busy, state: { ...reading, at: now, hostHot, processHot, lastAlert } };
}

function readHost() {
  const ticks = cpus().reduce(({ idle, total }, { times }) => ({
    idle: idle + times.idle,
    total: total + times.user + times.nice + times.sys + times.idle + times.irq,
  }), { idle: 0, total: 0 });
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,pcpu=,comm="], { encoding: "utf8", timeout: 10_000 });
  const hottest = rows.split("\n").map(line => /^\s*(\d+)\s+([\d.]+)\s+(\S.*)$/.exec(line))
    .filter(match => match && Number(match[2]) >= 150)
    .sort((left, right) => Number(right[2]) - Number(left[2]))[0];
  return { ...ticks, pid: hottest ? Number(hottest[1]) : null, process: hottest ? basename(hottest[3]).slice(0, 80) : null };
}

function main() {
  const path = join(homedir(), ".local", "state", "solo-factor", "compute-pressure-watch.json");
  let previous = null;
  try { previous = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const now = Date.now();
  const { alert, busy, state } = assess(previous, readHost(), now);
  if (alert) {
    execFileSync(process.env.BB_CLI || "bb", ["solo-factor", "prompt", "cleaner",
      `Scheduled Mac performance check. The sampler saw repeated CPU load. Last host sample was ${Math.round(busy * 100)}% busy${state.process ? `; the latest high-CPU process was ${state.process} (PID ${state.pid})` : ""}. Check current load and its owner under your Compute Wizard charter. Active development may explain it. Preserve ongoing work and report only actionable findings.`,
      "--project", process.env.BB_PROJECT_ID], { encoding: "utf8", timeout: 20_000 });
    state.lastAlert = now;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(temporaryPath, path);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
