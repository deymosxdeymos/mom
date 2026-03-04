#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ -f .env.local ]; then
	set -a
	# shellcheck disable=SC1091
	source .env.local
	set +a
fi

if [ -z "${MOM_TELEGRAM_BOT_TOKEN:-}" ]; then
	echo "MOM_TELEGRAM_BOT_TOKEN is missing. Set it in .env.local" >&2
	exit 1
fi

node dist/main.js "$@"
