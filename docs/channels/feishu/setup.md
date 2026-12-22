---
summary: "Feishu/Lark bot setup wizard and event delivery"
read_when:
  - Connecting a Feishu or Lark bot for the first time
  - Choosing between WebSocket and webhook event delivery
title: "Feishu setup"
sidebarTitle: "Setup"
---

## Quick start

<Note>
The Feishu plugin needs an OpenClaw version at least as new as its own. Run `openclaw update` before you install the current plugin.
</Note>

<Steps>
  <Step title="Run the channel setup wizard">
  ```bash
  openclaw channels login --channel feishu
  ```
  This installs the `@openclaw/feishu` plugin if it is missing, then walks through setup:

- **Manual setup**: paste an App ID and App Secret from Feishu Open Platform (`https://open.feishu.cn`) or Lark Developer (`https://open.larksuite.com`).
- **QR setup**: scan a QR code in the Feishu app to create a bot automatically. This flow locks DMs to your own account (`dmPolicy: "allowlist"` with your `open_id`).

The wizard also asks for the API domain (Feishu vs Lark) and the group policy. If the domestic Feishu mobile app does not react to the QR code, rerun setup and choose manual setup.
</Step>

  <Step title="Verify the channel after setup">
  <a id="after-setup-completes%2C-restart-the-gateway-to-apply-the-changes" />
  Config changes follow [hot reload](/gateway/configuration/hot-reload). Check that Feishu is ready:
  ```bash
  openclaw channels status --probe
  ```
  Start the Gateway if it is offline.
  </Step>
</Steps>

## Inbound durability

Messages (`im.message.receive_v1`) and document comments (`drive.notice.comment_add_v1`) are saved before the agent runs, so they survive a Gateway restart. Other events, such as reactions and meeting invitations, are not.

In webhook mode, a saved event gets a `200` response with the header `x-openclaw-delivery-accepted: durable`. A reverse proxy can check for it.

## Webhook delivery window

To block replayed callbacks, webhook mode rejects any callback whose `x-lark-request-timestamp` is more than one hour from the Gateway host's clock. Keep the host clock synchronized (NTP). The window is fixed and does not apply to WebSocket mode.
