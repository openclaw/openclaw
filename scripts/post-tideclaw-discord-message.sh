#!/usr/bin/env bash
set -euo pipefail

: "${TOKEN:?Set the TIDECLAW_DISCORD_BOT_TOKEN secret}"
[[ "$1" =~ ^[0-9]+$ ]]
timeout_seconds() {
  local value=""
  if [[ -n "${OPENCLAW_TIMEOUTS:-}" ]]; then
    value="$(jq -enr --arg key "$1" 'env.OPENCLAW_TIMEOUTS | fromjson | objects | .[$key] | numbers | select(. == floor and . > 0 and . <= 2147000000) | . / 1000 | ceil' 2>/dev/null)" || value=""
  fi
  printf '%s\n' "${value:-$2}"
}
curl -fsS --connect-timeout "$(timeout_seconds release.notify-connect 10)" --max-time "$(timeout_seconds release.notify-request 30)" --retry 3 --retry-max-time "$(timeout_seconds release.notify-retry 90)" \
  -H "Authorization: Bot $TOKEN" -H 'Content-Type: application/json' \
  --data @- "https://discord.com/api/v10/channels/$1/messages" |
  jq -er '.id | strings | select(test("^[0-9]+$"))'
