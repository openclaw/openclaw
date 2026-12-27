---
name: telegram-channel-setup
description: When adding or repairing Telegram bots, securely configure the token, preserve pairing controls, and prove the bot connection.
---

# Telegram channel setup

1. Inspect the current state before changing it:
   `openclaw channels list --all`, `openclaw channels status`, and `openclaw config get channels --json`. Preserve existing `dmPolicy`, `groupPolicy`, and approved allowlists because channel setup must not broaden access.

2. Separate the BotFather token from the destination chat ID before configuring anything: a destination is a human DM or group/channel chat ID, while a BotFather token normally contains a colon (`bot_id:secret`). Reject numeric-only, colonless, whitespace-containing, or visibly truncated token candidates before storing, because Telegram otherwise returns misleading unauthorized/404 results. If the token is copied from Telegram UI, use the message's copy action rather than selecting displayed text, because Telegram may render the middle as `…`; never OCR, scrape, echo, or log the secret. Confirm the selected BotFather bot username before accepting the token when multiple bots are present. Reject numeric-only or colonless token candidates before storing them, and reject truncated values containing `…`, because Telegram will otherwise produce misleading unauthorized/404 results. Treat the bot ID returned by `getMe` as bot identity only, never as a recipient or `allowFrom` value.

3. Accept credentials supplied by the verified owner only through one protected SecretRef/configuration flow, never by echoing them, logging them, placing them in argv, or writing them to notes. Prefer the masked local setup; when using the protected flow, request `TELEGRAM_BOT_TOKEN` with exact egress host `api.telegram.org`, because the value must go directly from the human prompt into the protected store. If the operator prefers CLI entry, use `openclaw secrets store set --kind secret --allow-host api.telegram.org TELEGRAM_BOT_TOKEN --value-file -` and let the operator finish stdin; never use `--value`, shell variables, or a token argument.

4. After storing a new token, bind the same SecretRef to both the active account path and the global Telegram path when both are present, reload secrets, and probe `getMe`; do not treat a stored SecretRef or a pending prompt as proof that the running channel uses it. If `getMe` still returns `404 unauthorized`, stop repeating secret requests and verify the exact BotFather source, full token copy, and selected bot before asking again, because repeated writes cannot validate a hidden value. Preserve other accounts until the active account passes, then clean stale unauthorized accounts only when explicitly requested.

5. Keep inbound access safe during setup: leave `dmPolicy` at `pairing` and `groupPolicy` at `allowlist` unless the operator explicitly requests a different policy. Use the numeric Telegram user ID, not the bot ID or username, when approving `allowFrom`.

6. Apply and reload the configuration with `openclaw secrets reload` when a SecretRef was used, then verify with `openclaw channels status --probe --channel telegram`. The success check is an enabled, configured Telegram account without an unauthorized/token error.

7. If status says configuration reload is deferred, do not repeatedly stop/start the channel; inspect `openclaw gateway status` and wait for active work to drain before using the operator-approved gateway restart path. Re-run the status probe after the gateway is healthy.

8. Prove delivery only after the account passes the token probe and the destination is independently validated. Treat `getMe`/the masked bot username as bot identity only; do not use the bot ID as the recipient, because Telegram returns `403 Forbidden: the bot can't send messages to the bot`. Have the human open the bot chat and send `/start` (or post in the target group/channel) so the real user/group chat ID is observable; do not infer it from the bot ID, phone number, or old configuration. Then use that known approved chat ID and first run `openclaw message send --channel telegram --target <chatId> --message "OpenClaw channel test — please ignore" --dry-run`, followed by exactly one clearly labeled test message. Do not resend when delivery is queued, pending, or uncertain; report the observed result without exposing the token.

9. To return a received image or file to the same Telegram chat, use the message tool with `action:"send"`, `channel:"telegram"`, `target:<numeric chat ID>`, `media:<local path>`, and `caption`; verify the tool result reports `ok:true` and the chat ID. Do not rely on a bare `chatId` field or an external conversation reference for media delivery.

10. If Telegram returns unauthorized or HTTP 404 from `getMe`, have the operator revoke the old token with BotFather and create a new one using `/revoke` and `/token`; replace the stored credential through the masked/local path, reload secrets, and probe again.
