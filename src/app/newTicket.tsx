// The founder files a ticket themselves from the Backlog (founder):
// title, type, priority, status, category, project and the three sections,
// written in the same rich editor as the ticket panel. It is filed through
// the ticket store like any agent's, signed "Founder", and its panel opens.
// Backlog is the default status; filed puts it on the Board for sequencing.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { TicketRow } from "../factory/ticketView";
import type { TicketPriority, TicketType } from "../factory/tickets";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { MarkdownEditor } from "./markdownEditor";
import { FormatBar, RichField, useFormatting } from "./ticketBodyEditor";
import { defaultShelf, usePanelTop } from "./tickets";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Category = { id: string; label: string };
type NewStatus = "backlog" | "filed" | "later";

const TYPES: [TicketType, string][] = [["feature", "Feature"], ["improvement", "Improvement"], ["bug", "Bug"], ["small-bug", "Small bug"], ["chore", "Chore"]];
const PRIORITIES: [TicketPriority, string][] = [["urgent", "Urgent"], ["high", "High"], ["normal", "Normal"], ["low", "Low"]];
const STATUSES: [NewStatus, string][] = [["backlog", "Backlog"], ["filed", "Filed: on the Board for sequencing"], ["later", "Later"]];
const SECTIONS = [
  ["productImpact", "Product impact"],
  ["definitionOfDone", "Definition of done"],
  ["details", "Details"],
] as const;
type Section = (typeof SECTIONS)[number][0];

const control = "h-10 w-full rounded-md border border-input bg-transparent px-2 text-base text-foreground sm:h-9 sm:text-sm";

function Labelled({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1 text-xs text-muted-foreground", className)}>
      {label}
      {children}
    </label>
  );
}

export function NewTicketPanel({
  rpc,
  projectId,
  categories,
  tickets,
  onCreated,
  onClose,
}: {
  rpc: Rpc;
  projectId: string;
  categories: Category[];
  /** Existing tickets, for the project (workstream) suggestions. */
  tickets: TicketRow[];
  onCreated: (key: string) => void;
  onClose: () => void;
}) {
  const { top, setAnchor } = usePanelTop();
  const formatting = useFormatting();
  const editors = useRef<Partial<Record<Section, MarkdownEditor | null>>>({});
  const [title, setTitle] = useState("");
  const [type, setType] = useState<TicketType>("feature");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [status, setStatus] = useState<NewStatus>("backlog");
  // The category follows the type until they pick one themselves.
  const [shelf, setShelf] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const category = shelf ?? defaultShelf(type, categories) ?? "";
  const projects = [...new Set(tickets.map((ticket) => ticket.project).filter((name): name is string => name !== null))].sort();

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      // Escape closes the form only while nothing is typed, so a slip never loses a draft.
      if (event.key === "Escape" && title.trim() === "") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, title]);

  const create = () => {
    if (title.trim() === "") return setError("Give the ticket a title.");
    if (status === "backlog" && category === "") return setError("Choose a backlog category.");
    const text = (section: Section) => editors.current[section]?.markdown() ?? "";
    setSaving(true);
    setError(null);
    rpc
      .call("ticketCreate", {
        projectId,
        type,
        title: title.trim(),
        priority,
        status,
        shelf: status === "backlog" ? category : null,
        project: project.trim() === "" ? null : project.trim(),
        productImpact: text("productImpact"),
        definitionOfDone: text("definitionOfDone"),
        details: text("details"),
      })
      .then(
        (row) => onCreated(row.key),
        (cause: unknown) => {
          setSaving(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        },
      );
  };

  return (
    <>
      <span ref={setAnchor} hidden />
      <aside
        className="fixed bottom-0 right-0 z-50 flex w-full max-w-xl flex-col overflow-y-auto border-l border-border bg-background shadow-xl"
        style={{ top }}
        data-testid="new-ticket"
        aria-label="New ticket"
      >
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background px-5 py-3">
          <h2 className="min-w-0 flex-1 text-base font-semibold">New ticket</h2>
          <Button variant="ghost" size="sm" className="h-8 px-2" onClick={onClose} data-testid="new-ticket-close">
            Close
          </Button>
        </div>
        {/* Not a <form>: the toolbar's link field is one, and forms cannot nest. */}
        <div className="flex flex-1 flex-col gap-4 px-5 pt-4">
          {error === null ? null : <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Labelled label="Title">
            <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => event.key === "Enter" && (event.preventDefault(), create())} className={control} placeholder="What should change, in a line" data-testid="new-ticket-title" />
          </Labelled>
          <div className="grid grid-cols-2 gap-2">
            <Labelled label="Type">
              <select className={control} value={type} onChange={(event) => setType(event.target.value as TicketType)} data-testid="new-ticket-type">
                {TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Labelled>
            <Labelled label="Priority">
              <select className={control} value={priority} onChange={(event) => setPriority(event.target.value as TicketPriority)} data-testid="new-ticket-priority">
                {PRIORITIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Labelled>
            <Labelled label="Status">
              <select className={control} value={status} onChange={(event) => setStatus(event.target.value as NewStatus)} data-testid="new-ticket-status">
                {STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Labelled>
            {status === "backlog" ? (
              <Labelled label="Category">
                <select className={control} value={category} onChange={(event) => setShelf(event.target.value)} data-testid="new-ticket-category">
                  {categories.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
              </Labelled>
            ) : (
              <div />
            )}
            <Labelled label="Project (optional)" className="col-span-2">
              <input value={project} onChange={(event) => setProject(event.target.value)} list="new-ticket-projects" className={control} placeholder="The workstream it belongs to" data-testid="new-ticket-project" />
              <datalist id="new-ticket-projects">
                {projects.map((name) => <option key={name} value={name} />)}
              </datalist>
            </Labelled>
          </div>
          {SECTIONS.map(([section, label]) => (
            <div key={section} className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              <RichField
                text=""
                formatting={formatting}
                onEditor={(made) => (editors.current[section] = made)}
                label={label}
                size="section"
                onSaveShortcut={create}
                testId={`new-ticket-${section}`}
              />
            </div>
          ))}
          <p className="text-xs text-muted-foreground">Type ## for a heading, - for a list. Filed by you; agents read it as markdown.</p>
          {/* Pinned to the bottom like the ticket editor, so Create never needs a scroll on a phone. */}
          <div className="sticky bottom-0 z-10 -mx-5 mt-auto flex flex-col gap-2 border-t border-border bg-background px-5 py-2 sm:flex-row sm:items-center">
            <FormatBar formatting={formatting} />
            <div className="flex gap-2">
              <Button type="button" size="sm" className="h-10 flex-1 sm:h-8 sm:flex-none" disabled={saving} onClick={create} data-testid="new-ticket-create">
                Create
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-10 flex-1 sm:h-8 sm:flex-none" onClick={onClose}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
