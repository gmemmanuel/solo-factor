# Solo Factor Architect connector

Claude sends to a single MCP tool, `message_architect`. The Cloudflare Worker queues up to 20 pending messages and accepts at most 40 per rolling day. The Mac checks every 30 seconds and forwards a message through the Factory CLI to the current Architect. The tool acknowledges queueing. A successful local receipt means bb took the prompt. The Mac can be offline for up to 24 hours before the queue expires a message.

## Verify

Run `npm ci && npm test` here. With Factory dependencies installed at the root, run `LIVE_ARCHITECT_MCP=1 node scripts/live-check.mjs` from the root. The second check uses bb's scratch Architect and echo, so it consumes no model quota.

## Deploy

Install the locked dependencies here. Use Wrangler to deploy the Worker and its SQLite Durable Object with the supplied configuration. Supply `CLAUDE_KEY` and `RELAY_KEY` as independently generated secrets of at least 32 characters through Wrangler's `--secrets-file` option or secret input. Keep the files outside the checkout with permissions 0600. Use `CLAUDE_KEY` for the connector's `Authorization: Bearer` header and keep `RELAY_KEY` in `~/Library/Application Support/Solo Factor MCP/relay.key`. The relay key cannot use the MCP tool, and the Claude key cannot claim messages.

On the Mac that runs bb, use `node install-relay.mjs HTTPS_MCP_URL BB_PROJECT MAIN_CHECKOUT BB_CLI` with an absolute bb executable path and a stable Node installation. The installer copies the relay outside the checkout and loads its LaunchAgent. Delivery logs are in the same Application Support folder. If bb accepted a message but the CLI died before acknowledging it, a receipt under `receipts/` retains the message for two days so the operator can reconcile it without sending twice. Disable the service with `launchctl bootout gui/$(id -u)/app.solo-factor.architect-relay`. Revoke Claude access by removing the connector or rotating `CLAUDE_KEY` on the Worker and in Claude.

The MCP endpoint provides no access to conversation history or Factory settings. To see replies, open the Architect thread in Factory. The connector sends an external-assistant prompt, which the Architect must treat like any other third-party message when checking claimed approvals.
