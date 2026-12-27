#!/usr/bin/env bash
set -euo pipefail

: "${TOKEN:?Set the TIDECLAW_DISCORD_BOT_TOKEN secret}"
[[ "$1" =~ ^[0-9]+$ ]]
curl -fsS --connect-timeout 10 --max-time 30 --retry 3 --retry-max-time 90 \
  -H "Authorization: Bot $TOKEN" -H 'Content-Type: application/json' \
  --data @- "https://discord.com/api/v10/channels/$1/messages" |
  jq -er '.id | strings | select(test("^[0-9]+$"))'
