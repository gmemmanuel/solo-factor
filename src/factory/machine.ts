/**
 * How full the founder's machine is, for the meter at the top of bb and the memory
 * on running ticket cards. Everything here reads local
 * tools (macOS's; on another system the memory fields come back empty and the
 * meter shows what it can); parsers are pure so tests can feed them real output.
 */
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, totalmem } from "node:os";

type CpuTicks = { total: number; idle: number };
type CpuProcess = { name: string; percent: number };
export interface MachineReading {
  cpu: { busyPercent: number | null; processes: CpuProcess[] };
  memory: { freePercent: number | null; totalGb: number; swapUsedGb: number | null; swapTotalGb: number | null };
  disk: { freeGb: number | null; totalGb: number | null };
  /** Resident memory of the processes working in each checkout, in GB. */
  checkouts: Record<string, number>;
}

export function cpuBusyPercent(previous: CpuTicks, current: CpuTicks): number | null {
  const elapsed = current.total - previous.total;
  const idle = current.idle - previous.idle;
  return elapsed <= 0 || idle < 0 || idle > elapsed ? null : Math.round(100 * (elapsed - idle) / elapsed);
}

function cpuTicks(): CpuTicks {
  return cpus().reduce(({ idle, total }, { times }) => ({
    idle: idle + times.idle,
    total: total + times.user + times.nice + times.sys + times.idle + times.irq,
  }), { idle: 0, total: 0 });
}

let previousCpu: { at: number; ticks: CpuTicks; busyPercent: number | null } | undefined;
function readCpuBusy(): number | null {
  const at = Date.now();
  if (previousCpu && at - previousCpu.at < 8_000) return previousCpu.busyPercent;
  const ticks = cpuTicks();
  const busyPercent = previousCpu && at - previousCpu.at <= 60_000 ? cpuBusyPercent(previousCpu.ticks, ticks) : null;
  previousCpu = { at, ticks, busyPercent };
  return busyPercent;
}

/** ps reports per-process CPU as a percentage of one logical core. */
export function busiestProcesses(text: string): CpuProcess[] {
  return text.split("\n").flatMap((line) => {
    const match = /^\s*\d+\s+\d+\s+([\d.]+)\s+(\S.*)$/.exec(line);
    if (!match) return [];
    const percent = Number(match[1]);
    const name = match[2]!.split("/").at(-1)!.slice(0, 80);
    return name && Number.isFinite(percent) && percent >= 1 ? [{ name, percent }] : [];
  }).sort((left, right) => right.percent - left.percent).slice(0, 3);
}

const GB = 1024 ** 3;

/** `sysctl -n vm.swapusage`: "total = 15360.00M  used = 14848.00M  free = 512.00M  (encrypted)". */
export function parseSwap(text: string): { usedGb: number; totalGb: number } | null {
  const total = /total = ([\d.]+)M/.exec(text);
  const used = /used = ([\d.]+)M/.exec(text);
  if (total === null || used === null) return null;
  return { totalGb: Number(total[1]) / 1024, usedGb: Number(used[1]) / 1024 };
}

/** `lsof -n -d cwd -Fpn`: "p123\nfcwd\nn/path" records. Returns pid -> working directory. */
export function parseCwds(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null && Number.isFinite(pid)) out.set(pid, line.slice(1));
  }
  return out;
}

/** `ps -axo pid=,rss=`: pid -> resident KB. */
export function parseRss(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of text.split("\n")) {
    const [pid, rss] = line.trim().split(/\s+/).map(Number);
    if (Number.isFinite(pid) && Number.isFinite(rss)) out.set(pid!, rss!);
  }
  return out;
}

/**
 * GB of resident memory held by processes whose working directory is inside each
 * checkout. A process inside nested checkouts (a worktree under another's
 * .context) counts only toward the deepest one.
 */
export function memoryByCheckout(checkouts: string[], cwds: Map<number, string>, rss: Map<number, number>): Record<string, number> {
  const roots = checkouts.map((checkout) => ({ checkout, root: checkout.replace(/\/+$/, "") })).sort((a, b) => b.root.length - a.root.length);
  const out: Record<string, number> = Object.fromEntries(checkouts.map((checkout) => [checkout, 0]));
  for (const [pid, cwd] of cwds) {
    const owner = roots.find(({ root }) => cwd === root || cwd.startsWith(`${root}/`));
    if (owner !== undefined) out[owner.checkout] = (out[owner.checkout] ?? 0) + ((rss.get(pid) ?? 0) * 1024) / GB;
  }
  return out;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, maxBuffer: 1 << 23 }, (_error, stdout) => resolve(String(stdout ?? "")));
  });
}

