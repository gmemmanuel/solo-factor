// The Performance page: how the factory is performing. Tickets are sized by the tokens they took, because
// tickets are not equal. Read on open and on Refresh.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { activityFor, mergedType, periodStart, periodsUpTo, previousPeriod, TYPE_ORDER, type MergedType, type Performance, type Period } from "../factory/performance";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** The last page read per project, so coming back shows it at once while it refreshes. */
const lastRead = new Map<string, Performance>();

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** 5,230,000,000 as "5.2B". */
export function compact(n: number): string {
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (n >= size * 0.9995) return `${(n / size).toFixed(n / size >= 99.95 ? 0 : 1).replace(/\.0$/, "")}${unit}`;
  }
  return String(Math.round(n));
}

/** Dollars: cents while they matter, whole above a hundred and on the axis. */
export const money = (n: number) => `$${n >= 99.5 || Number.isInteger(n) ? Math.round(n).toLocaleString("en-US") : n.toFixed(2)}`;

const at = (day: string) => new Date(`${day}T12:00:00Z`);
const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
const monthDay = format({ month: "short", day: "numeric" });
const shortMonth = format({ month: "short" });
const weekday = format({ weekday: "short", month: "short", day: "numeric" });
const longDay = format({ month: "short", day: "numeric", year: "numeric" });
const monthYear = format({ month: "long", year: "numeric" });

function periodName(start: string, period: Period): string {
  if (period === "day") return weekday.format(at(start));
  if (period === "month") return monthYear.format(at(start));
  return `Week of ${monthDay.format(at(start))}`;
}

interface Series {
  id: string;
  label: string;
  /** Light and dark steps, checked with the dataviz palette validator for the order they stack in. */
  color: string;
}
const OTHER = "bg-[#8a8a8a]";
const TYPES: Record<MergedType, Series> = {
  feature: { id: "feature", label: "Features", color: "bg-[#257de0] dark:bg-[#338ced]" },
  improvement: { id: "improvement", label: "Improvements", color: "bg-[#f47230] dark:bg-[#e76624]" },
  bug: { id: "bug", label: "Bugs", color: "bg-[#00b894] dark:bg-[#00a888]" },
  "small-bug": { id: "small-bug", label: "Small bugs", color: "bg-[#f2a600] dark:bg-[#d28e05]" },
  other: { id: "other", label: "Chores and experiments", color: OTHER },
};
const TYPE_SERIES = TYPE_ORDER.map((type) => TYPES[type]);
const SPENDERS: Series[] = [
  { id: "tickets", label: "Tickets", color: "bg-[#6a4ce2] dark:bg-[#9887ef]" },
  { id: "agents", label: "Standing agents", color: "bg-[#f2a600] dark:bg-[#d28e05]" },
  { id: "other", label: "Everything else", color: OTHER },
];
const FUNDS: Series[] = [
  { id: "paid", label: "Everything else", color: "bg-[#257de0] dark:bg-[#338ced]" },
  { id: "credits", label: "Claude credits", color: "bg-[#f47230] dark:bg-[#e76624]" },
];
const FIXES: Series[] = [{ id: "fixes", label: "Fixes", color: "bg-[#ec4647] dark:bg-[#eb6263]" }];

interface Column {
  start: string;
  values: Record<string, number>;
  /** Extra lines for the tooltip. */
  notes?: string[];
  /** No figure is possible for this period, which is not the same as zero. */
  missing?: string;
}

/** A round axis top at or above `max`, so the gridlines carry clean numbers. */
export function axisTop(max: number): number {
  if (max <= 4) return 4;
  const power = 10 ** Math.floor(Math.log10(max));
  return ([1, 1.2, 1.6, 2, 3, 4, 6, 8, 10].find((step) => step * power >= max) ?? 10) * power;
}

