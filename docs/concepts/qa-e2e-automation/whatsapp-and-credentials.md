---
doc-schema-version: 1
summary: "The WhatsApp QA lane and the shared Convex credential pool used by the real-transport lanes."
read_when:
  - You are running the WhatsApp QA lane
  - You are leasing QA credentials from the Convex pool
title: "WhatsApp QA and credentials"
---

## WhatsApp QA

```bash
pnpm openclaw qa whatsapp
```

Uses two dedicated WhatsApp Web accounts: a driver account controlled by the QA
harness, and the account under test (SUT), run by a child OpenClaw Gateway through
the bundled WhatsApp plugin.

Required env when `--credential-source env`:

- `OPENCLAW_QA_WHATSAPP_DRIVER_PHONE_E164`
- `OPENCLAW_QA_WHATSAPP_SUT_PHONE_E164`
- `OPENCLAW_QA_WHATSAPP_DRIVER_AUTH_ARCHIVE_BASE64`
- `OPENCLAW_QA_WHATSAPP_SUT_AUTH_ARCHIVE_BASE64`

Optional:

- `OPENCLAW_QA_WHATSAPP_GROUP_JID` enables group scenarios such as
  `whatsapp-mention-gating`, `whatsapp-group-pending-history-context`,
  `whatsapp-broadcast-group-fanout`, `whatsapp-group-activation-always`,
  `whatsapp-group-reply-to-bot-triggers`, group action/media/poll scenarios,
  and `whatsapp-group-allowlist-block`.

WhatsApp scenarios (`qa/scenarios/channels/whatsapp-*.yaml`):

- **Baseline and group gating:** `whatsapp-canary`, `whatsapp-pairing-block`,
  `whatsapp-mention-gating`, `whatsapp-group-pending-history-context`,
  `whatsapp-group-activation-always`, `whatsapp-group-reply-to-bot-triggers`,
  `whatsapp-top-level-reply-shape`, `whatsapp-restart-resume`,
  `whatsapp-group-allowlist-block`.
- **Access control:** `whatsapp-access-control-dm-open`,
  `whatsapp-access-control-dm-disabled`, `whatsapp-access-control-group-open`,
  `whatsapp-access-control-group-disabled`.
- **Native commands:** `whatsapp-help-command`, `whatsapp-status-command`,
  `whatsapp-commands-command`, `whatsapp-tools-compact-command`,
  `whatsapp-whoami-command`, `whatsapp-context-command`,
  `whatsapp-native-new-command`.
- **Replies and final output:** `whatsapp-tool-only-usage-footer`,
  `whatsapp-reply-to-message`, `whatsapp-group-reply-to-message`,
  `whatsapp-reply-to-mode-batched`, `whatsapp-reply-context-isolation`,
  `whatsapp-reply-delivery-shape`, `whatsapp-stream-final-message-accounting`.
- **Agent-chosen actions:** `whatsapp-agent-message-action-react`,
  `whatsapp-agent-message-action-upload-file`,
  `whatsapp-group-agent-message-action-react`,
  `whatsapp-group-agent-message-action-upload-file`.
- **Group fanout:** `whatsapp-broadcast-group-fanout` expects one mentioned group
  message to get separate replies from `main` and `qa-second`.
- **Inbound media and structured messages:** `whatsapp-inbound-image-caption`,
  `whatsapp-audio-preflight`, `whatsapp-inbound-structured-messages`,
  `whatsapp-group-audio-gating`, `whatsapp-inbound-reaction-no-trigger`.
- **Direct Gateway calls:** `whatsapp-outbound-media-matrix`,
  `whatsapp-outbound-document-preserves-filename`, `whatsapp-outbound-poll`,
  `whatsapp-outbound-send-serialization`, `whatsapp-group-outbound-media`,
  `whatsapp-group-outbound-poll`, `whatsapp-message-actions`.
