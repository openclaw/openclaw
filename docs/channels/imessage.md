---
summary: "Native iMessage support via imsg (JSON-RPC over stdio), with private API actions for replies, tapbacks, effects, polls, attachments, and group management. Preferred for new OpenClaw iMessage setups when host requirements fit."
read_when:
  - Setting up iMessage support
  - Debugging iMessage send/receive
title: "iMessage"
---

<Note>
Run the Gateway and `imsg` on the same Mac, signed in to Messages. If your Gateway runs elsewhere, set `channels.imessage.cliPath` to an [SSH wrapper](/channels/imessage/setup#quick-setup) that runs `imsg` on the Mac.

Coming from BlueBubbles? It is not supported. Follow [Coming from BlueBubbles](/channels/imessage-from-bluebubbles).
</Note>

OpenClaw uses the `imsg` command-line tool and needs no separate server or port. Basic setup sends and receives text and media. Replies, tapbacks, effects, polls, and group actions also need the [private API](/channels/imessage/private-api), which requires disabling System Integrity Protection.

Messages missed while the Gateway was down are [recovered automatically](/channels/imessage/messaging#inbound-recovery-after-a-bridge-or-gateway-restart).

<CardGroup cols={3}>
  <Card title="Setup" icon="rocket" href="/channels/imessage/setup">
    Install the plugin, set up `imsg`, and grant the macOS permissions.
  </Card>
  <Card title="Private API" icon="wand-sparkles" href="/channels/imessage/private-api">
    Disable SIP, inject the helper, and unlock the native actions.
  </Card>
  <Card title="Troubleshooting" icon="wrench" href="/channels/troubleshooting#imessage">
    Fixes for silent inbound, ignored chats, and failed attachments.
  </Card>
</CardGroup>

## What each page covers

- <a id="install-the-plugin" /><a id="quick-setup" /><a id="requirements-and-permissions-(macos)" /><a id="requirements-and-permissions-macos" /><a id="local-mac-fast-path" /><a id="install-and-verify-imsg" /><a id="configure-openclaw" /><a id="start-gateway" /><a id="approve-first-dm-pairing-default-dmpolicy" /><a id="remote-mac-over-ssh" /><a id="ssh-wrapper-sends-fail-with-appleevents-1743" />[iMessage setup](/channels/imessage/setup) — install the plugin, set up `imsg` on the Messages Mac, and grant Full Disk Access and Automation.
- <a id="enabling-the-imsg-private-api" /><a id="setup" /><a id="when-sip-stays-enabled" />[Enabling the imsg private API](/channels/imessage/private-api) — the SIP and library-validation procedure, helper injection, and what stays available when SIP stays on.
- <a id="access-control-and-routing" /><a id="acp-conversation-bindings" /><a id="config-writes" /><a id="dm-policy" /><a id="group-policy-%2B-mentions" /><a id="sessions-and-deterministic-replies" />[iMessage access control and routing](/channels/imessage/access-control) — DM and group policy, mention gating, per-group prompts, ACP bindings, and config writes.
- <a id="deployment-patterns" /><a id="dedicated-bot-macos-user-separate-imessage-identity" /><a id="remote-mac-over-tailscale-example" /><a id="multi-account-pattern" /><a id="direct-message-history" />[iMessage deployment patterns](/channels/imessage/deployment) — dedicated bot macOS user, remote Mac over Tailscale, multi-account, and DM history.
- <a id="media%2C-chunking%2C-and-delivery-targets" /><a id="media-chunking-and-delivery-targets" /><a id="attachments-and-media" /><a id="outbound-text-and-chunking" /><a id="addressing-formats" />[iMessage media and attachments](/channels/imessage/media) — attachment ingestion and staging, outbound chunking, and delivery target formats.
- <a id="private-api-actions" /><a id="available-actions" /><a id="message-ids" /><a id="capability-detection" /><a id="read-receipts-and-typing" /><a id="inbound-tapbacks" /><a id="approval-polls-and-reactions" /><a id="question-reactions-1-2-3-4" />[iMessage private API actions](/channels/imessage/rich-messages) — tapbacks, threaded replies, effects, native polls, approval controls, and agent questions.
- <a id="coalescing-split-send-dms-command--url-in-one-composition" /><a id="coalescing-split-send-dms-(command-%2B-url-in-one-composition)" /><a id="inbound-recovery-after-a-bridge-or-gateway-restart" /><a id="operator-visible-signal" /><a id="migration" /><a id="coalescing-split-send-dms-command-+-url-in-one-composition" />[iMessage message behavior](/channels/imessage/messaging) — split-send DM coalescing and automatic inbound recovery after a restart.
- <a id="troubleshooting" /><a id="imsg-not-found-or-rpc-unsupported" /><a id="messages-send-but-inbound-imessages-do-not-arrive" /><a id="gateway-is-not-running-on-macos" /><a id="dms-are-ignored" /><a id="group-messages-are-ignored" /><a id="remote-attachments-fail" /><a id="macos-permission-prompts-were-missed" />[iMessage troubleshooting](/channels/troubleshooting#imessage) — symptom-first fixes for send, receive, permissions, and remote attachments.

<a id="configuration-reference-pointers" />

## Related

<CardGroup cols={2}>
  <Card title="Channels Overview" icon="list" href="/channels">
    All supported channels.
  </Card>
  <Card title="Coming from BlueBubbles" icon="right-left" href="/channels/imessage-from-bluebubbles">
    Config translation table and step-by-step cutover.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    DM authentication and pairing flow.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="/tools/reactions">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group chat behavior and mention gating.
  </Card>
  <Card title="Channel routing" icon="route" href="/channels/channel-routing">
    Session routing for messages.
  </Card>
  <Card title="Configuration reference" icon="sliders" href="/gateway/config-channels#imessage">
    Full iMessage field reference.
  </Card>
  <Card title="RPC adapters" icon="plug" href="/reference/rpc">
    The line-delimited JSON-RPC stdio protocol OpenClaw speaks to `imsg rpc`.
  </Card>
  <Card title="macOS VMs" icon="display" href="/install/macos-vm">
    Run OpenClaw in a sandboxed macOS VM, local or hosted, when you want iMessage isolated from your main Mac.
  </Card>
</CardGroup>
