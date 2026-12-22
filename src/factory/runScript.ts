// The project's Run command: what the Run button starts in a ticket's
// workspace. It lives in the project, in `.conductor/settings.toml`, the same
// file Conductor and bb's Conductor layout read, so there is one place to set it.

/** bb's Conductor layout titles its Run terminal this; sharing it lets either Run button replace the other's. */
export const RUN_TERMINAL_TITLE = "Run";
export const RUN_SETTINGS_FILE = ".conductor/settings.toml";
/**
 * While a Run is up, the project's Run command may write the link that opens
 * its dev server on a phone here, one line, and remove it on exit. The inbox
 * offers it beside the Run button, so a Run started from the phone can be
 * opened on that phone without scanning the computer's screen.
 */
export const RUN_LINK_FILE = ".context/run-link";

/** The link in a Run's link file, or null. Only an app or web link: never script, data or file URLs. */
export function parseRunLink(text: string): string | null {
  const link = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (link.length === 0 || link.length > 2000 || /\s/.test(link)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/[^/]/i.exec(link)?.[1]?.toLowerCase();
  if (scheme === undefined || ["javascript", "data", "file", "vbscript", "blob"].includes(scheme)) return null;
  return link;
}

function tomlString(raw: string): string | null {
  const value = raw.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) return null;
  if (value.startsWith('"')) {
    let end = 1;
    while (end < value.length && value[end] !== '"') end += value[end] === "\\" ? 2 : 1;
    if (end >= value.length) return null;
    try {
      const parsed: unknown = JSON.parse(value.slice(0, end + 1));
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end === -1 ? null : value.slice(1, end);
  }
  return null;
}

/**
 * The run command in a settings file, or null. Reads both forms:
 * `[scripts] run = "…"`, and `[scripts.run.<name>]` with `command = "…"`,
 * where the table marked `default = true` wins, else the first.
 */
export function parseRunCommand(text: string): string | null {
  let section = "";
  let plain: string | null = null;
  let defaultTable: string | null = null;
  const tables = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      section = header[1]!.trim();
      continue;
    }
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (assignment === null) continue;
    const key = section === "" ? assignment[1]! : `${section}.${assignment[1]}`;
    const table = /^scripts\.run\.([A-Za-z0-9_-]+)\.(command|default)$/.exec(key);
    if (table !== null) {
      if (table[2] === "default") {
        if (assignment[2]!.trim().startsWith("true")) defaultTable = table[1]!;
      } else {
        const command = tomlString(assignment[2]!)?.trim();
        if (command) tables.set(table[1]!, command);
      }
      continue;
    }
    if (key === "scripts.run") plain = tomlString(assignment[2]!)?.trim() || null;
  }
  if (plain !== null) return plain;
  return (defaultTable === null ? undefined : tables.get(defaultTable)) ?? [...tables.values()][0] ?? null;
}

/**
 * `[scripts] pre_run = "…"`, read from the project's main checkout: a step run
 * there before a workspace's Run command, so a step added on main reaches
 * branches cut before it existed (for example, putting the branch's server code back on
 * dev). The inbox's Run button once skipped it, and a ticket was tested against
 * another branch's server code.
 */
export function parsePreRun(text: string): string | null {
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      section = header[1]!.trim();
      continue;
    }
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (assignment === null) continue;
    const key = section === "" ? assignment[1]! : `${section}.${assignment[1]}`;
    if (key === "scripts.pre_run" || key === "scripts.preRun") return tomlString(assignment[2]!)?.trim() || null;
  }
  return null;
}

/**
 * The shell prefix that runs main's pre-run step in the workspace and starts
 * the Run command only if it succeeds: a step that could not put the ticket's
 * server code on dev stops the Run.
 */
export function preRunPrefix(mainPath: string, preRun: string): string {
  const script = preRun.startsWith("/") ? preRun : `${mainPath}/${preRun.replace(/^\.\//, "")}`;
  return `'${script.replace(/'/g, `'\\''`)}' "$PWD" && export RUN_PRE_RUN_DONE=1 && `;
}
