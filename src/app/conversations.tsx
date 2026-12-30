import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type FormEvent, type ReactNode, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Markdown, useBbNavigate, useRealtime, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../../server";
import type { Attachment } from "../factory/model";
import type { conversationRpc } from "../factory/conversations";
import { conversationEmoji, emojiCompletions } from "./conversationEmoji";
import { keepComposerFocus } from "./composerActions";
import { Button } from "../../components/ui/button";

type Index = z.infer<typeof conversationRpc.conversations.output>;
type Discussion = z.infer<typeof conversationRpc.discussion.output>;
const orderDate = new Intl.DateTimeFormat(undefined,{ month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
const dayDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const paneHeader = "flex min-h-12 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 @min-[720px]:px-4";
const unreadDot = "size-1.5 shrink-0 rounded-full bg-violet-600 dark:bg-violet-400";
const field = "w-full rounded-md border border-input bg-background p-2 text-foreground";
const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);

function DiscussionTitle({ title, onRename }: { title: string; onRename?: () => void }) {
  const press = useRef<{ start: number; x: number; y: number } | null>(null);
  const cancel = () => { press.current = null; };
  const begin = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || event.pointerType === "mouse" || event.button !== 0) return;
    press.current = { x: event.clientX, y: event.clientY, start: performance.now() };
  };
  const release = () => {
    const held = press.current;
    cancel();
    if (held && performance.now() - held.start >= 500) onRename?.();
  };
  const activate = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // Touch uses the hold gesture. Keyboard and assistive activation still
    // use the native click with no pointer sequence.
    if (event.detail === 0 || !window.matchMedia("(pointer: coarse)").matches) onRename?.();
  };
  return <h2 className="min-w-0 flex-1 text-base font-semibold">
    {onRename ? <button type="button" className="block w-full select-none truncate text-left touch-pan-y [-webkit-touch-callout:none] @min-[720px]:whitespace-normal @min-[720px]:break-words"
      title={title} aria-description="Press and hold on touch, or activate to rename" onClick={activate} onPointerDown={begin}
      onPointerMove={event => {
        if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) cancel();
      }}
      onPointerUp={release} onPointerCancel={cancel} onPointerLeave={cancel}
      onContextMenu={event => event.preventDefault()}>{title}</button> : title}
  </h2>;
}

