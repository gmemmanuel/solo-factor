#!/usr/bin/env node
// Live check: runs the factory against a real, throwaway bb server.
//
// It starts bb on its own ports with its own data folder (your real bb is not
// touched), installs this plugin plus bb's "echo" example provider (a fake
// model that costs nothing), creates a scratch git project, and walks tickets
// through the pipeline, asserting what bb actually did.
//
//   node scripts/live-check.mjs            run, print PASS/FAIL, tear down
//   node scripts/live-check.mjs --keep     leave the server up at :38990 to look at
//
// The echo model cannot call tools, so the script plays the agent's part by
// running `bb solo-factor done` / `ask` with that thread's identity. Everything
// else (threads, worktrees, events, messages, the inbox) is real.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const work = join(root, ".context", process.env.LIVE_CHECK_PORT ? `live-${process.env.LIVE_CHECK_PORT}` : "live");
const dataDir = join(work, "data");
const repoDir = join(work, "repo");
const echoDir = join(work, "echo-provider");
// LIVE_CHECK_PORT moves the throwaway server when another bb holds the default.
const PORT = Number(process.env.LIVE_CHECK_PORT ?? 38990);
const DAEMON_PORT = PORT + 1;
const bbBin = join(root, "node_modules", ".bin", "bb");
const bbAppBin = join(root, "node_modules", ".bin", "bb-app");
const bbVersion = JSON.parse(readFileSync(join(root, "node_modules", "bb-app", "package.json"), "utf8")).version;
const sdkVersion = JSON.parse(
  readFileSync(join(root, "node_modules", "@get-bb", "plugin-sdk", "package.json"), "utf8"),
).version;

// Run from inside a bb thread, the caller's BB_THREAD_ID (and friends) would
// make the scratch server's CLI calls claim a sender thread it has never seen.
const callerEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !["BB_THREAD_ID", "BB_PROJECT_ID", "BB_ENVIRONMENT_ID", "BB_CLI"].includes(key)),
);
const env = {
  ...callerEnv,
  BB_SERVER_URL: `http://127.0.0.1:${PORT}`,
  BB_DATA_DIR: dataDir,
  // The scenarios escalate twice-stopped threads at once; the grace has unit tests.
      SOLO_FACTOR_DOCKER: "off", // this server shares the real Mac: never stop or quit its Docker
  SOLO_FACTOR_STALL_GRACE_MS: "0",
  SOLO_FACTOR_BACKGROUND_POLL_MS: "2000",
  // Never the real agents' logs: the Performance page reads invented ones.
  SOLO_FACTOR_USAGE_HOME: process.env.LIVE_USAGE_HOME ?? join(work, "usage-home"),
  // Never the real Mac's: just after a restart it had over 90% free, so the ticket
  // that must wait for memory started.
  SOLO_FACTOR_MEMORY_FREE_PERCENT: "80",
  SOLO_FACTOR_ASSESS_DIR: join(work, "assessments"),
  BB_HOST_DAEMON_PORT: String(DAEMON_PORT),
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sh = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const bb = (args, extraEnv = {}) => sh(bbBin, args, { env: { ...env, ...extraEnv }, cwd: repoDir }).trim();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `\n      ${detail}`}`);
}

/** Poll until `read()` returns something truthy, or give up. */
async function until(read, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(400);
  }
}

let project = "";
const status = () => JSON.parse(bb(["solo-factor", "status", "--project", project, "--json"]));
const ticket = (key) => status().items.find((item) => item.key === key);
const threads = () => JSON.parse(bb(["thread", "list", "--project", project, "--json"]));
const as = (threadId) => ({ BB_THREAD_ID: threadId, BB_PROJECT_ID: project });
const lastMessage = (threadId) => bb(["thread", "log", threadId]);
/** The newest message sent into a thread that contains `text`, as bb recorded it. */
const requestWith = (threadId, text) =>
  [JSON.parse(bb(["thread", "log", threadId, "--json", "--limit", "1000"]))]
    .map((log) => (Array.isArray(log) ? log : log.events ?? log.items ?? []))[0]
    .filter((event) => event.type === "client/turn/requested" && JSON.stringify(event.data.input).includes(text))
    .at(-1)?.data ?? null;

function prepareEchoProvider() {
  if (existsSync(join(echoDir, "node_modules"))) return;
  rmSync(echoDir, { recursive: true, force: true });
  const clone = join(work, "bb-src");
  if (!existsSync(clone)) {
    sh("git", ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", `desktop-v${bbVersion}`, "https://github.com/get-bb/bb.git", clone]);
    sh("git", ["sparse-checkout", "set", "examples/plugins/echo-provider"], { cwd: clone });
  }
  cpSync(join(clone, "examples", "plugins", "echo-provider"), echoDir, { recursive: true });
  for (const file of readdirSync(echoDir)) {
    if (file.endsWith(".test.ts") || file === "vitest.config.ts") rmSync(join(echoDir, file));
  }
  const manifestPath = join(echoDir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.dependencies["@get-bb/plugin-sdk"] = sdkVersion;
  manifest.devDependencies = { "@types/node": "^22.0.0" };
  delete manifest.scripts;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  sh("npm", ["install", "--no-audit", "--no-fund"], { cwd: echoDir });
}

/** Simulate a subscription failure and a running turn without a real account. */
function installEchoFixtures() {
  const bridge = join(echoDir, "src", "provider-bridge.ts");
  let source = readFileSync(bridge, "utf8");
  const trigger = "factory-test-subscription-limit";
  const holdTrigger = "factory-test-hold-running-turn";
  const marker = "  session.turnsEchoed += 1;";
  if (!source.includes(marker)) throw new Error("The echo provider no longer exposes the fixture's injection point.");
  if (!source.includes(holdTrigger)) {
    source = source.replace(marker, `  if (prompt.includes("${holdTrigger}")) {
    deltas.push({ kind: "turn.open" });
    emitDeltas(session.threadId, deltas);
    return;
  }

${marker}`);
  }
  if (!source.includes(trigger)) {
    source = source.replace(marker, `  const firstAssessorAttempt = prompt.includes("p-quota-live") && session.turnsEchoed === 0;
  if (prompt === "${trigger}" || firstAssessorAttempt) {
    if (firstAssessorAttempt) session.turnsEchoed += 1;
    deltas.push({ kind: "turn.open" },
      { kind: "provider.rateLimits", rateLimits: {
        kind: "subscription-window", providerId: "echo-agent", status: "blocked",
        overageReason: null, overageStatus: null, reachedReason: null,
        windows: [{ providerKey: "five_hour", label: "Test window", status: "blocked", resetsAtMs: Date.now() + 8_000 }],
      } },
      { kind: "provider.error", message: "Test subscription cap",
        errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: null } },
      { kind: "turn.boundary", status: "failed" });
    emitDeltas(session.threadId, deltas);
    return;
  }

${marker}`);
  }
  writeFileSync(bridge, source);
}

/** A Chromium to drive the page with: Playwright's cached one, else Chrome. */
function findBrowser() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), "Library", "Caches", "ms-playwright");
  const cached = existsSync(cache)
    ? readdirSync(cache)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort()
        .reverse()
        .flatMap((name) => readdirSync(join(cache, name)).map((dir) => join(cache, name, dir, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing")))
    : [];
  return [...cached, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => existsSync(path)) ?? null;
}
// A disk clean-up empties Playwright's cache; the browser checks then failed
// and the run stopped at 44 of 93. Install it once and look again.
let browserInstallTried = false;
const findOrInstallBrowser = () => {
  const found = findBrowser();
  if (found !== null || browserInstallTried) return found;
  browserInstallTried = true;
  console.log("No Chromium found; installing Playwright's Chromium (one-time).");
  try {
    execFileSync("npx", ["--yes", "playwright", "install", "chromium"], { stdio: ["ignore", "inherit", "inherit"] });
  } catch {
    return null;
  }
  return findBrowser();
};

/** A plain RGB PNG, so a check can carry a real image without a renderer. */
function makePng(width, height, colorAt) {
  const crc = (buf) => { let c = ~0; for (const byte of buf) { c ^= byte; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, "ascii"); data.copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const [r, g, b] = colorAt(x, y); rows.set([r, g, b], y * (width * 3 + 1) + 1 + x * 3); }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const runTerminals = (threadId) =>
  JSON.parse(bb(["terminal", "list", "--thread", threadId, "--json"])).sessions.filter((session) => session.title === "Run" && session.status === "running");

async function runButtonChecks(entry, otherThread = null) {
  const executablePath = findOrInstallBrowser();
  if (executablePath === null) {
    check("the inbox Run button starts the project's Run command", false, "No Chromium found. Run: npx playwright install chromium");
    return;
  }
  // A new bb opens on its first-run setup guide, which would cover the page.
  bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const consoleNotes = [];
    page.on("console", (message) => {
      if (message.text().includes("[factory]") || message.type() === "error") consoleNotes.push(message.text().slice(0, 300));
    });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    // The inbox shows small cards; a card opens a pop-up with the whole entry.
    const openTile = async (key) => {
      await page.locator('[data-testid="inbox-tile"]').first().waitFor({ timeout: 30_000 });
      await page.keyboard.press("Escape");
      const tile = page.locator('[data-testid="inbox-tile"]').filter({ hasText: key });
      await tile.waitFor({ timeout: 30_000 });
      await tile.click();
      await page.locator('[data-testid="inbox-panel"] [data-testid="inbox-entry"]').waitFor({ timeout: 15_000 });
    };
    const tiles = page.locator('[data-testid="inbox-tile"]');
    await tiles.first().waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(work, "page-inbox.png") });
    check(
      "the inbox is two columns of small cards, Decisions and Founder QA, with no actions on them",
      (await page.locator('[data-testid="inbox-column-qa"] [data-testid="inbox-tile"]').count()) === 1 &&
        // LIVE-2 starts while LIVE-1 waits on his check, and the echo agent stalls it too.
        (await page.locator('[data-testid="inbox-column-decisions"] [data-testid="inbox-tile"]').count()) >= 1 &&
        (await page.getByRole("button", { name: "Approve and ship" }).count()) === 0,
    );
    await openTile("LIVE-1");
    const image = page.locator('[data-testid="check-screenshots"] img').first();
    const imageShown = await image.waitFor({ timeout: 15_000 }).then(() => true, () => false);
    const loaded = imageShown && (await image.evaluate((img) => img.complete && img.naturalWidth === 320).catch(() => false));
    check("a check shows its before/after screenshot above the steps", loaded === true);
    await page.screenshot({ path: join(work, "page-inbox-open.png") });
    // A green dot on Board while a ticket is moving: queue one in its own lane, then take it out.
    bb(["solo-factor", "enqueue", "LIVE-9", "Moving ticket", "--lane", "Dots", "--pipeline", "reviewed", "--project", project]);
    // The echo agent ends its turn at once, so the ticket moves only briefly: read the dot when it shows.
    const sawMoving = await page.waitForFunction(() => (document.querySelector('[data-testid="sidebar-navigation-rail"] button[aria-label^="Board"]')?.getAttribute("aria-label") ?? "").endsWith(" in flight"), null, { timeout: 15_000, polling: 100 }).then(() => true, () => false);
    const lanesDot = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="sidebar-navigation-rail"] button[aria-label^="Board"]');
      const dot = button?.querySelector("[data-nav-rail-badge] span") ?? button?.querySelector("[data-nav-rail-badge]");
      return { label: button?.getAttribute("aria-label") ?? "", color: dot ? getComputedStyle(dot).backgroundColor : null };
    });
    const movingNow = sawMoving ? 1 : 0;
    check("Board shows a green in-flight count while a ticket is moving", movingNow > 0 && lanesDot.label.endsWith(" in flight") && lanesDot.color === "rgb(16, 185, 129)", JSON.stringify({ movingNow, ...lanesDot }));
    bb(["solo-factor", "cancel", "LIVE-9", "--project", project]);
    // The reply row reads + | Send back | Dismiss; Run and Open thread sit at the panel's bottom right.
    const panel = page.locator('[data-testid="inbox-panel"]');
    const box = async (selector) => panel.locator(selector).first().boundingBox();
    const rowOf = async () => {
      const plus = await box('[data-testid="inbox-attach"]');
      const sendBack = await panel.getByRole("button", { name: "Send back" }).boundingBox();
      const dismiss = await box('[data-testid="inbox-dismiss"]');
      const ok = plus.x < sendBack.x && sendBack.x < dismiss.x && Math.abs(plus.y + plus.height / 2 - (dismiss.y + dismiss.height / 2)) < 4;
      return ok ? { ok, plus, sendBack, dismiss } : null;
    };
    const row = (await until(rowOf, 5_000)) ?? { ok: false, ...(await rowOf().catch(() => ({}))) };
    const panelBox = await panel.boundingBox();
    const runBox = await box('[data-testid="inbox-run"]');
    const threadBox = await box('[data-testid="inbox-open-thread"]');
    check(
      "in the panel, + sits left of Send and Dismiss right of it, on one row",
      row.ok,
      JSON.stringify(row),
    );
    check(
      "Run and Open thread are pinned to the panel's bottom right",
      runBox.x < threadBox.x && panelBox.x + panelBox.width - (threadBox.x + threadBox.width) < 32 && panelBox.y + panelBox.height - (threadBox.y + threadBox.height) < 32,
      JSON.stringify({ panelBox, runBox, threadBox }),
    );
    // The panel's left edge drags, and the width it is left at is kept.
    const edge = await box('[data-testid="inbox-panel-resize"]');
    await page.mouse.move(edge.x + edge.width / 2, edge.y + 200);
    await page.mouse.down();
    // Mid-drag and after it, bb's text stays selectable: a page-wide user-select:none left
    // everything unselectable when a drag's end was missed.
    const selectable = () => page.evaluate(() => getComputedStyle(document.body).userSelect !== "none");
    await page.mouse.move(edge.x + edge.width / 2 - 100, edge.y + 200, { steps: 5 });
    const selectableMidDrag = await selectable();
    await page.mouse.move(edge.x + edge.width / 2 - 200, edge.y + 200, { steps: 5 });
    await page.mouse.up();
    check("resizing the panel never turns off text selection for the page", selectableMidDrag && (await selectable()));
    const wider = (await panel.boundingBox()).width;
    await page.reload();
    await panel.locator('[data-testid="inbox-entry"]').waitFor({ timeout: 30_000 });
    const keptWidth = (await panel.boundingBox()).width;
    check("dragging the panel's edge resizes it, and the width survives a reload", Math.abs(wider - panelBox.width - 200) < 6 && Math.abs(keptWidth - wider) < 2, `${panelBox.width} → ${wider} → ${keptWidth}`);
    await page.screenshot({ path: join(work, "page-inbox-resized.png") });
    // A click opens it in bb's file preview beside the inbox, not inline.
    const imagesBefore = await page.locator("img").count();
    await page.locator('[data-testid="check-screenshot"]').first().click();
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(work, "page-inbox-preview.png") });
    const viewerImage = page.locator('[data-testid="check-image-viewer"] img').first();
    const previewed = await viewerImage.waitFor({ timeout: 15_000 }).then(() => viewerImage.evaluate((img) => img.complete && img.naturalWidth === 320), () => false);
    check("clicking the image opens it in the panel's image viewer", previewed === true);
    const controlsBox = await page.locator('[data-testid="check-image-controls"]').boundingBox();
    const scrollBox = await page.locator('[data-testid="check-image-scroll"]').boundingBox();
    check("the zoom controls sit above the image, not over it", controlsBox.y + controlsBox.height <= scrollBox.y + 1, `${controlsBox.y + controlsBox.height} / ${scrollBox.y}`);
    const widthBefore = (await viewerImage.boundingBox())?.width ?? 0;
    const firstZoom = await page.locator('[data-testid="check-image-zoom"]').innerText().catch(() => "");
    check("the image opens at the panel's width", firstZoom === "100%" && Math.abs(widthBefore - scrollBox.width) < 20, `${firstZoom}, ${widthBefore} in ${scrollBox.width}`);
    await page.locator('[data-testid="check-image-viewer"] button[aria-label="Zoom in"]').click().catch(() => undefined);
    await page.waitForTimeout(500);
    const widthAfter = (await viewerImage.boundingBox())?.width ?? 0;
    const zoomLabel = await page.locator('[data-testid="check-image-zoom"]').innerText().catch(() => "");
    await page.screenshot({ path: join(work, "page-inbox-zoomed.png") });
    check("+ zooms the image in place in the panel", widthAfter > widthBefore * 1.4 && zoomLabel === "150%", `${widthBefore} → ${widthAfter}, ${zoomLabel}`);
    await page.locator('[data-testid="check-image-viewer"] button[aria-label="Fit to width"]').click().catch(() => undefined);
    await page.waitForTimeout(300);
    check("Fit returns it to the panel's width", Math.abs(((await viewerImage.boundingBox())?.width ?? 0) - widthBefore) < 2);
    const button = page.locator('[data-testid="inbox-run"]').first();
    await button.waitFor({ timeout: 30_000 });
    // A Run already up in another ticket's workspace is stopped first: one app at a time.
    if (otherThread !== null) bb(["terminal", "create", "--thread", otherThread, "--title", "Run", "--command", "sleep 600"]);
    const decoyUp = otherThread !== null && (await until(() => (runTerminals(otherThread).length > 0 ? true : null))) === true;
    await button.click();
    const started = await until(() => runTerminals(entry.threadId)[0] ?? null);
    check("the inbox Run button starts a Run terminal in the ticket's workspace", started !== null);
    const ran = started === null ? null : await until(() => (bb(["terminal", "output", started.id]).includes("factory-run-42") ? true : null));
    check("it runs the command from the project's settings file", ran === true);
    const output = started === null ? "" : bb(["terminal", "output", started.id]);
    check("it runs main's pre-run step first, then the command, told the step ran", /factory-prerun-42 for /.test(output) && output.indexOf("factory-prerun-42") < output.lastIndexOf("factory-run-42") && output.includes("done=1"), output.split("\n").filter((l) => l.includes("factory-")).join(" | ").slice(0, 300));
    const otherStopped = decoyUp ? await until(() => (runTerminals(otherThread).length === 0 ? true : null)) : null;
    check("Run stops a Run already up in another ticket's workspace", otherStopped === true, decoyUp ? "still running" : "no other workspace to test with");
    const mark = page.getByLabel("Run is up in this workspace").first();
    const marked = await mark.waitFor({ state: "attached", timeout: 15_000 }).then(() => true, () => false);
    check("the sidebar marks a workspace whose Run is up", marked);
    const openLink = page.locator('[data-testid="inbox-run-open"]').first();
    const linkShown = await openLink.waitFor({ timeout: 15_000 }).then(() => openLink.getAttribute("href"), () => null);
    check("while the Run is up the inbox offers the link it left, to open or copy", linkShown === "factory-dev://expo-development-client/?url=42" && (await page.locator('[data-testid="inbox-run-copy"]').count()) > 0, String(linkShown));
    await page.screenshot({ path: join(work, "run-button.png") });

    // While it is up the same button stops it.
    const stopLabel = await button.filter({ hasText: "Stop" }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check("the Run button reads Stop while that workspace is running", stopLabel);
    await button.click();
    const stopped = await until(() => (runTerminals(entry.threadId).length === 0 ? true : null));
    check("pressing Stop ends the Run command", stopped === true);
    const cleared = await mark.waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false);
    check("the mark clears when Run stops", cleared);
    check("the link goes when the Run stops", await openLink.waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false));
    const runLabel = await button.filter({ hasText: "Run" }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check("the button reads Run again", runLabel);

    // Terminal opens a shell in the ticket's own workspace, not the main checkout.
    const shells = () => JSON.parse(bb(["terminal", "list", "--thread", entry.threadId, "--json"])).sessions.filter((s) => s.title === "Terminal" && s.status === "running");
    await page.locator('[data-testid="inbox-terminal"]').first().click();
    const shell = await until(() => shells()[0] ?? null);
    const wsPath = JSON.parse(bb(["thread", "show", entry.threadId, "--json"])).environment?.path ?? null;
    if (shell !== null) bb(["terminal", "send", shell.id, "--text", "pwd", "--enter"]);
    const inWorkspace = shell === null || wsPath === null ? null : await until(() => (bb(["terminal", "output", shell.id]).split("\n").some((line) => line.trim() === wsPath || line.trim() === `/private${wsPath}`) ? true : null));
    check("Terminal opens a shell in the ticket's workspace", inWorkspace === true, `${wsPath} | ${shell === null ? "no terminal" : bb(["terminal", "output", shell.id]).slice(-200)}`);
    if (shell !== null) bb(["terminal", "close", shell.id]);

    // --- the other two pages
    // Shipping takes two presses.
    const approve = page.locator('[data-testid="inbox-approve"]');
    await approve.click();
    const asksAgain = (await approve.innerText()).includes("Press again") && Boolean(status().inbox.find((e) => e.id === entry.id));
    check("one press on Approve and ship releases nothing; it asks for a second", asksAgain);
    await page.keyboard.press("Escape");
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    const lanes = await page.locator('[data-testid="lane"]').first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "page-lanes.png") });
    check("swimlanes have their own page", lanes && (await page.locator('[data-testid="inbox-entry"]').count()) === 0);
    const headers = (await page.locator("thead th").allInnerTexts()).map((text) => text.trim());
    check("Board columns show the group, Next up, In Progress, and Done", /^(Area|Track)\|Next up\|In Progress\|Done$/.test(headers.join("|")), headers.join("|"));
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-settings`);
    const settings = await page.locator('[data-testid="sign-ins"]').waitFor({ timeout: 30_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "page-settings.png") });
    check("settings has its own page, with the roles and sign-ins", settings && (await page.locator('[data-testid="role"]').count()) > 0);
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    await openTile("LIVE-1");

    // --- the reply box on that entry
    // The check waiting on the founder, wherever its group puts it on the page.
    const gateCard = () => page.locator('[data-testid="inbox-entry"]');
    const reply = gateCard().locator('[data-testid="inbox-reply"]');
    const oneLine = (await reply.boundingBox()).height;
    await reply.fill("The name is right.\nThe spacing under it is too tight.\nSee the picture.\nFourth line.");
    const grew = await until(async () => ((await reply.boundingBox()).height > oneLine * 2 ? true : null), 5_000);
    check("the reply box grows as the founder types more lines", grew === true);
    writeFileSync(join(work, "shot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    await gateCard().locator('[data-testid="inbox-attach-input"]').setInputFiles(join(work, "shot.png"));
    const attached = await page.locator('[data-testid="inbox-attachment-open"] img').first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check("a picture can be attached to the reply, shown as a numbered thumbnail", attached && (await page.locator('[data-testid="inbox-attachment-open"]').first().innerText()).trim() === "1");
    // They review what they attached before sending it.
    await page.locator('[data-testid="inbox-attachment-open"]').first().click();
    const attachmentShown = await page.locator('[data-testid="check-image-viewer"] img').first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "reply-attachment-open.png") });
    check("clicking an attached picture opens it full size beside the inbox, before sending", attachmentShown);
    await page.reload();
    await openTile("LIVE-1");
    const kept = await until(async () => ((await gateCard().locator('[data-testid="inbox-reply"]').inputValue().catch(() => "")).includes("spacing under it") ? true : null), 20_000);
    const keptFile = (await page.locator('[data-testid="inbox-attachment-open"]').count()) > 0;
    check("the draft and its attachment survive leaving the page", kept === true && keptFile);
    await page.locator('[data-testid="inbox-panel"] [data-testid="inbox-open-thread"]').click();
    const composer = page.getByText("The spacing under it is too tight.").first();
    const carried = await composer.waitFor({ timeout: 20_000 }).then(() => true, () => false);
    check("opening the thread brings the draft into its composer", carried && page.url().includes(entry.threadId), page.url());
    const banner = await page.locator('[data-testid="inbox-banner"]').getByText("Try it before it ships").first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check("the thread shows what the founder was asked, above its composer", banner);
    await page.screenshot({ path: join(work, "draft-in-thread.png") });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    await openTile("LIVE-1");
    const again = gateCard().locator('[data-testid="inbox-reply"]');
    await again.waitFor({ timeout: 30_000 });
    check("the draft has moved, not been copied: the inbox box is empty again", (await again.inputValue()) === "");

    // Answering from the inbox sends the words and the picture to the thread.
    // Done on the stalled entry, so the ticket under test stays where it is.
    const stalled = status().inbox.find((e) => e.kind === "stalled");
    // With the check's image open beside the inbox, answering an entry closes the image's tab and the panel.
    await openTile("LIVE-1");
    await page.locator('[data-testid="check-screenshot"]').first().click().catch(() => undefined);
    const imageOpen = await page.locator('[data-testid="check-image-viewer"]').first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
    await openTile("LIVE-3");
    const card = page.locator('[data-testid="inbox-entry"]').filter({ hasText: stalled.question });
    await card.locator('[data-testid="inbox-reply"]').fill("Carry on from the last step.");
    await card.locator('[data-testid="inbox-attach-input"]').setInputFiles(join(work, "shot.png"));
    await card.locator('[data-testid="inbox-attachment-open"] img').first().waitFor({ timeout: 15_000 });
    await page.screenshot({ path: join(work, "reply-box.png") });
    await card.getByRole("button", { name: "Send", exact: true }).click();
    const delivered = await until(() => (lastMessage(stalled.threadId).includes("Carry on from the last step.") ? true : null));
    await page.waitForTimeout(1500);
    const viewerGone = (await page.locator('[data-testid="check-image-viewer"]').count()) === 0;
    const tabGone = (await page.getByText(/before-after-\d+/).count()) === 0;
    await page.screenshot({ path: join(work, "page-inbox-after-answer.png") });
    check("answering an entry closes the open image's tab and the side panel", imageOpen && viewerGone && tabGone, `open ${imageOpen}, viewer gone ${viewerGone}, tab gone ${tabGone}`);
    // Dealing with one entry moves the panel to the next; it does not close.
    // Which entry is next depends on what else is waiting (since 28 Nov a lane
    // keeps moving past a ticket at the founder gate, so its next ticket may
    // have raised one), so the check is the behaviour: still open, on another entry.
    const nextPanel = page.locator('[data-testid="inbox-panel"]');
    const nextTitle = await until(async () => {
      if ((await nextPanel.count()) === 0) return null;
      const text = await nextPanel.first().innerText().catch(() => "");
      return text !== "" && !text.includes(stalled.question) ? text.split("\n").find((line) => line.trim().length > 12) ?? text.slice(0, 40) : null;
    }, 15_000);
    check("after an answer is sent the panel shows the next entry", typeof nextTitle === "string", String(nextTitle));
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    const elsewhere = (await page.locator('[data-testid="inbox-panel"]').count()) === 0;
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    const back = typeof nextTitle === "string" && await nextPanel.getByText(nextTitle.trim().slice(0, 40)).first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    check("the panel is still open on returning to the inbox, and is not shown on other pages", elsewhere && back);
    const request = requestWith(stalled.threadId, "Carry on from the last step.");
    const shown = (request?.input ?? []).filter((part) => part.type === "text" && part.visibility !== "agent-only").map((part) => part.text).join(" ");
    const hidden = (request?.input ?? []).filter((part) => part.visibility === "agent-only").map((part) => part.text ?? "").join(" ");
    check(
      "an inbox answer is sent as the founder's own message, with the factory's context hidden from him",
      request !== null && (request.originPluginId ?? null) === null && request.senderThreadId === null && shown.includes("Carry on from the last step.") && !shown.includes("The founder was asked") && hidden.includes("The founder was asked"),
      `${consoleNotes.slice(-6).join(" | ")} ${JSON.stringify(request).slice(0, 400)}`,
    );
    await page.goto(`http://127.0.0.1:${PORT}/threads/${stalled.threadId}`).catch(() => {});
    const sentReply = page.getByText("Carry on from the last step.").first();
    await sentReply.waitFor({ timeout: 15_000 }).catch(() => {});
    await sentReply.scrollIntoViewIfNeeded().catch(() => {});
    await page.screenshot({ path: join(work, "founder-reply-in-thread.png") });
    await page.goBack().catch(() => {});
    check("an answer with a picture attached reaches the thread", delivered === true && !status().inbox.some((e) => e.id === stalled.id), bb(["thread", "log", stalled.threadId]).slice(-600));
  } finally {
    await browser.close();
  }
}

