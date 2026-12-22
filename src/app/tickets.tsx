// The Backlog board, the Done list and the ticket detail panel (founder,
// 28 Nov 2026): the backlog in three columns with a row per status, finished
// work on its own screen, and a panel with the whole ticket, its plan, mockups
// and activity, editable inline. All work at 390 px: on a phone the board's
// columns become tabs and the panel fills the screen.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Markdown, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Live, TicketRow } from "../factory/ticketView";
import type { Ticket, TicketPriority, TicketShelf, TicketStatus, TicketType } from "../factory/tickets";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { TicketBodyEditor } from "./ticketBodyEditor";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
const CHANGED = "factory-changed";

const STATUSES: TicketStatus[] = ["filed", "backlog", "later", "done", "canceled"];
const PRIORITIES: TicketPriority[] = ["urgent", "high", "normal", "low"];
const TYPES: TicketType[] = ["feature", "improvement", "bug", "small-bug", "chore"];
const OPEN_STATUSES: TicketStatus[] = ["filed", "backlog", "later"];
/** Statuses that take a ticket off the Board; "in progress" is derived, never set. */
const OFF_BOARD: ReadonlySet<TicketStatus> = new Set(["backlog", "later", "done", "canceled"]);

export const STATUS_TITLE: Record<TicketStatus, string> = { filed: "Filed", backlog: "Backlog", later: "Later", done: "Done", canceled: "Canceled" };
const PRIORITY_TITLE: Record<TicketPriority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
const TYPE_TITLE: Record<TicketType, string> = { feature: "Feature", improvement: "Improvement", bug: "Bug", "small-bug": "Small bug", chore: "Chore", experiment: "Experiment" };
const TYPE_STYLE: Record<TicketType, string> = {
  feature: "border-violet-500/40 text-violet-700 dark:text-violet-300",
  improvement: "border-sky-500/40 text-sky-700 dark:text-sky-300",
  bug: "border-red-500/40 text-red-700 dark:text-red-300",
  "small-bug": "border-orange-500/40 text-orange-700 dark:text-orange-300",
  chore: "border-border text-muted-foreground",
  experiment: "border-teal-500/40 text-teal-700 dark:text-teal-300",
};
const LIVE_STYLE: Record<Live["state"], string> = {
  "in-progress": "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  queued: "bg-secondary text-secondary-foreground",
  merged: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
};
const selectClass = "h-9 rounded-md border border-input bg-transparent px-2 text-sm text-foreground sm:h-8";
const PAGE = 50;

/** The project's tickets for the page, refreshed whenever the factory or a ticket changes. */
export function useTickets(rpc: Rpc, projectId: string | null, closed: boolean) {
  type Data = { enabled: boolean; tickets: TicketRow[]; closedCounts: Record<string, number>; categories: Category[]; live: Record<string, Live>; problems: { folder: string; error: string }[]; prBase: string | null };
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    if (projectId === null) return;
    rpc.call("tickets", { projectId, closed }).then(
      (next) => {
        setData(next as Data);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, projectId, closed]);
  useEffect(refetch, [refetch]);
  useRealtime(CHANGED, refetch);
  return { data, error, refetch };
}

export function TypeMark({ type }: { type: TicketType }) {
  return (
    <span className={cn("shrink-0 rounded border px-1.5 py-px text-[11px] font-medium leading-4", TYPE_STYLE[type])} data-testid="ticket-type">
      {TYPE_TITLE[type]}
    </span>
  );
}

function LiveChip({ live }: { live: Live | undefined }) {
  if (live === undefined) return null;
  return (
    <span className={cn("shrink-0 rounded-full px-2 py-px text-[11px] font-medium leading-4", LIVE_STYLE[live.state])} data-testid="ticket-live">
      {live.state === "in-progress" ? `In progress · ${live.label}` : live.label}
    </span>
  );
}

function ProjectTag({ project }: { project: string | null }) {
  if (project === null) return null;
  return <span className="shrink-0 rounded-full bg-secondary px-2 py-px text-[11px] leading-4 text-secondary-foreground" data-testid="ticket-project">{project}</span>;
}

