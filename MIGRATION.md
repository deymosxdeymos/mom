# Migration Notes: `pi-mono/packages/mom` (Slack) → `mom-telegram`

This repo is a Telegram port of the original Slack-based mom package.

## What stayed the same

- Agent runtime and tool loop (`bash`, `read`, `write`, `edit`, `attach`)
- Workspace layout per chat (`log.jsonl`, `context.jsonl`, `attachments`, `skills`, memory)
- Events system (`events/*.json` immediate / one-shot / periodic)
- Stop/cancel behavior (`stop` / `/stop`)
- Sandbox modes (`host` / `docker:<container>`)

## What changed

- Transport is Telegram polling (`getUpdates`) instead of Slack Socket Mode.
- Main token is now:
  - `MOM_TELEGRAM_BOT_TOKEN`
- Optional Telegram behavior vars:
  - `MOM_TELEGRAM_TRIGGER_MODE=mentions|all` (default: `mentions`)
  - `MOM_TELEGRAM_REPLAY_PENDING=true|false` (default: `false`; backlog drained)

## Platform differences (expected)

1. **No Slack-style history backfill**
   - Original Slack mom queried workspace/channel history APIs on startup.
   - Telegram Bot API does not provide equivalent full historical access for bots.

2. **No `--download` Slack export mode**
   - Original `downloadChannel` utility was Slack-specific.
   - Removed in Telegram port.

3. **Thread semantics differ**
   - Slack threads vs Telegram `reply_to_message_id`.

## Reliability improvements in Telegram port

- Serialized write queue for Telegram writes (send/edit/delete/upload)
- Retry-after handling for Telegram rate limits (429)

## Auth

Mom still uses pi auth storage path for model credentials:

- `~/.pi/mom/auth.json`

Common setup:

```bash
mkdir -p ~/.pi/mom
ln -sfn ~/.pi/agent/auth.json ~/.pi/mom/auth.json
```