/** The founder uses bb on his phone too: every Factory surface at phone width. */
/** The Board's rail badge counts finished tickets waiting to be archived. */
async function boardBadgeCheck() {
  const executablePath = findOrInstallBrowser();
  if (executablePath === null) return check("the Board badge counts finished tickets to archive", false, "No Chromium found.");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    const selector = '[data-testid="sidebar-navigation-rail"] button[aria-label^="Board"]';
    const label = await page.waitForFunction((sel) => {
      const value = document.querySelector(sel)?.getAttribute("aria-label") ?? "";
      return value.includes("finished to archive") ? value : null;
    }, selector, { timeout: 20_000, polling: 200 }).then((handle) => handle.jsonValue(), () => null);
    const drawn = await page.locator(`${selector} [data-nav-rail-badge]`).innerText().catch(() => "");
    await page.locator(selector).screenshot({ path: join(work, "board-badge.png") }).catch(() => undefined);
    check("the Board badge counts finished tickets to archive", typeof label === "string" && /\d/.test(drawn), JSON.stringify({ label, drawn }));
    // Give bb's real button two-digit counts, as its own rail would write them.
    const full = await page.evaluate((sel) => {
      const button = document.querySelector(sel);
      const pill = button?.querySelector('[data-nav-rail-badge="count"] > span');
      if (!button || !pill) return null;
      button.setAttribute("aria-label", "Board, 12 finished to archive, 11 in flight");
      pill.textContent = "9+";
      return { inFlight: getComputedStyle(pill, "::after").content, hidden: getComputedStyle(pill).fontSize, finished: getComputedStyle(button, "::after").content };
    }, selector);
    await page.locator(selector).screenshot({ path: join(work, "board-badge-full.png") }).catch(() => undefined);
    check("the Board badge shows full numbers above nine", full?.inFlight === '"11"' && full.hidden === "0px" && full.finished === '"12"', JSON.stringify(full));
  } finally {
    await browser.close();
  }
}