/** One ticket in the backlog: tap to open, drag to reorder (desktop). */
function Row({ ticket, live, onOpen, onDrop, active }: { ticket: TicketRow; live: Live | undefined; onOpen: () => void; onDrop: (dragged: string) => void; active: boolean }) {
  const [over, setOver] = useState(false);
  return (
    <li
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData("text/factory-backlog", ticket.key);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("text/factory-backlog")) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const dragged = event.dataTransfer.getData("text/factory-backlog");
        if (dragged === "" || dragged === ticket.key) return;
        event.preventDefault();
        onDrop(dragged);
      }}
      className={cn("border-t-2 border-transparent", over && "border-t-foreground")}
      data-testid="backlog-row"
      data-key={ticket.key}
    >
      <button
        type="button"
        onClick={onOpen}
        className={cn("flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-2 text-left text-sm hover:bg-accent md:cursor-grab", active && "bg-accent")}
      >
        <span className="w-[4.5rem] shrink-0 font-mono text-xs font-medium text-muted-foreground">{ticket.key}</span>
        <TypeMark type={ticket.type} />
        <span className="min-w-[12rem] flex-1 basis-full sm:basis-auto">{ticket.title}</span>
        <ProjectTag project={ticket.project} />
        {ticket.blocked_by.length === 0 ? null : (
          <span className="shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">Blocked by {ticket.blocked_by.join(", ")}</span>
        )}
        <LiveChip live={live} />
      </button>
    </li>
  );
}

/** A collapsible group title with its count. `phoneCount`, when given, is what a phone shows instead (the selected column only). */
function GroupHeading({ title, count, phoneCount, open, onToggle, testId }: { title: string; count: number; phoneCount?: number; open: boolean; onToggle: () => void; testId: string }) {
  const badge = "rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-secondary-foreground";
  return (
    <button type="button" onClick={onToggle} className="flex w-full items-center gap-2 py-1 text-left" data-testid={testId} aria-expanded={open}>
      <span className="w-3 text-xs text-muted-foreground">{open ? "▾" : "▸"}</span>
      <span className="text-sm font-semibold">{title}</span>
      {phoneCount === undefined ? (
        <span className={badge}>{count}</span>
      ) : (
        <>
          <span className={cn(badge, "md:hidden")} data-testid={`${testId}-phone-count`}>{phoneCount}</span>
          <span className={cn(badge, "hidden md:inline")}>{count}</span>
        </>
      )}
    </button>
  );
}

