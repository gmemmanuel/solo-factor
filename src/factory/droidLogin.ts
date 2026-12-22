/**
 * Signs the Factory (Droid) provider in from Factory settings. Droid signs in
 * only through its own interactive screen, and bb shows no Login button for it:
 * once the founder's Neon thread failed every turn with "Click the
 * Login button" and they could not find one. A device code is only good while the
 * `droid` that asked for it keeps waiting, so this runs `droid` in a
 * pseudo-terminal, picks Login, reads the link and code off the screen, and
 * waits until the founder approves them in their browser.
 */
import { spawn, type ChildProcess } from "node:child_process";

export type DroidLoginState =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; url: string; code: string }
  | { kind: "signed-in" }
  | { kind: "failed"; message: string };

/** How long a code stays usable; Droid's own wait ends about here. */
export const DROID_LOGIN_LIMIT_MS = 14 * 60_000;

// Python's pty module is on every Mac; Node has no pseudo-terminal without a
// native module. The script only relays the screen as text, one JSON line per
// change, and presses Enter on Droid's first screen, whose default is Login.
const RELAY = String.raw`
import json, os, pty, re, select, sys, tempfile, time
pid, fd = pty.fork()
if pid == 0:
    # A new folder always asks to be trusted, the sign that Droid is signed in.
    os.chdir(tempfile.mkdtemp(prefix="droid-login-"))
    os.execvp("droid", ["droid"])
raw = b""; start = time.time(); pressed = False; last = ""
def text(b):
    b = re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1bP[^\x1b]*\x1b\\", b"", b)
    return re.sub(r"\s+", "", b.decode("utf8", "replace"))
while time.time() - start < float(sys.argv[1]):
    ready, _, _ = select.select([fd], [], [], 0.5)
    if ready:
        try: raw += os.read(fd, 65536)
        except OSError: break
    screen = text(raw[-20000:])
    if not pressed and "Exit" in screen and "Login" in screen:
        time.sleep(1); os.write(fd, b"\r"); pressed = True
    if screen != last:
        last = screen
        print(json.dumps({"screen": screen[-1500:]}), flush=True)
try: os.kill(pid, 9)
except OSError: pass
`;

/** What Droid's screen says, reduced to what the founder needs. Pure for tests. */
export function readDroidScreen(screen: string): DroidLoginState | null {
  const code = /user_code=([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(screen);
  // Signed in: Droid moves on to its folder-trust question or its prompt.
  if (/Trustthisfolder|Entertoconfirm·Esctoexit/.test(screen.slice(-400))) return { kind: "signed-in" };
  if (/Authenticationfailed|Authorizationfailedorexpired/.test(screen.slice(-300))) return { kind: "failed", message: "Factory refused or the code expired. Start again for a new code." };
  if (code !== null) return { kind: "waiting", code: code[1]!, url: `https://auth.factory.ai/device?user_code=${code[1]}` };
  return null;
}

export class DroidLogin {
  private state: DroidLoginState = { kind: "idle" };
  private child: ChildProcess | null = null;

  constructor(private readonly onChange: () => void = () => undefined) {}

  current(): DroidLoginState {
    return this.state;
  }

  /** Start a fresh sign-in; an earlier code stops working, as in Droid itself. */
  start(): DroidLoginState {
    this.stop();
    this.set({ kind: "starting" });
    const child = spawn("/usr/bin/python3", ["-I", "-c", RELAY, String(DROID_LOGIN_LIMIT_MS / 1000)], { stdio: ["ignore", "pipe", "ignore"] });
    this.child = child;
    let pending = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        let screen = "";
        try {
          screen = String((JSON.parse(line) as { screen?: unknown }).screen ?? "");
        } catch {
          continue;
        }
        const next = readDroidScreen(screen);
        if (next === null || this.child !== child) continue;
        this.set(next);
        if (next.kind === "signed-in" || next.kind === "failed") this.stop();
      }
    });
    child.on("error", (error) => {
      if (this.child === child) this.set({ kind: "failed", message: `Could not start Droid: ${error.message}` });
    });
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      if (this.state.kind === "starting" || this.state.kind === "waiting") this.set({ kind: "failed", message: "The code expired before it was approved. Start again for a new code." });
    });
    return this.state;
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    child?.kill("SIGKILL");
  }

  private set(next: DroidLoginState): void {
    this.state = next;
    this.onChange();
  }
}
