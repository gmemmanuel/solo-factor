// The ticket file library: format round-trips, key allocation under
// concurrency and rank moves.
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TicketStore } from "../src/factory/ticketStore.js";
import { folderKey, folderName, parseTicket, rankMove, serialiseTicket, splitActivity, type Ticket } from "../src/factory/tickets.js";

const NOW = new Date(2026, 10, 28, 12).getTime();

function store(extra: Partial<ConstructorParameters<typeof TicketStore>[0]> = {}) {
  const vault = mkdtempSync(join(tmpdir(), "tickets-"));
  const root = join(vault, "Tickets");
  mkdirSync(root);
  return new TicketStore({ root, prefix: "APP", now: () => NOW, ...extra });
}

const SAMPLE: Ticket = {
  key: "APP-1070",
  title: 'Only a tap approves: "yes" is not consent',
  type: "bug",
  status: "filed",
  priority: "high",
  shelf: null,
  rank: 1000,
  project: "Coaching intelligence",
  blocked_by: ["APP-1065", "APP-7"],
  duplicate_of: null,
  created: "2026-11-26",
  closed: null,
  branch: "sam/app-1070-only-a-tap",
  pr: 2240,
  body: "## Product impact\n\n**Today:** words approve a card.\n\n## Definition of done\n\n* A tap approves.",
  activity: ["2026-11-28 Architect: Filed.", "2026-11-28 Code review: receipt\n```\nfactory-review:v1\n```"],
  folder: "APP-1070 - Only a tap approves",
};

describe("ticket files", () => {
  it("round-trips through the file format", () => {
    const text = serialiseTicket(SAMPLE);
    const { ticket, ignored } = parseTicket(text, SAMPLE.folder);
    expect(ignored).toEqual([]);
    expect(ticket).toEqual(SAMPLE);
    expect(serialiseTicket(ticket)).toBe(text);
    expect(text).toContain("blocked_by: [APP-1065, APP-7]");
    expect(text).toContain('title: "Only a tap approves: \\"yes\\" is not consent"');
  });

  it("reads frontmatter written by hand or by a notes app (block lists, quotes, comments) and drops unknown fields", () => {
    const text = [
      "---",
      "key: APP-3",
      "title: 'It''s plain'",
      "type: chore",
      "status: later # parked",
      "priority: low",
      "rank: 5",
      "project:",
      "blocked_by:",
      "  - APP-1",
      "  - APP-2",
      "tags: [x]",
      "created: 2026-01-02",
      "---",
      "Body text",
      "",
      "## Activity",
      "",
      "- 2026-01-02 Founder: first",
      "  second line",
    ].join("\n");
    const { ticket, ignored } = parseTicket(text, "APP-3 - It's plain");
    expect(ignored).toEqual(["tags"]);
    expect(ticket).toMatchObject({ title: "It's plain", status: "later", project: null, blocked_by: ["APP-1", "APP-2"], closed: null, pr: null, body: "Body text" });
    expect(ticket.activity).toEqual(["2026-01-02 Founder: first\nsecond line"]);
  });

  it("rejects a closed-set violation", () => {
    const text = serialiseTicket(SAMPLE).replace("status: filed", "status: in-progress");
    expect(() => parseTicket(text, SAMPLE.folder)).toThrow(/status/);
  });

  it("names folders safely and reads the key back", () => {
    expect(folderName("APP-9", "Fix: the a/b [test] #1 | now")).toBe("APP-9 - Fix the a b test 1 now");
    expect(folderName("APP-9", "x".repeat(80)).length).toBeLessThanOrEqual(72);
    expect(folderKey("APP-9 - Fix")).toBe("APP-9");
    expect(folderKey("APP-9")).toBe("APP-9");
    expect(folderKey("NO-LINEAR - Factory tracker")).toBeNull();
  });

  it("splits activity from the body", () => {
    expect(splitActivity("A\n\n## Activity\n\n- one\n- two\n  more")).toEqual({ body: "A", activity: ["one", "two\nmore"] });
  });
});

describe("ranking", () => {
  const group = [
    { key: "APP-1", rank: 1000 },
    { key: "APP-2", rank: 2000 },
    { key: "APP-3", rank: 3000 },
  ];
  it("moves into the gap between neighbours", () => {
    expect([...rankMove(group, "APP-3", { before: "APP-2" })]).toEqual([["APP-3", 1500]]);
    expect([...rankMove(group, "APP-1", { after: "APP-3" })]).toEqual([["APP-1", 4000]]);
    expect([...rankMove(group, "APP-3", { top: true })]).toEqual([["APP-3", 0]]);
    expect([...rankMove(group, "APP-1", { bottom: true })]).toEqual([["APP-1", 4000]]);
  });
  it("renumbers the group when there is no gap", () => {
    const tight = [{ key: "APP-1", rank: 1 }, { key: "APP-2", rank: 2 }, { key: "APP-3", rank: 3 }];
    expect([...rankMove(tight, "APP-3", { before: "APP-2" })]).toEqual([["APP-1", 1000], ["APP-3", 2000], ["APP-2", 3000]]);
  });
});