function Chart({ id, title, about, series, columns, period, today, read, controls, onSelect }: {
  id: string;
  title: string;
  about: string;
  series: Series[];
  columns: Column[];
  period: Period;
  today: string;
  read: (value: number) => string;
  controls?: ReactNode;
  onSelect?: (start: string) => void;
}) {
  const [active, setActive] = useState<number | null>(null);
  const totals = columns.map((column) => series.reduce((sum, one) => sum + (column.values[one.id] ?? 0), 0));
  const top = axisTop(Math.max(0, ...totals));
  const current = periodStart(today, period);
  const shown = active === null ? null : columns[active] ?? null;
  const Bar = onSelect === undefined ? "div" : "button";
  // A label per column where they fit; daily columns take every third, counted back from today.
  const labelled = (index: number) => period !== "day" || (columns.length - 1 - index) % 3 === 0;
  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4" aria-label={title} data-testid={`performance-${id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="text-xs text-muted-foreground">{about}</p>
        </div>
        {controls}
      </div>
      {series.length > 1 ? (
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {series.map((one) => (
            <li key={one.id} className="flex items-center gap-1.5">
              <span className={cn("size-2.5 rounded-[2px]", one.color)} aria-hidden />
              {one.label}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="relative mt-auto pt-6">
        <div className="relative ml-9 h-44" onMouseLeave={() => setActive(null)}>
          {[0, 0.5, 1].map((part) => (
            <div key={part} className="pointer-events-none absolute inset-x-0 border-t border-border/70" style={{ bottom: `${part * 100}%` }}>
              <span className="absolute -left-9 w-8 -translate-y-1/2 text-right text-[11px] tabular-nums text-muted-foreground">{read(top * part)}</span>
            </div>
          ))}
          <div className="absolute inset-0 flex">
            {columns.map((column, index) => {
              const filled = series.filter((one) => (column.values[one.id] ?? 0) > 0);
              const name = periodName(column.start, period);
              return (
                <Bar
                  key={column.start}
                  type={onSelect === undefined ? undefined : "button"}
                  role={onSelect === undefined ? "img" : undefined}
                  aria-haspopup={onSelect === undefined ? undefined : "dialog"}
                  tabIndex={0}
                  aria-label={`${name}: ${column.missing ?? (filled.map((one) => `${one.label} ${read(column.values[one.id]!)}`).join(", ") || "none")}`}
                  className={cn("relative flex h-full min-w-0 flex-1 flex-col-reverse items-center gap-0.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", active === index && "bg-muted/60")}
                  onMouseEnter={() => setActive(index)}
                  onFocus={() => setActive(index)}
                  onBlur={() => setActive(null)}
                  onClick={() => { setActive(index); onSelect?.(column.start); }}
                  data-testid={`performance-${id}-column`}
                  data-start={column.start}
                  data-total={totals[index]}
                >
                  {filled.map((one, place) => (
                    <span
                      key={one.id}
                      className={cn("w-[62%] max-w-6 shrink-0", one.color, place === filled.length - 1 && "rounded-t")}
                      style={{ height: `max(1px, calc(${(column.values[one.id]! / top) * 100}% - ${place === 0 ? 0 : 2}px))` }}
                    />
                  ))}
                </Bar>
              );
            })}
          </div>
          {shown === null ? null : (
            <div
              className={cn("pointer-events-none absolute -top-5 z-10 w-52 rounded-lg border bg-popover p-2.5 text-xs text-popover-foreground shadow-md", active! >= columns.length / 2 ? "left-0" : "right-0")}
              data-testid={`performance-${id}-tooltip`}
            >
              <p className="font-medium">
                {periodName(shown.start, period)}
                {shown.start === current ? <span className="font-normal text-muted-foreground"> · so far</span> : null}
              </p>
              {shown.missing !== undefined ? <p className="mt-1 text-muted-foreground">{shown.missing}</p> : (
                <>
                  <dl className="mt-1 space-y-0.5">
                    {series.length > 1 ? [...series].reverse().filter((one) => (shown.values[one.id] ?? 0) > 0).map((one) => (
                      <div key={one.id} className="flex items-center gap-1.5">
                        <span className={cn("size-2 rounded-[2px]", one.color)} aria-hidden />
                        <dt className="flex-1 text-muted-foreground">{one.label}</dt>
                        <dd className="tabular-nums">{read(shown.values[one.id]!)}</dd>
                      </div>
                    )) : null}
                    <div className="flex justify-between font-medium">
                      <dt>Total</dt>
                      <dd className="tabular-nums">{read(totals[active!]!)}</dd>
                    </div>
                  </dl>
                  {shown.notes?.map((note, index) => <p key={index} className="mt-1 text-muted-foreground">{note}</p>)}
                </>
              )}
            </div>
          )}
        </div>
        <div className="ml-9 mt-1 flex" aria-hidden>
          {columns.map((column, index) => (
            <span key={column.start} className="relative h-4 min-w-0 flex-1 text-center text-[11px] text-muted-foreground">
              {labelled(index) ? (
                <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">
                  {period === "month" ? shortMonth.format(at(column.start)) : period === "week" ? <><span className="hidden @2xl:inline">{monthDay.format(at(column.start))}</span><span className="@2xl:hidden">{index % 2 === columns.length % 2 ? "" : monthDay.format(at(column.start))}</span></> : monthDay.format(at(column.start))}
                </span>
              ) : null}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

/** Two short choices side by side. */
function Choice<T extends string>({ label, value, options, onChange, testId }: { label: string; value: T; options: { id: T; label: string }[]; onChange: (next: T) => void; testId: string }) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 rounded-lg border p-0.5" data-testid={testId}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={value === option.id} onClick={() => onChange(option.id)} className={cn("rounded-md px-2.5 py-1 text-xs", value === option.id ? "bg-secondary font-medium text-foreground" : "text-muted-foreground")}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length === 0 ? null : sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** The headline numbers: the last seven full days against the seven before them. Today is unfinished, so it is left out. */
export function headline(page: Performance) {
  const back = (days: number) => Array.from({ length: days }).reduce<string>((day) => previousPeriod(day, "day"), page.today);
  const windows = [[back(7), back(1)], [back(14), back(8)]] as const;
  const within = <T extends { day: string }>(rows: readonly T[], [from, to]: readonly [string, string]) => rows.filter((row) => row.day >= from && row.day <= to);
  const read = (window: readonly [string, string]) => {
    const merged = within(page.merged, window);
    return {
      merged: merged.length,
      tokens: within(page.tokens, window).reduce((sum, row) => sum + row.tickets + row.agents + row.other, 0),
      size: median(merged.flatMap((ticket) => (ticket.tokens === null ? [] : [ticket.tokens]))),
      fixes: page.fixes === null ? null : within(page.fixes, window).length,
      qa: page.qa === null ? null : within(page.qa, window).reduce((sum, row) => sum + row.credits + row.paid, 0),
    };
  };
  return { now: read(windows[0]), before: read(windows[1]) };
}

function Tile({ label, value, before, testId }: { label: string; value: string; before: string; testId: string }) {
  return (
    <div className="rounded-xl border bg-card p-4" data-testid={testId}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight">{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{before} the 7 days before</p>
    </div>
  );
}

export function columnsOf(page: Performance, period: Period, size: "count" | "tokens") {
  const starts = periodsUpTo(page.today, period);
  const group = <T extends { day: string }>(rows: readonly T[]) => {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const start = periodStart(row.day, period);
      if (start < starts[0]!) continue;
      groups.set(start, [...(groups.get(start) ?? []), row]);
    }
    return groups;
  };
  const merged = group(page.merged);
  const tokens = group(page.tokens);
  const fixes = page.fixes === null ? null : group(page.fixes);
  const qa = page.qa === null ? null : group(page.qa);
  const firstQa = page.qa?.[0]?.day ?? null;
  const firstFix = page.fixes?.[0]?.day ?? null;
  return {
    merged: starts.map((start): Column => {
      const rows = merged.get(start) ?? [];
      const values: Record<string, number> = {};
      for (const row of rows) values[mergedType(row.type)] = (values[mergedType(row.type)] ?? 0) + (size === "count" ? 1 : (row.tokens ?? 0));
      const unsized = rows.filter((row) => row.tokens === null).length;
      const sized = rows.length - unsized;
      const notes = size === "tokens" ? [`${plural(rows.length, "ticket")} merged`, ...(unsized > 0 ? [`${unsized} of them left no log to size`] : [])] : [];
      return { start, values, notes, ...(size === "tokens" && rows.length > 0 && sized === 0 ? { missing: `${plural(rows.length, "ticket")} merged, with no logs to size them.` } : {}) };
    }),
    tokens: starts.map((start): Column => {
      const rows = tokens.get(start) ?? [];
      const values = { tickets: 0, agents: 0, other: 0 };
      let cached = 0;
      for (const row of rows) {
        values.tickets += row.tickets;
        values.agents += row.agents;
        values.other += row.other;
        cached += row.cached;
      }
      const total = values.tickets + values.agents + values.other;
      return { start, values, notes: total > 0 ? [`${Math.round((cached / total) * 100)}% was context read again from cache`] : [] };
    }),
    qa: qa === null ? null : starts.map((start): Column => {
      const rows = qa.get(start) ?? [];
      const values = { paid: rows.reduce((sum, row) => sum + row.paid, 0), credits: rows.reduce((sum, row) => sum + row.credits, 0) };
      const before = firstQa === null || start < periodStart(firstQa, period);
      return { start, values, ...(before ? { missing: "Not recorded yet." } : {}) };
    }),
    fixes: fixes === null ? null : starts.map((start): Column => {
      const rows = fixes.get(start) ?? [];
      const listed = rows.slice(0, 4).map((row) => row.what);
      if (rows.length > 4) listed.push(`and ${rows.length - 4} more`);
      const before = firstFix === null || start < periodStart(firstFix, period);
      return { start, values: { fixes: rows.length }, notes: listed, ...(before ? { missing: "Not recorded yet." } : {}) };
    }),
  };
}

function Table({ page, period, columns }: { page: Performance; period: Period; columns: ReturnType<typeof columnsOf> }) {
  const counts = columnsOf(page, period, "count").merged;
  const cell = "px-2 py-1.5 text-right tabular-nums";
  return (
    <details className="rounded-xl border bg-card p-4" data-testid="performance-table">
      <summary className="cursor-pointer text-sm font-medium">The same numbers as a table</summary>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[44rem] text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="px-2 py-1.5 text-left font-medium">{period === "day" ? "Day" : period === "week" ? "Week of" : "Month"}</th>
              {TYPE_SERIES.map((one) => <th key={one.id} className="px-2 py-1.5 text-right font-medium">{one.label}</th>)}
              {SPENDERS.map((one) => <th key={one.id} className="px-2 py-1.5 text-right font-medium">{one.label} (tokens)</th>)}
              {columns.qa === null ? null : <th className="px-2 py-1.5 text-right font-medium">Dev QA</th>}
              {columns.fixes === null ? null : <th className="px-2 py-1.5 text-right font-medium">Data fixes</th>}
            </tr>
          </thead>
          <tbody>
            {[...counts.keys()].reverse().map((index) => (
              <tr key={counts[index]!.start} className="border-t">
                <td className="whitespace-nowrap px-2 py-1.5">{period === "month" ? monthYear.format(at(counts[index]!.start)) : monthDay.format(at(counts[index]!.start))}</td>
                {TYPE_SERIES.map((one) => <td key={one.id} className={cell}>{counts[index]!.values[one.id] ?? 0}</td>)}
                {SPENDERS.map((one) => <td key={one.id} className={cell}>{compact(columns.tokens[index]!.values[one.id] ?? 0)}</td>)}
                {columns.qa === null ? null : <td className={cell}>{columns.qa[index]!.missing === undefined ? money(columns.qa[index]!.values.paid! + columns.qa[index]!.values.credits!) : "–"}</td>}
                {columns.fixes === null ? null : <td className={cell}>{columns.fixes[index]!.missing === undefined ? columns.fixes[index]!.values.fixes : "–"}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Largest({ page, period, wide }: { page: Performance; period: Period; wide: boolean }) {
  const from = periodsUpTo(page.today, period)[0]!;
  const largest = page.merged.filter((ticket) => ticket.day >= from && ticket.tokens !== null).sort((a, b) => b.tokens! - a.tokens!).slice(0, 5);
  if (largest.length === 0) return null;
  return (
    <section className={cn("rounded-xl border bg-card p-4", wide && "@4xl:col-span-2")} aria-label="Largest merged tickets" data-testid="performance-largest">
      <h2 className="text-sm font-semibold">Largest merged tickets</h2>
      <p className="text-xs text-muted-foreground">By tokens, merged since {monthDay.format(at(from))}</p>
      <ol className="mt-2 divide-y text-sm">
        {largest.map((ticket) => (
          <li key={ticket.key} className="flex items-baseline gap-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2">{ticket.title}</span>
              <span className="text-xs text-muted-foreground">{ticket.key} · {monthDay.format(at(ticket.day))}</span>
            </span>
            <span className="shrink-0 tabular-nums">{compact(ticket.tokens!)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const PROVIDER: Record<string, string> = { codex: "Codex", claude: "Claude" };
const PERIODS: { id: Period; label: string }[] = [{ id: "day", label: "Day" }, { id: "week", label: "Week" }, { id: "month", label: "Month" }];
const SPAN: Record<Period, string> = { day: "last 21 days", week: "last 12 weeks", month: "last 12 months" };

function SpendDetails({ page, selection, close }: { page: Performance; selection: { start: string; period: Period }; close: () => void }) {
  const [sort, setSort] = useState<"qa" | "tokens">("qa");
  const rows = activityFor(page, selection.start, selection.period, sort);
  const dollar = (value: number | null) => value === null ? "–" : money(value);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:w-[calc(100%-1.5rem)] sm:max-w-3xl" data-testid="performance-spend-details">
        <DialogHeader>
          <DialogTitle>{periodName(selection.start, selection.period)}</DialogTitle>
          <DialogDescription>Ticket and standing agent activity. QA costs are estimates at list prices.</DialogDescription>
        </DialogHeader>
        <Choice label="Sort by" value={sort} options={[{ id: "qa", label: "Dev QA spend" }, { id: "tokens", label: "Tokens spent" }]} onChange={setSort} testId="performance-spend-sort" />
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">No usage recorded for this period.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="text-xs text-muted-foreground"><tr>
                <th className="py-2 pr-3">Ticket or agent</th>
                <th className="px-1 py-2 text-right sm:px-2">Claude credits</th>
                <th className="px-1 py-2 text-right sm:px-2">Everything else</th>
                <th className="py-2 pl-1 text-right sm:pl-2">Agent tokens</th>
              </tr></thead>
              <tbody>{rows.map((row) => (
                <tr className="border-t border-border" key={JSON.stringify([row.kind, row.key])} data-owner={row.key}>
                  <th scope="row" className="py-2 pr-3 font-medium">
                    {row.kind === "ticket" && row.key !== row.title ? <span className="mr-2 text-xs text-muted-foreground">{row.key} </span> : null}{row.title}
                  </th>
                  <td className="px-1 py-2 text-right tabular-nums sm:px-2">{dollar(row.credits)}</td>
                  <td className="px-1 py-2 text-right tabular-nums sm:px-2">{dollar(row.paid)}</td>
                  <td className="py-2 pl-1 text-right tabular-nums sm:pl-2">{row.tokens === null ? "–" : row.tokens.toLocaleString("en-US")}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function PerformanceView({ rpc, projectId, error, picker }: { rpc: Rpc; projectId: string | null; error: string | null; picker: ReactNode }) {
  const [page, setPage] = useState<Performance | null>(null);
  const [reading, setReading] = useState(false);
  const [slow, setSlow] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("week");
  const [size, setSize] = useState<"count" | "tokens">("count");
  const [selection, setSelection] = useState<{ start: string; period: Period } | null>(null);
  const selectSpend = (start: string) => setSelection({ start, period });
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    if (projectId === null) return;
    const turn = ++latest.current;
    setReading(true);
    setSlow(false);
    setFailure(null);
    try {
      for (;;) {
        const next = await rpc.call("performance", { projectId });
        if (turn !== latest.current) return;
        if (next.kind === "reading") {
          setSlow(true);
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (turn !== latest.current) return;
          continue;
        }
        if (next.kind === "problem") setFailure(next.message);
        else {
          lastRead.set(projectId, next.page);
          setPage(next.page);
        }
        break;
      }
    } catch (cause) {
      if (turn !== latest.current) return;
      setFailure(cause instanceof Error ? cause.message : String(cause));
    }
    setReading(false);
  }, [rpc, projectId]);
  useEffect(() => {
    setPage(projectId === null ? null : (lastRead.get(projectId) ?? null));
    void refresh();
    return () => {
      latest.current++;
    };
  }, [projectId, refresh]);

  const problem = failure ?? error;
  const columns = page === null ? null : columnsOf(page, period, size);
  const numbers = page === null ? null : headline(page);
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto" data-testid="performance-page">
      <div className="mx-auto box-border w-full max-w-7xl space-y-4 px-4 pb-10 pt-4 md:px-6 md:pt-6">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="basis-full text-xl font-semibold tracking-tight sm:flex-1 sm:basis-auto">Performance</h1>
          {picker}
          <Choice label="Group by" value={period} options={PERIODS} onChange={setPeriod} testId="performance-period" />
          <Button type="button" size="sm" disabled={reading || projectId === null} onClick={() => void refresh()} data-testid="performance-refresh">
            {reading ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {page !== null && selection !== null ? <SpendDetails page={page} selection={selection} close={() => setSelection(null)} /> : null}
        {problem === null ? null : <p role="alert" className="text-sm text-destructive">{problem}</p>}
        {reading && page === null ? (
          <p className="text-sm text-muted-foreground" data-testid="performance-reading">
            {slow ? "Reading every agent's logs for the first time. This takes a few minutes, once; you can leave and come back." : "Reading what merged and what it took."}
          </p>
        ) : null}
        {page === null || columns === null || numbers === null ? null : (
          <>
            {page.problems.map((one) => <p key={one} className="text-sm text-muted-foreground">{one}</p>)}
            <div className="@container space-y-4">
              <p className="text-xs text-muted-foreground">The last 7 full days</p>
              <div className={cn("!mt-2 grid grid-cols-2 gap-3", ["@3xl:grid-cols-3", "@3xl:grid-cols-4", "@3xl:grid-cols-5"][[numbers.now.fixes, numbers.now.qa].filter((one) => one !== null).length])}>
                <Tile testId="performance-tile-merged" label="Tickets merged" value={String(numbers.now.merged)} before={`${numbers.before.merged} in`} />
                <Tile testId="performance-tile-tokens" label="Tokens spent" value={compact(numbers.now.tokens)} before={`${compact(numbers.before.tokens)} in`} />
                <Tile testId="performance-tile-size" label="Tokens per typical ticket" value={numbers.now.size === null ? "–" : compact(numbers.now.size)} before={numbers.before.size === null ? "No size for" : `${compact(numbers.before.size)} in`} />
                {numbers.now.qa === null ? null : <Tile testId="performance-tile-qa" label="Dev QA spend" value={money(numbers.now.qa)} before={`${money(numbers.before.qa ?? 0)} in`} />}
                {numbers.now.fixes === null ? null : <Tile testId="performance-tile-fixes" label="Fixes to users' data" value={String(numbers.now.fixes)} before={`${numbers.before.fixes ?? 0} in`} />}
              </div>
              <div className="grid gap-4 @4xl:grid-cols-2">
                <div className="@container grid min-w-0">
                  <Chart
                    id="merged"
                    title={size === "count" ? "Tickets merged" : "Tickets merged, sized by tokens"}
                    about={`By type, ${SPAN[period]}`}
                    series={TYPE_SERIES}
                    columns={columns.merged}
                    period={period}
                    today={page.today}
                    read={size === "count" ? (value) => value.toLocaleString("en-US") : compact}
                    controls={<Choice label="Measure" value={size} options={[{ id: "count", label: "Count" }, { id: "tokens", label: "Size" }]} onChange={setSize} testId="performance-size" />}
                  />
                </div>
                <div className="@container grid min-w-0">
                  <Chart id="tokens" title="Tokens spent" about={`By who spent them, ${SPAN[period]}`} series={SPENDERS} columns={columns.tokens} period={period} today={page.today} read={compact} onSelect={selectSpend} />
                </div>
                {columns.qa === null ? null : (
                  <div className={cn("@container grid min-w-0", columns.fixes === null && "self-start")}>
                    <Chart id="qa" title="Dev QA spend" about={`AI calls made by test runs, at list prices, ${SPAN[period]}`} series={FUNDS} columns={columns.qa} period={period} today={page.today} read={money} onSelect={selectSpend} />
                  </div>
                )}
                {columns.fixes === null ? null : (
                  <div className={cn("@container grid min-w-0", columns.qa === null && "self-start")}>
                    <Chart id="fixes" title="Fixes made to users' data by hand" about={`A person's own records corrected directly, ${SPAN[period]}`} series={FIXES} columns={columns.fixes} period={period} today={page.today} read={(value) => value.toLocaleString("en-US")} />
                  </div>
                )}
                <Largest page={page} period={period} wide={columns.qa !== null && columns.fixes !== null} />
              </div>
              <Table page={page} period={period} columns={columns} />
              <p className="text-xs text-muted-foreground">
                Read {new Date(page.readAt).toLocaleString("en-US", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}. Tokens come from the agents&apos; logs on this machine
                {page.since.length === 0 ? "" : ` (${page.since.map((one) => `${PROVIDER[one.provider] ?? one.provider} from ${longDay.format(at(one.day))}`).join(", ")}); anything earlier is missing`}. Droid is not counted. Merged tickets are the ones closed with a pull request.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