export async function readMachine(checkouts: string[]): Promise<MachineReading> {
  const busyPercent = readCpuBusy();
  const [pressure, swap, disk, cwds, processes] = await Promise.all([
    run("/usr/bin/memory_pressure", ["-Q"]),
    run("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    // The data volume holds everything that grows; "/" is the sealed system volume.
    statfs("/System/Volumes/Data").catch(() => statfs("/")).catch(() => null),
    checkouts.length === 0 ? Promise.resolve("") : run("/usr/sbin/lsof", ["-n", "-d", "cwd", "-Fpn"]),
    run("/bin/ps", ["-axo", "pid=,rss=,pcpu=,comm="]),
  ]);
  const free = /free percentage:\s*(\d+)%/.exec(pressure);
  const swapUse = parseSwap(swap);
  return {
    cpu: { busyPercent, processes: busiestProcesses(processes) },
    memory: {
      freePercent: free === null ? null : Number(free[1]),
      totalGb: totalmem() / GB,
      swapUsedGb: swapUse?.usedGb ?? null,
      swapTotalGb: swapUse?.totalGb ?? null,
    },
    disk: disk === null ? { freeGb: null, totalGb: null } : { freeGb: (disk.bavail * disk.bsize) / GB, totalGb: (disk.blocks * disk.bsize) / GB },
    checkouts: memoryByCheckout(checkouts, parseCwds(cwds), parseRss(processes)),
  };
}

/** `ps -o etime=`: "[[dd-]hh:]mm:ss" -> seconds, or null. */
export function parseEtime(text: string): number | null {
  const parts = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (parts === null) return null;
  return Number(parts[1] ?? 0) * 86_400 + Number(parts[2] ?? 0) * 3_600 + Number(parts[3]) * 60 + Number(parts[4]);
}

/**
 * Commands that need Docker now or will in a moment. Quitting Docker under a
 * CI job or a deploy only sends it to open Docker again.
 */
export const DOCKER_BUSY_COMMANDS = [
  /\bRunner\.(?:Worker|Listener)\b/, // a GitHub Actions job on this machine
  /(?:^|\/)supabase(?:\s|$)/, // Supabase CLI: functions deploy, start, db
  /(?:^|\/)docker(?:-compose)?\s+(?:build|buildx|compose|run|pull|push)\b/,
  /\bscripts\/factory\/turn\.mjs\b/, // queued for a deploy, ship or shared-server turn
];

/** Docker opened this recently may be starting for a task. */
export const DOCKER_FRESH_SECONDS = 30 * 60;
/** At most one quit an hour, so a reopen-quit cycle cannot flap. */
export const DOCKER_QUIT_EVERY_MS = 60 * 60_000;

/** Why an idle Docker must stay open, or null when it may be quit. */
export function dockerQuitHold(input: { dockerAgeSeconds: number; msSinceLastQuit: number | null; commands: string[] }): string | null {
  if (input.dockerAgeSeconds < DOCKER_FRESH_SECONDS) return "opened in the last 30 minutes";
  if (input.msSinceLastQuit !== null && input.msSinceLastQuit < DOCKER_QUIT_EVERY_MS) return "quit within the last hour";
  const busy = input.commands.find((command) => DOCKER_BUSY_COMMANDS.some((pattern) => pattern.test(command)));
  return busy === undefined ? null : "a command that needs Docker is running or queued";
}

/** A Supabase CLI test database: `supabase db start` leaves one running, and it starts again whenever Docker does. */
const TEST_DB_CONTAINER = /^supabase_db_/;
/**
 * Connections someone is using. Counters cannot tell: the container's health
 * check and its pg_cron jobs connect around the clock. Asked from template1 so
 * the question stays out of the database being asked about.
 */
export const TEST_DB_CONNECTIONS_SQL =
  "select count(*) from pg_stat_activity where pid <> pg_backend_pid() and coalesce(backend_type, 'client backend') = 'client backend' and coalesce(application_name, '') not like 'pg_cron%'";
/** Unused this long, a test database may be stopped (its data stays). */
export const TEST_DB_IDLE_MS = 30 * 60_000;
/** A longer gap between looks (the machine slept, the factory restarted) proves nothing, so the clock starts over. */
export const TEST_DB_LOOK_GAP_MS = 5 * 60_000;

export interface TestDbIdle {
  containers: string;
  since: number;
  lastLook: number;
}

/** True when test databases are all that Docker runs. */
export function onlyTestDatabases(containers: string[]): boolean {
  return containers.length > 0 && containers.every((name) => TEST_DB_CONTAINER.test(name));
}

/** One look at the running containers: since when nobody has used the test databases, or null when they are in use or not alone. */
export function lookAtTestDb(previous: TestDbIdle | null, look: { containers: string[]; connections: number | null; now: number }): TestDbIdle | null {
  if (!onlyTestDatabases(look.containers) || look.connections !== 0) return null;
  const containers = [...look.containers].sort().join(" ");
  const continues = previous !== null && previous.containers === containers && look.now - previous.lastLook <= TEST_DB_LOOK_GAP_MS;
  return { containers, since: continues ? previous.since : look.now, lastLook: look.now };
}

export function testDbUnused(idle: TestDbIdle | null): boolean {
  return idle !== null && idle.lastLook - idle.since >= TEST_DB_IDLE_MS;
}
