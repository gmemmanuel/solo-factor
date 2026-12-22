/**
 * Inbox text is plain Markdown with no thread around it, so bb's renderer
 * neither forms nor routes links to files on this machine. Agents write mockup
 * links as `[name](/Users/.../Tickets/APP-12 - .../V2.html)`; the spaces end
 * a Markdown link destination, so the text showed raw.
 */

const ROOTS = /^\/(Users|Volumes|private|tmp|var|opt|home)\//;

/** Wraps absolute-path link destinations that contain spaces in angle brackets, so they parse as links. */
export function linkLocalPaths(markdown: string): string {
  return markdown.replace(/\]\((\/[^()<>\n]*\s[^()<>\n]*)\)/g, (whole, path: string) => (ROOTS.test(path.trim()) ? `](<${path.trim()}>)` : whole));
}

/** The file on this machine a link points at, or null for anything else. */
export function localPathOf(href: string | null): string | null {
  if (href === null) return null;
  let path = href.startsWith("file://") ? href.slice("file://".length) : href;
  path = path.split("#")[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  return ROOTS.test(path) && !path.split("/").includes("..") ? path : null;
}