function matches(ticket: TicketRow, query: string): boolean {
  if (query === "") return true;
  const haystack = `${ticket.key} ${ticket.title} ${ticket.project ?? ""} ${ticket.type} ${ticket.branch ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
}

/** A backlog category: the project's columns, left to right (Factory settings). */
export type Category = { id: string; label: string };
const DRAG = "text/factory-backlog";

/** The category a ticket moved into the backlog starts in: bugs for defects and chores, else product, else the first. */
export function defaultShelf(type: TicketType, categories: Category[]): TicketShelf | null {
  const has = (id: string) => categories.some((category) => category.id === id);
  if ((type === "bug" || type === "small-bug" || type === "chore") && has("bugs")) return "bugs";
  if (has("product")) return "product";
  return categories[0]?.id ?? null;
}

/** Linear-style priority mark: urgent is a filled square, the rest are one to three bars. */
function PriorityMark({ priority }: { priority: TicketPriority }) {
  if (priority === "urgent") {
    return <span className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] bg-orange-500 text-[10px] font-bold leading-none text-white" title="Urgent" aria-label="Urgent">!</span>;
  }
  const bars = priority === "high" ? 3 : priority === "normal" ? 2 : 1;
  return (
    <span className="inline-flex h-3.5 shrink-0 items-end gap-[2px]" title={PRIORITY_TITLE[priority]} aria-label={PRIORITY_TITLE[priority]}>
      {[1, 2, 3].map((bar) => (
        <span key={bar} className={cn("w-[3px] rounded-[1px]", bar <= bars ? "bg-foreground/70" : "bg-foreground/15")} style={{ height: `${4 + bar * 3}px` }} />
      ))}
    </span>
  );
}

/** One ticket on the board: a bordered card, tap to open, drag to move (desktop). */
function Card({ ticket, live, active, onOpen, onDrop }: { ticket: TicketRow; live: Live | undefined; active: boolean; onOpen: () => void; onDrop: (dragged: string) => void }) {
  const [over, setOver] = useState(false);
  return (
    <li
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(DRAG, ticket.key);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(DRAG)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const dragged = event.dataTransfer.getData(DRAG);
        if (dragged === "" || dragged === ticket.key) return;
        event.preventDefault();
        event.stopPropagation();
        onDrop(dragged);
      }}
      className={cn("rounded-lg border-t-2 border-transparent", over && "border-t-foreground")}
      data-testid="backlog-card"
      data-key={ticket.key}
    >
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left shadow-sm transition-colors hover:border-foreground/25 md:cursor-grab",
          active && "border-foreground/40 ring-1 ring-foreground/20",
        )}
      >
        <span className="flex items-center gap-2">
          <PriorityMark priority={ticket.priority} />
          <span className="font-mono text-[11px] font-medium text-muted-foreground">{ticket.key}</span>
          {ticket.blocked_by.length === 0 ? null : (
            <span className="ml-auto truncate text-[11px] font-medium text-amber-600 dark:text-amber-400">Blocked by {ticket.blocked_by.join(", ")}</span>
          )}
        </span>
        <span className="text-sm leading-snug">{ticket.title}</span>
        <span className="flex flex-wrap items-center gap-1.5">
          <TypeMark type={ticket.type} />
          <ProjectTag project={ticket.project} />
          <LiveChip live={live} />
        </span>
      </button>
    </li>
  );
}

/** Backlog tickets in board order: priority first, then the manual rank. */
function boardOrder(a: TicketRow, b: TicketRow): number {
  return PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.rank - b.rank || a.key.localeCompare(b.key, undefined, { numeric: true });
}

/**
 * The Backlog as a board: a column per backlog category,
 * in the configured order (for example Ideas, Product backlog, Bugs & tech debt),
 * and a row per priority, empty priorities hidden. Only status backlog shows:
 * filed and parked (later) work lives on the Board. On a phone the columns
 * become tabs, so each card is drawn once.
 */
export function BacklogBoard({ rpc, projectId, tickets, categories, live, openKey, onOpen, run, actions }: { rpc: Rpc; projectId: string; tickets: TicketRow[]; categories: Category[]; live: Record<string, Live>; openKey: string | null; onOpen: (key: string) => void; run: (work: Promise<unknown>) => void; actions?: ReactNode }) {
  const [query, setQuery] = useState("");
  const [tabChoice, setTab] = useState<string | null>(null);
  const tab = tabChoice !== null && categories.some((category) => category.id === tabChoice) ? tabChoice : (categories[0]?.id ?? "");
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const shelved = useMemo(() => tickets.filter((ticket) => ticket.status === "backlog"), [tickets]);
  const visible = useMemo(() => shelved.filter((ticket) => matches(ticket, query.trim())).sort(boardOrder), [shelved, query]);
  const known = new Set(categories.map((category) => category.id));
  const uncategorised = visible.filter((ticket) => ticket.shelf === null || !known.has(ticket.shelf));
  const before = (dragged: string, target: string) => run(rpc.call("ticketMove", { projectId, key: dragged, before: target }));
  const into = (dragged: string, priority: TicketPriority, shelf: string) => run(rpc.call("ticketMove", { projectId, key: dragged, into: { priority, shelf } }));
  const card = (ticket: TicketRow) => (
    <Card key={ticket.key} ticket={ticket} live={live[ticket.key]} active={ticket.key === openKey} onOpen={() => onOpen(ticket.key)} onDrop={(dragged) => before(dragged, ticket.key)} />
  );
  const count = (shelf: string) => visible.filter((ticket) => ticket.shelf === shelf).length;
  const grid = { gridTemplateColumns: `repeat(${Math.max(categories.length, 1)}, minmax(0, 1fr))` };
  if (categories.length === 0) return <p className="text-sm text-muted-foreground">No backlog categories are set. Add them in Factory settings.</p>;
  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search the backlog"
          aria-label="Search the backlog"
          className="h-10 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-base sm:h-9 sm:text-sm"
          data-testid="backlog-search"
        />
        {actions}
      </div>
      {/* Phones: one category at a time. */}
      <div className="flex gap-1 rounded-lg bg-secondary/60 p-1 md:hidden" role="tablist" data-testid="backlog-tabs">
        {categories.map((category) => (
          <button
            key={category.id}
            type="button"
            role="tab"
            aria-selected={tab === category.id}
            onClick={() => setTab(category.id)}
            className={cn("flex-1 rounded-md px-1.5 py-1.5 text-xs font-medium leading-tight", tab === category.id ? "bg-background shadow-sm" : "text-muted-foreground")}
            data-testid={`backlog-tab-${category.id}`}
          >
            {category.label} <span className="tabular-nums text-muted-foreground">{count(category.id)}</span>
          </button>
        ))}
      </div>
      {/* Desktop: the column headers. */}
      <div className="hidden gap-3 md:grid" style={grid}>
        {categories.map((category) => (
          <div key={category.id} className="flex items-center gap-2 px-1 text-sm font-semibold" data-testid={`backlog-column-${category.id}`}>
            {category.label}
            <span className="text-xs font-medium tabular-nums text-muted-foreground">{count(category.id)}</span>
          </div>
        ))}
      </div>
      {PRIORITIES.map((priority) => {
        const inRow = visible.filter((ticket) => ticket.priority === priority && ticket.shelf !== null && known.has(ticket.shelf));
        if (inRow.length === 0) return null;
        const open = !(folded[priority] ?? false);
        // On a phone only one category shows, so a priority with nothing in it there is hidden too.
        const emptyHere = !inRow.some((ticket) => ticket.shelf === tab);
        return (
          <section key={priority} className={cn("space-y-2", emptyHere && "hidden md:block")} data-testid={`backlog-row-${priority}`}>
            <GroupHeading
              title={PRIORITY_TITLE[priority]}
              count={inRow.length}
              phoneCount={inRow.filter((ticket) => ticket.shelf === tab).length}
              open={open}
              onToggle={() => setFolded({ ...folded, [priority]: open })}
              testId={`backlog-heading-${priority}`}
            />
            {!open ? null : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-[var(--cols)]" style={{ "--cols": grid.gridTemplateColumns } as CSSProperties}>
                {categories.map((category) => {
                  const cell = inRow.filter((ticket) => ticket.shelf === category.id);
                  return (
                    <ul
                      key={category.id}
                      className={cn("min-h-16 space-y-2 rounded-xl bg-secondary/40 p-2", tab === category.id ? "block" : "hidden md:block")}
                      onDragOver={(event) => event.dataTransfer.types.includes(DRAG) && event.preventDefault()}
                      onDrop={(event) => {
                        const dragged = event.dataTransfer.getData(DRAG);
                        if (dragged !== "") into(dragged, priority, category.id);
                      }}
                      data-testid={`backlog-cell-${priority}-${category.id}`}
                    >
                      {cell.map(card)}
                      {cell.length === 0 ? <li className="px-1 py-3 text-center text-xs text-muted-foreground">Nothing here</li> : null}
                    </ul>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
      {uncategorised.length === 0 ? null : (
        <section className="space-y-2" data-testid="backlog-uncategorised">
          <p className="text-sm font-semibold text-amber-600 dark:text-amber-400">Needs a category ({uncategorised.length})</p>
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-3">{uncategorised.map(card)}</ul>
        </section>
      )}
      {visible.length === 0 ? <p className="text-sm text-muted-foreground">{query.trim() === "" ? "The backlog is empty." : "No backlog tickets match."}</p> : null}
    </div>
  );
}

/** Done and canceled tickets, newest first, searchable: the backlog's old list, for finished work. */
export function DoneView({ tickets, live, openKey, onOpen }: { tickets: TicketRow[]; live: Record<string, Live>; openKey: string | null; onOpen: (key: string) => void }) {
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<Record<string, boolean>>({ canceled: true });
  const [shown, setShown] = useState<Record<string, number>>({});
  const searching = query.trim() !== "";
  const visible = useMemo(
    () =>
      tickets
        .filter((ticket) => (ticket.status === "done" || ticket.status === "canceled") && matches(ticket, query.trim()))
        .sort((a, b) => (b.closed ?? "").localeCompare(a.closed ?? "") || b.key.localeCompare(a.key, undefined, { numeric: true })),
    [tickets, query],
  );
  return (
    <div className="space-y-4">
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search finished tickets"
        aria-label="Search finished tickets"
        className="h-10 w-full rounded-md border border-input bg-transparent px-3 text-base sm:h-9 sm:text-sm"
        data-testid="done-search"
      />
      {(["done", "canceled"] as const).map((status) => {
        const group = visible.filter((ticket) => ticket.status === status);
        if (group.length === 0 && searching) return null;
        const open = searching || !(folded[status] ?? false);
        const limit = shown[status] ?? PAGE;
        return (
          <section key={status} className="space-y-1" data-testid={`done-group-${status}`}>
            <GroupHeading title={STATUS_TITLE[status]} count={group.length} open={open} onToggle={() => setFolded({ ...folded, [status]: open })} testId={`done-heading-${status}`} />
            {!open ? null : group.length === 0 ? (
              <p className="pl-5 text-sm text-muted-foreground">None.</p>
            ) : (
              <>
                <ul className="pl-3">
                  {group.slice(0, limit).map((ticket) => (
                    <Row key={ticket.key} ticket={ticket} live={live[ticket.key]} active={ticket.key === openKey} onOpen={() => onOpen(ticket.key)} onDrop={() => undefined} />
                  ))}
                </ul>
                {group.length > limit ? (
                  <Button variant="ghost" size="sm" className="ml-3" onClick={() => setShown({ ...shown, [status]: limit + PAGE * 4 })}>
                    Show more ({group.length - limit} left)
                  </Button>
                ) : null}
              </>
            )}
          </section>
        );
      })}
      {searching && visible.length === 0 ? <p className="text-sm text-muted-foreground">No finished tickets match.</p> : null}
    </div>
  );
}

// ------------------------------------------------------------ detail panel

type Detail = {
  ticket: Ticket;
  path: string;
  plan: string | null;
  mockups: { name: string; path: string; image: boolean }[];
  hostId: string | null;
  live: Live | null;
  prBase: string | null;
  categories: Category[];
  hold: string | null;
};

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

function MockupThumb({ rpc, projectId, ticketKey, name, onOpen }: { rpc: Rpc; projectId: string; ticketKey: string; name: string; onOpen: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    rpc.call("ticketImage", { projectId, key: ticketKey, name }).then(
      (image) => !cancelled && setSrc(`data:${image.mimeType};base64,${image.base64}`),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, projectId, ticketKey, name]);
  return (
    <button type="button" onClick={onOpen} className="overflow-hidden rounded-md border border-border bg-muted/30 text-left hover:bg-accent" data-testid="ticket-mockup" title={name}>
      {src === null ? <div className="h-20 w-28" /> : <img src={src} alt="" className="block h-20 w-28 object-cover object-top" />}
      <span className="block max-w-28 truncate px-1.5 py-1 text-[11px]">{name}</span>
    </button>
  );
}

/**
 * Where a right-hand panel starts: below bb's page header, like the What
 * changed panel. Render `<span ref={setAnchor} hidden />` inside the page.
 */
export function usePanelTop(): { top: number; setAnchor: (element: HTMLElement | null) => void } {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const place = () => {
      let scroller: HTMLElement | null = anchor?.parentElement ?? null;
      while (scroller !== null && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      const host = scroller ?? anchor?.parentElement ?? null;
      setTop(host === null ? 0 : Math.max(0, Math.round(host.getBoundingClientRect().top)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  return { top, setAnchor };
}

/** The whole ticket in a panel at the right (the full screen on a phone). */
export function TicketPanel({ rpc, projectId, ticketKey, onOpen, onClose, onOpenThread }: { rpc: Rpc; projectId: string; ticketKey: string; onOpen: (key: string) => void; onClose: () => void; onOpenThread?: (threadId: string) => void }) {
  const navigate = useBbNavigate();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const { top, setAnchor } = usePanelTop();
  const load = useCallback(() => {
    rpc.call("ticket", { projectId, key: ticketKey }).then(
      (next) => {
        setDetail(next as Detail);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, projectId, ticketKey]);
  useEffect(load, [load]);
  useRealtime(CHANGED, load);
  // Moving to the backlog without a category: the category they are choosing.
  const [toBacklog, setToBacklog] = useState<string | null>(null);
  // The body being edited: the text it opened with, which a save must still find in the file.
  const [draft, setDraft] = useState<{ base: string } | null>(null);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      // Escape closes the panel, but never while the title or text is being edited: that would drop the edit.
      if (event.key === "Escape" && editing === null && draft === null) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editing, draft]);
  const act = (work: Promise<unknown>) => work.then(load, (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  const update = (patch: { status?: TicketStatus; priority?: TicketPriority; type?: TicketType; title?: string; shelf?: TicketShelf | null }) => act(rpc.call("ticketUpdate", { projectId, key: ticketKey, ...patch }));
  // Saving the body: refused if the file's body changed since it was opened (`base`). Unchanged text writes nothing.
  const saveBody = (text: string) => {
    if (draft === null) return;
    if (text === draft.base) return setDraft(null);
    void rpc.call("ticketUpdate", { projectId, key: ticketKey, body: text, expectedBody: draft.base }).then(
      () => {
        setDraft(null);
        load();
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  const preview = (path: string) => {
    if (detail?.hostId == null) return;
    navigate.experimental_openFilePreview({ target: { kind: "host", hostId: detail.hostId, path }, location: null });
  };
  const ticket = detail?.ticket;
  // Started by the Factory: it cannot leave the Board from here, and the panel says why.
  const hold = detail?.hold ?? null;
  return (
    <>
      <span ref={setAnchor} hidden />
      <aside
        className="fixed bottom-0 right-0 z-50 flex w-full max-w-xl flex-col overflow-y-auto border-l border-border bg-background shadow-xl"
        style={{ top }}
        data-testid="ticket-panel"
        aria-label={`Ticket ${ticketKey}`}
      >
        <div className="sticky top-0 z-10 flex items-start gap-2 border-b border-border bg-background px-5 py-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono font-medium text-foreground">{ticketKey}</span>
              {ticket === undefined ? null : <TypeMark type={ticket.type} />}
              {ticket === undefined ? null : <ProjectTag project={ticket.project} />}
              <LiveChip live={detail?.live ?? undefined} />
            </p>
            {ticket === undefined ? null : editing !== null ? (
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (editing.trim() !== "" && editing.trim() !== ticket.title) void update({ title: editing.trim() });
                  setEditing(null);
                }}
              >
                <input autoFocus value={editing} onChange={(event) => setEditing(event.target.value)} onKeyDown={(event) => event.key === "Escape" && setEditing(null)} className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-base" aria-label="Title" data-testid="ticket-title-input" />
                <Button type="submit" size="sm" className="h-9">Save</Button>
              </form>
            ) : (
              <button type="button" className="text-left text-base font-semibold leading-snug hover:underline" title="Edit the title" onClick={() => setEditing(ticket.title)} data-testid="ticket-title">
                {ticket.title}
              </button>
            )}
          </div>
          <Button variant="ghost" size="sm" className="h-8 px-2" onClick={onClose} aria-label="Close" data-testid="ticket-panel-close">
            Close
          </Button>
        </div>
        <div className="space-y-5 px-5 py-4">
          {error === null ? null : <p role="alert" className="text-sm text-destructive">{error}</p>}
          {ticket === undefined ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Field label="Status">
                  <select className={selectClass} value={toBacklog !== null ? "backlog" : ticket.status} onChange={(event) => {
                      const status = event.target.value as TicketStatus;
                      // The backlog needs a category: they pick one, starting from the type's usual one.
                      if (status === "backlog" && ticket.shelf === null) return setToBacklog(defaultShelf(ticket.type, detail?.categories ?? []) ?? "");
                      setToBacklog(null);
                      void update({ status });
                    }} data-testid="ticket-status">
                    {STATUSES.map((status) => (
                      <option key={status} value={status} disabled={hold !== null && status !== ticket.status && OFF_BOARD.has(status)}>
                        {STATUS_TITLE[status]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Priority">
                  <select className={selectClass} value={ticket.priority} onChange={(event) => void update({ priority: event.target.value as TicketPriority })} data-testid="ticket-priority">
                    {PRIORITIES.map((priority) => <option key={priority} value={priority}>{PRIORITY_TITLE[priority]}</option>)}
                  </select>
                </Field>
                <Field label="Category">
                  <select
                    className={selectClass}
                    value={ticket.shelf ?? ""}
                    onChange={(event) => void update({ shelf: event.target.value === "" ? null : (event.target.value as TicketShelf) })}
                    data-testid="ticket-shelf"
                  >
                    <option value="">None</option>
                    {(detail?.categories ?? []).map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}
                    {ticket.shelf !== null && !(detail?.categories ?? []).some((category) => category.id === ticket.shelf) ? <option value={ticket.shelf}>{ticket.shelf}</option> : null}
                  </select>
                </Field>
                <Field label="Type">
                  <select className={selectClass} value={ticket.type} onChange={(event) => void update({ type: event.target.value as TicketType })} data-testid="ticket-type-select">
                    {TYPES.map((type) => <option key={type} value={type}>{TYPE_TITLE[type]}</option>)}
                  </select>
                </Field>
              </div>
              {hold === null ? null : (
                <p className="-mt-3 text-xs text-muted-foreground" data-testid="ticket-hold">
                  {hold}
                </p>
              )}
              {toBacklog === null ? null : (
                <form
                  className="-mt-2 flex flex-wrap items-end gap-2 rounded-md border border-border p-3"
                  data-testid="ticket-backlog-category"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (toBacklog === "") return;
                    const shelf = toBacklog;
                    setToBacklog(null);
                    void update({ status: "backlog", shelf });
                  }}
                >
                  <Field label="Which backlog category?">
                    <select className={cn(selectClass, "min-w-44")} value={toBacklog} onChange={(event) => setToBacklog(event.target.value)} data-testid="ticket-backlog-category-select">
                      {(detail?.categories ?? []).map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}
                    </select>
                  </Field>
                  <Button type="submit" size="sm" className="h-9 sm:h-8" disabled={toBacklog === ""} data-testid="ticket-backlog-confirm">Move to backlog</Button>
                  <Button type="button" variant="ghost" size="sm" className="h-9 sm:h-8" onClick={() => setToBacklog(null)}>Cancel</Button>
                </form>
              )}
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
                {ticket.blocked_by.length === 0 ? null : (
                  <>
                    <dt className="text-muted-foreground">Blocked by</dt>
                    <dd className="flex flex-wrap gap-2">
                      {ticket.blocked_by.map((key) => (
                        <button key={key} type="button" className="font-mono text-sm underline underline-offset-2" onClick={() => onOpen(key)} data-testid="ticket-blocker">
                          {key}
                        </button>
                      ))}
                    </dd>
                  </>
                )}
                {ticket.duplicate_of === null ? null : (
                  <>
                    <dt className="text-muted-foreground">Duplicate of</dt>
                    <dd>
                      <button type="button" className="font-mono underline underline-offset-2" onClick={() => onOpen(ticket.duplicate_of!)}>{ticket.duplicate_of}</button>
                    </dd>
                  </>
                )}
                {ticket.branch === null ? null : (
                  <>
                    <dt className="text-muted-foreground">Branch</dt>
                    <dd className="break-all font-mono text-xs leading-5">{ticket.branch}</dd>
                  </>
                )}
                {ticket.pr === null ? null : (
                  <>
                    <dt className="text-muted-foreground">Pull request</dt>
                    <dd>
                      {detail?.prBase == null ? (
                        `#${ticket.pr}`
                      ) : (
                        <button type="button" className="underline underline-offset-2" onClick={() => navigate.openUrl(`${detail.prBase}${ticket.pr}`)} data-testid="ticket-pr">
                          #{ticket.pr}
                        </button>
                      )}
                    </dd>
                  </>
                )}
                <dt className="text-muted-foreground">Filed</dt>
                <dd>{ticket.created}{ticket.closed === null ? "" : ` · closed ${ticket.closed}`}</dd>
              </dl>
              {detail?.live?.threadId != null && onOpenThread !== undefined ? (
                <Button variant="outline" size="sm" className="h-9 sm:h-8" onClick={() => onOpenThread(detail.live!.threadId!)}>
                  Open thread
                </Button>
              ) : null}
              {draft !== null ? (
                <TicketBodyEditor key={draft.base} text={draft.base} onSave={saveBody} onCancel={() => setDraft(null)} />
              ) : (
                <section className="space-y-2" data-testid="ticket-body">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Ticket</h3>
                    <Button variant="outline" size="sm" className="h-8 px-2" onClick={() => setDraft({ base: ticket.body })} data-testid="ticket-body-edit">
                      Edit
                    </Button>
                  </div>
                  {ticket.body.trim() === "" ? <p className="text-sm text-muted-foreground">No text yet.</p> : <Markdown content={ticket.body} className="text-sm" />}
                </section>
              )}
              {detail?.plan == null ? null : (
                <details className="rounded-md border border-border" data-testid="ticket-plan">
                  <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Plan</summary>
                  <div className="space-y-2 border-t border-border px-3 py-3">
                    <Markdown content={detail.plan} className="text-sm" />
                  </div>
                </details>
              )}
              {detail === null || detail.mockups.length === 0 ? null : (
                <section className="space-y-2" data-testid="ticket-mockups">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Mockups</h3>
                  <div className="flex flex-wrap gap-2">
                    {detail.mockups.map((mockup) =>
                      mockup.image ? (
                        <MockupThumb key={mockup.name} rpc={rpc} projectId={projectId} ticketKey={ticketKey} name={mockup.name} onOpen={() => preview(mockup.path)} />
                      ) : (
                        <button key={mockup.name} type="button" onClick={() => preview(mockup.path)} className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" data-testid="ticket-mockup">
                          {mockup.name}
                        </button>
                      ),
                    )}
                  </div>
                </section>
              )}
              <section className="space-y-2" data-testid="ticket-activity">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Activity</h3>
                {ticket.activity.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing yet.</p>
                ) : (
                  <ul className="space-y-2">
                    {ticket.activity.map((entry, index) => {
                      const head = /^(\d{4}-\d{2}-\d{2}) ([^:\n]+): ([\s\S]*)$/.exec(entry);
                      return (
                        <li key={index} className="border-l-2 border-border pl-3">
                          {head === null ? null : (
                            <p className="text-xs text-muted-foreground">
                              <span className="font-medium text-foreground">{head[2]}</span> · {head[1]}
                            </p>
                          )}
                          <Markdown content={head === null ? entry : (head[3] ?? "")} className="text-sm" />
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
              {detail === null || detail.hostId === null ? null : (
                <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => preview(detail.path)}>
                  Open the ticket file
                </Button>
              )}
            </>
          )}
        </div>
      </aside>
    </>
  );
}

/** A page's ticket panel: `open(key)` shows it, and `panel` renders it. */
export function useTicketPanel(rpc: Rpc, projectId: string | null, onOpenThread?: (threadId: string) => void) {
  const [key, setKey] = useState<string | null>(null);
  const close = useCallback(() => setKey(null), []);
  const panel =
    key === null || projectId === null ? null : (
      <TicketPanel key={key} rpc={rpc} projectId={projectId} ticketKey={key} onOpen={setKey} onClose={close} onOpenThread={onOpenThread} />
    );
  return { openKey: key, open: setKey, close, panel };
}
