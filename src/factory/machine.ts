/**
 * How full the founder's machine is, for the meter at the top of bb and the memory
 * on running ticket cards (founder). Everything here reads local
 * tools (macOS's; on another system the memory fields come back empty and the
 * meter shows what it can); parsers are pure so tests can feed them real output.
 */
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { totalmem } from "node:os";

export interface MachineReading {
  memory: { freePercent: number | null; totalGb: number; swapUsedGb: number | null; swapTotalGb: number | null };
  disk: { freeGb: number | null; totalGb: number | null };
  /** Resident memory of the processes working in each checkout, in GB. */
  checkouts: Record<string, number>;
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
  const [pressure, swap, disk, cwds, rss] = await Promise.all([
    run("/usr/bin/memory_pressure", ["-Q"]),
    run("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    // The data volume holds everything that grows; "/" is the sealed system volume.
    statfs("/System/Volumes/Data").catch(() => statfs("/")).catch(() => null),
    checkouts.length === 0 ? Promise.resolve("") : run("/usr/sbin/lsof", ["-n", "-d", "cwd", "-Fpn"]),
    checkouts.length === 0 ? Promise.resolve("") : run("/bin/ps", ["-axo", "pid=,rss="]),
  ]);
  const free = /free percentage:\s*(\d+)%/.exec(pressure);
  const swapUse = parseSwap(swap);
  return {
    memory: {
      freePercent: free === null ? null : Number(free[1]),
      totalGb: totalmem() / GB,
      swapUsedGb: swapUse?.usedGb ?? null,
      swapTotalGb: swapUse?.totalGb ?? null,
    },
    disk: disk === null ? { freeGb: null, totalGb: null } : { freeGb: (disk.bavail * disk.bsize) / GB, totalGb: (disk.blocks * disk.bsize) / GB },
    checkouts: memoryByCheckout(checkouts, parseCwds(cwds), parseRss(rss)),
  };
}
