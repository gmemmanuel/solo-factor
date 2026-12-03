// One TicketStore per tickets folder, built from a project's configuration.
// Ticket files live in the planning repository. The commit runs the project's
// publish command in that repository's root with paths relative to it.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { FactoryStore } from "./store.js";
import { TicketError, TicketStore } from "./ticketStore.js";

export interface TicketTarget {
  path: string;
  syncCommand: string;
  prefix: string;
}

function vaultRootOf(path: string): string {
  try {
    return execFileSync("git", ["-C", path, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return dirname(path);
  }
}

export function runSyncCommand(command: string, cwd: string, paths: string[], message: string): Promise<void> {
  return new Promise((done, fail) => {
    execFile(
      "/bin/sh",
      ["-c", `${command} "$@"`, "vault-sync", "-m", message, "--", ...paths],
      { cwd, timeout: 180_000, maxBuffer: 4 << 20 },
      (error, _stdout, stderr) => (error ? fail(new Error(`${error.message.split("\n")[0]}${stderr ? `: ${String(stderr).trim().slice(-500)}` : ""}`)) : done()),
    );
  });
}

export class TicketHub {
  private readonly stores = new Map<string, TicketStore>();

  constructor(
    private readonly factory: FactoryStore,
    private readonly log: (message: string) => void = () => undefined,
    private readonly syncDelayMs?: number,
    private readonly onChange?: () => void,
  ) {}

  /** The project's ticket settings, or null when it keeps no tickets. */
  target(projectId: string): TicketTarget | null {
    if (!this.factory.hasConfig(projectId)) return null;
    const config = this.factory.getConfig(projectId);
    const path = config.ticketsPath.trim();
    return path === "" ? null : { path, syncCommand: config.vaultSyncCommand.trim(), prefix: config.ticketKeyPrefix.trim() };
  }

  enabled(projectId: string): boolean {
    return this.target(projectId) !== null;
  }

  /** The project's tickets, or another folder when `override` names one (imports and checks before a project is switched over). */
  forProject(projectId: string | undefined, override?: Partial<TicketTarget>): TicketStore {
    const configured = projectId === undefined ? null : this.target(projectId);
    const path = override?.path?.trim() || configured?.path;
    if (path === undefined || path === "") {
      throw new TicketError("This project keeps no tickets yet: set its tickets folder with `bb solo-factor tickets-config --path <folder>`.");
    }
    const target: TicketTarget = {
      path: existsSync(resolve(path)) ? realpathSync(resolve(path)) : resolve(path),
      syncCommand: override?.syncCommand ?? (override?.path ? "" : (configured?.syncCommand ?? "")),
      prefix: override?.prefix ?? configured?.prefix ?? "",
    };
    if (!existsSync(target.path)) throw new TicketError(`The tickets folder ${target.path} does not exist.`);
    const id = JSON.stringify(target);
    let store = this.stores.get(id);
    if (store === undefined) {
      const vaultRoot = vaultRootOf(target.path);
      store = new TicketStore({
        root: target.path,
        vaultRoot,
        prefix: target.prefix,
        log: this.log,
        categories: () => (projectId !== undefined && this.factory.hasConfig(projectId) ? this.factory.getConfig(projectId).backlogCategories : []),
        ...(this.onChange === undefined ? {} : { onChange: this.onChange }),
        ...(this.syncDelayMs === undefined ? {} : { syncDelayMs: this.syncDelayMs }),
        ...(target.syncCommand === "" ? {} : { sync: (paths: string[], message: string) => runSyncCommand(target.syncCommand, vaultRoot, paths, message) }),
      });
      this.stores.set(id, store);
    }
    return store;
  }

  /** Commit everything waiting (on shutdown, or when a caller needs it published now). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.stores.values()].map((store) => store.flush()));
  }
}
