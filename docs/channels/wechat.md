---
summary: "WeChat channel setup through the external openclaw-weixin plugin"
read_when:
  - You want to connect OpenClaw to WeChat or Weixin
  - You are installing or troubleshooting the openclaw-weixin channel plugin
title: "WeChat"
---

OpenClaw connects to WeChat through `@tencent-weixin/openclaw-weixin`, an external
plugin maintained by Tencent. It supports direct chats and media, not group chats.

<a id="naming" />

Use the channel id `openclaw-weixin` in CLI commands and config paths. `weixin` and
`wechat` work as aliases.

<a id="how-it-works" />

## Install

Quick install:

```bash
npx -y @tencent-weixin/openclaw-weixin-cli install
```

Manual install:

```bash
openclaw plugins install "@tencent-weixin/openclaw-weixin"
openclaw plugins enable openclaw-weixin
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect)
and start the Gateway if it is offline.

## Login

Run QR login on the same machine that runs the Gateway:

```bash
openclaw channels login --channel openclaw-weixin
```

Scan the QR code with WeChat on your phone and confirm the login. The plugin saves
its credentials in the OpenClaw state directory (`~/.openclaw` by default).

To add another WeChat account, run the same login command again. For multiple
accounts, isolate direct-message sessions by account, channel, and sender:

```bash
openclaw config set session.dmScope per-account-channel-peer
```

## Access control

<Warning>
Version `2.4.8` does not support OpenClaw [pairing](/channels/pairing). You cannot
approve or revoke DM access with `openclaw pairing`.
</Warning>

Version `2.4.8` decides who can chat from its own allowlist file:

- If the file lists users, only they can chat.
- If the file is empty, only the person who scanned the login QR can chat.
- If neither gives a user ID, anyone who messages the bot can chat.

`openclaw doctor --fix` moves that file into OpenClaw's database, so senders you
approved earlier can lose access.

If you need pairing, [disable the plugin](/channels/wechat#troubleshooting) until a
version that supports it is available.

## Compatibility

The package declares these OpenClaw requirements:

| Plugin version | Declared OpenClaw requirement | npm tag  |
| -------------- | ----------------------------- | -------- |
| `2.4.8`        | `>=2026.5.12`                 | `latest` |
| `1.x`          | `>=2026.1.0 <2026.3.22`       | `legacy` |

If the plugin reports that your OpenClaw version is too old, either update
OpenClaw or install the legacy plugin line:

```bash
openclaw plugins install @tencent-weixin/openclaw-weixin@legacy
```

If startup reports that `openclaw/plugin-sdk/channel-runtime` is not exported,
update the plugin to 2.4.8:

```bash
openclaw plugins update @tencent-weixin/openclaw-weixin@2.4.8
```

<a id="sidecar-process" />

## Troubleshooting

Check install and status:

```bash
openclaw plugins list
openclaw channels status --probe
openclaw --version
```

If the channel shows as installed but does not connect, enable it and inspect the
running plugin:

```bash
openclaw plugins enable openclaw-weixin
openclaw plugins inspect openclaw-weixin --runtime --json
```

If the Gateway restarts repeatedly after enabling WeChat, update both OpenClaw and
the plugin:

```bash
npm view @tencent-weixin/openclaw-weixin version
openclaw plugins install "@tencent-weixin/openclaw-weixin" --force
openclaw gateway restart
```

If startup reports that the installed plugin package `requires compiled runtime
output for TypeScript entry`, that plugin release is broken. Disable the plugin
until a fixed release is available.

Temporary disable:

```bash
openclaw plugins disable openclaw-weixin
```

## Related docs

- Channel overview: [Chat Channels](/channels)
- Pairing: [Pairing](/channels/pairing)
- Channel routing: [Channel routing](/channels/channel-routing)
- External package: [@tencent-weixin/openclaw-weixin](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)
