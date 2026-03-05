# mom (Master Of Mischief)

A Telegram bot powered by an LLM that can execute bash commands, read/write files, and interact with your development environment.

## Features

- Telegram integration (DMs + group mentions/replies)
- Realtime response streaming with incremental edits
- Native DM draft streaming via Telegram `sendMessageDraft` (Bot API 9.3+, auto-fallback)
- Configurable trigger mode for groups (`mentions` or `all`)
- In-flight message steering while the bot is responding
- Configurable in-flight delivery (`steer` or `followUp`)
- Queue policy controls (`cap`, `drop`, `debounce`, `dedupe`)
- Runtime model and reasoning commands (`/model`, `/reasoning`)
- Full bash access via tool calls
- Read/write/edit/attach tools
- Docker sandbox mode (recommended)
- Persistent per-chat workspace (`log.jsonl`, `context.jsonl`, attachments, skills)
- Events system (`events/*.json` immediate / one-shot / periodic)

## Installation

```bash
npm install @mariozechner/pi-mom
```

## Telegram Bot Setup

1. Create a bot with [@BotFather](https://t.me/BotFather)
2. Copy the bot token
3. Set environment variable:

```bash
export MOM_TELEGRAM_BOT_TOKEN=123456:abc...
```

4. Configure model auth (Anthropic API key or linked auth.json used by pi tooling)

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

## Quick Start

```bash
# Create Docker sandbox (recommended)
docker run -d \
  --name mom-sandbox \
  -v $(pwd)/data:/workspace:Z \
  debian:bookworm-slim \
  tail -f /dev/null

# Run mom
mom --sandbox=docker:mom-sandbox ./data
```

Then DM your bot in Telegram, or mention/reply to it in a group.

Model/reasoning commands:

```text
/model
/model set anthropic/claude-sonnet-4-5
/model clear

/reasoning
/reasoning set off|minimal|low|medium|high
/reasoning clear

/busy
/busy set steer|followup
/busy steering all|one-at-a-time
/busy followup all|one-at-a-time

/queue
/queue set cap <n>
/queue set drop new|old|summarize
/queue set debounce <ms>
/queue set dedupe <ms>
/queue clear
```

## CLI

```bash
mom [options] <working-directory>

Options:
  --sandbox=host
  --sandbox=docker:<name>
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `MOM_TELEGRAM_BOT_TOKEN` | Telegram bot token from BotFather |
| `MOM_TELEGRAM_TRIGGER_MODE` | Optional: `mentions` (default) or `all` for group trigger behavior |
| `MOM_TELEGRAM_REPLAY_PENDING` | Optional: `true/1` to replay pending updates on startup (default drains backlog) |
| `ANTHROPIC_API_KEY` | Optional Anthropic API key |

## Notes

- Files are stored under the provided workspace directory.
- Each Telegram chat gets its own channel directory.
- In private chats, partial response streaming uses Telegram message drafts when available; other chats use coalesced message edits.
- Use Docker sandbox mode unless you intentionally want host execution.
- See `MIGRATION.md` for Slack→Telegram parity details.

## Development

```bash
cd /home/deymos/clones/mom-telegram
npm run dev
```
