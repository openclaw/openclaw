---
name: whatsapp-channel-setup
description: When enabling or repairing OpenClaw WhatsApp, install the compatible plugin, link WhatsApp Web by QR, preserve access controls, and verify pairing.
---

# WhatsApp channel setup

1. Inspect current channel and plugin state before changing anything:
   - openclaw channels list --all
   - openclaw channels status
   - openclaw config get channels --json
   - openclaw config schema --json | jq '.properties.channels.properties.whatsapp'
     Preserve existing policies and allowlists because linking a phone must not broaden message access.

2. Install the WhatsApp plugin at the OpenClaw-compatible version:
   openclaw plugins install @openclaw/whatsapp
   Accept the compatible version selected by OpenClaw rather than forcing a newer incompatible plugin.

3. Configure WhatsApp with dmPolicy=pairing and groupPolicy=allowlist, and use international E.164 phone numbers in allowFrom/groupAllowFrom because WhatsApp admission identifies senders by phone number or group JID.

4. Start the QR login interactively:
   openclaw channels login --channel whatsapp
   On a remote/headless gateway, expose the live terminal or another reliable private view before login because the QR expires and screenshots/chat attachments may arrive too late.

5. Have the operator scan the QR in WhatsApp under Settings -> Linked devices -> Link a device, then collect the login command's completion output. Do not claim pairing from QR display alone; require a connected/linked status.

6. Verify the linked account:
   - openclaw channels status --probe --channel whatsapp
   - confirm credentials exist only under ~/.openclaw/credentials/whatsapp/<accountId>/
   - confirm the account is connected before sending anything.

7. In pairing mode, have the operator send the first WhatsApp DM, then inspect pending requests with openclaw pairing list whatsapp and approve only the intended sender with openclaw pairing approve whatsapp <CODE>. Keep the allowlist restrictive because QR linking authenticates the phone, not every sender.

8. Prove delivery only after the connection and sender authorization pass: run one dry-run, then exactly one clearly labeled test message to a verified E.164 target. Do not resend when delivery is queued or uncertain.

9. Record the reproducible setup and verification in the relevant Obsidian note without storing QR payloads, session credentials, phone secrets, or raw chat history.
