#!/data/data/com.termux/files/usr/bin/bash






SERVER="${OPENCLAW_SERVER:-openclaw-host}"

timeout_ms() {
  local value=""
  if [[ -n "${OPENCLAW_TIMEOUTS:-}" ]]; then
    value="$(jq -enr --arg key "$1" 'env.OPENCLAW_TIMEOUTS | fromjson | objects | .[$key] | numbers | select(. == floor and . > 0 and . <= 2147000000) | floor' 2>/dev/null)" || value=""
  fi
  printf '%s\n' "${value:-$2}"
}
connect_ms="$(timeout_ms termux.ssh-connect 5000)"
STATUS=$(ssh -o "ConnectTimeout=$(((connect_ms + 999) / 1000))" "$SERVER" '$HOME/openclaw/scripts/claude-auth-status.sh simple' 2>&1)

case "$STATUS" in
    OK)
        termux-toast -s "Auth OK"
        ;;
    *EXPIRING*)
        termux-vibrate -d 100
        termux-toast "Auth expiring soon - tap again if needed"
        ;;
    *EXPIRED*|*MISSING*)
        termux-vibrate -d 200
        termux-toast "Auth expired - opening console..."
        termux-open-url "https://console.anthropic.com/settings/api-keys"
        sleep 2
        termux-notification -t "OpenClaw Re-Auth" -c "After getting key, run: ssh $SERVER '~/openclaw/scripts/mobile-reauth.sh'" --id openclaw-auth
        ;;
    *)
        termux-toast "Connection error"
        ;;
esac
