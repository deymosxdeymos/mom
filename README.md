# mom (Master Of Mischief)

A Telegram bot powered by an LLM that can execute bash commands, read/write files, and interact with your development environment.

## Features

- Telegram integration (DMs + group mentions/replies)
- Configurable trigger mode for groups (`mentions` or `all`)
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
  -v $(pwd)/data:/workspace \
  alpine:latest \
  tail -f /dev/null

# Run mom
mom --sandbox=docker:mom-sandbox ./data
```

Then DM your bot in Telegram, or mention/reply to it in a group.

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
- Use Docker sandbox mode unless you intentionally want host execution.
- See `MIGRATION.md` for Slack→Telegram parity details.

## Node snapshot (experimental)

You can build a Node startup snapshot blob and run mom from it.

```bash
npm run snapshot:build
npm run snapshot:run -- --sandbox=docker:mom-sandbox ./data
```

Notes:
- Build the snapshot from the same project root where you'll run it.
- Keep env vars (e.g. `MOM_TELEGRAM_BOT_TOKEN`) set at runtime as usual.

## Development

```bash
cd /home/deymos/clones/mom-telegram
npm run dev
```
