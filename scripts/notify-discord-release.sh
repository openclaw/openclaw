#!/usr/bin/env bash
set -Eeuo pipefail

trap 'echo "::warning::Discord release notification failed or is unconfirmed. Check Discord before retrying; do not republish."' ERR
: "${TOKEN:?Set the TIDECLAW_DISCORD_BOT_TOKEN secret}"
version="${RELEASE_TAG#v}"

post_message() {
  curl -fsS --connect-timeout 10 --max-time 30 --retry 2 --retry-max-time 90 \
    -H "Authorization: Bot $TOKEN" -H 'Content-Type: application/json' \
    --data @- "https://discord.com/api/v10/channels/$1/messages" |
    jq -er '.id | strings | select(test("^[0-9]+$"))'
}

case "$NPM_DIST_TAG:$version" in
  beta:*-beta.*) channel=beta ;;
  latest:*) channel=stable ;;
  extended-stable:*) channel='extended stable' ;;
  *) echo 'Unsupported release channel.' >&2; exit 1 ;;
esac
[[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+|-[0-9]+)?$ ]]
digest=$(printf '%s' "$version" | sha256sum)

if [[ "$NOTIFICATION_KIND" == npm ]]; then
  [[ "$MAINTAINERS_CHANNEL" =~ ^[0-9]+$ ]]
  jq -n --arg content "OpenClaw $channel release v$version is live on npm!" \
    --arg nonce "npm-${digest:0:20}" \
    '{content: $content, allowed_mentions: {parse: []}, nonce: $nonce, enforce_nonce: true}' |
    post_message "$MAINTAINERS_CHANNEL" >/dev/null
  exit 0
fi

[[ "$NOTIFICATION_KIND" == beta && "$channel" == beta ]]
clawtributors="${DISCORD_CLAWTRIBUTORS_CHANNEL_ID:?Set the DISCORD_CLAWTRIBUTORS_CHANNEL_ID variable}"
feedback="${DISCORD_RELEASE_FEEDBACK_THREAD_ID:?Set the DISCORD_RELEASE_FEEDBACK_THREAD_ID variable}"
beta_role="${DISCORD_BETA_ROLE_ID:?Set the DISCORD_BETA_ROLE_ID variable}"
[[ "$clawtributors" =~ ^[0-9]+$ && "$feedback" =~ ^[0-9]+$ && "$beta_role" =~ ^[0-9]+$ ]]
printf -v content '%s\n' \
  "<@&$beta_role>  \`$version\` is live!" \
  "" \
  "Give it a spin and post any feedback here!: <#$feedback>" \
  "" \
  "If you're not already on the beta channel, you can switch to it using \`openclaw update --channel beta\`, or by going to Settings -> Updates (/settings/updates) -> Release Channel -> \`Beta\` in the Control UI" \
  "" \
  "_if you're using the dev channel you may have issues downgrading if your current sqlite schema version is higher_"
content="${content%$'\n'}"
message_id=$(jq -n --arg content "$content" --arg role "$beta_role" --arg nonce "beta-${digest:0:20}" \
  '{content: $content, allowed_mentions: {parse: [], roles: [$role]}, nonce: $nonce, enforce_nonce: true}' |
  post_message "$clawtributors")
printf 'Beta announcement: https://discord.com/channels/1456350064065904867/%s/%s\n' "$clawtributors" "$message_id"
jq -n --arg channel "$clawtributors" --arg message "$message_id" --arg nonce "fwd-${digest:0:20}" \
  '{message_reference: {type: 1, channel_id: $channel, message_id: $message}, allowed_mentions: {parse: []}, nonce: $nonce, enforce_nonce: true}' |
  post_message "$feedback" >/dev/null
