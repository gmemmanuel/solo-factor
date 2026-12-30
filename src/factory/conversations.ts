import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { attachmentSchema, type Attachment } from "./model.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const id = z.string().min(1).max(120);
const name = z.string().trim().min(1).max(100);
const body = z.string().trim().min(1).max(32000);
const project = z.object({ projectId: id });
const topic = project.extend({ topicId: id });
const attachments = z.array(attachmentSchema).max(10);
const post = z.object({ id, author: name, text: z.string().max(32000), at: z.number(), founder: z.boolean(), attachments });
const channel = z.object({ id, name });
const summary = z.object({ id, channelId: id, title: name.nullable(), preview: z.string(), activity: z.number(), unread: z.boolean() });
const delivery = z.object({ id, agent: name, status: z.enum(["queued", "failed", "replied"]) });
export const CONVERSATIONS_CHANGED = "factory-conversations-changed";
export const conversationRpc = {
  conversations: { input: project, output: z.object({ channels: z.array(channel), topics: z.array(summary), agents: z.array(z.object({ id, name })) }) },
  inboxDiscussion: { input: z.object({ entryId: id }), output: z.object({ projectId: id, topicId: id }).nullable() },
  openInboxFollowup: { input: z.object({ entryId: id }), output: z.object({ projectId: id, topicId: id }) },
  createChannel: { input: project.extend({ name }), output: channel },
  moveChannelBefore: { input: project.extend({ channelId: id, beforeId: id.nullable() }), output: z.boolean() },
  moveChannel: { input: project.extend({ channelId: id, direction: z.enum(["up", "down"]) }), output: z.boolean() },
  discussion: { input: topic, output: summary.extend({ posts: z.array(post), deliveries: z.array(delivery), recipients: z.array(id).nullable() }) },
  markDiscussionRead: { input: topic.extend({ postId: id }), output: z.boolean() },
  renameDiscussion: { input: topic.extend({ title: name }), output: z.boolean() },
  sendDiscussion: { input: project.extend({ channelId: id, topicId: id.nullable(), title: name.optional(), text: z.string().trim().max(32000), mode: z.enum(["steer", "queue"]).optional(), agents: z.array(id).max(6).optional(), attachments: attachments.optional() }).refine(input => input.text.length > 0 || Boolean(input.attachments?.length)), output: z.object({ topicId: id }) },
};
const deliveryReply = z.object({ deliveryId: id, text: body, title: name.optional() });
export const replyToDiscussion = deliveryReply.extend({
  deliveryId: id.optional().describe("The request ID supplied with a founder message or Inbox answer."),
  topicId: id.optional().describe("An existing discussion hosted by your Architect or Mechanic thread."),
}).refine(({ deliveryId, topicId }) => (deliveryId === undefined) !== (topicId === undefined), {
  message: "Give either a delivery ID or a topic ID.",
});

export const startDiscussion = z.object({
  channelId: id, title: name, text: body, threadId: id.optional(), attachments: attachments.optional(), newChannel: z.boolean().optional(),
});

export const INBOX_FOLLOWUPS = "inbox-follow-ups";
const standingChannels = [
  { id: INBOX_FOLLOWUPS, name: "Inbox Follow-ups" },
  { id: "improving-the-factory", name: "Improving the Factory" },
  { id: "bugs", name: "Bugs" },
];

