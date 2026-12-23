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
ALLOWED_CHANNELS=C01FJBRKYDU,C02ABCDEF  # optional: only gates watched mentions in send/draft/bot rules without an exact author
# Optional
CLAUDE_BIN=claude            # path to claude CLI if not on PATH
CLAUDE_TIMEOUT_MS=600000     # per-invocation timeout (default 10 min)
SESSION_MAX_AGE_MS=604800000 # drop session entries older than this at boot (default 7d; 0 disables)
CLAUDE_CWD=/abs/path         # where `claude -p` runs (default: process.cwd() at boot)
WATCH_USER_IDS=U0123ABCD    # messages @mentioning these users can trigger claude -p (default: off)
WATCH_RULES=U0AAA@C0BBB=send,bots=bot,*=ignore  # per-author reply mode for those mentions (default: bots=bot)
STICKY_THREADS=1             # human replies in a thread the bot answered need no re-mention (default: off)
SNIPPET_MIN_LINES=20         # tagged code blocks this long are uploaded as Slack snippets (default: off)
SESSION_CONTEXT_DAYS=2       # watched mentions: claude -p searches your last N days of Claude Code sessions (default: off)
SLACK_DISPLAY_NAME=진성봇     # sender name on every post (needs chat:write.customize; default: bot profile name)
SLACK_STATE_DIR=/custom/dir  # override state directory (default: <CLAUDE_CWD>/.claude/channels/slack)
JIRA_DM_CHANNEL=D07K0R7200H  # owner's DM with the Jira app: assignments → analysis → approval → build (default: off)
TASK_CWD=/abs/Projects       # cwd for Jira task runs (required with JIRA_DM_CHANNEL)
TASK_TIMEOUT_MS=7200000      # timeout of one approved build run (default 2h)
STYLE_GUIDE_FILE=/abs/guide.md # wording guide inlined into Slack-facing prompts (default: <state>/style-guide.md if present)
OWNER_DM_CHANNEL=D0CQ9SX3745 # the bot's own DM with the owner (default: conversations.open, needs im:write; else the owner's user ID)
SLACK_USER_TOKEN=xoxp-...    # owner's user token (user scope chat:write): approve-mode drafts are posted with it
```

## Slack App Scopes

Bot token scopes: `app_mentions:read`, `chat:write`, `reactions:write`. Event subscriptions: `app_mention`. For `WATCH_USER_IDS` / `STICKY_THREADS`: add scopes `channels:history`, `groups:history` and events `message.channels`, `message.groups`. For `SNIPPET_MIN_LINES`: add `files:write`. For `SLACK_DISPLAY_NAME`: add `chat:write.customize`. For `approve` rules: user scope `chat:write` (→ `SLACK_USER_TOKEN`) and Interactivity & Shortcuts turned on (Socket Mode, no request URL). For `JIRA_DM_CHANNEL`: user token scope `im:history`, *user* event `message.im` ("Subscribe to events on behalf of users"), bot scope `im:history` + *bot* event `message.im` (without them Slack keeps the bot DM read-only), App Home → Messages tab on with "allow users to send messages", then reinstall. Bot posts addressed to the owner's *user ID* can land in Slack's read-only "Slack notifications" DM — task threads and owner DMs go to `OWNER_DM_CHANNEL` (the bot's own D… DM) instead. Socket Mode: enabled (generate an app-level token with `connections:write`).

## State Layout

```
<CLAUDE_CWD>/.claude/channels/slack/
├── .env            # tokens (chmod 0o600)
├── sessions.json   # { "<channel>:<thread_ts>": "<claude_session_id>", ... } (chmod 0o600)
├── bot-threads.json # ["<channel>:<thread_ts>", ...] threads last answered as the bot — sticky candidates (chmod 0o600)
├── style-guide.md  # optional wording guide (formal tone + anti-AI-tell rules), re-read every run
├── data-needed.log # <iso time>\t<link>\t<item> — DATA_NEEDED lines from runs (chmod 0o600)
├── approvals.json  # { "<channel>:<ts>": { draft, note, cardTs, status, ... } } approve-mode cards (chmod 0o600)
└── jira-tasks.json # { "<bot-dm>:<thread_ts>": { issueKey, phase, sessionId, ... } } Jira DM tasks (chmod 0o600)
```

Per-repo state means different working directories get independent Slack configs/session maps. No global `~/.claude/channels/slack/` is created or read by default.

Atomic write: `sessions.json.tmp.<pid>` → `rename()`. Parallel `claude -p` spawns serialize through a single Promise chain so writes never overlap.

## Behavior Notes

- **Watch rules** (`WATCH_RULES`, entries `author[@channel]=mode`): author is a user ID, a bot ID (`B…`, matches that bot's posts), `bots` (any `bot_id` post, or an `app_id` post with no `user`; a person posting through an app such as the Claude connector keeps their `user` and counts as a human, i.e. falls to their own rule or `*`) or `*`. Most specific wins (author+channel > author > bot ID+channel > bot ID > bots+channel > bots > *+channel > *), no match = ignore. Modes: `send` — claude -p replies itself *as the owner* via the Slack MCP connector tool `mcp__claude_ai_Slack__slack_send_message` (shows "Sent using @Claude"); `draft` — same with `slack_send_message_draft`; `approve` — claude -p only drafts (Slack send tools disallowed via `--disallowedTools`), the bot DMs the owner a card (original, draft, `OWNER_NOTE:` note; buttons 전송 / 수정 후 전송 (modal) / 건너뛰기) and 전송 posts the text in the original thread *as the owner* with `SLACK_USER_TOKEN` — no LLM re-run. Before sending, `conversations.replies` checks whether the owner already replied in the thread; if so the card asks 그래도 전송. Drafts answering `NO_REPLY: …` (FYI/CC, greetings, automated notices) get no card. Approve rules skip `ALLOWED_CHANNELS` (nothing posts without a click); only the owner's clicks count; the bot stays invisible in the channel; `bot` — bridge posts the answer as the bot; `ignore`. In send/draft the reply starts with `<@sender>` and the bot stays invisible in the channel (no reactions/posts); claude ends with `SENT`/`DRAFTED` or `SKIPPED: …`, anything else / failures are DM'd to the owner (first `WATCH_USER_IDS`). Loop guards: messages authored by a watched user are never watch triggers; sticky threads ignore `app_id` posts. A rule naming an exact author (user or bot ID) with no `@channel` (e.g. `B0AK98309U6=bot`) applies in every channel the bot is a member of and skips `ALLOWED_CHANNELS`; DMs (`D…`) are never watch triggers (the bot can't post there). In `bot` mode claude may end its answer with an `OWNER_NOTE:` line — everything from it on is cut from the thread reply and DM'd to the owner with a thread link (decisions, approvals, secrets/prod changes, deadlines).
- **Session context** (`SESSION_CONTEXT_DAYS=N`): for watched mentions the prompt tells claude -p to run `bun scripts/search-sessions.ts --days N <keywords>` first. The script scans `~/.claude/projects/*/*.jsonl` modified in the last N days, matching keywords (any, case-insensitive) against user prompts + assistant text only — tool calls/results, thinking and sidechains are skipped — and prints per-session snippets. The bridge's own project dir (derived from `CLAUDE_CWD`) is excluded via `EXCLUDE_PROJECT_DIRS`. The prompt forbids copying query rows, personal data, secrets or raw output into Slack (instruction only — not enforced).
- **Triggers**: `app_mention`, and (if `WATCH_USER_IDS` set) `message` events (not our own bot/user, not authored by a watched user) whose rule mode isn't ignore and whose flattened text/attachments/blocks contain `<@WATCH_USER_ID>` — covers alert bots and people posting via Claude in Slack. Prompt gets `<trigger>watched_bot</trigger>` + `<bot_id>`. In-memory `channel:ts` dedupe so a message hitting both triggers runs once. Edits/deletes (other subtypes) ignored. DMs / human ambient messages ignored.
- **Sticky threads** (`STICKY_THREADS=1`): a human reply (no `bot_id`) in a thread in `bot-threads.json` (the bridge answered there *as the bot* after an @mention, owner DM or sticky reply — watched-mention answers never make a thread sticky; marked when the run starts, pruned like sessions) triggers `claude -p` (`<trigger>sticky_thread</trigger>`). Skipped if it @mentions the bridge (app_mention handles it) or @mentions any other user (addressed to someone else). Bots never get sticky treatment. Threads answered as the owner (send/draft) are removed from the set, so colleagues replying there never get a bot answer.
- **Jira DM tasks** (`JIRA_DM_CHANNEL`): a Jira-app post in that DM matching `assigned … ⟶ you` (other notification kinds ignored) starts a task for the issue key in its `/browse/KEY` link, unless one for that key is still active. The bot DMs the owner `🔍 KEY 배정 — 분석 중…`; that message roots the task thread. `claude -p` runs in `TASK_CWD` with a READ-ONLY analysis prompt (Atlassian `getJiraIssue`, payhere repo map, `origin/main` reads) and the result + approval hint is posted there (`awaiting`). Owner replies in the thread (whole message): `진행`/`ok`/… → build: same session resumed with the task-builder skill, overrides: new git worktree `<repo>-<key>` from origin/main, never touch the original working tree, stop at the PR (no pr-review-loop/merge/deploy), questions end with `QUESTION:` (`blocked`); a GitHub PR URL → `done`. `취소`/`stop` → `cancelled`. Anything else → follow-up on the same session (analysis rules before approval, build rules after). Builds run one at a time (global queue) with `TASK_TIMEOUT_MS`. At boot `analyzing` → `failed`, `building` → `blocked`; tasks older than `SESSION_MAX_AGE_MS` are dropped. Only the owner (first `WATCH_USER_IDS`) can approve. The issue text is others' input reaching a `bypassPermissions` session — read-only before approval is instruction-only.
- **Owner DM commands**: any plain message the owner (first `WATCH_USER_IDS`) types in the bot DM (`OWNER_DM_CHANNEL` / `conversations.open`, must be a D… id) runs `claude -p` like an @mention (`<trigger>owner_dm</trigger>`, no mention needed, `ALLOWED_CHANNELS` not required); the answer goes in that message's thread, and thread replies resume the session. Jira task threads keep their own flow. Other authors, bots and apps are ignored.
- **Style guide** (`STYLE_GUIDE_FILE`, default `<state>/style-guide.md`): if the file exists, its text is inlined as `<style_guide>` at the end of every Slack-facing prompt (mentions, owner DM, send/draft, Jira analysis/build/follow-up). Re-read on each run, so edits need no restart. Wording only — it never overrides where/what to post.
- **Evidence rules**: every Slack-facing prompt (mentions, owner DM, send/draft/approve, Jira analysis/build/follow-up) carries `<evidence_rules>`: answer only from data retrieved in that run with sources named, never state guesses as facts, analyse the root cause (code/config/data + evidence chain + how verified) for any bug or fix. Data the run could not reach goes in `DATA_NEEDED: <data/access> — <why>` lines, which are cut from the reply, DM'd to the owner (`🔎 확인에 필요한 데이터`) and appended to `data-needed.log`. Instruction only — not enforced.
- **Requester mention**: bot replies in a thread (`app_mention`, sticky, bot-mode watched mentions) and approve drafts start with `<@requester> ` (added by the bridge unless the text already opens with it). Not in the owner DM, and never when the requester is a bot (`bot_id`) — mentioning another bot could make it answer back.
- **Slack formatting**: every post goes through `toSlackMrkdwn` — `**bold**`/`__bold__` → `*bold*`, `~~x~~` → `~x~`, `[t](url)` → `<url|t>`, `# heading` → `*heading*`, `-`/`*` bullets → `•`; code fences and inline code untouched. A zero-width space pads `*`/`~` that touch a letter (Slack needs word boundaries, e.g. `*500*을`).
- **Code snippets** (`SNIPPET_MIN_LINES=N`): fenced blocks with an allowlisted language tag and ≥ N lines are cut from the reply, replaced by `_[code: snippet-1.ts — attached below]_`, and uploaded via `files.uploadV2` (`content`, never a path) into the thread. Upload failure (e.g. missing `files:write`) → the block is posted inline instead.
- **`ALLOWED_CHANNELS`** gates only watched mentions (messages that @mention the owner). Talking to the bot — `app_mention`, sticky replies, owner DM — works in any channel the bot is a member of. Watched mention in a channel not listed → silent drop (stderr log), unless its rule names the author without a channel.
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
- `@mention` text is passed verbatim as the Claude prompt. Anyone who can mention the bot in an allowed channel can invoke `claude -p` with arbitrary prompt content (**prompt-injection scope** is the set of people allowed into the channel). `app_mention` is NOT gated by `ALLOWED_CHANNELS`: anyone in any channel the bot is invited to (any member can invite it to a public channel) can drive `claude -p` with the owner's permissions and connectors. `ALLOWED_CHANNELS` bounds only watched mentions.
- `claude -p` inherits the user's Claude Code permission mode (here `bypassPermissions`) and every claude.ai connector, incl. Slack — a prompt-injected message can make it read/send Slack as the owner. Only add trusted authors to `send` rules.
- Self-echo guard: `bot_id === selfBotId` → drop. Peer-bot @mentions are processed. With `WATCH_USER_IDS`, any bot that can post in an allowed channel and mentions a watched user can drive `claude -p` — the prompt-injection scope widens to every integration in those channels.
