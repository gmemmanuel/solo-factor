// Invented logs, tickets and fixes for the Performance page, dated back from today.
//   node performance.mjs <home> <tickets folder> <project folder name>   writes them
//   node performance.mjs --fixes                                         prints the fixes
//   node performance.mjs --qa                                            prints QA spend
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const back = (days) => new Date(Date.now() - days * 86_400_000);
const local = (at) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

if (process.argv[2] === "--fixes") {
  for (const [days, what] of [[2, "ada race date"], [9, "ben week"], [30, "cleo profile note"]]) console.log(`${local(back(days))}\t${what}`);
} else if (process.argv[2] === "--qa") {
  for (let days = 40; days >= 0; days--) console.log(`${local(back(days))}\t1.25\t${days % 2 === 0 ? 3 : 2}`);
  if (process.env.FACTORY_QA_SPEND_DETAILS === "1") {
    console.log("qa-details-v1");
    for (let days = 40; days >= 0; days--) {
      console.log(`qa-detail\t${JSON.stringify({ day: local(back(days)), key: "PERF-1", threadId: null, credits: 1.25, paid: days % 2 === 0 ? 3 : 2 })}`);
    }
  }
} else {
  const [home, tickets, folder] = process.argv.slice(2);
  for (const dir of [home, tickets]) rmSync(dir, { recursive: true, force: true });
  const sessions = join(home, ".codex/sessions/2026/01/01");
  mkdirSync(sessions, { recursive: true });
  const session = (id, cwd, branch, days, tokens) =>
    writeFileSync(join(sessions, `rollout-${id}.jsonl`), [
      { type: "session_meta", payload: { id, cwd, git: { branch } } },
      { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
      { type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: tokens * 0.99, cached_input_tokens: tokens * 0.9, output_tokens: tokens * 0.01 },
        last_token_usage: { input_tokens: tokens * 0.99, cached_input_tokens: tokens * 0.9, output_tokens: tokens * 0.01 } } } },
    ].map((line) => `${JSON.stringify({ timestamp: back(days).toISOString(), ...line })}\n`).join(""));
  const types = ["bug", "feature", "improvement", "small-bug", "bug", "chore"];
  const ticket = (n, type, days, pr) => {
    const dir = join(tickets, `PERF-${n} - Ticket ${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), `---\nkey: PERF-${n}\ntitle: Ticket ${n}\ntype: ${type}\nstatus: done\npriority: normal\nshelf: null\nrank: ${n}\nproject: Example\nblocked_by: []\nduplicate_of: null\ncreated: ${local(back(days + 1))}\nclosed: ${local(back(days))}\nbranch: perf-${n}-x\npr: ${pr}\n---\n\n## Product impact\n\nx\n\n## Definition of done\n\nx\n\n## Details\n\nx\n\n## Activity\n\n- ${local(back(days))} Architect: Filed.\n`);
  };
  for (let n = 1; n <= 24; n++) {
    const days = n * 2 - 2;
    ticket(n, types[n % types.length], days, 100 + n);
    session(`t${n}`, `/work/${folder}`, `perf-${n}-x`, days, 2_000_000);
  }
  ticket(25, "bug", 3, "null");
  session("chat", `/work/${folder}`, "main", 5, 5_000_000);
  session("elsewhere", "/work/another-project", "perf-1-x", 5, 9_000_000);
}