- **Native approvals:** `whatsapp-approval-exec-deny-native`,
  `whatsapp-approval-exec-native`, `whatsapp-approval-exec-reaction-native`,
  `whatsapp-approval-exec-group-reaction-native`,
  `whatsapp-approval-plugin-native`.
- **Status reactions:** `whatsapp-status-reactions`,
  `whatsapp-status-reaction-lifecycle`.

`mock-openai` uses the real WhatsApp transport and mocks only the model output.
`live-frontier` skips scenarios that need the mock lane. A scenario YAML selects its
implementation with `execution.config.whatsappScenario`.

Each result names its posture: `user-path`, `direct-gateway`, or
`native-approval`. Direct Gateway checks bypass the model, so they do not prove
that a user prompt makes the agent choose the same action. Use the agent-chosen
action scenarios for that. Message content is redacted by default.

Output artifacts:

- `qa-suite-report.md`
- `qa-suite-summary.json`
- `qa-evidence.json` - evidence entries for the live transport checks.

## Convex credential pool

The Buzz, Discord, Slack, Telegram, and WhatsApp lanes can lease credentials from
a shared Convex pool instead of per-lane environment variables. Pass
`--credential-source convex` or set `OPENCLAW_QA_CREDENTIAL_SOURCE=convex`. Each
run holds an exclusive lease and releases it when it ends. For the variables
themselves, see the
[Channel QA reference](/concepts/qa-e2e-automation/channel-qa-reference) and
[Slack QA](/concepts/qa-e2e-automation/slack-qa).

To run the Slack, Discord, or Telegram lane on an AWS Pond Linux lease that only
you use, prepare the checkout and dependencies first, without credentials. Then
run the lane from Gateway-hosted exec in the checkout that claimed the lease:

```bash
bash scripts/qa/pond-convex.sh "$lease" slack --doctor
```

The usual lane arguments work. The Gateway supplies the protected CI credential
only to its Convex host. Plain environment forwarding cannot do that. Stop the box
after the run.

### Failures and cleanup

- Each CLI command that the suite runs has a two-minute limit.
- If the Gateway connection drops after a request was sent, the suite does not send it again, because the Gateway may have accepted it. Check the resulting state before you repeat the action.
- If the suite cannot confirm that its Gateway stopped, it reports a cleanup failure and keeps the runtime directory and the credential lease. Inspect the reported process group and runtime directory before you reuse those credentials.
- A cleanup error can leave isolated runtime or auth state on disk, even when the Gateway stopped. The report names what went wrong.

### Payload shapes

Payload shapes the broker validates on `admin/add`:

- Buzz (`kind: "buzz"`): `{ relayUrl: string, roomId: string,
  driverPrivateKey: string, sutPrivateKey: string, driverAuthTag?: string,
  sutAuthTag?: string }` - `relayUrl` must use `wss://`, with `ws://` allowed only
  for loopback relays; `roomId` must be a channel UUID, and the identities must
  be distinct.
- Discord (`kind: "discord"`): `{ guildId: string, channelId: string,
  driverBotToken: string, sutBotToken: string, sutApplicationId: string,
  voiceChannelId?: string }`.
- Telegram (`kind: "telegram"`): `{ groupId: string, driverToken: string,
  sutToken: string }` - `groupId` must be a numeric chat-id string.
- WhatsApp (`kind: "whatsapp"`): `{ driverPhoneE164: string, sutPhoneE164:
  string, driverAuthArchiveBase64: string, sutAuthArchiveBase64: string,
  groupJid?: string }` - phone numbers must be distinct E.164 strings.

For Slack (`kind: "slack"`), use `{ channelId: string, driverBotToken: string,
sutBotToken: string, sutAppToken: string }`, with a channel id like `Cxxxxxxxxxx`.
The Slack runner checks this shape, not the broker. See
[Setting up the Slack workspace](/concepts/qa-e2e-automation/slack-qa#setting-up-the-slack-workspace).

For the broker environment variables and endpoints, see
[Testing → Shared Telegram credentials via Convex](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/qa-runners.md#shared-telegram-credentials-via-convex-v1).