async function phoneChecks(architectId) {
  const executablePath = findOrInstallBrowser();
  if (executablePath === null) {
    check("the Factory pages fit a phone", false, "No Chromium found. Run: npx playwright install chromium");
    return;
  }
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const fits = async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    await page.locator('[data-testid="change-note"]:visible').first().waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(work, "phone-lanes.png") });
    check("swimlanes fit a phone, with What changed on the merged card", await fits());
    await page.locator('[data-testid="change-note"]:visible').first().click();
    const panel = page.locator('[data-testid="change-note-panel"]');
    await panel.waitFor({ timeout: 10_000 });
    // The panel places itself below the page header after it mounts.
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(work, "phone-change-note.png") });
    const box = await panel.boundingBox();
    check("What changed opens a panel that fills a phone screen and shows before, after and why", box !== null && box.width >= 380 && (await panel.innerText()).includes("It says Welcome back."));
    const took = page.locator('[data-testid="change-note-took"]');
    const tookText = await took.waitFor({ timeout: 15_000 }).then(() => took.innerText(), () => "");
    check("What changed prices the build log and marks incomplete coverage", /Agents worked (under a minute|\d+ (min|h))/.test(tookText) && /2\.0M tokens:/.test(tookText) && tookText.includes("$8.00") && tookText.includes("Some logs are missing"), tookText.slice(0, 200));
    const usageRows = await took.locator("table").first().locator("tr").evaluateAll(rows =>
      rows.map(row => Array.from(row.cells, cell => cell.textContent.trim())));
    const missingStages = usageRows.filter(([name]) => name !== "Build");
    check("Partial totals warn about missing logs and leave missing stage usage blank",
      tookText.includes("totals may be low") && tookText.includes("API list prices") &&
      usageRows.some(([name, , tokens, price]) => name === "Build" && tokens === "2.0M" && price === "$8.00") &&
      missingStages.length > 0 && missingStages.every(([, , tokens, price]) => tokens === "" && price === ""), JSON.stringify(usageRows));
    await page.keyboard.press("Escape");
    // On a desktop window the panel starts below bb's page header; nothing covers its title.
    const desk = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await desk.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    await desk.locator('[data-testid="change-note"]:visible').first().click({ timeout: 30_000 });
    await desk.locator('[data-testid="change-note-panel"]').waitFor({ timeout: 10_000 });
    await desk.waitForTimeout(500);
    await desk.screenshot({ path: join(work, "desktop-change-note.png") });
    const clear = await desk.evaluate(() => {
      const panel = document.querySelector('[data-testid="change-note-panel"]');
      const title = panel?.querySelector("p.text-base");
      if (!panel || !title) return false;
      const r = title.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 5, r.top + 2);
      return panel.getBoundingClientRect().top > 0 && hit !== null && panel.contains(hit);
    });
    check("on a desktop, What changed opens below bb's page header with nothing over its title", clear);
    // An agent's thread page is reachable and Home is never redirected to Agents
    // (a route-watching redirect once trapped him there).
    await desk.goto(`http://127.0.0.1:${PORT}/threads/${architectId}`);
    await desk.waitForTimeout(2500);
    await desk.goto(`http://127.0.0.1:${PORT}/`);
    await desk.waitForTimeout(2500);
    check("Home stays Home after visiting an agent's thread", !desk.url().includes("factory-agents"), desk.url());
    // The Factory's own link to an agent opens the Agents page with that agent marked.
    await desk.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-agents/architect`);
    const marked = await desk.locator('[data-testid="agents-sidebar"] [aria-current="page"]').first().innerText({ timeout: 20_000 }).catch(() => "");
    await desk.screenshot({ path: join(work, "desktop-agent-thread.png") });
    check("the Agents page marks the open agent in its sidebar", marked.includes("Architect"), marked);
    // He drags an agent to a new place in the list; the order is saved with the factory.
    const rows = desk.locator('[data-testid="agents-sidebar"] [data-testid="agent-row"]');
    const firstBefore = (await rows.first().innerText()).trim();
    const lastName = (await rows.last().innerText()).trim();
    await rows.last().dragTo(rows.first());
    const reordered = await until(async () => ((await rows.first().innerText()).trim() === lastName ? true : null), 10_000);
    const saved = status().items !== undefined ? JSON.parse(bb(["solo-factor", "config", "--project", project])).agentOrder : [];
    check("dragging an agent in the Agents list reorders it and saves the order", reordered === true && Array.isArray(saved) && saved.length > 0, `${firstBefore} -> ${(await rows.first().innerText()).trim()} | ${JSON.stringify(saved)}`);
    bb(["solo-factor", "role", "observer", "--fallback-provider", "echo-agent", "--fallback-model", "echo-1", "--project", project]);
    await desk.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-settings`);
    const roleGroups = desk.getByRole("rowgroup").filter({ has: desk.getByRole("rowheader", { name: /^(Persistent|Worker) agents$/ }) });
    await roleGroups.first().waitFor({ timeout: 30_000 });
    const groupLabels = await roleGroups.getByRole("rowheader").allTextContents();
    const persistent = roleGroups.filter({ hasText: "Persistent agents" });
    const workers = roleGroups.filter({ hasText: "Worker agents" });
    check("Factory settings lists persistent model roles above worker roles", groupLabels.join(", ") === "Persistent agents, Worker agents"
      && await persistent.getByRole("combobox", { name: "Architect model", exact: true }).count() === 1
      && await workers.getByRole("combobox", { name: "Issue owner model", exact: true }).count() === 1);
    const effort = persistent.getByRole("combobox", { name: "Observer backup effort", exact: true });
    await effort.selectOption("high", { timeout: 20_000 });
    const savedEffort = await until(() => {
      const role = JSON.parse(bb(["solo-factor", "config", "--project", project])).roles.observer;
      return role.fallbackReasoningLevel === "high" && role.reasoningLevel === "" ? true : null;
    });
    check("backup effort comes from the backup model and saves independently", savedEffort === true);
    const quotaPolicy = persistent.getByRole("combobox", { name: "Observer when models are exhausted", exact: true });
    await quotaPolicy.selectOption("wait");
    const savedPolicy = await until(() => {
      const role = JSON.parse(bb(["solo-factor", "config", "--project", project])).roles.observer;
      return role.waitForReset && role.fallbackModel === "echo-1" && role.fallbackReasoningLevel === "high" ? true : null;
    });
    check("Wait for reset can be saved with a backup model and backup effort", savedPolicy === true);
    // Model 1 and model 2, with the founder choosing which one runs.
    const observerRow = persistent.getByRole("row").filter({ has: desk.getByText("Observer", { exact: true }) });
    await observerRow.locator('[data-testid="role-active-2"]').click();
    const onSecond = await until(() => (JSON.parse(bb(["solo-factor", "config", "--project", project])).roles.observer.useModel2 === true ? true : null));
    const architectTwo = persistent.getByRole("row").filter({ has: desk.getByText("Architect", { exact: true }) }).locator('[data-testid="role-active-2"]');
    check("a role switches to its model 2 from the settings, and one with no model 2 cannot", onSecond === true && await architectTwo.isDisabled()
      && await observerRow.locator('[data-testid="role-active-2"]').getAttribute("aria-pressed") === "true");
    await observerRow.locator('[data-testid="role-active-1"]').click();
    const backOnFirst = await until(() => (JSON.parse(bb(["solo-factor", "config", "--project", project])).roles.observer.useModel2 === false ? true : null));
    await desk.locator('[data-testid="roles-all-echo-agent"]').click();
    const onAccount = await until(() => (JSON.parse(bb(["solo-factor", "config", "--project", project])).roles.observer.useModel2 === true ? true : null));
    check("Everyone on one account runs each role on whichever of its models uses it", backOnFirst === true && onAccount === true);
    // Every choice reads whole, with room for its arrow.
    const clipped = await desk.getByRole("table").filter({ has: persistent }).evaluate((table) => {
      const context = document.createElement("canvas").getContext("2d");
      return [...table.querySelectorAll("select")].flatMap((select) => {
        const style = getComputedStyle(select);
        context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const text = select.selectedOptions[0]?.textContent ?? "";
        const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return context.measureText(text).width > room ? [`${select.getAttribute("aria-label")}: ${text}`] : [];
      });
    });
    check("no choice in the roles table is cut off", clipped.length === 0, clipped.join("; "));
    const overflow = await desk.getByRole("table").filter({ has: persistent }).evaluate((table) => table.parentElement.scrollWidth - table.parentElement.clientWidth);
    check("the roles table fits the settings page without scrolling sideways", overflow <= 0, `${overflow}px too wide`);
    await desk.getByRole("table").filter({ has: persistent }).screenshot({ path: join(work, "desktop-agent-settings.png") });
    await desk.close();
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(work, "phone-inbox.png") });
    check("the inbox fits a phone", await fits());
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-agents/architect`);
    const chat = await page.locator('[data-follow-up-composer], textarea, [contenteditable="true"]').first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "phone-agents.png") });
    check("the Agents page shows the agent's conversation with a composer on a phone", chat && (await fits()));
    check("on a phone the Agents page has its own row of agents to switch between", (await page.locator('[data-testid="agent-switcher"] button').count()) >= 4);
    // A banner above the thread's composer starts as one line.
    bb(["solo-factor", "ask", "Open the thread and answer the questions there.", "--todo", "--context", "A long explanation. ".repeat(40)], as(architectId));
    // An agent's question still titles its inbox tile (it has no ticket title).
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    const agentTile = page.locator('[data-testid="inbox-tile-question"]').filter({ hasText: "Open the thread and answer the questions there." }).first();
    check("an agent's inbox tile shows its question as the title", await agentTile.waitFor({ timeout: 15_000 }).then(() => true, () => false));
    await page.goto(`http://127.0.0.1:${PORT}/threads/${architectId}`);
    const banner = page.locator('[data-testid="inbox-banner"]');
    const shown = await banner.waitFor({ timeout: 30_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "phone-banner.png") });
    const height = shown ? ((await banner.boundingBox())?.height ?? 999) : 999;
    check("an inbox banner in a thread starts as one short line on a phone", shown && height < 80, `height ${height}`);
    await page.locator('[data-testid="inbox-banner-toggle"]').first().click();
    const opened = await banner.innerText();
    await page.screenshot({ path: join(work, "phone-banner-open.png") });
    check("tapping the banner shows the whole entry", opened.includes("A long explanation."));
    // The banner shows above the composer on the Agents page too.
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-agents/architect`);
    const bannerOnAgents = await page.locator('[data-testid="inbox-banner"]').first().waitFor({ timeout: 20_000 }).then(() => true, () => false);
    await page.screenshot({ path: join(work, "phone-agents-banner.png") });
    check("on a phone the Agents page shows the agent's banner above the composer", bannerOnAgents);
    // Reply on the banner puts that question's pill into the composer.
    await page.locator('[data-testid="inbox-banner-reply"]').first().click().catch(() => undefined);
    await page.waitForTimeout(1500);
    const composerText = await page.locator('[data-follow-up-composer]').first().innerText().catch(() => "");
    await page.screenshot({ path: join(work, "phone-banner-reply.png") });
    await page.locator("[data-follow-up-composer] .ProseMirror").first().click();
    await page.keyboard.type(" B");
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(work, "phone-banner-reply-typing.png") });
    const boxFits = await page.locator("[data-follow-up-composer] .ProseMirror").first().evaluate((el) => el.scrollHeight <= el.clientHeight + 2);
    check("once he types, the message box grows to show the whole Reply pill", boxFits);
    const pillClipped = await page.locator('[data-follow-up-composer] .prompt-mention-pill .truncate').first().evaluate((el) => el.scrollWidth > el.clientWidth + 1).catch(() => true);
    check("the Reply pill shows the whole question, not cut off", !pillClipped);
    check("Reply on a banner question puts its reply pill, with the whole question, in the composer", composerText.includes("Reply: Open the thread and answer the questions there."), composerText.slice(0, 200));
    // Picking an option on a banner question puts the pill and that option in the composer.
    bb(["solo-factor", "ask", "Ship the greeting as is?", "--option", "Ship it now.", "--option", "Hold it for copy review."], as(architectId));
    await page.goto(`http://127.0.0.1:${PORT}/threads/${architectId}`);
    const decision = page.locator('[data-testid="inbox-banner"] li').filter({ hasText: "Ship the greeting as is?" }).first();
    await decision.waitFor({ timeout: 20_000 }).catch(() => undefined);
    const options = decision.locator('[data-testid="inbox-banner-option"]');
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!(await options.nth(1).isVisible().catch(() => false))) await decision.locator('[data-testid="inbox-banner-toggle"]').click().catch(() => undefined);
      await options.nth(1).waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
      await options.nth(1).click().catch(() => undefined);
      const landed = await page.waitForFunction(() => document.querySelector("[data-follow-up-composer]")?.textContent?.includes("B. Hold it for copy review."), null, { timeout: 5_000 }).then(() => true, () => false);
      if (landed) break;
    }
    await page.waitForTimeout(1500);
    const optionText = await page.locator('[data-follow-up-composer]').first().innerText().catch(() => "");
    await page.screenshot({ path: join(work, "banner-option.png") });
    check("picking B on a banner question puts its pill and the option in the composer", optionText.includes("Reply: Ship the greeting as is?") && optionText.includes("B. Hold it for copy review."), optionText.slice(0, 200));
    // An FYI can be cleared from the agent's thread, not only from the inbox
    //.
    bb(["solo-factor", "fyi", "The nightly checks ran early.", "--context", "Nothing to do."], as(architectId));
    await page.goto(`http://127.0.0.1:${PORT}/threads/${architectId}`);
    const fyiRow = page.locator('[data-testid="inbox-banner"] li').filter({ hasText: "The nightly checks ran early." }).first();
    const fyiShown = await fyiRow.waitFor({ timeout: 20_000 }).then(() => true, () => false);
    const fyiHeading = await page.locator('[data-testid="inbox-banner"]').first().innerText().catch(() => "");
    await page.screenshot({ path: join(work, "phone-banner-fyi.png") });
    check("an FYI in an agent's thread shows a Got it button, and is counted as an FYI, not a question", fyiShown && (await fyiRow.locator('[data-testid="inbox-banner-got-it"]').count()) === 1 && fyiHeading.includes("1 FYI"), fyiHeading.slice(0, 120));
    // An earlier check leaves a long entry open above it, so the FYI starts
    // below the fold of the banner's own scroll, as it would for them.
    const gotItButton = fyiRow.locator('[data-testid="inbox-banner-got-it"]');
    await gotItButton.scrollIntoViewIfNeeded().catch(() => undefined);
    await sleep(500);
    const clickError = await gotItButton.click({ timeout: 10_000 }).then(() => "", (error) => String(error).slice(0, 200));
    const fyiGone = await until(() => (status().inbox.some((e) => e.question === "The nightly checks ran early.") ? null : true), 20_000);
    const fyiRowGone = await fyiRow.waitFor({ state: "detached", timeout: 10_000 }).then(() => true, () => false);
    check("Got it in the thread clears the FYI from the inbox and the thread", fyiGone === true && fyiRowGone, `${clickError} ` + JSON.stringify(status().inbox.filter((e) => e.kind === "fyi").map((e) => [e.question, e.status])));
    // A standing agent's question stays open when he writes about something
    // else in its thread; the agent closes it once it is settled.
    bb(["thread", "tell", architectId, "Something else entirely.", "--mode", "auto"]);
    await sleep(3000);
    const stillOpen = status().inbox.find((e) => e.question.startsWith("Open the thread"));
    check("his unrelated message in an agent's thread leaves its question open", Boolean(stillOpen));
    if (stillOpen) bb(["solo-factor", "close", stillOpen.id], as(architectId));
    const cleared = await until(() => (status().inbox.some((e) => e.question.startsWith("Open the thread")) ? null : true));
    check("the agent closes its own question once settled", cleared === true);
    // A mockup link in an inbox entry opens the file in bb, as it does in a
    // thread. Agents write paths with spaces (Tickets/APP-1186 - .../V2.html),
    // which ended the Markdown link, so the inbox showed raw text.
    const mockDir = join(work, "Tickets", "APP-9 - a mockup folder", "mockups");
    mkdirSync(mockDir, { recursive: true });
    const mockPath = join(mockDir, "APP-9 Mockup V2.html");
    writeFileSync(mockPath, "<!doctype html><title>mock</title><h1>factory-mockup-42</h1>");
    // A path in the text is refused; it arrives as a file link.
    bb(["solo-factor", "ask", "Does the V2 mockup match?", "--context", "V2 has the changes in.", "--file", mockPath, "--option", "Approve", "--option", "Redraw"], as(architectId));
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    const mockTile = page.locator('[data-testid="inbox-tile"]').filter({ hasText: "Does the V2 mockup match?" }).first();
    await mockTile.click({ timeout: 30_000 }).catch(() => undefined);
    const mockLink = page.locator('[data-testid="inbox-entry"] a').filter({ hasText: "APP-9 Mockup V2" }).first();
    const linked = await mockLink.waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check("a mockup path with spaces in an inbox entry shows as a link", linked);
    if (linked) await mockLink.click();
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(work, "inbox-mockup-link.png") });
    const mockOpened = await page.evaluate(() => [...document.querySelectorAll("*")].some((el) => el.childElementCount === 0 && /APP-9 Mockup V2\.html/.test(el.textContent ?? "") && !el.closest('[data-testid="inbox-entry"]')));
    check("clicking it opens the mockup in bb's file preview", mockOpened, page.url());
    const mockAsk = status().inbox.find((e) => e.question === "Does the V2 mockup match?");
    if (mockAsk) bb(["solo-factor", "close", mockAsk.id], as(architectId));
    // A queued message on an agent's thread can be sent from a phone. bb's
    // build scopes the plugin's utilities over embedded bb components, so a
    // plugin-generated opacity-0 hid the row's Send button on touch screens.
    bb(["thread", "send", architectId, "Mechanic, not panic", "--mode", "queue", "--send-at", "1h", "--json"]);
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-agents/architect`);
    const queueToggle = page.getByRole("button", { name: "Toggle queued messages" }).first();
    await queueToggle.waitFor({ timeout: 20_000 }).catch(() => undefined);
    await queueToggle.tap().catch(() => undefined);
    const rowActions = page.getByRole("button", { name: "Queued message 1 actions" }).first();
    const actionsTapped = await rowActions.tap({ timeout: 5_000 }).then(() => true, () => false);
    const sendNow = page.getByRole("button", { name: "Send queued message 1 now" }).first();
    const sendTapped = actionsTapped && (await sendNow.tap({ timeout: 5_000 }).then(() => true, () => false));
    await page.screenshot({ path: join(work, "phone-agents-queue.png") });
    const sent = sendTapped && (await until(() => (JSON.parse(bb(["thread", "queue", "list", architectId, "--json"])).length === 0 ? true : null), 15_000)) === true;
    check("on a phone the Agents page can open a queued message and send it now", sent, `actions ${actionsTapped}, send ${sendTapped}`);
    // Every class bb's thread view uses must be generated by the plugin too
    // (src/hostThreadClasses.txt), or the bug above returns in a new place.
    bb(["thread", "send", architectId, "Another one", "--mode", "queue", "--send-at", "1h", "--json"]);
    const seen = new Set();
    const harvest = async (p) => (await p.evaluate(() => [...document.querySelectorAll("[data-thread-window], [data-thread-window] *")].flatMap((el) => (el.getAttribute("class") ?? "").split(/\s+/)).filter(Boolean))).forEach((t) => seen.add(t));
    const wide = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    for (const p of [page, wide]) {
      await p.goto(`http://127.0.0.1:${PORT}/threads/${architectId}`);
      await p.getByRole("button", { name: "Toggle queued messages" }).first().waitFor({ timeout: 20_000 }).catch(() => undefined);
      await harvest(p);
      await p.getByRole("button", { name: "Toggle queued messages" }).first().click({ force: true }).catch(() => undefined);
      await p.waitForTimeout(600);
      await harvest(p);
      await p.getByRole("button", { name: "Queued message 1 actions" }).first().click({ force: true }).catch(() => undefined);
      await p.waitForTimeout(600);
      await harvest(p);
    }
    await wide.close();
    const listFile = join(root, "src", "hostThreadClasses.txt");
    const listText = readFileSync(listFile, "utf8");
    const listed = new Set(listText.split("\n").filter((line) => line && !line.startsWith("#")));
    const missing = [...seen].filter((t) => !listed.has(t)).sort();
    if (process.argv.includes("--write-thread-classes") && missing.length > 0) {
      const header = listText.split("\n").filter((line) => line.startsWith("#") || line === "").slice(0, 9);
      writeFileSync(listFile, [...header, ...[...new Set([...listed, ...seen])].sort()].join("\n") + "\n");
      console.log(`  wrote ${missing.length} new classes to src/hostThreadClasses.txt; rebuild and run again`);
    }
    check("the plugin generates every class bb's thread view uses (src/hostThreadClasses.txt)", missing.length === 0, missing.length ? `missing ${missing.length}: ${missing.slice(0, 8).join(" ")}; refresh with --write-thread-classes` : "");
    for (const queued of JSON.parse(bb(["thread", "queue", "list", architectId, "--json"]))) bb(["thread", "queue", "delete", architectId, queued.id]);
  } finally {
    await browser.close();
  }
}