type Draft = { title?: string; text: string; files: Attachment[]; agents?: string[] };
const emptyDraft: Draft = { text: "", files: [] };
function loadDraft(key: string): Draft {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? emptyDraft; }
  catch { return emptyDraft; }
}
type PreviewFiles = (files: Attachment[], uploading: number, remove?: (file: Attachment) => void) => ReactNode;
export function ConversationPage({ projectId, subPath, previewFiles }: {
  projectId: string; subPath: string; previewFiles: PreviewFiles;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [, kind, target] = ("/"+subPath.replace(/^\/+/, "")).split("/");
  const topicId = kind==="discussion" ? target : undefined;
  const [index,setIndex] = useState<Index | null>(null);
  const [detail,setDetail] = useState<Discussion | null>(null);
  const [error,setError] = useState<string | null>(null);
  const [drafts,setDrafts] = useState<Record<string,Draft>>({});
  const [uploading,setUploading] = useState(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const [compose,setCompose] = useState(false);
  const [mobileReplyOpen, setMobileReplyOpen] = useState(false);
  const [editing,setEditing] = useState<"channel"|"title"|null>(null);
  const [name,setName] = useState("");
  const [busy,setBusy] = useState(false);
  const channelList = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const channelDrag = useRef<{ id: string; pointerId: number; x: number; y: number; startY: number } | null>(null);
  const [dragMark, setDragMark] = useState<{ id: string; beforeId: string | null } | null>(null);
  const [moving, setMoving] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const request = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const emojiListId = useId();
  const emojiTouch = useRef<{ id: number; target: HTMLButtonElement } | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [emojiIndex, setEmojiIndex] = useState(0);
  const readPost = useRef("");
  const messageList = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  const scrollTopic = useRef<string | undefined>(undefined);
  const discussion = detail?.id===topicId ? detail : null;
  const selectedTopic = index?.topics.find((item) => item.id === topicId);
  const channelId = discussion?.channelId ?? selectedTopic?.channelId ?? (kind === "channel" ? target : undefined);
  const draftKey = `solo-factor.discussion-draft:${projectId}:${topicId ?? channelId ?? "unread"}`;
  const draft = drafts[draftKey] ?? loadDraft(draftKey);
  const changeDraft = (update: (old: Draft) => Draft) => setDrafts(previous => {
    const next = update(previous[draftKey] ?? loadDraft(draftKey));
    try {
      if (next.title || next.text || next.files.length || next.agents !== undefined) localStorage.setItem(draftKey,JSON.stringify(next));
      else localStorage.removeItem(draftKey);
    } catch { /* The in-memory draft still works when browser storage is unavailable. */ }
    return { ...previous, [draftKey]: next };
  });
  const completion = caret === null ? null : emojiCompletions(draft.text, caret);
  const emojiOptions = completion?.options ?? [];
  const selectedEmoji = emojiOptions[emojiIndex] ?? emojiOptions[0];
  const updateCaret = (area: HTMLTextAreaElement) => {
    setCaret(area.selectionStart === area.selectionEnd ? area.selectionStart : null);
    setEmojiIndex(0);
  };
  const insertEmoji = (emoji: string) => {
    if (!completion) return;
    const { from, to } = completion;
    // iOS only restores the software keyboard during the user's gesture.
    composer.current?.focus({ preventScroll: true });
    changeDraft(old => ({ ...old, text: old.text.slice(0, from) + emoji + old.text.slice(to) }));
    setCaret(null);
    requestAnimationFrame(() => {
      composer.current?.setSelectionRange(from + emoji.length, from + emoji.length);
    });
  };
  const recipients = draft.agents ?? discussion?.recipients ?? [];
  const recipientNames = index?.agents.filter((agent) => recipients.includes(agent.id)).map((agent) => agent.name) ?? [];
  const showComposer = compose || Boolean(draft.title || draft.text || draft.files.length);
  const channel = index?.channels.find((item)=>item.id===channelId);
  const topics = index?.topics.filter((topic) => channelId ? topic.channelId === channelId : topic.unread) ?? [];
  const unreadCount = index?.topics.filter((topic) => topic.unread).length ?? 0;
  const unreadByChannel = new Map<string, number>();
  for (const topic of index?.topics ?? []) {
    if (topic.unread) unreadByChannel.set(topic.channelId, (unreadByChannel.get(topic.channelId) ?? 0) + 1);
  }
  const lastPostId = discussion?.posts.at(-1)?.id;
  const pendingByAgent = new Map<string, Discussion["deliveries"][number]>();
  for (const delivery of discussion?.deliveries ?? []) {
    if (delivery.status !== "replied") pendingByAgent.set(delivery.agent, delivery);
  }
  const pending = [...pendingByAgent.values()];
  const waiting = pending.filter((delivery) => delivery.status === "queued").map((delivery) => delivery.agent);
  const failed = pending.filter((delivery) => delivery.status === "failed").map((delivery) => delivery.agent);
  const readyToSend = !busy && uploading === 0 && Boolean(draft.text.trim() || draft.files.length);
  const go = (path: string) => navigate.toPluginPanel("factory-conversations",{ subPath: path.startsWith("discussion/") ? path+"/"+projectId : path });
  const load = useCallback(() => {
    const generation = ++request.current;
    return Promise.all([
      rpc.call("conversations",{ projectId }),
      topicId ? rpc.call("discussion",{ projectId,topicId }) : Promise.resolve(null),
    ]).then(([next, thread])=>{
      if(generation!==request.current) return;
      setIndex(next);
      setDetail(thread);
    }).catch((cause: unknown)=>{if(generation===request.current)setError(describeError(cause));});
  },[rpc,projectId,topicId]);
  useEffect(()=>{void load();return()=>{request.current++;};},[load]);
  useRealtime("factory-conversations-changed",load);
  async function moveChannel(channelId: string, beforeId: string | null) {
    setMoving(true);
    setOrderError(null);
    try {
      await rpc.call("moveChannelBefore", { projectId, channelId, beforeId });
      await load();
    } catch (cause) {
      setOrderError(describeError(cause));
    } finally {
      setMoving(false);
    }
  }
  function channelDropTarget(id: string, x: number, y: number) {
    const bounds = sidebar.current?.getBoundingClientRect();
    if (!bounds || x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    const rows = Array.from(channelList.current?.querySelectorAll<HTMLElement>("[data-channel-id]") ?? []);
    return rows.find(row => {
      const rect = row.getBoundingClientRect();
      return row.dataset.channelId !== id && y < rect.top + rect.height / 2;
    })?.dataset.channelId ?? null;
  }
  function dragChannel(event: ReactPointerEvent<HTMLButtonElement>, id: string) {
    if (moving || channelDrag.current || !event.isPrimary || event.button !== 0) return;
    channelDrag.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, startY: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function markChannelDrop(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = channelDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (Math.abs(drag.y - drag.startY) < 4 && !dragMark) return;
    const beforeId = channelDropTarget(drag.id, drag.x, drag.y);
    setDragMark(beforeId === undefined ? null : { id: drag.id, beforeId });
  }
  function endChannelDrag(event: ReactPointerEvent<HTMLButtonElement>, drop: boolean) {
    const drag = channelDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    channelDrag.current = null;
    setDragMark(null);
    if (!drop || (!dragMark && Math.abs(event.clientY - drag.startY) < 4)) return;
    const beforeId = channelDropTarget(drag.id, event.clientX, event.clientY);
    if (beforeId !== undefined) void moveChannel(drag.id, beforeId);
  }
  const dragging = dragMark !== null;
  useEffect(() => {
    if (!dragging) return;
    let frame = 0;
    function scrollWhileDragging() {
      const drag = channelDrag.current;
      const nav = sidebar.current;
      if (!drag || !nav) return;
      const bounds = nav.getBoundingClientRect();
      const edge = 22;
      const speed = drag.y < bounds.top + edge ? -6 : drag.y > bounds.bottom - edge ? 6 : 0;
      if (speed && drag.y >= bounds.top && drag.y <= bounds.bottom) {
        const previous = nav.scrollTop;
        nav.scrollTop += speed;
        if (nav.scrollTop !== previous) {
          const beforeId = channelDropTarget(drag.id, drag.x, drag.y);
          if (beforeId !== undefined) setDragMark({ id: drag.id, beforeId });
        }
      }
      frame = requestAnimationFrame(scrollWhileDragging);
    }
    frame = requestAnimationFrame(scrollWhileDragging);
    return () => cancelAnimationFrame(frame);
  }, [dragging]);
  useEffect(()=>{
    const last = discussion?.posts.at(-1);
    if(!discussion?.unread || !last) return;
    const mark = () => {
      if(document.visibilityState!=="visible" || readPost.current===last.id) return;
      readPost.current=last.id;
      void rpc.call("markDiscussionRead",{ projectId,topicId:discussion.id,postId:last.id }).then(load,(cause: unknown)=>{
        readPost.current="";
        setError(describeError(cause));
      });
    };
    mark();
    document.addEventListener("visibilitychange",mark);
    return()=>document.removeEventListener("visibilitychange",mark);
  },[discussion,projectId,rpc,load]);
  useEffect(() => {
    if (!topicId || !lastPostId || !messageList.current) return;
    if (scrollTopic.current !== topicId) followingLatest.current = true;
    scrollTopic.current = topicId;
    if (followingLatest.current) messageList.current.scrollTop = messageList.current.scrollHeight;
  }, [topicId, lastPostId]);
  useEffect(()=>{setCompose(false);setMobileReplyOpen(false);setEditing(null);},[projectId,subPath]);
  useEffect(()=>{if(compose || mobileReplyOpen) composer.current?.focus();},[compose, mobileReplyOpen]);

  useEffect(() => {
    const element = panel.current;
    const viewport = window.visualViewport;
    if (!element || !viewport) return;
    const resize = () => {
      const keyboardVisible = element.clientWidth < 720 && viewport.scale === 1 &&
        viewport.height < window.innerHeight - 80;
      element.style.maxHeight = keyboardVisible
        ? `${Math.max(0, viewport.offsetTop + viewport.height - element.getBoundingClientRect().top)}px` : "";
      const list = messageList.current;
      if (list && followingLatest.current) list.scrollTop = list.scrollHeight;
    };
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    resize();
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
      element.style.maxHeight = "";
    };
  }, []);

  const act = async (operation:()=>Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await operation(); } catch(cause) { setError(describeError(cause)); }
    finally { setBusy(false); }
  };
  const attach = async (files: File[]) => {
    if (files.length === 0 || busy || uploading) return;
    setUploading(files.length);
    setError(null);
    try {
      for (const file of files.slice(0, Math.max(0,10-draft.files.length))) {
        const uploaded = await sdk.projects.attachments.upload({ projectId, clientFile:file });
        changeDraft(old => ({ ...old, files:[...old.files,uploaded] }));
      }
    } catch (cause) { setError(describeError(cause)); }
    finally { setUploading(0); }
  };

  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!channelId || !readyToSend) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const mode = submitter instanceof HTMLButtonElement && submitter.value === "queue" ? "queue" : "steer";
    void act(async()=>{
      const result=await rpc.call("sendDiscussion",{ projectId,channelId,topicId:topicId ?? null, ...(!topicId && draft.title?.trim() ? { title: draft.title } : {}), text:draft.text, mode, attachments:draft.files, ...(draft.agents === undefined ? {} : { agents:draft.agents }) });
      changeDraft(() => emptyDraft);
      setMobileReplyOpen(false);
      if(topicId===result.topicId) await load();
      else go("discussion/"+result.topicId);
    });
  };
  const onComposerKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (selectedEmoji) {
      if (event.key === "Escape") {
        event.preventDefault();
        setCaret(null);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        setEmojiIndex(index => (index + direction + emojiOptions.length) % emojiOptions.length);
        return;
      }
      if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
        event.preventDefault();
        insertEmoji(selectedEmoji.emoji);
        return;
      }
    }
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || window.matchMedia("(pointer: coarse)").matches) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  const saveName = (event: FormEvent) => {
    event.preventDefault();
    if(!name.trim()||busy)return;
    void act(async()=>{
      if(editing==="channel"){
        const created=await rpc.call("createChannel",{ projectId,name });
        go("channel/"+created.id);
      }else if(topicId){
        await rpc.call("renameDiscussion",{ projectId,topicId,title:name });
        await load();
      }
      setEditing(null);
    });
  };
  const nameForm = <form className="flex flex-wrap gap-2" onSubmit={saveName} onPointerDownCapture={keepComposerFocus}>
    <input className={field} autoFocus maxLength={100} aria-label={editing==="channel"?"Channel name":"Discussion title"} value={name} onChange={event=>setName(event.target.value)} required/>
    <Button type="submit" disabled={busy}>Save</Button><Button type="button" variant="ghost" onClick={()=>setEditing(null)}>Cancel</Button>
  </form>;
  const input = (
    <form className="space-y-1 rounded-xl border border-border bg-background p-2 focus-within:border-ring @min-[720px]:space-y-2 @min-[720px]:p-3" onSubmit={send} onPointerDownCapture={keepComposerFocus} onDragOver={event=>event.preventDefault()} onDrop={event=>{
      if (!event.dataTransfer.files.length) return;
      event.preventDefault(); void attach(Array.from(event.dataTransfer.files));
    }}>
      {!topicId ? (
        <input className={field} maxLength={100} aria-label="Discussion title" placeholder="Title (optional)"
          value={draft.title ?? ""} onChange={event => changeDraft(old => ({ ...old, title: event.target.value }))} />
      ) : null}
      <div>
        <textarea ref={composer} className="block max-h-24 w-full resize-none overflow-y-auto bg-transparent px-1 py-1 text-base outline-none [field-sizing:content] placeholder:text-muted-foreground @min-[720px]:min-h-16 @min-[720px]:max-h-36 @min-[720px]:resize-y @min-[720px]:text-sm"
          rows={1} maxLength={32000} aria-label="Message" placeholder="Write a message" value={draft.text}
          aria-autocomplete="list" aria-controls={emojiOptions.length ? emojiListId : undefined}
          aria-activedescendant={selectedEmoji ? `${emojiListId}-${selectedEmoji.name}` : undefined}
          onChange={event => { const text = event.target.value; updateCaret(event.currentTarget); changeDraft(old => ({ ...old, text })); }}
          onSelect={event => updateCaret(event.currentTarget)}
          onBlur={() => { if (!emojiTouch.current) setCaret(null); }}
          onKeyDown={onComposerKey} onPaste={event=>{const files=Array.from(event.clipboardData.files);if(files.length){event.preventDefault();void attach(files);}}} />
        {emojiOptions.length ? <div id={emojiListId} role="listbox" aria-label="Emoji suggestions"
          className="mt-1 grid grid-cols-3 gap-1 rounded-md border border-border bg-background p-1">
          {emojiOptions.map(({ name, emoji }) => <button key={name} id={`${emojiListId}-${name}`} type="button" tabIndex={-1}
            role="option" aria-selected={selectedEmoji?.name === name} aria-label={`:${name}:`} title={`:${name}:`}
            className="flex min-h-8 min-w-0 cursor-pointer touch-manipulation select-none items-center gap-1 rounded px-1 text-left text-xs hover:bg-muted aria-selected:bg-muted"
            onPointerDown={event => {
              event.preventDefault();
              if (event.pointerType === "touch" && event.isPrimary && event.button === 0) {
                emojiTouch.current = { id: event.pointerId, target: event.currentTarget };
              }
            }}
            onPointerUp={event => {
              const touch = emojiTouch.current;
              if (!touch || touch.id !== event.pointerId) return;
              emojiTouch.current = null;
              const hit = touch.target.ownerDocument.elementFromPoint(event.clientX, event.clientY);
              if (touch.target === event.currentTarget && touch.target.contains(hit)) {
                // Use the actual touch release. A later click may be omitted
                // when the on-screen keyboard rearranges the viewport.
                event.preventDefault();
                insertEmoji(emoji);
              } else if (document.activeElement !== composer.current) setCaret(null);
            }}
            onPointerCancel={event => {
              if (emojiTouch.current?.id !== event.pointerId) return;
              emojiTouch.current = null;
              if (document.activeElement !== composer.current) setCaret(null);
            }}
            onClick={() => insertEmoji(emoji)}>
            <span aria-hidden="true" className="shrink-0">{emoji}</span><span className="truncate">:{name}:</span>
          </button>)}
        </div> : null}
      </div>
      <details open={!topicId || recipientNames.length === 0} className="text-xs text-muted-foreground">
        <summary className="min-h-7 cursor-pointer px-1 py-1">{recipientNames.length ? `To ${recipientNames.join(", ")}` : "Ask to reply"}</summary>
        <div className="mt-1 flex flex-wrap gap-1.5">
          {index?.agents.map(agent=>(
            <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border px-2 text-xs has-[:checked]:border-foreground/30 has-[:checked]:bg-muted has-[:checked]:text-foreground" key={agent.id}>
              <input type="checkbox" checked={recipients.includes(agent.id)} disabled={recipients.length>=6&&!recipients.includes(agent.id)}
                onChange={event=>{const checked=event.target.checked;changeDraft(old=>({...old,agents:checked?[...recipients,agent.id]:recipients.filter(id=>id!==agent.id)}));}} />
              {agent.name}
            </label>
          ))}
        </div>
      </details>
      <input ref={filePicker} type="file" multiple hidden aria-label="Attach files" onChange={event=>{void attach(Array.from(event.target.files??[]));event.target.value="";}}/>
      <div className="flex min-w-0 items-center gap-1 @min-[720px]:flex-wrap @min-[720px]:gap-2">
        <Button type="button" size="icon" variant="ghost" className="size-11 shrink-0 @min-[720px]:hidden" aria-label="Collapse composer"
          onClick={() => topicId ? setMobileReplyOpen(false) : setCompose(false)}><span aria-hidden="true">⌄</span></Button>
        <Button type="button" size="sm" variant="ghost" className="h-11 shrink-0 px-2 @min-[720px]:h-8" aria-label="Attach files"
          disabled={Boolean(uploading)||busy||draft.files.length>=10} onClick={()=>filePicker.current?.click()}>
          <span className="text-base @min-[720px]:hidden" aria-hidden="true">📎</span><span className="hidden @min-[720px]:inline">Attach files</span>
        </Button>
        <div className="min-w-0 flex-1 overflow-x-auto @min-[720px]:order-first @min-[720px]:basis-full @max-[719px]:[&_ul]:flex-nowrap @max-[719px]:[&_li]:shrink-0 @max-[719px]:[&_img]:h-6 @max-[719px]:[&_img]:w-8">
          {previewFiles(draft.files,uploading,file=>changeDraft(old=>({...old,files:old.files.filter(attachment=>attachment.path!==file.path)})))}
        </div>
        <Button type="submit" size="sm" className="h-11 shrink-0 px-2 @min-[720px]:ml-auto @min-[720px]:h-8" value="queue" variant="outline" disabled={!readyToSend}>Queue</Button>
        <Button type="submit" size="sm" className="h-11 shrink-0 px-2 @min-[720px]:h-8" value="steer" aria-label="Send message" disabled={!readyToSend}>
          {busy ? "Sending…" : <><span className="@min-[720px]:hidden">Send</span><span className="hidden @min-[720px]:inline">Send message</span></>}
        </Button>
      </div>
    </form>
  );
  return (
    <div ref={panel} className="@container h-full min-h-0 overflow-hidden">
      <div className={`grid h-full min-h-0 overflow-hidden @min-[720px]:grid-rows-[minmax(0,1fr)] @min-[720px]:grid-cols-[13.5rem_minmax(0,1fr)] ${channelId || topicId ? "grid-rows-[minmax(0,1fr)]" : "grid-rows-[auto_minmax(0,1fr)]"} ${topicId ? "@min-[900px]:grid-cols-[13.5rem_minmax(14rem,0.8fr)_minmax(24rem,1.4fr)]" : ""}`}>
        <nav ref={sidebar} aria-label="Conversations" className={`min-h-0 min-w-0 overflow-y-auto border-border bg-muted/25 p-3 @min-[720px]:border-r ${channelId || topicId ? "hidden @min-[720px]:block" : "max-h-[44dvh] @min-[720px]:max-h-none"}`}>
          <Button className="w-full justify-start gap-2" variant={!channelId ? "secondary" : "ghost"} onClick={() => go("unread")}>
            Unread
            {unreadCount > 0 ? <span className="ml-auto rounded-full bg-foreground px-2 py-0.5 text-xs tabular-nums text-background">{unreadCount}</span> : null}
          </Button>
          <div className="mt-4 flex items-center justify-between px-2">
            <h2 className="text-xs font-medium text-muted-foreground">Channels</h2>
            <Button variant="ghost" size="icon" className="size-8" aria-label="New channel" onClick={() => { setName(""); setEditing("channel"); }}><span className="text-lg" aria-hidden="true">+</span></Button>
          </div>
          {orderError ? <p role="alert" className="px-2 text-xs text-destructive">{orderError}</p> : null}
          <div ref={channelList} className="relative space-y-0.5">
            {index?.channels.map((item, position, channels) => {
              const unread = unreadByChannel.get(item.id);
              return <div key={item.id} data-channel-id={item.id}
                className={`relative flex items-center ${dragMark?.id === item.id ? "opacity-50" : ""}`}>
                {dragMark?.beforeId === item.id ? <span className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-violet-500" /> : null}
                <Button className="min-w-0 flex-1 justify-start gap-2 px-2" variant={item.id === channelId ? "secondary" : "ghost"} onClick={() => go("channel/" + item.id)}>
                  <span className="shrink-0 text-muted-foreground" aria-hidden="true">#</span>
                  <span className={`truncate ${unread ? "font-semibold" : ""}`}>{item.name}</span>
                  {unread ? <span className={`ml-auto ${unreadDot}`} aria-label="Unread discussions" /> : null}
                </Button>
                <Button variant="ghost" size="icon" className="size-9 shrink-0 touch-none cursor-grab select-none text-muted-foreground active:cursor-grabbing"
                  aria-label={`Reorder ${item.name}`} aria-keyshortcuts="ArrowUp ArrowDown"
                  onPointerDown={event => dragChannel(event, item.id)} onPointerMove={markChannelDrop}
                  onPointerUp={event => endChannelDrag(event, true)} onPointerCancel={event => endChannelDrag(event, false)}
                  onLostPointerCapture={event => endChannelDrag(event, false)}
                  onKeyDown={event => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    if (moving) return;
                    if (event.key === "ArrowUp" && position > 0) void moveChannel(item.id, channels[position - 1]!.id);
                    if (event.key === "ArrowDown" && position < channels.length - 1) void moveChannel(item.id, channels[position + 2]?.id ?? null);
                  }}>
                  <span aria-hidden="true" className="grid grid-cols-2 gap-0.5">
                    {Array.from({ length: 6 }, (_, dot) => <span key={dot} className="size-0.5 rounded-full bg-current" />)}
                  </span>
                </Button>
              </div>;
            })}
            {dragMark?.beforeId === null ? <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-violet-500" /> : null}
          </div>
          {editing === "channel" ? <div className="mt-3">{nameForm}</div> : null}
        </nav>

        <main className={`min-h-0 min-w-0 flex-col overflow-hidden ${topicId ? "hidden @min-[900px]:flex" : "flex"}`}>
          <header className={`${paneHeader} flex-wrap justify-between`}>
            <div className="flex min-w-0 items-center gap-2">
              {channel ? <Button size="icon" className="size-8 @min-[720px]:hidden" variant="ghost" aria-label="Channels" onClick={() => go("unread")}><span className="text-lg" aria-hidden="true">‹</span></Button> : null}
              <h1 className="break-words text-base font-semibold">{channel?.name ?? "Unread"}</h1>
            </div>
            {channel && !topicId && !compose ? <Button size="sm" variant="outline" className={showComposer ? "@min-[720px]:hidden" : ""} onClick={() => setCompose(true)}>
              {showComposer ? "Continue draft" : "New discussion"}
            </Button> : null}
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!topicId && error ? <p role="alert" className="p-4 text-sm text-destructive">{error}</p> : null}
            {showComposer && !topicId ? <div className={`p-3 @min-[720px]:px-5 ${compose ? "" : "hidden @min-[720px]:block"}`}>{input}</div> : null}
            <div className="divide-y divide-border/70 px-3 pt-2 @min-[720px]:px-4">
              {topics.map((topic) => <button key={topic.id} aria-current={topic.id === topicId ? "page" : undefined} className="grid min-h-12 w-full grid-cols-[0.5rem_minmax(0,1fr)] items-center gap-2 rounded-sm px-2 py-2.5 text-start text-sm hover:bg-muted aria-[current=page]:bg-muted" onClick={() => go("discussion/" + topic.id)}>
                <span className={topic.unread ? unreadDot : "size-1.5"} aria-hidden="true" />
                <span className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
                  <span className={`min-w-0 break-words ${topic.unread || topic.id === topicId ? "font-semibold" : ""}`}>{topic.title ?? "Untitled discussion"}</span>
                  {!topicId && topic.activity > 0 ? <time className="ml-auto shrink-0 text-right text-xs text-muted-foreground" dateTime={new Date(topic.activity).toISOString()}>{orderDate.format(topic.activity)}</time> : null}
                </span>
              </button>)}
              {index && topics.length === 0 && !error ? <p className="p-3 text-sm text-muted-foreground">{channel ? "No discussions yet." : "You’re caught up."}</p> : null}
            </div>
          </div>
        </main>

        {topicId ? <aside aria-label="Discussion" className="flex min-h-0 min-w-0 flex-col overflow-hidden border-border @min-[900px]:border-l">
          <header className={paneHeader}>
            <Button size="icon" variant="ghost" className="size-8 @min-[900px]:hidden" aria-label="Close discussion" onClick={() => go(channel ? "channel/" + channel.id : "unread")}><span className="text-lg" aria-hidden="true">‹</span></Button>
            <DiscussionTitle key={topicId} title={discussion?.title ?? (discussion ? "Untitled discussion" : "Discussion")}
              onRename={discussion && editing !== "title" ? () => { setName(discussion.title ?? ""); setEditing("title"); } : undefined} />
            <Button size="icon" variant="ghost" className="hidden size-8 @min-[900px]:inline-flex" aria-label="Close discussion" onClick={() => go(channel ? "channel/" + channel.id : "unread")}><span className="text-lg" aria-hidden="true">×</span></Button>
          </header>
          {error ? <p role="alert" className="px-4 py-2 text-sm text-destructive">{error}</p> : null}
          {editing === "title" ? <div className="p-3">{nameForm}</div> : null}
          <div ref={messageList} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 @min-[720px]:p-4" aria-label="Discussion messages" onScroll={(event) => {
            const list = event.currentTarget;
            followingLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
          }}>
            {discussion?.posts.map((post, position, posts) => {
              const date = dayDate.format(post.at);
              const previous = posts[position - 1];
              const startsDay = !previous || date !== dayDate.format(previous.at);
              return <div key={post.id}>
                {startsDay ? <div className="my-3 flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">{date}</div> : null}
                <article className={post.founder ? "my-2 ml-auto max-w-[92%] break-words rounded-xl bg-[#eee5dc] px-3 py-2 text-sm dark:bg-[#41352d]" : "my-2 grid grid-cols-[2rem_minmax(0,1fr)] gap-2 py-1 text-sm"}>
                  {!post.founder ? <span className="grid size-8 place-items-center rounded-lg bg-muted text-xs font-semibold text-muted-foreground" aria-hidden="true">{post.author.slice(0, 1)}</span> : null}
                  <div className="min-w-0 break-words">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                      <strong>{post.author}</strong>
                      <time className="text-xs text-muted-foreground" dateTime={new Date(post.at).toISOString()}>{clock.format(post.at)}</time>
                    </div>
                    <Markdown content={conversationEmoji(post.text)} />
                    {previewFiles(post.attachments, 0)}
                  </div>
                </article>
              </div>;
            })}
          </div>
          {discussion ? <div className="max-h-[55%] shrink-0 border-t border-border p-2 @min-[720px]:overflow-y-auto @min-[720px]:p-3 @min-[720px]:px-4">
            {waiting.length ? <p className="mb-2 text-xs text-muted-foreground">Waiting for {waiting.join(", ")}</p> : null}
            {failed.length ? <p className="mb-2 text-xs text-muted-foreground">Could not reach {failed.join(", ")}.</p> : null}
            <div className={mobileReplyOpen ? "" : "hidden @min-[720px]:block"}>
              {input}
            </div>
            {!mobileReplyOpen ? <Button type="button" size="sm" variant="outline" className="w-full justify-start @min-[720px]:hidden"
              onClick={() => setMobileReplyOpen(true)}>
              {draft.text || draft.files.length ? "Continue draft" : "Reply"}
            </Button> : null}
          </div> : null}
        </aside> : null}
      </div>
    </div>
  );
}