describe("TicketStore", () => {
  it("allocates unique keys under concurrent creates and files each at the bottom of its group", async () => {
    const tickets = store();
    const made = await Promise.all(Array.from({ length: 25 }, (_, i) => tickets.create({ type: "bug", title: `Bug ${i}`, priority: "high" }, "Architect")));
    expect(new Set(made.map((t) => t.key)).size).toBe(25);
    expect(made.map((t) => t.key).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `APP-${i + 1}`).sort());
    expect(new Set(made.map((t) => t.rank)).size).toBe(25);
    // A second store on the same folder (another caller in the plugin) shares the lock.
    const other = new TicketStore({ root: tickets.root, prefix: "APP" });
    const [a, b] = await Promise.all([tickets.create({ type: "chore", title: "A", priority: "low" }, "x"), other.create({ type: "chore", title: "B", priority: "low" }, "y")]);
    expect(new Set([a.key, b.key])).toEqual(new Set(["APP-26", "APP-27"]));
  });

  it("keys follow the highest number in use, including imported and closed tickets", async () => {
    const tickets = store();
    mkdirSync(join(tickets.root, "APP-1040 - Old"));
    writeFileSync(join(tickets.root, "APP-1040 - Old", "ticket.md"), serialiseTicket({ ...SAMPLE, key: "APP-1040", status: "done", closed: "2026-11-01", folder: "" }));
    mkdirSync(join(tickets.root, "NO-LINEAR - Something"));
    const made = await tickets.create({ type: "feature", title: "New", priority: "normal" }, "Architect");
    expect(made.key).toBe("APP-1041");
    expect(readFileSync(join(tickets.root, "APP-1041 - New", "ticket.md"), "utf8")).toContain("## Product impact");
  });

  it("sets fields with an activity line, closes and reopens, and moves a regrouped ticket to the bottom", async () => {
    const tickets = store();
    const one = await tickets.create({ type: "bug", title: "One", priority: "high" }, "Architect");
    await tickets.create({ type: "bug", title: "Two", priority: "normal" }, "Architect");
    const moved = await tickets.update(one.key, { priority: "normal" }, "Founder");
    expect(moved.rank).toBe(2000);
    expect(moved.activity.at(-1)).toBe("2026-11-28 Founder: priority high → normal.");
    const done = await tickets.update(one.key, { status: "done" }, "Ship · APP-1");
    expect(done.closed).toBe("2026-11-28");
    const reopened = await tickets.update(one.key, { status: "filed" }, "Founder");
    expect(reopened.closed).toBeNull();
    const dup = await tickets.update(one.key, { duplicateOf: "APP-2" }, "Architect");
    expect(dup).toMatchObject({ status: "canceled", duplicate_of: "APP-2" });
    await expect(tickets.update(one.key, { duplicateOf: "APP-99" }, "x")).rejects.toThrow(/No ticket APP-99/);
  });

  it("blocks, unblocks, notes and ranks; refuses a rank across groups", async () => {
    const tickets = store();
    const a = await tickets.create({ type: "bug", title: "A", priority: "high" }, "x");
    const b = await tickets.create({ type: "bug", title: "B", priority: "high" }, "x");
    const c = await tickets.create({ type: "bug", title: "C", priority: "low" }, "x");
    expect((await tickets.block(a.key, b.key, "Architect")).blocked_by).toEqual(["APP-2"]);
    expect((await tickets.unblock(a.key, b.key, "Architect")).blocked_by).toEqual([]);
    expect((await tickets.note(a.key, "Plan written.\nSecond line.", "Architect")).activity.at(-1)).toBe("2026-11-28 Architect: Plan written.\nSecond line.");
    await tickets.rank(b.key, { before: a.key }, "Founder");
    expect(tickets.list().tickets.map((t) => t.key)).toEqual(["APP-2", "APP-1", "APP-3"]);
    await expect(tickets.rank(c.key, { before: a.key }, "Founder")).rejects.toThrow(/set the status and priority first/);
    // The file on disk reads back the same.
    expect(parseTicket(readFileSync(join(tickets.root, "APP-1 - A", "ticket.md"), "utf8"), "APP-1 - A").ticket.activity).toHaveLength(4);
  });

  it("commits changed paths in one batch through the vault's publish command, and retries a failed one", async () => {
    const calls: { paths: string[]; message: string }[] = [];
    let fail = true;
    const tickets = store({
      syncDelayMs: 10_000,
      sync: async (paths, message) => {
        if (fail) {
          fail = false;
          throw new Error("offline");
        }
        calls.push({ paths, message });
      },
    });
    await tickets.create({ type: "bug", title: "A", priority: "high" }, "Architect");
    await tickets.create({ type: "bug", title: "B", priority: "high" }, "Architect");
    await tickets.flush();
    expect(calls).toEqual([]);
    await tickets.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.paths).toEqual(["Tickets/APP-1 - A/ticket.md", "Tickets/APP-2 - B/ticket.md"]);
    expect(calls[0]!.message).toContain("Tickets: 2 changes");
  });

  it("reads the exact filing time from the vault commit, alone or in a batch, and gives null without one", async () => {
    const vault = mkdtempSync(join(tmpdir(), "tickets-git-"));
    const root = join(vault, "Tickets");
    mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", ["-C", vault, ...args], { encoding: "utf8" });
    git("init", "-q");
    const filedAt = new Date(2026, 11, 8, 12, 2, 0).getTime();
    const sync = async (paths: string[], message: string) => {
      git("add", ...paths);
      const when = `${Math.floor(filedAt / 1000)} -0500`;
      execFileSync("git", ["-C", vault, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message], {
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      });
    };
    const tickets = new TicketStore({ root, vaultRoot: vault, prefix: "APP", now: () => filedAt, syncDelayMs: 10_000, sync });
    const one = await tickets.create({ type: "bug", title: "Alone", priority: "high" }, "Architect");
    await tickets.flush();
    const two = await tickets.create({ type: "bug", title: "B", priority: "high" }, "Architect");
    const three = await tickets.create({ type: "bug", title: "C", priority: "high" }, "Architect");
    await tickets.flush();
    expect(await tickets.filedAt(one.key, one.created)).toBe(filedAt);
    expect(await tickets.filedAt(two.key, two.created)).toBe(filedAt);
    expect(await tickets.filedAt(three.key, three.created)).toBe(filedAt);
    // A key with no filing commit, and a day that disagrees with created, give null.
    expect(await tickets.filedAt("APP-99", "2026-12-08")).toBeNull();
    expect(await tickets.filedAt(one.key, "2026-12-07")).toBeNull();
    // No git history at all.
    expect(await store().filedAt("APP-1", null)).toBeNull();
  });

  it("requires one of the project's categories for a backlog ticket, and keeps it in the file", async () => {
    const tickets = store({ categories: () => [{ id: "ideas", label: "Ideas" }, { id: "product", label: "Product backlog" }, { id: "bugs", label: "Bugs & tech debt" }] });
    await expect(tickets.create({ type: "bug", title: "No category", priority: "low", status: "backlog" }, "x")).rejects.toThrow(/needs a category: ideas \(Ideas\), product/);
    await expect(tickets.create({ type: "bug", title: "Unknown", priority: "low", status: "backlog", shelf: "someday" }, "x")).rejects.toThrow(/category must be one of/);
    const idea = await tickets.create({ type: "feature", title: "Idea", priority: "low", status: "backlog", shelf: "ideas" }, "Architect");
    expect(readFileSync(join(tickets.root, idea.folder, "ticket.md"), "utf8")).toContain("shelf: ideas");
    const filed = await tickets.create({ type: "bug", title: "Filed", priority: "high" }, "x");
    // Parked work lives on the Board, so later needs no category.
    expect((await tickets.update(filed.key, { status: "later" }, "Founder")).shelf).toBeNull();
    await expect(tickets.update(filed.key, { status: "backlog" }, "Founder")).rejects.toThrow(/needs a category/);
    expect((await tickets.update(filed.key, { status: "backlog", shelf: "bugs" }, "Founder")).activity.at(-1)).toContain("status later → backlog; category bugs.");
    await expect(tickets.update(idea.key, { shelf: null }, "x")).rejects.toThrow(/needs a category/);
  });

  it("reports unreadable files without failing the list", () => {
    const tickets = store();
    mkdirSync(join(tickets.root, "APP-5 - Broken"));
    writeFileSync(join(tickets.root, "APP-5 - Broken", "ticket.md"), "no frontmatter");
    expect(tickets.list()).toEqual({ tickets: [], problems: [{ folder: "APP-5 - Broken", error: "ticket.md has no frontmatter." }] });
  });
});