/** Tickets as files in a scratch vault, filed and changed through the real CLI and committed by a stand-in publish script. */
async function ticketChecks(architectId) {
  const vaultDir = join(work, "vault");
  rmSync(vaultDir, { recursive: true, force: true });
  mkdirSync(join(vaultDir, "Tickets"), { recursive: true });
  const git = ["-c", "user.email=live@example.com", "-c", "user.name=Live"];
  sh("git", ["init", "-q", "-b", "main"], { cwd: vaultDir });
  sh("git", [...git, "commit", "-q", "--allow-empty", "-m", "start"], { cwd: vaultDir });
  const publish = join(work, "vault-sync.sh");
  writeFileSync(publish, `#!/bin/sh\nmsg="$2"; shift 3\ngit add -- "$@" && git ${git.join(" ")} commit -q -m "$msg" -- "$@"\n`, { mode: 0o755 });
  bb(["solo-factor", "tickets-config", "--path", join(vaultDir, "Tickets"), "--sync-command", publish, "--prefix", "LIVE", "--project", project]);

  const first = bb(["solo-factor", "ticket", "new", "--type", "bug", "--title", "Checkout: approves for the user", "--priority", "high", "--project-name", "Coaching intelligence", "--project", project], as(architectId));
  const second = bb(["solo-factor", "ticket", "new", "--type", "feature", "--title", "Second", "--priority", "high", "--project", project], as(architectId));
  check("the Architect files tickets and gets the next keys", first === "LIVE-1" && second === "LIVE-2", `${first} ${second}`);
  bb(["solo-factor", "ticket", "note", "LIVE-1", "Plan written.", "--project", project], as(architectId));
  bb(["solo-factor", "ticket", "rank", "LIVE-2", "--top", "--project", project]);
  const listed = JSON.parse(bb(["solo-factor", "ticket", "list", "--json", "--project", project])).tickets.map((t) => t.key);
  check("ranking a ticket to the top reorders its group", listed.join(",") === "LIVE-2,LIVE-1", listed.join(","));
  const file = readFileSync(join(vaultDir, "Tickets", "LIVE-1 - Checkout approves for the user", "ticket.md"), "utf8");
  check("the ticket file holds its fields and the Architect's signed activity", file.includes("status: filed") && /Architect: Plan written\./.test(file), file.slice(0, 600));
  // GIT_OPTIONAL_LOCKS=0: polling must not take the index lock the plugin's commit needs.
  const quietGit = { cwd: vaultDir, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
  const committed = await until(() => sh("git", ["log", "--format=%s"], quietGit).includes("Tickets:") && sh("git", ["status", "--porcelain"], quietGit).trim() === "", 20_000);
  check("ticket changes are committed to the vault by its publish command", committed === true, sh("git", ["log", "--format=%s"], { cwd: vaultDir }));

  // --- the Backlog board, the Done screen and the ticket panel, in a real browser
  bb(["solo-factor", "ticket", "new", "--type", "chore", "--title", "Third", "--priority", "high", "--project", project], as(architectId));
  seedBacklog();
  // The earlier checks' factory items share these LIVE keys; a running one would (rightly) hold its
  // ticket on the Board. The ticket checks start from an empty Board instead.
  // Cancelling a ticket re-homes its small bugs as new items, so repeat until none is left open.
  for (let pass = 0; pass < 5; pass++) {
    const open = status().items.filter((item) => !["done", "archived", "cancelled"].includes(item.status));
    if (open.length === 0) break;
    for (const item of open) bb(["solo-factor", "cancel", item.key, "--project", project]);
  }
  // Two filed tickets on the Board in a lane of their own: one the Factory starts, one waiting behind it.
  const runningKey = bb(["solo-factor", "ticket", "new", "--type", "feature", "--title", "Rest day nudges", "--priority", "high", "--project", project], as(architectId));
  const waitingKey = bb(["solo-factor", "ticket", "new", "--type", "feature", "--title", "Race week taper card", "--priority", "normal", "--blocked-by", runningKey, "--project", project], as(architectId));
  bb(["solo-factor", "enqueue", runningKey, "Rest day nudges", "--lane", "Panel", "--pipeline", "reviewed", "--project", project], as(architectId));
  bb(["solo-factor", "enqueue", waitingKey, "Race week taper card", "--lane", "Panel", "--pipeline", "reviewed", "--project", project], as(architectId));
  const executablePath = findOrInstallBrowser();
  if (executablePath === null) {
    check("the Backlog page works in a browser", false, "No Chromium found. Run: npx playwright install chromium");
    return;
  }
  const all = () => JSON.parse(bb(["solo-factor", "ticket", "list", "--all", "--json", "--project", project])).tickets;
  const field = (key) => all().find((t) => t.key === key) ?? {};
  const ticketFile = (key) => {
    const folder = readdirSync(join(vaultDir, "Tickets")).find((name) => name.startsWith(`${key} - `));
    return readFileSync(join(vaultDir, "Tickets", folder, "ticket.md"), "utf8");
  };
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
    const card = (key) => page.locator(`[data-testid="backlog-card"][data-key="${key}"]`);
    await card("LIVE-4").waitFor({ timeout: 30_000 });
    const columns = await page.locator('[data-testid^="backlog-column-"]').allInnerTexts();
    const placed = (await page.locator('[data-testid="backlog-cell-high-bugs"] [data-key="LIVE-4"]').count()) === 1
      && (await page.locator('[data-testid="backlog-cell-low-ideas"] [data-key="LIVE-8"]').count()) === 1
      && (await page.locator('[data-testid="backlog-cell-normal-product"] [data-key="LIVE-7"]').count()) === 1;
    const rowsShown = (await page.locator('[data-testid^="backlog-row-"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")).join(",")));
    const filedHidden = (await card("LIVE-1").count()) === 0 && (await card("LIVE-2").count()) === 0 && (await card("LIVE-9").count()) === 0 && (await card("LIVE-10").count()) === 0;
    const border = await card("LIVE-4").locator("button").evaluate((el) => getComputedStyle(el).borderTopWidth);
    await page.screenshot({ path: join(work, "desktop-backlog.png"), fullPage: true });
    check(
      "the Backlog's columns are the configured categories (Ideas, Product backlog, Bugs & tech debt) with a row per priority, empty ones hidden; filed and later tickets stay on the Board",
      columns.map((text) => text.replace(/\s*\d+$/, "").trim()).join("|") === "Ideas|Product backlog|Bugs & tech debt" && placed && filedHidden && rowsShown === "backlog-row-high,backlog-row-normal,backlog-row-low",
      `${columns.join("|")} placed=${placed} filedHidden=${filedHidden} rows=${rowsShown}`,
    );
    check("backlog cards have a border", border !== "0px", border);
    await card("LIVE-7").dragTo(page.locator('[data-testid="backlog-cell-normal-ideas"]'), { targetPosition: { x: 20, y: 6 } });
    const toIdeas = await until(() => (field("LIVE-7").shelf === "ideas" ? true : null), 10_000);
    const shownInIdeas = await page.locator('[data-testid="backlog-cell-normal-ideas"] [data-key="LIVE-7"]').waitFor({ timeout: 10_000 }).then(() => true, () => false);
    check("dragging a card into another column moves it to that category, and agents read it", toIdeas === true && shownInIdeas, JSON.stringify(field("LIVE-7")));
    await card("LIVE-8").dragTo(page.locator('[data-testid="backlog-cell-high-ideas"]'), { targetPosition: { x: 20, y: 6 } });
    const toHigh = await until(() => (field("LIVE-8").priority === "high" ? true : null), 10_000);
    check("dragging a card into another row sets its priority", toHigh === true, JSON.stringify(field("LIVE-8")));
    await card("LIVE-5").dragTo(card("LIVE-4"));
    const beforeIt = await until(async () => {
      const order = await page.locator('[data-testid="backlog-cell-high-bugs"] [data-testid="backlog-card"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-key")).join(","));
      return order === "LIVE-5,LIVE-4" && field("LIVE-5").priority === "high" ? true : null;
    }, 10_000);
    check("dropping a card on another puts it before that card, taking its priority", beforeIt === true, JSON.stringify(field("LIVE-5")));
    await card("LIVE-4").locator("button").click();
    const panel = page.locator('[data-testid="ticket-panel"]');
    await panel.locator('[data-testid="ticket-shelf"]').waitFor({ timeout: 10_000 });
    const shelfShown = await panel.locator('[data-testid="ticket-shelf"]').inputValue();
    check("tapping a card opens its panel, with its category", shelfShown === "bugs" && (await panel.innerText()).includes("Weekly summary counts a skipped run as done"), shelfShown);
    await panel.locator('[data-testid="ticket-status"]').selectOption("later");
    const later = await until(() => (ticketFile("LIVE-4").includes("status: later") && ticketFile("LIVE-4").includes("Founder: status backlog → later.") ? true : null), 10_000);
    check("changing a ticket's status in the panel writes its file, signed by the founder", later === true);
    const parkedGone = await until(async () => ((await card("LIVE-4").count()) === 0 ? true : null), 10_000);
    check("a ticket parked from the panel (status later) leaves the Backlog", parkedGone === true);
    await panel.locator('[data-testid="ticket-title"]').click();
    await panel.locator('[data-testid="ticket-title-input"]').fill("Weekly summary never counts a skipped run as done");
    await page.keyboard.press("Enter");
    const retitled = await until(() => (ticketFile("LIVE-4").includes("title: Weekly summary never counts a skipped run as done") ? true : null), 10_000);
    check("the title edits in place", retitled === true);
    check("the ticket panel has no order buttons", (await panel.locator('[data-testid="ticket-order"]').count()) === 0);
    // He edits the ticket text: Activity stays, his save is signed, and a comment arriving meanwhile is kept.
    await panel.locator('[data-testid="ticket-body-edit"]').click();
    await typeAtEnd(panel);
    bb(["solo-factor", "ticket", "note", "LIVE-4", "Agent note while he edits.", "--as", "Architect", "--project", project]);
    await page.keyboard.press("Enter");
    await page.keyboard.type("## Details");
    await page.keyboard.press("Enter");
    await page.keyboard.type("The founder added this.");
    await page.screenshot({ path: join(work, "desktop-ticket-edit.png") });
    await panel.locator('[data-testid="ticket-body-save"]').click();
    const saved = await until(() => {
      const text = ticketFile("LIVE-4");
      return text.includes("## Details\n\nThe founder added this.") && text.includes("Architect: Agent note while he edits.") && text.includes("Founder: body updated.") && text.includes("Founder: status backlog → later.") ? true : null;
    }, 10_000);
    check("editing the ticket text saves it, signed by the founder, and keeps activity added meanwhile", saved === true, ticketFile("LIVE-4").slice(-500));
    // An agent rewrites the text while he edits an older copy: his save is refused and nothing is lost.
    await panel.locator('[data-testid="ticket-body-edit"]').click();
    // The editor must hold the old text before the agent writes: under load the click can land after the rewrite.
    await typeAtEnd(panel);
    bb(["solo-factor", "ticket", "set", "LIVE-4", "--body", "## Product impact\n\nThe Architect rewrote this.", "--as", "Architect", "--project", project]);
    await typeAtEnd(panel);
    await page.keyboard.type(" His stale edit.");
    await panel.locator('[data-testid="ticket-body-save"]').click();
    const refused = await panel.locator('[role="alert"]').filter({ hasText: "changed since you opened it" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
    check("a text edit made on an older copy is refused, and the newer text is kept", refused && ticketFile("LIVE-4").includes("The Architect rewrote this.") && !ticketFile("LIVE-4").includes("His stale edit."));
    await panel.locator('[data-testid="ticket-body-cancel"]').click();
    await page.locator('[data-testid="ticket-panel-close"]').click();
    // The editor is rich text over markdown: opening and saving changes nothing, byte for byte.
    await card("LIVE-6").locator("button").click();
    await panel.locator('[data-testid="ticket-body-edit"]').click();
    const richEditor = panel.locator('[data-testid="ticket-body-input"] .ProseMirror');
    await richEditor.waitFor({ timeout: 10_000 });
    const before = ticketFile("LIVE-6");
    const formatted = (await richEditor.locator("h2").count()) === 2 && (await richEditor.locator("strong").count()) >= 2 && (await richEditor.locator("ul > li").count()) === 3 && (await richEditor.locator("a").count()) === 1;
    check("the ticket text opens formatted: headings, bold, lists and links", formatted, await richEditor.innerHTML().then((html) => html.slice(0, 300)));
    await panel.locator('[data-testid="ticket-body-save"]').click();
    await panel.locator('[data-testid="ticket-body-edit"]').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1500);
    check("opening the ticket text and saving it without an edit leaves the file byte-identical", ticketFile("LIVE-6") === before, ticketFile("LIVE-6").slice(-300));
    // Typing markdown converts in place; the save writes markdown and leaves the untouched text as it was.
    await panel.locator('[data-testid="ticket-body-edit"]').click();
    await typeAtEnd(panel);
    await page.keyboard.press("Enter");
    await page.keyboard.type("## Rollout");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- First to testers, then ");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type("everyone");
    await page.keyboard.press("ControlOrMeta+b");
    const converted = (await richEditor.locator("h2", { hasText: "Rollout" }).count()) === 1 && (await richEditor.locator("li strong", { hasText: "everyone" }).count()) === 1 && !(await richEditor.innerText()).includes("## Rollout");
    await page.screenshot({ path: join(work, "desktop-rich-edit.png") });
    check('typing "## " and "- " converts in place, and the bold shortcut formats', converted, await richEditor.innerText().then((text) => text.slice(-200)));
    await panel.locator('[data-testid="ticket-body-save"]').click();
    const rich = await until(() => {
      const text = ticketFile("LIVE-6");
      return text.includes("## Rollout\n\n* First to testers, then **everyone**") ? text : null;
    }, 10_000);
    const untouched = before.slice(before.indexOf("## Product impact"), before.indexOf("## Activity")).trimEnd();
    check("the save writes markdown, and the text he did not touch stays byte for byte", rich !== null && rich.includes(untouched) && rich.includes("Founder: body updated."), (rich ?? ticketFile("LIVE-6")).slice(0, 900));
    await page.locator('[data-testid="ticket-panel-close"]').click();
    await page.locator('[data-testid="backlog-search"]').fill("voice");
    const cards = page.locator('[data-testid="backlog-card"]');
    const searched = await until(async () => ((await cards.count()) === 1 && (await cards.first().getAttribute("data-key")) === "LIVE-8" ? true : null), 10_000);
    check("the backlog search finds a ticket by its title", searched === true);

    // The categories are the Factory's settings: renaming one renames the column.
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-settings`);
    const ideasLabel = page.locator('[data-testid="backlog-category"][data-id="ideas"] [data-testid="backlog-category-label"]');
    await ideasLabel.waitFor({ timeout: 20_000 });
    await ideasLabel.fill("Someday ideas");
    await ideasLabel.press("Enter");
    const renamedConfig = await until(() => (JSON.parse(bb(["solo-factor", "config", "--project", project])).backlogCategories[0]?.label === "Someday ideas" ? true : null), 10_000);
    await page.screenshot({ path: join(work, "desktop-settings-categories.png") });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
    const header = await page.locator('[data-testid="backlog-column-ideas"]').innerText({ timeout: 20_000 }).catch(() => "");
    check("renaming a backlog category in Factory settings renames the column", renamedConfig === true && header.includes("Someday ideas"), header);
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-settings`);
    await ideasLabel.fill("Ideas");
    await ideasLabel.press("Enter");
    await until(() => (JSON.parse(bb(["solo-factor", "config", "--project", project])).backlogCategories[0]?.label === "Ideas" ? true : null), 10_000);

    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    const boardTitle = await page.locator("h1").first().innerText({ timeout: 20_000 }).catch(() => "");
    const rail = await page.locator('[data-testid="sidebar-navigation-rail"] button[aria-label^="Board"]').count();
    await page.screenshot({ path: join(work, "desktop-board.png") });
    check("the swimlanes page is called Board, in its title and the rail", boardTitle === "Board" && rail > 0, `${boardTitle} rail=${rail}`);
    const fromLanes = page.locator('[data-testid="open-ticket"]:visible').filter({ hasText: runningKey }).first();
    const opened = await fromLanes.click({ timeout: 20_000 }).then(() => page.locator('[data-testid="ticket-panel"]').filter({ hasText: "Rest day nudges" }).waitFor({ timeout: 10_000 })).then(() => true, () => false);
    check("a Board card's key opens the ticket panel", opened);
    await page.locator('[data-testid="ticket-panel"] [data-testid="ticket-panel-close"]').click();
    // Tapping the card itself, not its key, opens the same panel.
    const boardCard = (key) => page.locator(`[data-testid="ticket"][data-key="${key}"]:visible`).first();
    const boardPanel = page.locator('[data-testid="ticket-panel"]');
    await boardCard(runningKey).locator("p").first().click({ timeout: 20_000 });
    const cardOpened = await boardPanel.filter({ hasText: "Rest day nudges" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
    check("tapping a Board card's body opens the ticket panel", cardOpened);
    // The Factory is running it: the panel says why in one line, and offers no move off the Board.
    const hold = await boardPanel.locator('[data-testid="ticket-hold"]').innerText({ timeout: 10_000 }).catch(() => "");
    const offBoardDisabled = await boardPanel.locator('[data-testid="ticket-status"] option[value="backlog"]').evaluate((el) => el.disabled).catch(() => false);
    await page.screenshot({ path: join(work, "desktop-board-hold.png") });
    check("a ticket the Factory is running stays on the Board: the panel says why and offers no move off it", hold.includes(`${runningKey} is in`) && hold.includes("stays on the Board") && offBoardDisabled && field(runningKey).status === "filed", hold);
    await boardPanel.locator('[data-testid="ticket-panel-close"]').click();
    // The one waiting behind it: moving it to the backlog asks for a category, prefilled from its type, and it leaves the lane.
    await boardCard(waitingKey).locator("p").first().click({ timeout: 20_000 });
    await boardPanel.filter({ hasText: "Race week taper card" }).waitFor({ timeout: 10_000 });
    await boardPanel.locator('[data-testid="ticket-status"]').selectOption("backlog");
    const prefilled = await boardPanel.locator('[data-testid="ticket-backlog-category-select"]').inputValue({ timeout: 10_000 }).catch(() => "");
    const notYet = field(waitingKey).status === "filed";
    await page.screenshot({ path: join(work, "desktop-backlog-category.png") });
    await boardPanel.locator('[data-testid="ticket-backlog-confirm"]').click();
    const moved = await until(() => (field(waitingKey).status === "backlog" && field(waitingKey).shelf === "product" ? true : null), 10_000);
    const leftLane = await until(() => (ticket(waitingKey) === undefined || ticket(waitingKey).status === "cancelled" ? true : null), 10_000);
    const goneFromBoard = await until(async () => ((await page.locator(`[data-testid="ticket"][data-key="${waitingKey}"]`).count()) === 0 ? true : null), 10_000);
    check(
      "moving a waiting Board ticket to the backlog asks for its category (prefilled from its type), files it there, and it leaves its lane at once",
      prefilled === "product" && notYet && moved === true && leftLane === true && goneFromBoard === true,
      JSON.stringify({ prefilled, notYet, field: field(waitingKey), item: ticket(waitingKey)?.status ?? null, goneFromBoard }),
    );
    await page.locator('[data-testid="ticket-panel-close"]').click().catch(() => undefined);

    // He files a ticket himself from the Backlog.
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
    await page.locator('[data-testid="new-ticket-open"]').click({ timeout: 20_000 });
    const form = page.locator('[data-testid="new-ticket"]');
    await form.locator('[data-testid="new-ticket-title"]').fill("Week tab shows last week's aim");
    await form.locator('[data-testid="new-ticket-type"]').selectOption("bug");
    const bugCategory = await form.locator('[data-testid="new-ticket-category"]').inputValue();
    await form.locator('[data-testid="new-ticket-priority"]').selectOption("urgent");
    await form.locator('[data-testid="new-ticket-project"]').fill("Weekly planning");
    await form.locator('[data-testid="new-ticket-productImpact"] .ProseMirror').click();
    await page.keyboard.type("Athletes see ");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type("last");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type(" week's aim on Monday.");
    await form.locator('[data-testid="new-ticket-definitionOfDone"] .ProseMirror').click();
    await page.keyboard.type("- This week's aim shows");
    await page.screenshot({ path: join(work, "desktop-new-ticket.png") });
    const keysBefore = new Set(all().map((t) => t.key));
    await form.locator('[data-testid="new-ticket-create"]').click();
    const created = await until(() => all().find((t) => !keysBefore.has(t.key)) ?? null, 10_000);
    const createdPanel = created === null ? false : await page.locator('[data-testid="ticket-panel"]').filter({ hasText: "Week tab shows last week's aim" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
    const createdFile = created === null ? "" : ticketFile(created.key);
    check(
      "New ticket files a ticket through the store, signed by the founder, with its category from its type, and opens its panel",
      created !== null && bugCategory === "bugs" && created.status === "backlog" && created.shelf === "bugs" && created.priority === "urgent" && created.project === "Weekly planning" && createdPanel
        && createdFile.includes("## Product impact\n\nAthletes see **last** week's aim on Monday.\n\n## Definition of done\n\n- This week's aim shows\n\n## Details") && createdFile.includes("Founder: Filed (bug, urgent)."),
      JSON.stringify({ created, bugCategory, createdPanel }) + createdFile.slice(createdFile.indexOf("---", 4), createdFile.indexOf("---", 4) + 500),
    );
    await page.locator('[data-testid="ticket-panel-close"]').click().catch(() => undefined);

    bb(["solo-factor", "ticket", "set", "LIVE-3", "--status", "done", "--project", project]);
    bb(["solo-factor", "ticket", "set", "LIVE-10", "--status", "canceled", "--project", project]);
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-done`);
    const doneRow = await page.locator('[data-testid="done-group-done"] [data-testid="backlog-row"][data-key="LIVE-3"]').waitFor({ timeout: 20_000 }).then(() => true, () => false);
    const canceledFolded = (await page.locator('[data-testid="done-heading-canceled"]').innerText()).includes("1") && (await page.locator('[data-key="LIVE-10"]').count()) === 0;
    const notOnBacklog = await (async () => {
      const check = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      await check.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
      await check.locator('[data-testid="backlog-card"]').first().waitFor({ timeout: 20_000 });
      const absent = (await check.locator('[data-key="LIVE-3"]').count()) === 0;
      await check.close();
      return absent;
    })();
    await page.screenshot({ path: join(work, "desktop-done.png") });
    check("finished tickets have their own Done screen, newest first, canceled folded, and leave the backlog", doneRow && canceledFolded && notOnBacklog, `done=${doneRow} canceledFolded=${canceledFolded} notOnBacklog=${notOnBacklog}`);
    await page.locator('[data-testid="done-search"]').fill("third");
    const doneSearch = await until(async () => ((await page.locator('[data-testid="backlog-row"]').count()) === 1 ? true : null), 10_000);
    check("the Done screen's search finds a finished ticket", doneSearch === true);
    await page.close();

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const fits = async () => phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    await phone.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
    await phone.locator('[data-testid="backlog-tab-ideas"]').waitFor({ timeout: 30_000 });
    await phone.screenshot({ path: join(work, "phone-backlog.png"), fullPage: true });
    check("the Backlog fits a phone", await fits());
    await phone.locator('[data-testid="backlog-tab-ideas"]').tap();
    const ideaVisible = await phone.locator('[data-testid="backlog-card"][data-key="LIVE-8"]').isVisible();
    const bugHidden = !(await phone.locator('[data-testid="backlog-card"][data-key="LIVE-5"]').isVisible());
    await phone.screenshot({ path: join(work, "phone-backlog-ideas.png"), fullPage: true });
    const rowCount = (await phone.locator('[data-testid="backlog-heading-high-phone-count"]').innerText()).trim();
    const ideasInRow = await phone.locator('[data-testid="backlog-cell-high-ideas"] [data-testid="backlog-card"]').count();
    check("on a phone the columns are tabs, one column at a time, and a row counts only that column", ideaVisible && bugHidden && rowCount === String(ideasInRow) && (await fits()), `idea=${ideaVisible} bugHidden=${bugHidden} row=${rowCount} cards=${ideasInRow}`);
    await phone.locator('[data-testid="backlog-tab-bugs"]').tap();
    const rowsWithoutCards = await phone.locator('[data-testid^="backlog-row-"]').evaluateAll((rows) =>
      rows.filter((row) => row.getBoundingClientRect().height > 0 && ![...row.querySelectorAll('[data-testid="backlog-card"]')].some((card) => card.getBoundingClientRect().height > 0)).length);
    const anyHidden = await phone.locator('[data-testid^="backlog-row-"]').evaluateAll((rows) => rows.some((row) => row.getBoundingClientRect().height === 0));
    check("on a phone a priority with nothing in the selected column is hidden", rowsWithoutCards === 0 && anyHidden, `rowsWithoutCards=${rowsWithoutCards} anyHidden=${anyHidden}`);
    await phone.locator('[data-testid="backlog-tab-product"]').tap();
    await phone.locator('[data-testid="backlog-card"][data-key="LIVE-11"] button').tap();
    const phonePanel = phone.locator('[data-testid="ticket-panel"]');
    await phonePanel.locator('[data-testid="ticket-status"]').waitFor({ timeout: 10_000 });
    const box = await phonePanel.boundingBox();
    await phone.screenshot({ path: join(work, "phone-ticket-panel.png") });
    check("the ticket panel fills a phone screen and fits it", box !== null && box.width >= 380 && (await fits()), JSON.stringify(box));
    check("the ticket panel has no order buttons, on a phone either", (await phonePanel.locator('[data-testid="ticket-order"]').count()) === 0);
    await phonePanel.locator('[data-testid="ticket-title"]').tap();
    await phonePanel.locator('[data-testid="ticket-title-input"]').fill("A finished goal shows every session it took, in order");
    await phonePanel.locator('[data-testid="ticket-title-input"]').press("Enter");
    const phoneTitle = await until(() => (field("LIVE-11").title === "A finished goal shows every session it took, in order" ? true : null), 10_000);
    check("on a phone the title edits in place", phoneTitle === true, field("LIVE-11").title);
    await phonePanel.locator('[data-testid="ticket-body-edit"]').tap();
    const phoneEditor = phonePanel.locator('[data-testid="ticket-body-input"]');
    await typeAtEnd(phonePanel);
    await phone.keyboard.press("Enter");
    await phone.keyboard.type("Edited on the phone.");
    const editorBox = await phoneEditor.boundingBox();
    // Scrolled to the top of the editor, Save is still on screen.
    await phoneEditor.evaluate((el) => el.scrollIntoView({ block: "start" }));
    const saveBox = await phonePanel.locator('[data-testid="ticket-body-save"]').boundingBox();
    const viewportHeight = phone.viewportSize()?.height ?? 844;
    check("on a phone Save and Cancel stay on screen while editing", saveBox !== null && saveBox.y >= 0 && saveBox.y + saveBox.height <= viewportHeight, JSON.stringify(saveBox));
    await phone.screenshot({ path: join(work, "phone-ticket-edit.png") });
    await phonePanel.locator('[data-testid="ticket-body-save"]').tap();
    const phoneSaved = await until(() => (ticketFile("LIVE-11").includes("Edited on the phone.") ? true : null), 10_000);
    check("on a phone the ticket text opens in an editor that fits, and saves", phoneSaved === true && editorBox !== null && editorBox.width <= 390 && editorBox.width >= 300 && (await fits()), JSON.stringify(editorBox));
    // On a phone: tapping a Board card opens its panel, and New ticket fits and files.
    await phone.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
    await phone.locator(`[data-testid="ticket"][data-key="${runningKey}"]:visible`).first().locator("p").first().tap({ timeout: 20_000 });
    const phoneCardOpened = await phonePanel.filter({ hasText: "Rest day nudges" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
    check("on a phone tapping a Board card opens its panel", phoneCardOpened && (await fits()));
    await phone.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
    await phone.locator('[data-testid="new-ticket-open"]').tap({ timeout: 20_000 });
    const phoneForm = phone.locator('[data-testid="new-ticket"]');
    await phoneForm.locator('[data-testid="new-ticket-title"]').fill("Taper week keeps one quality session");
    await phoneForm.locator('[data-testid="new-ticket-status"]').selectOption("filed");
    const createBox = await phoneForm.locator('[data-testid="new-ticket-create"]').boundingBox();
    await phone.screenshot({ path: join(work, "phone-new-ticket.png") });
    const phoneBefore = new Set(all().map((t) => t.key));
    await phoneForm.locator('[data-testid="new-ticket-create"]').tap();
    const phoneCreated = await until(() => all().find((t) => !phoneBefore.has(t.key)) ?? null, 10_000);
    const phoneOpened = phoneCreated !== null && (await phonePanel.filter({ hasText: "Taper week keeps one quality session" }).waitFor({ timeout: 10_000 }).then(() => true, () => false));
    check(
      "on a phone New ticket fits the screen, Create is on screen, and a filed ticket goes to the Board",
      createBox !== null && createBox.y + createBox.height <= 844 && phoneCreated?.status === "filed" && phoneCreated?.shelf === null && phoneOpened && (await fits()),
      JSON.stringify({ createBox, phoneCreated }),
    );
    await phone.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-done`);
    await phone.locator('[data-testid="done-heading-done"]').waitFor({ timeout: 20_000 });
    await phone.screenshot({ path: join(work, "phone-done.png"), fullPage: true });
    check("the Done screen fits a phone", await fits());
  } finally {
    await browser.close();
  }
}

/** Put the cursor at the end of the ticket text in the rich editor, once it has loaded. */
async function typeAtEnd(panel) {
  const editor = panel.locator('[data-testid="ticket-body-input"] .ProseMirror');
  await editor.waitFor({ timeout: 10_000 });
  await panel.locator('[data-testid="ticket-body-save"]:not([disabled])').waitFor({ timeout: 10_000 });
  await editor.evaluate((el) => {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el.lastElementChild ?? el);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

/** A backlog that looks like a real one: two rows, three columns, different priorities. */
function seedBacklog() {
  const seed = [
    ["bug", "high", "backlog", "bugs", "Weekly summary counts a skipped run as done"],
    ["improvement", "normal", "backlog", "bugs", "Plan writer retries hide the first error"],
    ["feature", "high", "backlog", "product", "Share a finished week with a training partner"],
    ["improvement", "normal", "backlog", "product", "Today shows this week's distance against a usual week"],
    ["feature", "low", "backlog", "ideas", "Voice logging during a workout"],
    ["feature", "normal", "later", "product", "Start with a plan copied from a coach"],
    ["bug", "low", "later", "bugs", "Session time limit shown on every session"],
    ["feature", "high", "backlog", "product", "A finished goal shows every session it took"],
  ];
  for (const [type, priority, status, shelf, title] of seed) {
    const body = title === RICH_TITLE ? ["--body", RICH_BODY] : [];
    bb(["solo-factor", "ticket", "new", "--type", type, "--priority", priority, "--status", status, "--category", shelf, "--shelf", shelf, "--title", title, "--project-name", "Payments", "--project", project, ...body]);
  }
}

/**
 * LIVE-6's text: written the way imported tickets are, with syntax a markdown
 * printer would rewrite (`*` bullets, `<url>` links, `---`, escapes, a hard
 * break), so the round-trip check proves the editor leaves it alone.
 */
const RICH_TITLE = "Share a finished week with a training partner";
const RICH_BODY = `## Product impact

Today an athlete who finishes a week has **no way to send it** to a training partner. After, the Week tab offers a *Share* button.

## Definition of done

* A finished week shows a **Share** button
* The card shows distance, sessions and the week's aim  
  with a hard break in this item
* Nothing leaves the app unless the athlete chooses to

---

> A one-off send, not a feed.

1. Reuse the week summary card
2. See [the sharing notes](<https://example.com/sharing>) and \`WeekSummaryCard\`

Escapes stay: \\[draft\\] and 5 \\* 3.`;

/**
 * LIVE_SHOTS_ONLY=1: seed the same tickets and lanes and photograph Board,
 * Backlog and Done on a desktop and a phone into .context/live/shots/. Runs
 * on any version of the plugin, so a change can be shown before and after.
 */
async function shots() {
  const dir = join(work, "shots");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const vaultDir = join(work, "vault");
  rmSync(vaultDir, { recursive: true, force: true });
  mkdirSync(join(vaultDir, "Tickets"), { recursive: true });
  bb(["solo-factor", "tickets-config", "--path", join(vaultDir, "Tickets"), "--prefix", "LIVE", "--project", project]);
  for (const [type, priority, title] of [["bug", "high", "Checkout approves a card for the athlete"], ["feature", "high", "Second"], ["chore", "high", "Third"]]) {
    bb(["solo-factor", "ticket", "new", "--type", type, "--priority", priority, "--title", title, "--project-name", "Payments", "--project", project]);
  }
  seedBacklog();
  bb(["solo-factor", "ticket", "set", "LIVE-3", "--status", "done", "--project", project]);
  bb(["solo-factor", "enqueue", "LIVE-1", "Checkout approves a card for the athlete", "--lane", "Checkout", "--pipeline", "reviewed", "--project", project]);
  bb(["solo-factor", "enqueue", "LIVE-2", "Second", "--lane", "Second queue", "--pipeline", "reviewed", "--project", project]);
  bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
  const executablePath = findOrInstallBrowser();
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  try {
    for (const [device, viewport] of [["desktop", { width: 1400, height: 900 }], ["phone", { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
      const page = await browser.newPage(viewport.isMobile ? { viewport: { width: viewport.width, height: viewport.height }, isMobile: true, hasTouch: true } : { viewport });
      for (const [name, path] of [["board", "factory-lanes"], ["backlog", "factory-backlog"], ["done", "factory-done"]]) {
        await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/${path}`);
        await page.waitForTimeout(4000);
        await page.screenshot({ path: join(dir, `${device}-${name}.png`), fullPage: true });
        if (name === "board") {
          const groupBy = page.getByLabel("Group by");
          const area = page.locator('[data-testid="lane"]:visible, [data-testid="lane-card"]:visible').filter({ hasText: "Payments" });
          check(`${device} Board groups two scheduling lanes in Payments`, await area.locator('[data-testid="ticket"]').count() === 2);
          await groupBy.selectOption("queue");
          const visible = page.locator('[data-testid="lane"]:visible, [data-testid="lane-card"]:visible');
          check(`${device} Board can show scheduling lanes`, await visible.filter({ hasText: "Second queue" }).count() === 1);
          await groupBy.selectOption("area");
        }
      }
      // The ticket panel, opened from the Backlog, and its text editor where there is one.
      await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
      await page.waitForTimeout(3000);
      const tab = page.locator('[data-testid="backlog-tab-product"]');
      if (await tab.isVisible().catch(() => false)) await tab.click();
      const target = page.locator('[data-key="LIVE-6"] button, [data-key="LIVE-6"]').first();
      if (await target.isVisible().catch(() => false)) {
        await target.click();
        await page.locator('[data-testid="ticket-panel"] [data-testid="ticket-status"]').waitFor({ timeout: 10_000 }).catch(() => undefined);
        await page.waitForTimeout(1500);
        await page.screenshot({ path: join(dir, `${device}-panel.png`) });
        const edit = page.locator('[data-testid="ticket-body-edit"]');
        if (await edit.isVisible().catch(() => false)) {
          await edit.click();
          await page.waitForTimeout(800);
          await page.screenshot({ path: join(dir, `${device}-panel-edit.png`) });
        }
      }
      // Tapping a Board card's body: the running ticket's panel (with why it stays), then the waiting one moved to the backlog.
      await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
      await page.waitForTimeout(3000);
      for (const [key, name] of [["LIVE-1", "board-tap-running"], ["LIVE-2", "board-tap-waiting"]]) {
        await page.locator('[data-testid="ticket-panel-close"]').click({ timeout: 1000 }).catch(() => undefined);
        await page.locator(`[data-testid="ticket"][data-key="${key}"]:visible, [data-testid="ticket"]:visible:has-text("${key}")`).first().locator("p").first().click({ timeout: 5000 }).catch(() => undefined);
        await page.waitForTimeout(1500);
        if (name === "board-tap-waiting") await page.locator('[data-testid="ticket-panel"] [data-testid="ticket-status"]').selectOption("backlog", { timeout: 2000 }).catch(() => undefined);
        await page.waitForTimeout(800);
        await page.screenshot({ path: join(dir, `${device}-${name}.png`) });
      }
      // The New ticket form, where there is one.
      await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-backlog`);
      await page.waitForTimeout(3000);
      const create = page.locator('[data-testid="new-ticket-open"]');
      if (await create.isVisible().catch(() => false)) {
        await create.click();
        await page.locator('[data-testid="new-ticket-title"]').fill("Week tab shows last week's aim");
        await page.waitForTimeout(1200);
      }
      await page.screenshot({ path: join(dir, `${device}-new-ticket.png`) });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`Screenshots in ${dir}`);
}

async function conversationChecks() {
  // Without this bb shows its own first-run screen instead of the page.
  bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: findOrInstallBrowser() });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-conversations`);
    await page.locator("style[data-solo-factor-reply-pill]").waitFor({ state: "attached" });
    const badgeLabels = ["Inbox, 15 waiting on you", "Conversations, 99 unread discussions", "Board, 100 in flight", "Inbox, 101 waiting on you"];
    const badges = await page.evaluate((labels) => labels.map((label) => {
      const button = document.createElement("button");
      button.setAttribute("aria-label", label);
      const badge = document.createElement("span");
      badge.dataset.navRailBadge = "count";
      const text = document.createElement("span");
      text.textContent = "9+";
      badge.append(text);
      button.append(badge);
      document.body.append(button);
      const rendered = getComputedStyle(text, "::after").content;
      button.remove();
      return JSON.parse(rendered);
    }), badgeLabels);
    check("Factory sidebar number pills show counts through 99 and cap at 99+",
      badges.join(",") === "15,99,99+,99+");
    await page.getByRole("button", { name: "Bugs", exact: true }).click();
    await page.getByRole("button", { name: "New discussion", exact: true }).click();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("How should the hero crop look on a phone?");
    await page.getByLabel("Architect", { exact: true }).check();
    check("the founder can address the Architect, with release and dependency roles left out of the picker",
      await page.getByLabel("Deployer", { exact: true }).count() === 0 &&
      await page.getByLabel("Integrator", { exact: true }).count() === 0);
    await page.getByRole("button", { name: "Send message", exact: true }).tap();
    await page.getByRole("heading", { name: "Untitled discussion", exact: true }).waitFor({ timeout: 20_000 });
    const actual = await page.locator("article").getByText("How should the hero crop look on a phone?", { exact: true }).waitFor({timeout: 20_000}).then(()=>true,()=>false);
    check("a conversation starts on a phone with a message and recipient before a title", actual &&
      await page.getByRole("heading", { name: "Untitled discussion" }).isVisible() &&
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    const phoneMessage = page.getByRole("textbox", { name: "Message", exact: true });
    const phoneReply = page.getByRole("button", { name: "Reply", exact: true });
    check("the phone reply composer starts collapsed",
      await phoneReply.isVisible() && !await phoneMessage.isVisible());
    await phoneReply.click();
    await phoneMessage.fill("A saved draft :wave:");
    await page.getByRole("button", { name: "Collapse composer" }).click();
    const continueDraft = page.getByRole("button", { name: "Continue draft", exact: true });
    check("collapsing the phone composer keeps the draft",
      await continueDraft.isVisible() && !await phoneMessage.isVisible());
    await continueDraft.click();
    check("the phone composer restores the draft when reopened", await phoneMessage.inputValue() === "A saved draft :wave:");
    await phoneMessage.fill("A saved draft :roc");
    await page.getByRole("option", { name: ":rocket:", exact: true }).click();
    check("an emoji suggestion uses the full catalog and replaces the partial shortcode",
      await phoneMessage.inputValue() === "A saved draft 🚀");
    const picker = page.getByRole("listbox", { name: "Emoji suggestions" });
    await phoneMessage.fill("A saved draft :");
    check("every phone emoji suggestion can be tapped without scrolling the picker",
      await picker.getByRole("option").evaluateAll(options => options.length === 6 && options.every(option => {
        const bounds = option.getBoundingClientRect();
        return option.contains(option.ownerDocument.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      })));
    for (const [name, expected] of [[":wave:", "👋"], [":fire:", "🔥"]]) {
      await phoneMessage.fill("A saved draft :");
      await picker.getByRole("option", { name, exact: true }).tap({ timeout: 5000 });
      const editor = await phoneMessage.elementHandle();
      const inserted = await page.waitForFunction(({ area, text }) =>
        area.value === text && area.ownerDocument.activeElement === area,
      { area: editor, text: `A saved draft ${expected}` }, { timeout: 1500 }).then(() => true, () => false);
      check(`a phone tap inserts the chosen ${name} suggestion with the editor focused`,
        inserted, JSON.stringify({ value: await phoneMessage.inputValue() }));
    }
    await phoneMessage.fill("A saved draft :");
    // A mobile tap must select its own option even if the browser never
    // delivers a compatibility click after the touch sequence.
    await page.evaluate(() => {
      document.querySelector('[aria-label="Emoji suggestions"]').addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
      }, { capture: true, once: true });
    });
    await picker.getByRole("option", { name: ":heart:", exact: true }).tap({ timeout: 5000 });
    check("a non-first emoji touch succeeds without a browser click",
      await phoneMessage.inputValue() === "A saved draft ❤️");
    await phoneMessage.fill("A saved draft :roc ");
    check("a space dismisses emoji suggestions", !await page.getByRole("listbox", { name: "Emoji suggestions" }).isVisible());
    await phoneMessage.fill("");
    await page.getByRole("button", { name: "Collapse composer" }).click();
    const architect = await until(() => threads().find((thread) => thread.title === "Architect"));
    const delivered = await until(() => {
      const log = bb(["thread", "log", architect.id, "--all"]);
      return log.includes("How should the hero crop look on a phone?") && log.includes("factory_reply_to_discussion");
    });
    check("the existing standing agent receives a conversation prompt", delivered === true);
    const deliveryId = /deliveryId ([a-f0-9-]{36})/.exec(bb(["thread", "log", architect.id, "--all"]))?.[1];
    const replyFile = join(work, "discussion-reply.md");
    writeFileSync(replyFile, "Keep the product and its price visible. :wave:");
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const discussionUrl = page.url();
    await desktop.goto(discussionUrl);
    const desktopMessage = desktop.getByRole("textbox", { name: "Message", exact: true });
    await desktopMessage.fill("Desktop :");
    const desktopOption = desktop.getByRole("option", { name: ":wave:", exact: true });
    const desktopHit = await desktopOption.evaluate(option => {
      const bounds = option.getBoundingClientRect();
      return option.contains(option.ownerDocument.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    });
    if (desktopHit) await desktopOption.click();
    check("a desktop click can reach and insert a non-first emoji suggestion",
      desktopHit && await desktopMessage.inputValue() === "Desktop 👋");
    await desktopMessage.fill("");
    await page.getByRole("button", { name: "Close discussion", exact: true }).click();
    await desktop.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-conversations`);
    if (deliveryId) bb(["solo-factor", "reply-to-discussion", deliveryId, "--file", replyFile, "--title", "Hero framing"], as(architect.id));
    const unread = desktop.getByRole("button", { name: "Unread 1", exact: true });
    await unread.waitFor({ timeout: 15_000 });
    const railUnread = desktop.getByRole("button", { name: /Conversations.*1 unread discussion|1 unread discussion.*Conversations/i })
      .or(desktop.locator('[aria-label="1 unread discussion"], [title="1 unread discussion"]')).first();
    check("a new reply updates the Conversations rail and unread navigation",
      await railUnread.waitFor({ timeout: 15_000 }).then(() => true, () => false));
    await page.goto(discussionUrl);
    check("the addressed thread can reply by CLI and give the discussion its first title",
      await page.getByRole("heading", { name: "Hero framing", exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false) &&
      await page.getByText("Keep the product and its price visible. 👋", { exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false));
    check("reading in one window clears the Conversations rail badge in another",
      await railUnread.waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false) &&
      await desktop.getByRole("button", { name: "Unread", exact: true }).isVisible());
    const longPressTitle = async () => {
      const title = await page.getByRole("heading", { exact: true, name: /^(Hero framing|Hero crop.*)$/ }).getByRole("button").boundingBox();
      const session = await page.context().newCDPSession(page);
      try {
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: title.x + 20, y: title.y + title.height / 2 }] });
        await page.waitForTimeout(550);
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await page.getByRole("textbox", { name: "Discussion title", exact: true }).waitFor();
      } finally { await session.detach(); }
    };
    await page.getByRole("button", { name: "Hero framing", exact: true }).tap();
    check("a quick tap on the phone title keeps the discussion open without editing",
      !await page.getByRole("textbox", { name: "Discussion title", exact: true }).isVisible());
    await longPressTitle();
    await page.screenshot({ path: join(work, "phone-title-edit.png") });
    await page.getByRole("textbox", { name: "Discussion title", exact: true }).fill("Hero crop");
    await page.getByRole("button", { name: "Save", exact: true }).tap();
    await page.getByRole("heading", { name: /^Hero crop/ }).waitFor();
    const longTitle = "Hero crop and how we should frame the whole product for a long review discussion on a phone";
    await longPressTitle();
    await page.getByRole("textbox", { name: "Discussion title", exact: true }).fill(longTitle);
    await page.getByRole("button", { name: "Save", exact: true }).tap();
    const longHeading = page.getByRole("heading", { name: longTitle, exact: true });
    await longHeading.waitFor();
    if (!await phoneMessage.isVisible()) await page.getByRole("button", { name: /^(Reply|Continue draft)$/ }).tap();
    await phoneMessage.fill("A reply while the phone keyboard is visible");
    await page.locator('input[type="file"]').setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: makePng(12,12,()=>[37,100,143]) });
    await page.getByRole("button", { name: "Open image 1", exact: true }).waitFor();
    const keyboardTop = await page.evaluate(() => {
      const viewport = window.visualViewport;
      const height = 450;
      Object.defineProperty(viewport, "height", { configurable: true, value: height });
      viewport.dispatchEvent(new Event("resize"));
      return height + viewport.offsetTop;
    });
    const sendBox = await page.getByRole("button", { name: "Send message", exact: true }).boundingBox();
    const messageBox = await page.getByLabel("Discussion messages", { exact: true }).boundingBox();
    const collapseBox = await page.getByRole("button", { name: "Collapse composer" }).boundingBox();
    const attachmentBox = await page.getByRole("button", { name: "Open image 1", exact: true }).boundingBox();
    check("the long phone title and attachment leave the thread and Send visible above the keyboard",
      await longHeading.getByRole("button").evaluate(node => node.scrollWidth > node.clientWidth && node.getBoundingClientRect().height < 30) &&
      sendBox && collapseBox && attachmentBox && messageBox && messageBox.height >= 100 &&
      sendBox.y + sendBox.height <= keyboardTop + 1 &&
      Math.abs(sendBox.y - collapseBox.y) < 2 && Math.abs(sendBox.y + sendBox.height / 2 - attachmentBox.y - attachmentBox.height / 2) < 8);
    await page.screenshot({ path: join(work, "phone-reply-compact.png") });
    await phoneMessage.focus();
    await page.getByRole("button", { name: "Remove image 1", exact: true }).tap();
    check("one touch removes an attachment while the phone composer retains focus",
      !await page.getByRole("button", { name: "Open image 1", exact: true }).isVisible() &&
      await phoneMessage.evaluate(node => node === document.activeElement));

    await page.evaluate(() => {
      Reflect.deleteProperty(window.visualViewport, "height");
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await phoneMessage.fill("");
    await page.getByRole("button", { name: "Collapse composer" }).click();
    await longPressTitle();
    await page.getByRole("textbox", { name: "Discussion title", exact: true }).fill("Hero crop");
    await page.getByRole("button", { name: "Save", exact: true }).tap();
    await page.reload();
    check("discussion text and a renamed title survive a reload", await page.getByRole("heading", { name: /^Hero crop/ }).waitFor().then(()=>true,()=>false));
    await page.locator("article").getByText("How should the hero crop look on a phone?", { exact: true }).waitFor();
    await page.screenshot({ path: join(work,"phone-conversation.png") });
    await page.getByRole("button", { name: "Reply", exact: true }).click();
    await page.screenshot({ path: join(work,"phone-composer-open.png") });
    await desktop.goto(discussionUrl);
    await desktop.getByRole("heading", { name: /^Hero crop/ }).waitFor();
    check("reading the discussion clears its unread count", await desktop.getByRole("button", { name: "Unread", exact: true }).waitFor().then(() => true, () => false));
    check("the meter shows recent aggregate CPU load",
      await desktop.getByTestId("machine-cpu").waitFor({ timeout: 22_000 }).then(() => true, () => false) &&
      /^CPU (100|[0-9]{1,2})%$/.test(await desktop.getByTestId("machine-cpu").innerText()));
    check("the discussion opens next to its title-only list",
      await desktop.getByRole("button", { name: /^Hero crop/ }).and(desktop.locator("[aria-current]")).isVisible() &&
      await desktop.getByRole("complementary", { name: "Discussion" }).isVisible());
    const listHeader = await desktop.locator("main > header").boundingBox();
    const threadHeader = await desktop.getByRole("complementary", { name: "Discussion" }).locator("header").boundingBox();
    const firstRow = await desktop.getByRole("button", { name: /^Hero crop/ }).and(desktop.locator("[aria-current]")).boundingBox();
    check("desktop pane rules align and the selected first row clears the header",
      listHeader && threadHeader && firstRow &&
      Math.abs(listHeader.y + listHeader.height - threadHeader.y - threadHeader.height) < 1 &&
      firstRow.y - listHeader.y - listHeader.height >= 6);
    check("the Architect stays selected for the next message",
      await desktop.getByLabel("Architect", { exact: true }).isChecked());
    const message = desktop.getByRole("textbox", { name: "Message", exact: true });
    await message.fill("Keep my draft between pages.");
    await desktop.locator('input[type="file"]').setInputFiles({ name:"proof.png", mimeType:"image/png", buffer:makePng(12,12,()=>[37,100,143]) });
    await desktop.getByRole("button", { name: "Open image 1", exact: true }).locator("img").waitFor();
    await desktop.getByRole("button", { name: "Close discussion", exact: true }).click();
    await desktop.getByRole("button", { name: /^Hero crop/ }).and(desktop.locator("[aria-current]")).click();
    check("the discussion draft and numbered media survive closing and reopening",
      await message.inputValue() === "Keep my draft between pages." &&
      await desktop.getByRole("button", { name: "Open image 1", exact: true }).isVisible());
    await message.press("Enter");
    check("desktop Enter sends the draft and keeps the remembered recipient",
      await desktop.locator("article").getByText("Keep my draft between pages.", { exact: true }).waitFor().then(()=>true,()=>false) &&
      await desktop.getByLabel("Architect", { exact: true }).isChecked());
    await desktop.screenshot({ path: join(work,"desktop-conversation.png") });
    const longMessage = Array.from({ length: 35 }, (_, i) => `Independent scroll example ${i + 1}.`).join("\n\n");
    await message.fill(longMessage);
    await message.press("Enter");
    await desktop.getByText("Independent scroll example 35.", { exact: true }).waitFor();
    check("pending deliveries show one Waiting line per agent",
      await desktop.getByText("Waiting for Architect", { exact: true }).count() === 1);
    const messagePane = desktop.locator('[aria-label="Discussion messages"]');
    check("a long discussion keeps its list and composer visible while messages scroll",
      await messagePane.evaluate((pane) => pane.scrollHeight > pane.clientHeight && pane.scrollTop > 0) &&
      await message.isVisible() && await desktop.getByRole("button", { name: /^Hero crop/ }).and(desktop.locator("[aria-current]")).isVisible());
    await until(() => threads().find((thread) => thread.id === architect.id && thread.status === "idle"));
    bb(["thread", "tell", architect.id, "factory-test-hold-running-turn"]);
    await until(() => threads().find((thread) => thread.id === architect.id && thread.status === "active"));
    await message.fill("Leave this for after the running turn.");
    await desktop.getByRole("button", { name: "Queue", exact: true }).click();
    const queued = await until(() => JSON.parse(bb(["thread", "queue", "list", architect.id, "--json"])).find((item) => JSON.stringify(item).includes("Leave this for after the running turn.")));
    check("Queue defers a discussion message while the Architect is working", Boolean(queued));
    for (const item of JSON.parse(bb(["thread", "queue", "list", architect.id, "--json"]))) bb(["thread", "queue", "delete", architect.id, item.id]);
    bb(["thread", "stop", architect.id]);
    bb(["solo-factor","ask","Try the framing check.","--todo"],as(architect.id));
    await desktop.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    await desktop.getByTestId("inbox-tile-question").filter({hasText:"Try the framing check."}).first().click();
    await desktop.getByRole("button",{name:/Ask a follow-up/}).click();
    await desktop.getByRole("heading",{name:"Try the framing check.",exact:true}).waitFor();
    check("an Inbox action opens a discussion in Inbox Follow-ups",
      await desktop.getByRole("heading",{name:"Inbox Follow-ups",exact:true}).isVisible());

    await desktop.getByRole("button", { name: "Close discussion", exact: true }).click();
    const previousRow = desktop.getByRole("button", { name: /^Try the framing check/ });
    check("the closed channel list shows the latest message time",
      await previousRow.locator("time[datetime]").waitFor({ timeout: 15_000 }).then(() => true, () => false));
    await desktop.getByRole("button", { name: "New discussion", exact: true }).click();
    await desktop.getByRole("textbox", { name: "Discussion title" }).fill("Named from the start");
    await message.fill("Keep the title I wrote.");
    await desktop.getByRole("button", { name: "Send message", exact: true }).click();
    check("the founder can set the title of a new discussion",
      await desktop.getByRole("heading", { name: "Named from the start" }).waitFor({ timeout: 15_000 }).then(() => true, () => false));

    bb(["solo-factor", "ask", "Check the small screen.", "--todo"], as(architect.id));
    const entry = status().inbox.find(({ question }) => question === "Check the small screen.");
    await page.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
    await page.getByTestId("inbox-tile-question").filter({ hasText: entry.question }).first().click();
    const card = page.getByTestId("inbox-entry").filter({ hasText: entry.question });
    await card.getByTestId("inbox-reply").fill("It fits. Can we try landscape too?");
    await card.getByRole("button", { name: "Send", exact: true }).tap();
    const routed = await until(() => {
      const log = bb(["thread", "log", architect.id, "--all"]);
      return log.includes(`deliveryId ${entry.id}`) && log.includes("It fits. Can we try landscape too?");
    });
    check("one phone tap sends the Inbox answer with its discussion delivery ID", routed === true);
    const conversationsUrl = `http://127.0.0.1:${PORT}/plugins/solo-factor/factory-conversations`;
    await desktop.goto(conversationsUrl);
    writeFileSync(replyFile, "Yes, I’ll test landscape.");
    bb(["solo-factor", "reply-to-discussion", entry.id, "--file", replyFile], as(architect.id));
    check("the reply to an ordinary Inbox answer shows an unread badge",
      await desktop.getByRole("button", { name: "Unread 1", exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false));
    await desktop.getByRole("button", { name: /^Inbox Follow-ups/ }).click();
    await desktop.getByRole("button", { name: new RegExp("^" + entry.question) }).click();
    check("Inbox Follow-ups contains the founder’s words and the agent’s reply",
      await desktop.getByText("It fits. Can we try landscape too?", { exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false) &&
      await desktop.getByText("Yes, I’ll test landscape.", { exact: true }).isVisible());
    await message.fill("Also check an older phone.");
    await message.press("Enter");
    check("the conversation follow-up reaches the Architect",
      await until(() => bb(["thread", "log", architect.id, "--all"]).includes("Also check an older phone.")) === true);

    const side = JSON.parse(bb(["thread", "spawn", "--project", project, "--new-environment", "worktree",
      "--provider", "echo-agent", "--model", "echo-1", "--prompt", "Host the gift card discussion.", "--json"]));
    const hostId = side.threadId ?? side.id;
    writeFileSync(replyFile, "Let’s talk about gift cards.");
    const imageFile = join(work, "gift-card-test.png");
    writeFileSync(imageFile, makePng(12, 12, () => [40, 90, 110]));
    const create = ["solo-factor", "start-discussion", "--channel", "Gift cards", "--new-channel",
      "--title", "Gift cards: talk it through", "--file", replyFile, "--thread", hostId, "--image", imageFile];
    const created = bb(create, as(architect.id));
    const repeated = bb(create, as(architect.id));
    check("starting the same hosted discussion again says nothing was posted and returns the same topic",
      repeated.includes("Nothing was posted") && repeated.match(/Topic ID ([a-f0-9-]+)/)?.[1] === created.match(/Topic ID ([a-f0-9-]+)/)?.[1]);
    await desktop.getByRole("button", { name: /^Gift cards/ }).click();
    await desktop.getByRole("button", { name: /^Gift cards: talk it through/ }).click();
    check("an agent can open a discussion with its mockup attached",
      await desktop.getByText("Let’s talk about gift cards.", { exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false) &&
      await desktop.getByRole("button", { name: "Open image 1", exact: true }).isVisible());
    await message.fill("Can we start with email?");
    await message.press("Enter");
    const sideDelivery = await until(() => /deliveryId ([a-f0-9-]{36})/.exec(bb(["thread", "log", hostId, "--all"]))?.[1]);
    writeFileSync(replyFile, "Yes, we can start with email.");
    bb(["solo-factor", "reply-to-discussion", sideDelivery, "--file", replyFile], as(hostId));
    check("the designated side thread replies in its own discussion",
      await desktop.getByText("Yes, we can start with email.", { exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false));


    writeFileSync(replyFile, "The latest customer notes are here.");
    const hosted = bb(["solo-factor", "start-discussion", "--channel", "Gift cards",
      "--title", "Customer notes", "--file", replyFile], as(architect.id));
    const topicId = hosted.match(/Topic ID ([a-f0-9-]+)/)?.[1];
    await desktop.getByRole("button", { name: /^Customer notes/ }).click();
    await desktop.getByText("The latest customer notes are here.", { exact: true }).waitFor();
    await desktop.getByRole("button", { name: "Close discussion" }).click();
    await desktop.getByRole("button", { name: /^Unread(?: |$)/ }).click();
    writeFileSync(replyFile, "The customer’s order is ready to review.");
    if (topicId) bb(["solo-factor", "reply-to-discussion", "--topic", topicId, "--file", replyFile], as(architect.id));
    const notesRow = desktop.getByRole("button", { name: /^Customer notes/ });
    check("a hosted topic update is unread after the discussion was read",
      await notesRow.waitFor({ timeout: 15_000 }).then(() => true, () => false));
    await notesRow.click();
    check("the hosted topic update appears in the existing discussion",
      await desktop.getByText("The customer’s order is ready to review.", { exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false));


    const channelRows = page => page.getByRole("navigation", { name: "Conversations" }).locator("[data-channel-id]");
    const gripName = "Reorder Improving the Factory";
    const grip = desktop.getByRole("button", { name: gripName, exact: true });
    const from = await grip.boundingBox();
    const first = await channelRows(desktop).first().boundingBox();
    await desktop.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await desktop.mouse.down();
    await desktop.mouse.move(first.x + first.width / 2, first.y + first.height / 4, { steps: 8 });
    await desktop.mouse.up();
    await channelRows(desktop).first().getByRole("button", { name: gripName, exact: true }).waitFor();
    check("mouse dragging reorders channels without closing the discussion",
      await desktop.getByText("The customer’s order is ready to review.", { exact: true }).isVisible());
    await desktop.reload();
    check("the dragged channel stays first after reloading",
      await channelRows(desktop).first().getByRole("button", { name: gripName, exact: true })
        .waitFor({ timeout: 15_000 }).then(() => true, () => false));

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(conversationsUrl);
    const phoneGrip = channelRows(phone).first().getByRole("button", { name: gripName, exact: true });
    await phoneGrip.waitFor();
    const touchFrom = await phoneGrip.boundingBox();
    const second = await channelRows(phone).nth(1).boundingBox();
    const cdp = await phone.context().newCDPSession(phone);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [
      { x: touchFrom.x + touchFrom.width / 2, y: touchFrom.y + touchFrom.height / 2 },
    ] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [
      { x: second.x + second.width / 2, y: second.y + second.height * 0.85 },
    ] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    check("touch dragging updates the order in the other window",
      await channelRows(desktop).nth(1).getByRole("button", { name: gripName, exact: true })
        .waitFor({ timeout: 15_000 }).then(() => true, () => false));

    await grip.press("ArrowUp");
    check("keyboard users can also move a channel with its grip",
      await channelRows(desktop).first().getByRole("button", { name: gripName, exact: true })
        .waitFor({ timeout: 15_000 }).then(() => true, () => false));

  } finally {
    await browser.close();
  }
}

/** The Performance page, from invented logs, tickets and fixes. */
async function performanceChecks() {
  const executablePath = findOrInstallBrowser();
  if (executablePath === null) {
    check("the Performance page works in a browser", false, "No Chromium found. Run: npx playwright install chromium");
    return;
  }
  const ticketsDir = join(work, "performance-tickets");
  sh(process.execPath, [join(root, "tests", "fixtures", "performance.mjs"), env.SOLO_FACTOR_USAGE_HOME, ticketsDir, basename(repoDir)]);
  bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
  bb(["solo-factor", "tickets-config", "--path", ticketsDir, "--prefix", "PERF", "--project", project]);
  bb(["solo-factor", "config", "--project", project, "--fixes-command", `node '${join(root, "tests", "fixtures", "performance.mjs")}' --fixes`]);
  bb(["solo-factor", "config", "--project", project, "--qa-spend-command", `node '${join(root, "tests", "fixtures", "performance.mjs")}' --qa`]);
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  const url = `http://127.0.0.1:${PORT}/plugins/solo-factor/factory-performance`;
  const totals = (page, id) => page.locator(`[data-testid="performance-${id}-column"]`).evaluateAll((all) => all.map((one) => Number(one.getAttribute("data-total"))));
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, colorScheme: "light" });
    await page.goto(url);
    await page.locator('[data-testid="performance-merged"]').waitFor({ timeout: 30_000 }).catch(() => undefined);
    await page.screenshot({ path: join(work, "desktop-performance.png"), fullPage: true });
    const merged = await totals(page, "merged");
    check("the Performance page counts merged tickets by week, and leaves out one closed without a pull request", merged.length === 12 && sum(merged) === 24, merged.join(","));
    const spent = await totals(page, "tokens");
    check("tokens are the project's sessions only", sum(spent) === 24 * 2_000_000 + 5_000_000, spent.join(","));
    check("dev QA spend has its own chart, in dollars", sum(await totals(page, "qa")) === 41 * 1.25 + 21 * 3 + 20 * 2, (await totals(page, "qa")).join(","));
    for (const chart of ["qa", "tokens"]) {
      await page.locator(`[data-testid="performance-${chart}-column"]`).last().click();
      const detail = page.getByTestId("performance-spend-details");
      const ticket = detail.locator('tr[data-owner="PERF-1"]');
      const visible = await ticket.waitFor({ timeout: 5_000 }).then(() => true, () => false);
      check(`the ${chart} chart opens the shared spend drill-down`, visible && (await ticket.textContent())?.includes("Ticket 1") === true, (await detail.innerText()).slice(0, 260));
      if (chart === "qa") await page.screenshot({ path: join(work, "desktop-performance-detail.png") });
      await detail.getByRole("button", { name: "Tokens spent" }).click();
      await page.keyboard.press("Escape");
    }
    check("fixes to users' data have their own chart", sum(await totals(page, "fixes")) === 3);
    await page.locator('[data-testid="performance-size"] button', { hasText: "Size" }).click();
    check("the merged chart can be sized by tokens", sum(await totals(page, "merged")) === 24 * 2_000_000);
    await page.locator('[data-testid="performance-merged-column"]').last().hover();
    const tip = await page.locator('[data-testid="performance-merged-tooltip"]').innerText().catch(() => "");
    check("a column says what it holds, and that this week is unfinished", /Week of/.test(tip) && /so far/.test(tip) && /merged/.test(tip), tip);
    await page.screenshot({ path: join(work, "desktop-performance-size.png"), fullPage: true });
    for (const [label, count] of [["Day", 21], ["Month", 12]]) {
      await page.locator('[data-testid="performance-period"] button', { hasText: label }).click();
      check(`${label.toLowerCase()} columns: ${count}`, (await totals(page, "tokens")).length === count);
      await page.screenshot({ path: join(work, `desktop-performance-${label.toLowerCase()}.png`), fullPage: true });
    }
    const dark = await browser.newPage({ viewport: { width: 1400, height: 1000 }, colorScheme: "dark" });
    await dark.goto(url);
    await dark.locator('[data-testid="performance-merged"]').waitFor({ timeout: 30_000 }).catch(() => undefined);
    await dark.screenshot({ path: join(work, "desktop-performance-dark.png"), fullPage: true });
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(url);
    await phone.locator('[data-testid="performance-merged"]').waitFor({ timeout: 30_000 }).catch(() => undefined);
    await phone.screenshot({ path: join(work, "phone-performance.png"), fullPage: true });
    check("the Performance page fits a phone", (await phone.locator('[data-testid="performance-merged"]').count()) === 1 && (await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)));
    await phone.locator('[data-testid="performance-qa-column"]').last().click();
    const phoneDetail = phone.getByTestId("performance-spend-details");
    const phoneTicket = phoneDetail.locator('tr[data-owner="PERF-1"]');
    const phoneVisible = await phoneTicket.waitFor({ timeout: 5_000 }).then(() => true, () => false);
    const phoneFits = await phoneDetail.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
    check("the spend drill-down fits a phone", phoneVisible && phoneFits, await phoneDetail.innerText());
    await phone.screenshot({ path: join(work, "phone-performance-detail.png") });
  } finally {
    await browser.close();
  }
}

async function main() {
  mkdirSync(work, { recursive: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  sh("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# factory live check\n");
  // The Run command the inbox Run button starts. The shell does the sum, so
  // the marker only appears in the output if the command really ran.
  mkdirSync(join(repoDir, ".conductor"), { recursive: true });
  // pre_run: main's step, run before the workspace's command (APP-1057, 28 Nov 2026).
  writeFileSync(join(repoDir, ".conductor", "settings.toml"), '[scripts]\npre_run = "./pre-run.sh"\n\n[scripts.run.run]\ncommand = "mkdir -p .context && echo \'factory-dev://expo-development-client/?url=42\' > .context/run-link; echo factory-run-$((40+2)) done=$RUN_PRE_RUN_DONE; sleep 600"\ndefault = true\n');
  writeFileSync(join(repoDir, "pre-run.sh"), '#!/bin/sh\necho "factory-prerun-$((6*7)) for $(basename "$1")"\n', { mode: 0o755 });
  sh("git", ["add", "."], { cwd: repoDir });
  sh("git", ["-c", "user.email=live@example.com", "-c", "user.name=Live", "commit", "-qm", "init"], { cwd: repoDir });

  console.log(`Preparing echo provider for bb ${bbVersion}…`);
  prepareEchoProvider();
  installEchoFixtures();
  sh(bbBin, ["plugin", "build"], { cwd: root, env });

  // A server left over from an earlier `--keep` run would answer on the same
  // port with stale data, and the checks would pass against the wrong thing.
  const inUse = await fetch(`http://127.0.0.1:${PORT}/`).then(() => true, () => false);
  if (inUse) {
    throw new Error(`Port ${PORT} is already in use. Stop the earlier live-check server first (lsof -ti tcp:${PORT} | xargs ps -o pgid= | xargs -I{} kill -- -{}).`);
  }
  console.log("Starting a throwaway bb server…");
  const server = spawn(
    bbAppBin,
    ["--data-dir", dataDir, "--server-port", String(PORT), "--host-daemon-port", String(DAEMON_PORT), "--no-in-app-updates", "--bundled"],
    { env, stdio: "ignore", detached: true },
  );
  const stop = () => {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {}
  };
  try {
    const up = await until(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${PORT}/`)).ok;
      } catch {
        return false;
      }
    }, 60_000);
    if (!up) throw new Error("bb server did not start");
    await until(() => {
      try {
        bb(["project", "list"]);
        return true;
      } catch {
        return false;
      }
    });

    bb(["plugin", "install", root, "--yes"]);
    bb(["plugin", "install", echoDir, "--yes"]);
    // Match the production setup: the Factory owns retries for its roles here.
    bb(["plugin", "disable", "provider-retry"]);
    const loaded = bb(["plugin", "list"]);
    check("plugin loads on a real bb server", /solo-factor@\S+\s+running/.test(loaded), loaded.slice(0, 400));

    project = JSON.parse(bb(["project", "create", "--name", "Live check", "--root", repoDir, "--json"])).id;
    const availableSkills = new Set(JSON.parse(bb(["skill", "list", "--project", project, "--json"])).skills.map((skill) => skill.name));
    check("BB loads the Mechanic and Compute Wizard charters", ["factory-mechanic", "factory-cleaner"].every((name) => availableSkills.has(name)));
    for (const role of ["architect", "plan-review", "build", "code-review", "ship", "mechanic"]) {
      bb(["solo-factor", "role", role, "--provider", "echo-agent", "--model", "echo-1", "--reasoning", "low", "--project", project]);
    }

    if (process.env.LIVE_SHOTS_ONLY === "1") {
      await shots();
      return;
    }

    if (process.env.LIVE_CONVERSATIONS_ONLY === "1") {
      await conversationChecks();
      return;
    }
    await performanceChecks();
    if (process.env.LIVE_PERFORMANCE_ONLY === "1") return;

    // --- standing agent
    bb(["solo-factor", "agent", "start", "architect", "--project", project]);
    const architect = await until(() => threads().find((t) => t.title === "Architect"));

    bb(["solo-factor", "role", "cleaner", "--provider", "echo-agent", "--model", "echo-1", "--when-exhausted", "wait", "--project", project]);
    const cleaner = JSON.parse(bb(["solo-factor", "agent", "start", "cleaner", "--project", project, "--json"])).threadId;
    await until(() => threads().find((thread) => thread.id === cleaner && thread.status === "idle"));
    bb(["thread", "tell", cleaner, "factory-test-subscription-limit"]);
    const recordedWait = await until(() => JSON.parse(bb(["solo-factor", "quota", "status", "--project", project, "--json"]))
      .find((wait) => wait.threadId === cleaner && wait.queuedMessageId !== null));
    const queuedQuotaRetry = JSON.parse(bb(["thread", "queue", "list", cleaner, "--json"]))
      .find((entry) => entry.id === recordedWait?.queuedMessageId);
    check("a subscription cap queues the failed turn at its reported reset", Boolean(queuedQuotaRetry) &&
      queuedQuotaRetry.sendAt === recordedWait.resetsAt + 30_000, JSON.stringify({ recordedWait, queuedQuotaRetry }));
    check("architect starts unpinned: standing agents live on the Agents page", Boolean(architect) && architect.pinnedAt == null);
    const mainEnv = await until(() => threads().find((t) => t.title === "Architect")?.environmentId);
    const environments = bb(["environment", "list", "--project", project]);
    check(
      "architect runs in the main checkout, not a worktree",
      new RegExp(`${mainEnv}\\s+\\S+\\s+project-checkout`).test(environments),
      environments,
    );

    if (process.env.LIVE_ARCHITECT_MCP === "1") {
      const integration = join(root, "integrations", "architect-mcp");
      try {
        await new Promise((done, reject) => {
          const test = spawn(process.execPath, ["--test", "connector.test.mjs"], {
            cwd: integration,
            env: { ...env, ARCHITECT_MCP_SCRATCH: JSON.stringify({ bb: bbBin, cwd: repoDir, project }) },
            stdio: "inherit",
          });
          test.on("error", reject);
          test.on("exit", (code) => code === 0 ? done() : reject(new Error(`Connector test exited ${code}`)));
        });
        const received = await until(() => lastMessage(architect.id).includes("synthetic MCP delivery") ? true : null);
        check("the authenticated MCP connector reaches the existing Architect", received === true);
      } catch (error) {
        check("the authenticated MCP connector reaches the existing Architect", false, String(error));
      }
      if (process.env.LIVE_ARCHITECT_MCP_ONLY === "1") return;
    }

    // --- lanes
    // Lanes no longer make a second ticket wait; room for one agent does.
    bb(["solo-factor", "config", "--project", project, "--max-running-stages", "1"]);
    bb(["solo-factor", "enqueue", "LIVE-1", "First in lane", "--lane", "Checkout", "--pipeline", "reviewed", "--project", project], as(architect.id));
    // The echo agent ends its turn at once and a stalled stage frees its slot, so
    // whether LIVE-2 could start depended on timing (failed twice).
    // Holding new starts on memory until LIVE-1 reaches the founder's check makes it certain.
    bb(["solo-factor", "config", "--project", project, "--min-free-memory", "90"]);
    bb(["solo-factor", "enqueue", "LIVE-2", "Second in lane", "--lane", "Checkout", "--pipeline", "reviewed", "--project", project]);
    // A small bug is outside the limit, so it starts even with memory held.
    bb(["solo-factor", "enqueue", "LIVE-3", "Other lane", "--lane", "Plan", "--pipeline", "small-bug", "--project", project]);
    check("first ticket in a lane starts", ticket("LIVE-1").status === "running" || ticket("LIVE-1").status === "stalled");
    check("with no memory to spare, a second ticket waits", ticket("LIVE-2").status === "queued");
    check("a ticket in another lane starts in parallel", ticket("LIVE-3").status !== "queued");

    const build = ticket("LIVE-1").threads.build;
    const buildThread = await until(() => threads().find((t) => t.id === build && t.environmentId));
    check("the ticket runs on the configured model", buildThread?.providerId === "echo-agent");
    check(
      "the ticket gets its own worktree",
      new RegExp(`${buildThread?.environmentId}\\s+\\S+\\s+git-worktree`).test(bb(["environment", "list", "--project", project])),
    );

    const named = await until(() => (JSON.parse(bb(["environment", "list", "--json"])).find((e) => e.id === buildThread?.environmentId)?.name === "LIVE-1" ? true : null), 15_000);
    check("the thread is titled with its role and the workspace with its ticket", buildThread?.title === "Execution" && named === true, `${buildThread?.title}`);

    // --- stall detection (the echo model never reports)
    const stalled = await until(() => (ticket("LIVE-1").status === "stalled" ? true : null), 30_000);
    check("a thread that stops without reporting is nudged, then escalated", stalled === true);
    check("the stall is in the founder inbox", status().inbox.some((e) => e.kind === "stalled" && e.from.includes("LIVE-1")));
    check("the nudge was delivered to the thread", lastMessage(build).includes("You stopped without reporting"));

    // --- handoff to an independent review in the same worktree
    bb(["solo-factor", "done", "--outcome", "complete", "--summary", "Built on its branch; tests pass."], as(build));
    const review = await until(() => ticket("LIVE-1").threads["code-review"]);
    const reviewThread = await until(() => threads().find((t) => t.id === review && t.environmentId));
    check("review starts in a new thread", review && review !== build);
    check("review shares the builder's worktree", reviewThread?.environmentId === buildThread?.environmentId);
    check("review receives the builder's handoff", lastMessage(review).includes("Built on its branch; tests pass."));
    check("reporting a stage clears its stall from the inbox", !status().inbox.some((e) => e.threadId === build));

    // --- a stage's question goes to the ticket's issue owner, who takes it to the founder
    bb(
      ["solo-factor", "ask", "Should rest days count as missed?", "--context", "Today they count as rest.", "--option", "Count as rest", "--option", "Count as missed", "--recommend", "Count as missed."],
      as(review),
    );
    const owner = await until(() => threads().find((t) => t.title === "Issue owner"));
    check("a stage's question starts the ticket's issue owner and goes there first", Boolean(owner) && status().inbox.every((e) => e.kind !== "question"));
    check("the owner works in the ticket's own workspace", (await until(() => threads().find((t) => t.id === owner.id)?.environmentId)) === buildThread?.environmentId);
    check("the ticket shows as with its issue owner", ticket("LIVE-1").status === "with-owner");
    {
      // Its card says why it is not moving on a line of its own (it was cut off as "With i…", 28 Nov 2026).
      const executablePath = findOrInstallBrowser();
      const { chromium } = await import("playwright-core");
      const browser = executablePath === null ? null : await chromium.launch({ executablePath });
      try {
        bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
        const page = await browser?.newPage({ viewport: { width: 1400, height: 900 } });
        await page?.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
        await page?.locator('[data-testid="lane"]').first().waitFor({ timeout: 30_000 }).catch(() => undefined);
        await page?.screenshot({ path: join(work, "card-with-owner.png") });
        const reason = page?.locator('[data-testid="ticket"]:visible', { hasText: "LIVE-1" }).locator('[data-testid="status-reason"]').first();
        const text = await reason?.innerText({ timeout: 30_000 }).catch(() => "");
        check("a ticket with its issue owner says why on its card", /Paused while its issue owner sorts something out/.test(text ?? ""), `${text} / status now ${ticket("LIVE-1").status}`);
      } finally {
        await browser?.close();
      }
    }
    const toOwner = await until(() => (lastMessage(owner.id).includes("Should rest days count as missed?") ? true : null));
    check("the owner receives the stage's question", toOwner === true);
    bb(
      ["solo-factor", "ask", "Should a rest day count as missed?", "--context", "Today it counts as rest.", "--option", "Count as rest", "--option", "Count as missed", "--recommend", "Count as missed."],
      as(owner.id),
    );
    const question = status().inbox.find((e) => e.kind === "question");
    check("the owner's question lands in the inbox, in the owner's thread", question?.from === "Issue owner · LIVE-1" && question.threadId === owner.id && question.options.length === 2);
    check("the ticket shows as waiting on the founder", ticket("LIVE-1").status === "needs-founder");
    // The founder answers by typing in the owner's thread, not in the inbox.
    bb(["thread", "tell", owner.id, "Count as missed.", "--mode", "auto"]);
    const cleared1 = await until(() => (status().inbox.some((e) => e.kind === "question") ? null : true));
    check("typing the answer in the thread clears the inbox entry", cleared1 === true);
    check("the ticket then waits on its owner to pass the answer on", ticket("LIVE-1").status === "with-owner");
    bb(["solo-factor", "note", "Founder: a rest day counts as missed."], as(owner.id));
    bb(["solo-factor", "message", "LIVE-1:code-review", "Count as missed."], as(owner.id));
    const answered = await until(() => (lastMessage(review).includes("Count as missed.") ? true : null));
    const after = ticket("LIVE-1").status;
    // The echo model answers at once and never reports, so by now it may have been reminded and flagged.
    check("the owner's reply reaches the stage that asked, and the ticket is back with that stage", answered === true && (after === "running" || after === "stalled"), `answered=${answered} status=${after}`);

    // --- a small bug gets no workspace: it rides with the next planned ticket in its lane
    bb(["solo-factor", "enqueue", "LIVE-4", "Typo on the greeting", "--lane", "Checkout", "--pipeline", "small-bug", "--project", project]);
    // Assert on the tickets, not the global thread count: any other thread starting meanwhile broke that under load.
    const carrier = status().items.find((item) => (item.riders ?? []).some((rider) => rider.key === "LIVE-4"));
    const ownThreads = threads().filter((t) => t.title === "LIVE-4" || t.title?.includes("LIVE-4")).length;
    check(
      "a small bug rides with the next ticket in its lane, with no item or thread of its own",
      carrier?.key === "LIVE-2" && carrier.lane === "Checkout" && !ticket("LIVE-4") && ownThreads === 0,
      JSON.stringify({ carrier: carrier && { key: carrier.key, lane: carrier.lane, status: carrier.status }, live4: ticket("LIVE-4")?.status ?? null, live2: ticket("LIVE-2")?.status, ownThreads }),
    );

    // --- review returns changes; author fixes; ticket moves past the review
    // The last review must say what changed; without it nothing is recorded.
    let refused = "";
    try {
      bb(["solo-factor", "done", "--outcome", "changes_requested", "--summary", "Rename the helper."], as(review));
    } catch (error) {
      refused = String(error.stderr ?? error.message);
    }
    check("the last review is refused without a change note", refused.includes("change_note") && !lastMessage(build).includes("Rename the helper."));
    bb(["solo-factor", "done", "--outcome", "changes_requested", "--summary", "Rename the helper.", "--before", "The greeting said Hello.", "--after", "It says Welcome back.", "--why", "The founder asked for a warmer greeting."], as(review));
    check("the change note is kept on the ticket", ticket("LIVE-1").changeNote?.after === "It says Welcome back.");
    const findings = await until(() => (lastMessage(build).includes("Rename the helper.") ? true : null));
    check("review findings go to the builder's existing thread", findings === true);
    // A before/after render, as the reviewer's preview harness writes one: left half grey, right half green.
    const shot = join(work, "before-after.png");
    writeFileSync(shot, makePng(320, 160, (x) => (x < 160 ? [200, 200, 200] : [40, 160, 90])));
    // LIVE-2 may start once LIVE-1 waits on his check.
    bb(["solo-factor", "config", "--project", project, "--min-free-memory", "0"]);
    bb(["solo-factor", "done", "--outcome", "complete", "--summary", "Helper renamed.", "--founder-check", "Open the greeting screen as demo@example.com and see the new name.", "--screenshot", shot], as(build));
    const gate = await until(() => status().inbox.find((e) => e.kind === "check"));
    check("a visible change waits for the founder to try it before ship", Boolean(gate) && !ticket("LIVE-1").threads.ship);
    check("his check lives in the owner's thread", gate.threadId === owner.id);
    {
      // The lane moved on past their check, so its In Progress column holds both tickets.
      // Started (the echo agent never reports, so it may already show as stalled).
      const moving = await until(() => (ticket("LIVE-2") && ticket("LIVE-2").status !== "queued" ? true : null));
      const executablePath = findOrInstallBrowser();
      const { chromium } = await import("playwright-core");
      const browser = executablePath === null ? null : await chromium.launch({ executablePath });
      try {
        bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
        const page = await browser?.newPage({ viewport: { width: 1400, height: 900 } });
        await page?.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory-lanes`);
        const groupBy = page?.getByLabel("Group by");
        if (await groupBy?.isVisible()) await groupBy.selectOption("queue");
        const column = page?.locator('[data-testid="lane"]:visible', { hasText: "Checkout" }).first().locator('[data-testid="in-progress-column"]');
        await column?.locator('[data-testid="ticket"]').nth(1).waitFor({ timeout: 30_000 }).catch(() => undefined);
        const keys = ((await column?.innerText().catch(() => "")) ?? "").match(/LIVE-\d+/g) ?? [];
        await page?.screenshot({ path: join(work, "lane-in-progress.png") });
        check("In Progress shows every ticket in flight in the lane, the one at his check and the next", moving === true && keys.includes("LIVE-1") && keys.includes("LIVE-2"), `${keys.join(",")} LIVE-2 ${ticket("LIVE-2")?.status} waiting=${JSON.stringify(ticket("LIVE-2")?.waitingOn)}`);
      } finally {
        await browser?.close();
      }
    }

    // --- the founder presses Run on that inbox entry, in a real browser
    // A thread of its own in another workspace, to hold a Run that is already up.
    const elsewhere = JSON.parse(bb(["thread", "spawn", "--project", project, "--new-environment", "worktree", "--provider", "echo-agent", "--model", "echo-1", "--prompt", "Side work.", "--json"]));
    const elsewhereId = elsewhere.id ?? elsewhere.thread?.id ?? null;
    await runButtonChecks(gate, elsewhereId);

    {
      // The project says he never tried this build: Approve asks once, and only his explicit choice ships (APP-1064, 28 Nov 2026).
      bb(["solo-factor", "config", "--project", project, "--check-verify-command", `f() { echo "You have not pressed Run on this build since its check arrived."; exit 4; }; f`]);
      const executablePath = findOrInstallBrowser();
      const { chromium } = await import("playwright-core");
      const browser = executablePath === null ? null : await chromium.launch({ executablePath });
      try {
        bb(["settings", "general", "onboardingCompletedAt", String(Date.now())]);
        const page = await browser?.newPage({ viewport: { width: 1400, height: 900 } });
        await page?.goto(`http://127.0.0.1:${PORT}/plugins/solo-factor/factory`);
        await page?.locator('[data-testid="inbox-tile"]', { hasText: "LIVE-1" }).first().click({ timeout: 30_000 });
        const approve = page?.locator('[data-testid="inbox-panel"] [data-testid="inbox-approve"]');
        await approve?.click();
        await approve?.click();
        const question = page?.locator('[data-testid="inbox-untested"]');
        const asked = await question?.innerText({ timeout: 15_000 }).catch(() => "");
        const held = !ticket("LIVE-1").threads.ship && ticket("LIVE-1").status === "needs-founder";
        check("approving a build he never tried asks first and ships nothing yet", /Approve without trying it\?/.test(asked ?? "") && held, asked);
        // The question takes the ship button's place and is on screen, not below the fold.
        const box = await question?.boundingBox();
        const viewport = page?.viewportSize();
        check("the question replaces the ship button and is in view", (await approve?.count()) === 0 && box != null && viewport != null && box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box));
        await page?.locator('[data-testid="inbox-approve-untested"]').click();
      } finally {
        await browser?.close();
      }
      bb(["solo-factor", "config", "--project", project, "--check-verify-command", ""]);
    }
    const ship = await until(() => ticket("LIVE-1").threads.ship);
    check("after fixes the ticket goes to ship without a second review", Boolean(ship));

    // --- agent-to-agent messaging
    bb(["solo-factor", "message", "architect", "Units differ between plan and code."], as(ship));
    const relayed = await until(() => (lastMessage(architect.id).includes("Units differ between plan and code.") ? true : null));
    check("a worker can message the architect", relayed === true);

    // --- one broadcast reaches every running stage, ship included (Architect retro)
    const broadcastSaid = bb(["solo-factor", "broadcast", "--project", project, "Dev QA now routes by grant."]);
    const heard = await until(() => (lastMessage(ship).includes("Dev QA now routes by grant.") ? true : null));
    check("a broadcast reaches the running ship stage", heard === true && broadcastSaid.includes("LIVE-1"), broadcastSaid.slice(0, 160));

    // --- finishing frees the lane
    bb(["solo-factor", "done", "--outcome", "complete", "--summary", "Merged."], as(ship));
    check("the ticket finishes after its last stage", ticket("LIVE-1").status === "done");
    await boardBadgeCheck();
    // Use the real echo thread identity and synthetic counts in the scratch home only.
    if (!process.env.LIVE_USAGE_HOME) {
      const log = JSON.parse(bb(["thread", "log", build, "--json", "--limit", "1000"]));
      const rows = Array.isArray(log) ? log : log.events ?? log.items ?? [];
      const sessionId = rows.find((event) => event.type === "thread/identity")?.data.providerThreadId;
      if (!sessionId) throw new Error("Missing echo thread identity");
      const dir = join(work, "usage-home", ".claude/projects/test");
      mkdirSync(dir, { recursive: true });
      const event = { type: "assistant", sessionId, timestamp: new Date().toISOString(),
        message: { id: "build", model: "claude-opus-5-5", usage: { input_tokens: 2e6 } } };
      writeFileSync(join(dir, "build.jsonl"), JSON.stringify(event) + "\n");
    }
    await phoneChecks(architect.id);
    {
      // Blinded assessment as a factory service: an Assessor thread on an isolated copy.
      const packets = join(work, "packets");
      rmSync(packets, { recursive: true, force: true });
      mkdirSync(join(packets, "verdicts"), { recursive: true });
      writeFileSync(join(packets, "README.md"), "# Brief");
      writeFileSync(join(packets, "p-001.md"), "packet");
      writeFileSync(join(packets, "keys.json"), "{}");
      const said = bb(["solo-factor", "assess", packets, "--project", project]);
      const assessor = await until(() => JSON.parse(bb(["thread", "list", "--project", project, "--include-archived", "--json"]))
        .find((thread) => thread.title === "Assessor" && thread.archivedAt !== null));
      const root = join(repoDir, ".context", "assessments");
      const workDir = existsSync(root) ? readdirSync(root).map((id) => join(root, id, "packets")).find((dir) => existsSync(join(dir, "p-001.md"))) ?? "" : "";
      const listed = workDir && existsSync(workDir) ? readdirSync(workDir).sort().join(",") : "";
      check("bb solo-factor assess copies only the brief and packets and archives the finished Assessor", Boolean(assessor) && listed === "README.md,p-001.md,verdicts", `${listed} | ${said.slice(0, 120)}`);
    }
    {
      const packets = join(work, "packets-after-limit");
      // A verdict left by an earlier run would make assess refuse the folder.
      rmSync(packets, { recursive: true, force: true });
      mkdirSync(packets, { recursive: true });
      writeFileSync(join(packets, "README.md"), "# Brief");
      writeFileSync(join(packets, "p-quota-live.md"), "packet");
      const said = bb(["solo-factor", "assess", packets, "--project", project], as(ship));
      const assessorId = /thread (thr_[a-z0-9]+)/.exec(said)?.[1];
      const wait = await until(() => JSON.parse(bb(["solo-factor", "quota", "status", "--project", project, "--json"]))
        .find((entry) => entry.threadId === assessorId && entry.queuedMessageId !== null));
      const warned = await until(() => lastMessage(ship).includes("BB scheduled one retry") ? true : null);
      check("a quota-limited assessor tells its requesting stage and queues the same failed turn", Boolean(wait) && warned === true);
      const root = join(repoDir, ".context", "assessments");
      const workDir = readdirSync(root).map((id) => join(root, id, "packets")).find((dir) => existsSync(join(dir, "p-quota-live.md")));
      if (workDir) writeFileSync(join(workDir, "verdicts", "p-quota-live.json"), "{}");
      const verdict = join(packets, "verdicts", "p-quota-live.json");
      const recovered = await until(() => existsSync(verdict) && lastMessage(ship).includes("1 verdict(s) copied") ? true : null, 60_000);
      check("the assessor wakes at reset and reports the verdict to the same requesting stage", recovered === true);
    }
    check("a finished ticket's threads are left for the founder to archive", threads().some((t) => t.id === build));

    // --- follow-up work under a new ticket continues in the same workspace
    bb(["solo-factor", "follow-up", "LIVE-9", "Round two", "--handoff", "Rename it back."], as(owner.id));
    const followUp = await until(() => ticket("LIVE-9")?.threads.build);
    const followThread = await until(() => threads().find((t) => t.id === followUp && t.environmentId));
    check("a follow-up ticket takes over the shipped ticket's workspace", followThread?.environmentId === buildThread?.environmentId && ticket("LIVE-1").status === "archived");
    {
      // A stage's long command runs in a factory terminal that outlives its turn, and the stage is woken when it exits.
      const said = bb(["solo-factor", "background", "sh -c 'echo bg-ok; exit 3'", "--minutes", "1"], as(followUp));
      const woke = await until(() => (lastMessage(followUp).includes("Your background command finished") ? lastMessage(followUp) : null), 60_000);
      check("a background command runs in a factory terminal and wakes its stage with the exit code and output", /keeps going/.test(said) && Boolean(woke) && woke.includes("exit code 3") && woke.includes("bg-ok"), said.slice(0, 120));
    }
    const workspaces = () => JSON.parse(bb(["environment", "list", "--json"]));
    const renamed = await until(() => (workspaces().find((e) => e.id === buildThread?.environmentId)?.name === "LIVE-9" ? true : null), 8_000);
    check("the workspace takes the new ticket's name", renamed === true, JSON.stringify(workspaces().map((e) => [e.id, e.name])) + ` want ${buildThread?.environmentId}`);
    bb(["solo-factor", "cancel", "LIVE-9", "--project", project]);
    // LIVE-2 was held up behind it only for the length of this check.
    bb(["solo-factor", "done", "--outcome", "complete", "--summary", "Built."], as(ticket("LIVE-3").threads.fix));
    // The Done card's Archive button, through the same engine rule as the CLI.
    const live3Threads = Object.values(ticket("LIVE-3").threads);
    bb(["solo-factor", "archive", "LIVE-3", "--project", project]);
    const cleared = await until(() => (status().items.find((i) => i.key === "LIVE-3")?.status === "archived" ? true : null));
    check("archiving its workspace clears a finished ticket from the board", cleared === true);
    const gone = await until(() => (live3Threads.every((id) => !threads().some((t) => t.id === id)) ? true : null));
    check("archiving from the board archives the ticket's threads in bb", gone === true);
    check("archiving a ticket leaves the standing agents alone", threads().some((t) => t.id === architect.id));
    const next = await until(() => (ticket("LIVE-2").status !== "queued" ? true : null));
    check("the next ticket in the lane starts", next === true);
    const builderThread = await until(() => ticket("LIVE-2").threads.build ?? null, 60_000);
    const told = builderThread === null ? null : await until(() => (lastMessage(builderThread).includes("LIVE-4: Typo on the greeting") ? true : null), 60_000);
    check("its builder is told about the small bug riding with it", told === true && (ticket("LIVE-2").riders ?? []).some((rider) => rider.key === "LIVE-4"), JSON.stringify({ builderThread, riders: ticket("LIVE-2").riders, status: ticket("LIVE-2").status }));

    await ticketChecks(architect.id);

    // --- the scripts in kit/, against this real server and the planning repository the ticket checks made
    const kit = (script, args = []) => {
      try {
        return { code: 0, out: sh(process.execPath, [join(root, "kit", script), ...args], { cwd: repoDir, env: { ...env, BB_BIN: bbBin, FACTORY_BB_PROJECT: project, FACTORY_STATE_DIR: join(work, "state") } }).trim() };
      } catch (error) {
        return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() };
      }
    };
    rmSync(join(work, "state"), { recursive: true, force: true });
    writeFileSync(join(repoDir, "factory.config.json"), JSON.stringify({ planning: { repo: join(work, "vault") } }));
    const fileTicket = (type, title) => bb(["solo-factor", "ticket", "new", "--type", type, "--title", title, "--priority", "high", "--project", project], as(architect.id));
    const coupons = fileTicket("feature", "Coupons");
    const gifts = fileTicket("feature", "Gift cards");
    const typo = fileTicket("small-bug", "Typo in the footer");
    const planText = (title, extra) => `# ${title}\n\n## Surfaces\n\n- \`src/cart.ts\` (new)\n\n**Implementer tier:** Tier 2 - one open cell\n**Builder:** UI - a screen\n${extra}`;
    const where = (key) => kit("plan-doc.mjs", ["--where", key]).out;
    check("a ticket filed through the factory is found by the scripts, with where its plan belongs", where(coupons).endsWith("/plan.md") && where(coupons).includes(`${coupons} - Coupons`), where(coupons));
    writeFileSync(where(coupons), planText("Coupons", "\n**PLAN REVIEWED**\n"));
    writeFileSync(where(gifts), planText("Gift cards", ""));
    const collected = kit("sequence.mjs", ["collect"]);
    const digest = /board_sha256: ([0-9a-f]{64})/.exec(collected.out)?.[1];
    check("the scheduler reads the board from ticket files and the real factory, and finds the shared file", collected.code === 0 && collected.out.includes(`${coupons} / ${gifts}: src/cart.ts`), collected.out.slice(-800));
    const boardNow = JSON.parse(readFileSync(join(work, "state", "sequence", "board.json"), "utf8")).tickets;
    const stepOf = (key) => boardNow.find((t) => t.key === key)?.step;
    check("a reviewed plan is ready to build, an unreviewed one to review, and a small-bug ticket needs no plan", stepOf(coupons) === "build" && stepOf(gifts) === "review" && stepOf(typo) === "small-bug", JSON.stringify(boardNow.map((t) => [t.key, t.step])));
    const rest = boardNow.filter((t) => ![coupons, gifts].includes(t.key) && t.step !== "plan");
    const order = { "in-flight": 0, later: 2 };
    rest.sort((a, b) => (order[a.step] ?? 1) - (order[b.step] ?? 1));
    const lanes = [...(rest.length ? [{ name: "Existing", tickets: rest.map((t) => t.key) }] : []), { name: "Coupons", tickets: [coupons] }, { name: "Gifts", tickets: [gifts] }];
    const schedulePath = join(work, "state", "sequence", "schedule.json");
    writeFileSync(schedulePath, JSON.stringify({ board_sha256: "stale", lanes }));
    check("it refuses a schedule made against an older board", /Stale schedule/.test(kit("sequence.mjs", ["publish"]).out));
    writeFileSync(schedulePath, JSON.stringify({ board_sha256: digest, lanes: lanes.slice(0, -1) }));
    check("it refuses a schedule that leaves a planned ticket out", kit("sequence.mjs", ["publish"]).out.includes(`${gifts} (review) has no lane`));
    writeFileSync(schedulePath, JSON.stringify({ board_sha256: digest, lanes, moved: rest.map((t) => t.key) }));
    const published = kit("sequence.mjs", ["publish"]);
    check("an accepted schedule reaches the factory's lanes", published.code === 0 && ticket(coupons)?.lane === "Coupons" && ticket(gifts)?.lane === "Gifts", published.out.slice(-800));
    check("a reviewed plan starts at build on its plan's tier and builder; an unreviewed one starts at plan review", ticket(coupons)?.pipeline === "reviewed" && ticket(coupons)?.tier === 2 && ticket(coupons)?.builder === "ui" && ticket(gifts)?.pipeline === "planned", JSON.stringify([ticket(coupons)?.pipeline, ticket(gifts)?.pipeline]));
    check("the later of two tickets sharing a file waits for the first", JSON.stringify(ticket(gifts)?.waitingOn) === JSON.stringify([coupons]) && ticket(gifts)?.status === "queued", JSON.stringify(ticket(gifts)));
    sh("git", ["checkout", "-q", "-b", `${typo.toLowerCase()}-typo`], { cwd: repoDir });
    const small = kit("plan-doc.mjs");
    sh("git", ["checkout", "-q", "-b", `${coupons.toLowerCase()}-coupons`], { cwd: repoDir });
    const planned = kit("plan-doc.mjs");
    sh("git", ["checkout", "-q", "main"], { cwd: repoDir });
    check("a branch for a small-bug ticket resolves as a small bug", small.code === 3 && small.out === `SMALL_BUG: ${typo}`, `${small.code} ${small.out}`);
    check("a branch for a planned ticket resolves to plan.md in its ticket folder", planned.code === 0 && planned.out === where(coupons), `${planned.code} ${planned.out}`);
    for (const key of [coupons, gifts]) { try { bb(["solo-factor", "cancel", key, "--project", project]); } catch { /* not queued */ } }

    {
      const key = "LIVE-91";
      const details = "Preview promotion verified. Resume checks.";
      bb(["solo-factor", "enqueue", key, "Incident hold check", "--lane", "Urgent", "--pipeline", "reviewed", "--brief", "factory-test-hold-running-turn", "--project", project]);
      const heldThread = await until(() => ticket(key)?.threads.build);
      const active = await until(() => threads().some((thread) => thread.id === heldThread && thread.status === "active") ? true : null);
      if (!active) throw new Error("The incident fixture never opened a running turn.");
      bb(["solo-factor", "hold", key, "--until-release", "--project", project]);
      const saved = bb(["solo-factor", "message", key, details, "--project", project]);
      const held = ticket(key);
      check("an incident hold saves the stage's message without waking its thread", saved.includes("when it resumes") && held.status === "queued" && held.holdUntilRelease && held.pausedThread === heldThread && requestWith(heldThread, details) === null, `${held.status}, paused thread ${held.pausedThread}, ${saved}`);
      bb(["solo-factor", "hold", key, "--release", "--project", project]);
      const resumed = await until(() => requestWith(heldThread, details) !== null && ticket(key).threads.build === heldThread ? true : null);
      check("releasing the hold resumes the same stage with its saved message", resumed === true);
      bb(["solo-factor", "cancel", key, "--project", project]);
    }
    const resumedAfterReset = await until(() => {
      const waiting = JSON.parse(bb(["solo-factor", "quota", "status", "--project", project, "--json"]));
      return !waiting.some((wait) => wait.threadId === cleaner) &&
        threads().some((thread) => thread.id === cleaner && thread.status === "idle") ? true : null;
    });
    check("BB resumes the parked turn automatically and the Factory clears the wait", resumedAfterReset === true);
    if (resumedAfterReset === true) {
      // An account switcher first unloads an errored runtime, then releases this same retry.
      bb(["thread", "tell", cleaner, "factory-test-subscription-limit"]);
      const wait = await until(() => JSON.parse(bb(["solo-factor", "quota", "status", "--project", project, "--json"]))
        .find((entry) => entry.threadId === cleaner && entry.queuedMessageId !== null));
      if (wait !== null) {
        bb(["thread", "stop", cleaner]);
        const queue = JSON.parse(bb(["thread", "queue", "list", cleaner, "--json"]));
        if (queue.some((entry) => entry.id === wait.queuedMessageId)) {
          bb(["thread", "queue", "send", cleaner, wait.queuedMessageId]);
        } else {
          bb(["thread", "retry", cleaner, "--turn", wait.requestId]);
        }
      }
      const resumedEarly = wait !== null && await until(() =>
        threads().some((thread) => thread.id === cleaner && thread.status === "idle") ? true : null);
      check("the same failed turn can be released early after unloading its provider", resumedEarly === true && Date.now() < wait.resetsAt + 30_000);
    }
  } finally {
    const failed = results.filter((result) => !result.ok).length;
    console.log(`\n${results.length - failed}/${results.length} live checks passed.`);
    if (keep) {
      console.log(`Server left running: http://127.0.0.1:${PORT}/plugins/solo-factor/factory  (stop with: kill -- -${server.pid})`);
      server.unref();
    } else {
      stop();
    }
    process.exitCode = failed === 0 && results.length > 0 ? 0 : 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
