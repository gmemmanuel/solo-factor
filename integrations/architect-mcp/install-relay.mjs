import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

const [urlArg, project, checkoutArg, bbArg] = process.argv.slice(2);
const url = new URL(urlArg);
const label = "app.solo-factor.architect-relay";
const home = homedir();
const root = join(home, "Library", "Application Support", "Solo Factor MCP");
const launchDir = join(home, "Library", "LaunchAgents");
const plist = join(launchDir, `${label}.plist`);
const domain = `gui/${userInfo().uid}`;
const cwd = resolve(checkoutArg);
const bb = resolve(bbArg);
if (process.platform !== "darwin" || url.protocol !== "https:" || url.pathname !== "/mcp" ||
    !/^proj_[a-z0-9]+$/.test(project) || !existsSync(cwd) || !existsSync(bb)) {
  throw new Error("Usage: node install-relay.mjs HTTPS_MCP_URL BB_PROJECT CHECKOUT BB_CLI");
}
if (!existsSync(join(root, "relay.key"))) throw new Error("Provision relay.key before installing");

const escapeXml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const str = (text) => `<string>${escapeXml(text)}</string>`;
const launchctl = "/bin/launchctl";
try {
  execFileSync(launchctl, ["print", `${domain}/${label}`], { stdio: "ignore" });
  execFileSync(launchctl, ["bootout", `${domain}/${label}`]);
} catch (error) {
  if (error.status !== 113) throw error;
}

mkdirSync(launchDir, { recursive: true });
chmodSync(root, 0o700);
const relay = join(root, "relay.mjs");
copyFileSync(new URL("./relay.mjs", import.meta.url), relay);
writeFileSync(join(root, "relay.json"), JSON.stringify({ url: url.href, bb, project, cwd }), { mode: 0o600 });
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key><array>${str(process.execPath)}${str(relay)}</array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>30</integer>
  <key>StandardOutPath</key>${str(join(root, "deliveries.log"))}
  <key>StandardErrorPath</key>${str(join(root, "errors.log"))}
</dict>
</plist>
`, { mode: 0o600 });
execFileSync(launchctl, ["bootstrap", domain, plist]);
console.log(`Installed ${label}`);