export const conversationMigrations = [
  `CREATE TABLE IF NOT EXISTS discussion_channels (
     project TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
     PRIMARY KEY(project,id), UNIQUE(project,name))`,
  `CREATE TABLE IF NOT EXISTS discussions (
     project TEXT NOT NULL, id TEXT PRIMARY KEY, channel TEXT NOT NULL, title TEXT,
     preview TEXT NOT NULL, activity INTEGER NOT NULL, newest_reply INTEGER NOT NULL DEFAULT 0,
     read_reply INTEGER NOT NULL DEFAULT 0)`,
  "CREATE INDEX IF NOT EXISTS discussions_project_activity ON discussions(project,activity DESC)",
  `CREATE TABLE IF NOT EXISTS discussion_posts (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL,
     author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, founder INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS discussion_posts_topic ON discussion_posts(topic,seq)",
  `CREATE TABLE IF NOT EXISTS discussion_delivery (
     id TEXT PRIMARY KEY, topic TEXT NOT NULL, thread TEXT NOT NULL, agent TEXT NOT NULL,
     status TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS discussion_delivery_topic ON discussion_delivery(topic)",
  "CREATE TABLE IF NOT EXISTS discussion_inbox (entry TEXT PRIMARY KEY, topic TEXT NOT NULL)",
  "ALTER TABLE discussions ADD COLUMN recipients TEXT",
  "ALTER TABLE discussion_posts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE discussion_posts ADD COLUMN counts_as_reply INTEGER NOT NULL DEFAULT 1",
  // Older Inbox follow-ups stored optional context immediately after their opening Inbox entry.
  `WITH opening_contexts AS (
     SELECT (SELECT min(seq) FROM discussion_posts WHERE topic=ask.topic AND seq>ask.seq) AS seq
     FROM discussion_posts ask JOIN discussions d ON d.id=ask.topic
     WHERE d.channel='inbox-follow-ups' AND ask.id GLOB 'inbox-ask-*'
       AND ask.seq=(SELECT min(seq) FROM discussion_posts WHERE topic=ask.topic)
   )
   UPDATE discussion_posts SET counts_as_reply=0
   WHERE founder=1 OR id GLOB 'inbox-ask-*' OR seq IN (SELECT seq FROM opening_contexts)`,
  "UPDATE discussions SET newest_reply=coalesce((SELECT max(seq) FROM discussion_posts WHERE topic=discussions.id AND counts_as_reply=1),0)",
  `CREATE TABLE IF NOT EXISTS discussion_hosts (
    topic TEXT PRIMARY KEY, thread TEXT NOT NULL, agent TEXT NOT NULL, opening_key TEXT NOT NULL UNIQUE)`,
  `CREATE TABLE IF NOT EXISTS discussion_channel_order (
    project TEXT NOT NULL, channel TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(project,channel))`,
];

const summaryColumns = "id, channel AS channelId, title, preview, activity, newest_reply > read_reply AS unread";
function readSummary(value: unknown) {
  const row = value as Record<string,unknown>;
  return summary.parse({ ...row, unread: row.unread === 1 });
}

export class Conversations {
  constructor(private readonly db: Database) {}

  static open(bb: BbPluginApi) {
    return new Conversations(bb.storage.database());
  }

  private orderedChannels(projectId: string) {
    const custom = this.db.prepare("SELECT id,name FROM discussion_channels WHERE project=? ORDER BY name").all(projectId);
    const savedOrder = this.db.prepare("SELECT channel,position FROM discussion_channel_order WHERE project=?")
      .all(projectId) as { channel: string; position: number }[];
    const positions = new Map(savedOrder.map(({ channel, position }) => [channel, position]));
    const rank = (id: string) => positions.get(id) ?? Number.MAX_SAFE_INTEGER;
    return [...standingChannels, ...z.array(channel).parse(custom)].sort((a, b) => rank(a.id) - rank(b.id));
  }

  list(projectId: string) {
    const topics = this.db.prepare(`SELECT ${summaryColumns} FROM discussions WHERE project=? ORDER BY
      (SELECT max(seq) FROM discussion_posts WHERE topic=discussions.id) DESC`).all(projectId);
    return { channels: this.orderedChannels(projectId), topics: topics.map(readSummary) };
  }

  createChannel(projectId: string, title: string) {
    if (this.orderedChannels(projectId).some((existing) => existing.name.toLowerCase() === title.toLowerCase())) throw new Error("A channel with that name already exists.");
    const created = { id: randomUUID(), name: title };
    this.db.prepare("INSERT INTO discussion_channels(project,id,name) VALUES(?,?,?)").run(projectId,created.id,created.name);
    return created;
  }

  moveChannel(projectId: string, channelId: string, direction: "up" | "down") {
    return this.db.transaction(() => {
      const channels = this.orderedChannels(projectId);
      const from = channels.findIndex(({ id }) => id === channelId);
      if (from < 0) throw new Error("Channel not found.");
      const to = from + (direction === "up" ? -1 : 1);
      if (to < 0 || to >= channels.length) return false;
      [channels[from], channels[to]] = [channels[to]!, channels[from]!];
      this.saveChannelOrder(projectId, channels);
      return true;
    })();
  }

  moveChannelBefore(projectId: string, channelId: string, beforeId: string | null) {
    return this.db.transaction(() => {
      const channels = this.orderedChannels(projectId);
      const from = channels.findIndex(({ id }) => id === channelId);
      const before = beforeId === null ? channels.length : channels.findIndex(({ id }) => id === beforeId);
      if (from < 0 || before < 0) throw new Error("Channel not found.");
      if (before === from || before === from + 1) return false;
      const [channel] = channels.splice(from, 1);
      channels.splice(before > from ? before - 1 : before, 0, channel!);
      this.saveChannelOrder(projectId, channels);
      return true;
    })();
  }

  private saveChannelOrder(projectId: string, channels: {id: string}[]) {
    const save = this.db.prepare(`INSERT INTO discussion_channel_order(project,channel,position) VALUES(?,?,?)
      ON CONFLICT(project,channel) DO UPDATE SET position=excluded.position`);
    channels.forEach(({ id }, position) => save.run(projectId, id, position));
  }

  private get(projectId: string, topicId: string) {
    const row = this.db.prepare(`SELECT ${summaryColumns} FROM discussions WHERE project=? AND id=?`).get(projectId,topicId);
    if (!row) throw new Error("Discussion not found.");
    return readSummary(row);
  }

  discussion(projectId: string, topicId: string) {
    const row = this.get(projectId,topicId);
    const state = this.db.prepare("SELECT recipients FROM discussions WHERE id=?").get(topicId) as { recipients: string | null };
    const posts = this.db.prepare("SELECT id,author,text,at,founder,attachments FROM discussion_posts WHERE topic=? ORDER BY seq").all(topicId);
    const deliveries = this.db.prepare("SELECT id,agent,status FROM discussion_delivery WHERE topic=? ORDER BY rowid").all(topicId);
    return {
      ...row,
      recipients: state.recipients === null ? null : z.array(id).parse(JSON.parse(state.recipients)),
      posts: posts.map((entry) => {
        const p = entry as Record<string,unknown>;
        return post.parse({ ...p, founder:p.founder===1, attachments: JSON.parse(String(p.attachments)) });
      }),
      deliveries: z.array(delivery).parse(deliveries),
    };
  }

  markRead(projectId: string, topicId: string, postId: string) {
    this.db.prepare(`UPDATE discussions SET read_reply=max(read_reply,coalesce(
      (SELECT max(seq) FROM discussion_posts WHERE topic=? AND counts_as_reply=1 AND
        seq <= (SELECT seq FROM discussion_posts WHERE topic=? AND id=?)),0))
      WHERE project=? AND id=?`).run(topicId,topicId,postId,projectId,topicId);
    return true;
  }

  rename(projectId: string, topicId: string, title: string) {
    this.get(projectId,topicId);
    this.db.prepare("UPDATE discussions SET title=? WHERE id=?").run(title,topicId);
    return true;
  }

  founderPost(projectId: string, channelId: string, existingId: string | null, text: string, files: Attachment[] = [], recipients?: string[], title?: string) {
    const topicId = existingId ?? randomUUID();
    this.db.transaction(() => {
      const at = Date.now();
      if (existingId === null) {
        if (!this.orderedChannels(projectId).some((entry) => entry.id===channelId)) throw new Error("Channel not found.");
        this.db.prepare("INSERT INTO discussions(project,id,channel,title,preview,activity) VALUES(?,?,?,?,?,?)").run(projectId,topicId,channelId,title ?? null,text.slice(0,180),at);
      } else if (this.get(projectId,topicId).channelId !== channelId) throw new Error("Discussion is in another channel.");
      if (recipients !== undefined) this.db.prepare("UPDATE discussions SET recipients=? WHERE id=?").run(JSON.stringify(recipients),topicId);
      this.addPost(topicId,"You",text,at,true,randomUUID(),files);
    })();
    return topicId;
  }

  start(projectId: string, threadId: string, author: string, input: z.infer<typeof startDiscussion>) {
    return this.db.transaction(() => {
      const key = JSON.stringify([projectId, input.channelId, threadId, input.title]);
      const existing = this.db.prepare("SELECT topic FROM discussion_hosts WHERE opening_key=?").get(key) as { topic: string } | undefined;
      if (existing) return { topicId: existing.topic, created: false };
      if (!this.orderedChannels(projectId).some(({ id }) => id === input.channelId)) throw new Error("Channel not found.");
      const topicId = randomUUID();
      const now = Date.now();
      this.db.prepare("INSERT INTO discussions(project,id,channel,title,preview,activity) VALUES(?,?,?,?,?,?)")
        .run(projectId, topicId, input.channelId, input.title, input.text.slice(0,180), now);
      this.db.prepare("INSERT INTO discussion_hosts(topic,thread,agent,opening_key) VALUES(?,?,?,?)").run(topicId, threadId, author, key);
      this.addPost(topicId, author, input.text, now, false, undefined, input.attachments);
      return { topicId, created: true };
    })();
  }

  host(topicId: string) {
    return this.db.prepare("SELECT thread AS threadId, agent FROM discussion_hosts WHERE topic=?").get(topicId) as
      { threadId: string; agent: string } | undefined;
  }

  matchHost(projectId: string, threadId: string, topicId: string): string {
    const host = this.db.prepare(`SELECT h.agent FROM discussion_hosts h JOIN discussions d ON d.id=h.topic
      WHERE h.topic=? AND h.thread=? AND d.project=?`).get(topicId, threadId, projectId) as { agent: string } | undefined;
    if (!host) throw new Error("Only the thread hosting this discussion can use its topic ID.");
    return host.agent;
  }

  postAsHost(projectId: string, threadId: string, topicId: string, text: string, title?: string) {
    return this.db.transaction(() => {
      const author = this.matchHost(projectId, threadId, topicId);
      this.addPost(topicId, author, text, Date.now(), false);
      if (title) this.db.prepare("UPDATE discussions SET title=? WHERE id=? AND title IS NULL").run(title, topicId);
      return "Reply posted to the discussion.";
    })();
  }

  queueInbox(topicId: string, entryId: string, threadId: string, agent: string) {
    this.db.prepare("INSERT OR IGNORE INTO discussion_delivery(id,topic,thread,agent,status) VALUES(?,?,?,?,?)")
      .run(entryId, topicId, threadId, agent, "queued");
  }

  private addPost(topicId: string, author: string, text: string, at: number, founder: boolean, postId: string = randomUUID(), files: Attachment[] = [], countsAsReply = !founder) {
    const saved = this.db.prepare("INSERT INTO discussion_posts(id,topic,author,text,at,founder,attachments,counts_as_reply) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(postId,topicId,author,text,at,Number(founder),JSON.stringify(files),Number(countsAsReply));
    if (!saved.changes) return;
    this.db.prepare(`UPDATE discussions SET preview=?,activity=?,newest_reply=CASE WHEN ? THEN
      (SELECT seq FROM discussion_posts WHERE id=?) ELSE newest_reply END WHERE id=?`).run(text.slice(0,180),at,Number(countsAsReply),postId,topicId);
  }

  queue(topicId: string, deliveryId: string, thread: string, agent: string) {
    this.db.prepare("INSERT INTO discussion_delivery(id,topic,thread,agent,status) VALUES(?,?,?,?,?)").run(deliveryId,topicId,thread,agent,"queued");
  }

  queueFailure(topicId: string, deliveryId: string, agent: string) {
    this.db.prepare(`INSERT INTO discussion_delivery(id,topic,thread,agent,status) VALUES(?,?,'',?,'failed')
      ON CONFLICT(id) DO UPDATE SET status='failed' WHERE status='queued'`).run(deliveryId,topicId,agent);
  }

  matchDelivery(projectId: string, threadId: string, deliveryId: string): string {
    const row = this.db.prepare(`SELECT d.topic FROM discussion_delivery d JOIN discussions t ON t.id=d.topic
      WHERE d.id=? AND d.thread=? AND t.project=?`).get(deliveryId,threadId,projectId) as { topic: string } | undefined;
    if (!row) throw new Error("This discussion was not sent to this agent.");
    return row.topic;
  }

  linkInbox(entryId: string, topicId: string, author: string, question: string) {
    this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO discussion_inbox(entry,topic) VALUES(?,?)").run(entryId,topicId);
      this.addPost(topicId,author,`Inbox · ${question}`,Date.now(),false,`inbox-ask-${entryId}`,[],false);
    })();
  }

  openInboxFollowup(entry: { id: string; projectId: string; from: string; question: string; context: string; answer: string | null }) {
    return this.db.transaction(() => {
      const linked = this.inboxDiscussion(entry.id);
      if (linked) return linked;
      const topicId = randomUUID();
      const title = entry.question.trim().slice(0,95) || "Inbox follow-up";
      this.db.prepare("INSERT INTO discussions(project,id,channel,title,preview,activity) VALUES(?,?,?,?,?,?)")
        .run(entry.projectId,topicId,INBOX_FOLLOWUPS,title,entry.question.slice(0,180),Date.now());
      this.linkInbox(entry.id,topicId,entry.from,entry.question);
      if (entry.context.trim()) this.addPost(topicId,entry.from,entry.context.slice(0,32000),Date.now(),false,undefined,[],false);
      if (entry.answer?.trim()) this.recordInboxAnswer(entry.id,entry.answer);
      return { projectId: entry.projectId, topicId };
    })();
  }

  inboxEntryForTopic(topicId: string) {
    return (this.db.prepare("SELECT entry FROM discussion_inbox WHERE topic=? ORDER BY rowid LIMIT 1").get(topicId) as { entry: string } | undefined)?.entry;
  }

  recordInboxAnswer(entryId: string, answer: string, files: readonly Attachment[] = []) {
    const link = this.inboxDiscussion(entryId);
    if (!link || !answer.trim()) return false;
    this.db.transaction(() => {
      const postId = `inbox-answer-${entryId}`;
      this.addPost(link.topicId, "You", answer, Date.now(), true, postId, [...files]);
      if (files.length) this.db.prepare("UPDATE discussion_posts SET attachments=? WHERE id=? AND attachments='[]'")
        .run(JSON.stringify(files), postId);
    })();
    return true;
  }

  inboxDiscussion(entryId: string) {
    const row = this.db.prepare(`SELECT t.project AS projectId,t.id AS topicId FROM discussion_inbox i
      JOIN discussions t ON t.id=i.topic WHERE i.entry=?`).get(entryId);
    return row ? conversationRpc.inboxDiscussion.output.parse(row) : null;
  }

  reply(projectId: string, threadId: string, input: z.infer<typeof deliveryReply>) {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT d.topic,d.agent,d.status FROM discussion_delivery d
        JOIN discussions t ON t.id=d.topic WHERE d.id=? AND d.thread=? AND t.project=?`)
        .get(input.deliveryId,threadId,projectId) as { topic: string; agent: string; status: string } | undefined;
      if (!row) throw new Error("This reply does not match a request sent to this agent.");
      if (row.status==="replied") return "Reply already posted.";
      this.addPost(row.topic,row.agent,input.text,Date.now(),false);
      if (input.title) this.db.prepare("UPDATE discussions SET title=? WHERE id=? AND title IS NULL").run(input.title,row.topic);
      this.db.prepare("UPDATE discussion_delivery SET status='replied' WHERE id=?").run(input.deliveryId);
      return "Reply posted to the discussion.";
    })();
  }
}
