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
STICKY_THREADS=1             # human replies in a thread the bridge answered need no re-mention (default: off)
SNIPPET_MIN_LINES=20         # tagged code blocks this long are uploaded as Slack snippets (default: off)
SLACK_DISPLAY_NAME=진성봇     # sender name on every post (needs chat:write.customize; default: bot profile name)
SLACK_STATE_DIR=/custom/dir  # override state directory (default: <CLAUDE_CWD>/.claude/channels/slack)
```

## Slack App Scopes

Bot token scopes: `app_mentions:read`, `chat:write`, `reactions:write`. Event subscriptions: `app_mention`. For `WATCH_USER_IDS` / `STICKY_THREADS`: add scopes `channels:history`, `groups:history` and events `message.channels`, `message.groups`. For `SNIPPET_MIN_LINES`: add `files:write`. For `SLACK_DISPLAY_NAME`: add `chat:write.customize`. Socket Mode: enabled (generate an app-level token with `connections:write`).

## State Layout

```
<CLAUDE_CWD>/.claude/channels/slack/
├── .env            # tokens (chmod 0o600)
└── sessions.json   # { "<channel>:<thread_ts>": "<claude_session_id>", ... } (chmod 0o600)
```

Per-repo state means different working directories get independent Slack configs/session maps. No global `~/.claude/channels/slack/` is created or read by default.

Atomic write: `sessions.json.tmp.<pid>` → `rename()`. Parallel `claude -p` spawns serialize through a single Promise chain so writes never overlap.

## Behavior Notes

- **Triggers**: `app_mention`, and (if `WATCH_USER_IDS` set) `message` events posted by a bot or app (`bot_id` or `app_id` present, not our own bot/user — app-only posts are people posting via an app such as the Claude connector) where the flattened text/attachments/blocks contain `<@WATCH_USER_ID>` — covers alert bots and people posting via Claude in Slack. Prompt gets `<trigger>watched_bot</trigger>` + `<bot_id>`. In-memory `channel:ts` dedupe so a message hitting both triggers runs once. Edits/deletes (other subtypes) ignored. DMs / human ambient messages ignored.
- **Sticky threads** (`STICKY_THREADS=1`): a human reply (no `bot_id`) in a thread present in `sessions` or engaged this process lifetime triggers `claude -p` (`<trigger>sticky_thread</trigger>`). Skipped if it @mentions the bridge (app_mention handles it) or @mentions any other user (addressed to someone else). Bots never get sticky treatment.
- **Code snippets** (`SNIPPET_MIN_LINES=N`): fenced blocks with an allowlisted language tag and ≥ N lines are cut from the reply, replaced by `_[code: snippet-1.ts — attached below]_`, and uploaded via `files.uploadV2` (`content`, never a path) into the thread. Upload failure (e.g. missing `files:write`) → the block is posted inline instead.
- **Channel not in `ALLOWED_CHANNELS`** → silent drop (stderr log).
- **Resume failure** (session expired / not found) → map entry cleared, invocation retried without `--resume`, user sees `_(previous session is gone — starting a new conversation)_` in the thread.
- **Timeout** (`CLAUDE_TIMEOUT_MS`) → child killed via `AbortController`, error posted to thread.
- **Parallel spawn** — each thread runs independently; a long claude call on thread A does not block thread B. Runs on the *same* thread are serialized (per-thread promise queue) so two `--resume`s never fork one session; the 👀 reaction is added immediately, before the wait.
- **Attachments** — not supported; bot posts a heads-up and processes the text only.
- **`claude -p` output** is parsed as JSON (`{ result, session_id, ... }`), so `--output-format json` is non-optional.
- **Working directory** — `claude -p` is spawned with `cwd = CLAUDE_CWD` (env override) or the bridge's own `process.cwd()` captured at boot. To review a specific repo, start the bridge from that repo: `cd ~/Project/payhere-work-review && bun run start`.
- **Prompt shape** — the user's message is wrapped with a `<slack_context>` preamble (channel_id, thread_ts, message_ts, user_id) before being handed to `claude -p`, so skills that need Slack metadata can read it from the prompt. Plain conversations can ignore the preamble. A short trailing note tells Claude it's running under a bridge and the final response text is what gets posted back.

## Security

- `.env` chmod 0o600 every boot; tokens never logged.
- `spawn` uses positional args (`shell: false`) — no shell metacharacter interpretation of Slack message text.
- `@mention` text is passed verbatim as the Claude prompt. Anyone who can mention the bot in an allowed channel can invoke `claude -p` with arbitrary prompt content (**prompt-injection scope** is the set of people allowed into the channel). Treat `ALLOWED_CHANNELS` as a trust boundary accordingly — don't add a public channel.
- Self-echo guard: `bot_id === selfBotId` → drop. Peer-bot @mentions are processed. With `WATCH_USER_IDS`, any bot that can post in an allowed channel and mentions a watched user can drive `claude -p` — the prompt-injection scope widens to every integration in those channels.
