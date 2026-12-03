// Reading the project's tickets. A ticket is a folder in the planning
// repository, `Tickets/<KEY> - <title>/`, holding `ticket.md` (frontmatter and
// a body) and, once planned, `plan.md`. The factory writes these files (the
// Backlog and Board pages, the factory_ticket_* tools, `bb solo-factor
// ticket`); the scripts only read them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const OPEN_STATUSES = new Set(['filed', 'later']);

function unquote(raw) {
  const value = raw.trim();
  if (value === '' || value === '~' || value === 'null') return null;
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, value.endsWith('"') ? -1 : undefined); }
  }
  if (value.startsWith("'")) return value.slice(1, value.endsWith("'") ? -1 : undefined).replace(/''/g, "'");
  if (value.startsWith('[')) {
    const inner = value.replace(/^\[/, '').replace(/\]\s*(#.*)?$/, '').trim();
    return inner === '' ? [] : inner.split(',').map((part) => String(unquote(part) ?? '')).filter(Boolean);
  }
  const plain = value.replace(/\s+#.*$/, '');
  return /^-?\d+$/.test(plain) ? Number(plain) : plain;
}

/** The frontmatter fields of a ticket file, or null when it has none. */
export function parseFrontmatter(text) {
  const normalised = text.replace(/\r\n/g, '\n');
  if (!normalised.startsWith('---\n')) return null;
  const end = normalised.indexOf('\n---', 3);
  if (end === -1) return null;
  const fields = {};
  let listKey = null;
  for (const line of normalised.slice(4, end).split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && listKey) {
      const value = unquote(item[1]);
      if (value !== null) (fields[listKey] ??= []).push(String(value));
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (!pair) return null;
    listKey = pair[2].trim() === '' ? pair[1] : null;
    fields[pair[1]] = pair[2].trim() === '' ? null : unquote(pair[2]);
  }
  return fields;
}

/**
 * True when a plan records a passed plan review: a line that reads
 * `PLAN REVIEWED`, alone, bold, or as `Status: PLAN REVIEWED`. The factory's
 * engine reads the same line to start a ticket at build.
 */
export function planReviewed(plan) {
  return typeof plan === 'string' && plan.split('\n').some((line) => /^(?:[Ss]tatus:\s*)?PLAN REVIEWED$/.test(line.replace(/\*/g, '').trim()));
}

/** Every readable ticket in a tickets folder. Throws when the folder itself is missing. */
export function listTickets(dir) {
  if (!existsSync(dir)) throw new Error(`Tickets folder not found: ${dir}. Set planning.repo in factory.config.json, or run planning-init.mjs.`);
  const tickets = [];
  for (const folder of readdirSync(dir).sort()) {
    const file = path.join(dir, folder, 'ticket.md');
    if (!existsSync(file)) continue;
    const fields = parseFrontmatter(readFileSync(file, 'utf8'));
    if (!fields || typeof fields.key !== 'string') continue;
    const planPath = path.join(dir, folder, 'plan.md');
    const blockedBy = Array.isArray(fields.blocked_by) ? fields.blocked_by : typeof fields.blocked_by === 'string' ? [fields.blocked_by] : [];
    tickets.push({
      key: fields.key.toUpperCase(),
      title: String(fields.title ?? fields.key),
      type: String(fields.type ?? ''),
      status: String(fields.status ?? ''),
      priority: String(fields.priority ?? 'normal'),
      rank: Number.isFinite(fields.rank) ? fields.rank : 0,
      blockedBy: blockedBy.map((key) => String(key).toUpperCase()),
      branch: typeof fields.branch === 'string' ? fields.branch : null,
      folder: path.join(dir, folder),
      file,
      planPath,
      hasPlan: existsSync(planPath),
    });
  }
  return tickets;
}

export function findTicket(tickets, key) {
  return tickets.find((ticket) => ticket.key === key.toUpperCase()) ?? null;
}
