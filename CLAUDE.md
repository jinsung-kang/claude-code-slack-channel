# CLAUDE.md

## What This Is

Slack ↔ `claude -p` bridge. Socket Mode listener that forwards **@mentions in allowlisted channels** to a headless Claude subprocess and posts the result back into the originating Slack thread. Per-thread session continuity via Claude CLI's `--resume`. No MCP, no policy engine, no audit journal.

## Architecture

One file: `index.ts` (~300 lines).

```
Slack workspace ──▶ Socket Mode ──▶ index.ts ──spawn──▶ `claude -p --output-format json [--resume <id>] "<prompt>"`
                                     │                    │
                                     ▼                    ▼
                         sessions.json             result JSON → Slack thread reply
                  (threadKey ↔ session_id)
```

## Commands

```bash
bun install
bun run typecheck    # tsc --noEmit
bun run start        # bun index.ts
bun run dev          # bun --watch index.ts
```

## Config

Tokens + allowlist live in `<CLAUDE_CWD>/.claude/channels/slack/.env` (auto-chmod 0o600) — i.e. under the directory the bridge was started from. Env vars override .env values.

```
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
ALLOWED_CHANNELS=C01FJBRKYDU,C02ABCDEF
# Optional
CLAUDE_BIN=claude            # path to claude CLI if not on PATH
CLAUDE_TIMEOUT_MS=600000     # per-invocation timeout (default 10 min)
SESSION_MAX_AGE_MS=604800000 # drop session entries older than this at boot (default 7d; 0 disables)
CLAUDE_CWD=/abs/path         # where `claude -p` runs (default: process.cwd() at boot)
WATCH_USER_IDS=U0123ABCD    # bot posts @mentioning these users also trigger claude -p (default: off)
SLACK_STATE_DIR=/custom/dir  # override state directory (default: <CLAUDE_CWD>/.claude/channels/slack)
```

## Slack App Scopes

Bot token scopes: `app_mentions:read`, `chat:write`, `reactions:write`. Event subscriptions: `app_mention`. For `WATCH_USER_IDS`: add scopes `channels:history`, `groups:history` and events `message.channels`, `message.groups`. Socket Mode: enabled (generate an app-level token with `connections:write`).

## State Layout

```
<CLAUDE_CWD>/.claude/channels/slack/
├── .env            # tokens (chmod 0o600)
└── sessions.json   # { "<channel>:<thread_ts>": "<claude_session_id>", ... } (chmod 0o600)
```

Per-repo state means different working directories get independent Slack configs/session maps. No global `~/.claude/channels/slack/` is created or read by default.

Atomic write: `sessions.json.tmp.<pid>` → `rename()`. Parallel `claude -p` spawns serialize through a single Promise chain so writes never overlap.

## Behavior Notes

- **Triggers**: `app_mention`, and (if `WATCH_USER_IDS` set) `message` events where `bot_id` ≠ self and the flattened text/attachments/blocks contain `<@WATCH_USER_ID>` — covers alert bots and people posting via Claude in Slack. Prompt gets `<trigger>watched_bot</trigger>` + `<bot_id>`. In-memory `channel:ts` dedupe so a message hitting both triggers runs once. Edits/deletes (other subtypes) ignored. DMs / human ambient messages ignored.
- **Channel not in `ALLOWED_CHANNELS`** → silent drop (stderr log).
- **Resume failure** (session expired / not found) → map entry cleared, invocation retried without `--resume`, user sees `_(previous session is gone — starting a new conversation)_` in the thread.
- **Timeout** (`CLAUDE_TIMEOUT_MS`) → child killed via `AbortController`, error posted to thread.
- **Parallel spawn** — each mention runs independently; a long claude call on thread A does not block a mention on thread B.
- **Attachments** — not supported; bot posts a heads-up and processes the text only.
- **`claude -p` output** is parsed as JSON (`{ result, session_id, ... }`), so `--output-format json` is non-optional.
- **Working directory** — `claude -p` is spawned with `cwd = CLAUDE_CWD` (env override) or the bridge's own `process.cwd()` captured at boot. To review a specific repo, start the bridge from that repo: `cd ~/Project/payhere-work-review && bun run start`.
- **Prompt shape** — the user's message is wrapped with a `<slack_context>` preamble (channel_id, thread_ts, message_ts, user_id) before being handed to `claude -p`, so skills that need Slack metadata can read it from the prompt. Plain conversations can ignore the preamble. A short trailing note tells Claude it's running under a bridge and the final response text is what gets posted back.

## Security

- `.env` chmod 0o600 every boot; tokens never logged.
- `spawn` uses positional args (`shell: false`) — no shell metacharacter interpretation of Slack message text.
- `@mention` text is passed verbatim as the Claude prompt. Anyone who can mention the bot in an allowed channel can invoke `claude -p` with arbitrary prompt content (**prompt-injection scope** is the set of people allowed into the channel). Treat `ALLOWED_CHANNELS` as a trust boundary accordingly — don't add a public channel.
- Self-echo guard: `bot_id === selfBotId` → drop. Peer-bot @mentions are processed. With `WATCH_USER_IDS`, any bot that can post in an allowed channel and mentions a watched user can drive `claude -p` — the prompt-injection scope widens to every integration in those channels.
