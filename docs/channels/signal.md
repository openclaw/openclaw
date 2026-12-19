---
summary: "Signal support via signal-cli (native daemon or bbernhard container), setup paths, and number model"
read_when:
  - Setting up Signal support
  - Debugging Signal send/receive
title: "Signal"
---

Signal is a downloadable channel plugin (`@openclaw/signal`). The gateway talks to `signal-cli` over HTTP: either the native daemon (JSON-RPC + SSE) or the [bbernhard/signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) container (REST + WebSocket). OpenClaw does not embed libsignal.

## The number model (read this first)

- The gateway connects to a **Signal device**: the `signal-cli` account.
- Running the bot on **your personal Signal account** makes it ignore your own messages (loop protection).
- For "I text the bot and it replies," use a **separate bot number**.

## Quick setup

<Steps>
  <Step title="Pick a number">
    Use a **separate Signal number** for the bot (recommended).
  </Step>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/signal
    ```
    This installs from ClawHub and enables the plugin. Use `npm:@openclaw/signal` to install from npm. See [Plugins](/tools/plugin).
  </Step>
  <Step title="Run the guided setup">
    ```bash
    openclaw channels add
    ```
    When `signal-cli` is not on `PATH`, the wizard offers to install it: the native GraalVM build on Linux x86-64, Homebrew on macOS and other architectures. It then prompts for the bot number and `signal-cli` path.

    For non-interactive setup, `openclaw channels add --channel signal` accepts `--signal-number <e164>`, plus `--http-host <host>` and `--http-port <port>` for the daemon endpoint (default `127.0.0.1:8080`).

  </Step>
  <Step title="Link or register the account">
    - **QR link (fastest):** `signal-cli link -n "OpenClaw"`, then scan with Signal. See [Path A](#setup-path-a-link-existing-signal-account-qr).
    - **SMS registration:** dedicated number with captcha + SMS verification. See [Path B](#setup-path-b-register-dedicated-bot-number-sms-linux).

  </Step>
  <Step title="Verify and pair">
    ```bash
    openclaw channels status --probe
    ```
    Send a first DM and approve pairing: `openclaw pairing approve signal <CODE>`.
  </Step>
</Steps>

Minimal config:

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15551234567",
      transport: {
        kind: "managed-native",
        cliPath: "signal-cli",
      },
      dmPolicy: "pairing",
      allowFrom: ["+15557654321"],
    },
  },
}
```

Multi-account: use `channels.signal.accounts` with per-account config and optional `name`. Each named account owns its `transport` and does not inherit the top-level one; the top-level transport belongs only to the implicit `default` account. Shared keys follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).

Account keys use the normalized IDs shown by status (`Work Phone` runs as `work-phone`). If several keys normalize to the same ID, the exact key wins and Doctor reports the collision. Deletion refuses to remove an account when another stored key would then select a different identity, and names both keys. Legacy aliases without their own number keep their inherited behavior; Doctor cleans up unambiguous keys but refuses a rename that would activate previously ignored settings.

## What it is

- Replies always go back to Signal.
- DMs share the agent's main session; with default `session.groupScope: "per-group"`, groups are isolated (`agent:<agentId>:signal:group:<groupId>`).
- Signal can write config updates from `/config set|unset` (requires `commands.config: true`). Disable with `channels.signal.configWrites: false`.

## Setup path A: link existing Signal account (QR)

1. Install `signal-cli` (JVM or native build), or let `openclaw channels add` install it.
2. Link a bot account: `signal-cli link -n "OpenClaw"`, then scan the QR in Signal.
3. Configure Signal and start the gateway.

## Setup path B: register dedicated bot number (SMS, Linux)

Use this for a dedicated bot number instead of linking an existing Signal app account. Tested on Ubuntu 24.

1. Get a number that can receive SMS (or voice verification for landlines).
2. Install `signal-cli` on the gateway host:

```bash
VERSION=$(curl -Ls -o /dev/null -w %{url_effective} https://github.com/AsamK/signal-cli/releases/latest | sed -e 's/^.*\/v//')
curl -L -O "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux-native.tar.gz"
sudo tar xf "signal-cli-${VERSION}-Linux-native.tar.gz" -C /opt
sudo ln -sf /opt/signal-cli /usr/local/bin/
signal-cli --version
```

The JVM build (`signal-cli-${VERSION}.tar.gz`) needs a JRE. Keep `signal-cli` updated; old releases can break as Signal server APIs change.

3. Register and verify the number:

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register
```

If captcha is required (needs a browser):

- Open `https://signalcaptchas.org/registration/generate.html`.
- Complete the captcha and copy the `signalcaptcha://...` link target from "Open Signal".
- Run from the same external IP as the browser session when possible; captcha tokens expire quickly.
- Register and verify immediately:

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register --captcha '<SIGNALCAPTCHA_URL>'
signal-cli -a +<BOT_PHONE_NUMBER> verify <VERIFICATION_CODE>
```

4. Configure OpenClaw and verify. Config changes follow [hot reload](/gateway/configuration/hot-reload); restart the Gateway if you changed the service's `PATH` to find `signal-cli`.

```bash
openclaw doctor
openclaw channels status --probe
```

5. Pair your DM sender: message the bot number, then run `openclaw pairing approve signal <PAIRING_CODE>`. Save the bot number as a contact on your phone to avoid "Unknown contact".

<Warning>
Registering a phone number account with `signal-cli` can de-authenticate the main Signal app session for that number. Prefer a dedicated bot number, or use QR link mode to keep your existing phone app setup.
</Warning>

Upstream references: `https://github.com/AsamK/signal-cli` (README), `https://github.com/AsamK/signal-cli/wiki/Registration-with-captcha` (captcha), `https://github.com/AsamK/signal-cli/wiki/Linking-other-devices-(Provisioning)` (linking).

## External native daemon mode

To manage `signal-cli` yourself (slow JVM cold starts, container init, shared CPUs), run the daemon separately and point OpenClaw at it:

```bash
openclaw channels add --channel signal --signal-number +15551234567 \
  --http-url http://127.0.0.1:8080 --signal-transport external-native
```

```json5
{
  channels: {
    signal: {
      transport: {
        kind: "external-native",
        url: "http://127.0.0.1:8080",
      },
    },
  },
}
```

This skips auto-spawn and the startup wait. For a slow managed daemon, set `channels.signal.transport.startupTimeoutMs` instead.

## Managed daemon environment

A managed `signal-cli` daemon inherits only these Gateway environment variables: `PATH`, `HOME`, user, locale (`LANG`, `LC_*`), `TZ`, temp directories, `XDG_*`, Java launcher inputs (`JAVA_HOME`, `JAVA_OPTS`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `SIGNAL_CLI_OPTS`), `SIGNAL_CLI_CONFIG`, `SIGNAL_CLI_USER_AGENT`, native library paths (`LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`), and common Windows system variables. Provider keys, Gateway tokens and other secrets do not reach it.

Proxy and trust-store variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` in either case, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`) are not inherited. When any is set, the Gateway logs a one-time warning naming them (never values) and `openclaw doctor` reports the same.

`signal-cli` runs on the JVM, which reads proxy and trust-store settings from Java system properties. Pick one:

- Pass Java properties through `JAVA_TOOL_OPTIONS`:

  ```bash
  JAVA_TOOL_OPTIONS="-Dhttps.proxyHost=proxy.example -Dhttps.proxyPort=3128 -Dhttp.nonProxyHosts=localhost|127.0.0.1"
  ```

  For a private CA, add `-Djavax.net.ssl.trustStore=/path/to/truststore.p12 -Djavax.net.ssl.trustStoreType=PKCS12`.

- Point `channels.signal.transport.cliPath` at a wrapper script that sets what it needs, then runs `signal-cli "$@"`.
- Run the daemon yourself and use [external native daemon mode](#external-native-daemon-mode).

## Container mode (bbernhard/signal-cli-rest-api)

Use the [bbernhard/signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) Docker container instead of a native `signal-cli`:

```bash
openclaw channels add --channel signal --signal-number +15551234567 \
  --http-url http://signal-cli:8080 --signal-transport container
```

Requirements:

- The container **must** run with `MODE=json-rpc`. With `MODE=normal`, `/v1/about` looks healthy but `/v1/receive/{account}` will not upgrade to WebSocket, so the receive check fails.
- Register or link your Signal account inside the container before connecting OpenClaw.

```yaml
signal-cli:
  image: bbernhard/signal-cli-rest-api:latest
  environment:
    MODE: json-rpc
  ports:
    - "8080:8080"
  volumes:
    - signal-cli-data:/home/.local/share/signal-cli
```

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15551234567",
      transport: {
        kind: "container",
        url: "http://signal-cli:8080",
      },
    },
  },
}
```

`transport.kind` selects the protocol and process lifecycle:

| Value               | Behavior                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"managed-native"`  | Start native signal-cli and use JSON-RPC at `/api/v1/rpc` plus SSE at `/api/v1/events`; `url` may select a connection endpoint distinct from the daemon bind |
| `"external-native"` | Connect to an already-running native signal-cli daemon                                                                                                       |
| `"container"`       | Connect to bbernhard REST at `/v2/send` and WebSocket at `/v1/receive/{account}`                                                                             |

Setup and `openclaw doctor --fix` may probe an existing endpoint once to identify its kind. Runtime does not auto-detect or switch protocols.

Container mode supports sends, receives, attachments, typing indicators, read/viewed receipts, reactions, groups, and styled text where the container exposes matching APIs. Attachment downloads honor the same media byte limits as native mode. If the container stops answering WebSocket pings, OpenClaw reconnects; a quiet account alone never triggers a reconnect.

## Opt-in private UNIX socket

On POSIX systems, a managed native daemon can listen on a UNIX socket instead of HTTP, so other OS users on a shared host cannot control it. Set `transport.socketPath` to an absolute path (at most 103 UTF-8 bytes, no `.` or `..` segments):

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15555550123",
      transport: {
        kind: "managed-native",
        socketPath: "/home/user/.local/state/signal-private/daemon.sock",
      },
    },
  },
}
```

Rules:

- The socket's directory must belong to the Gateway OS user with mode `0700`. OpenClaw creates it if missing (when the parent exists) but does not repair permissions on existing directories.
- Symlink paths are rejected. On macOS, access-granting ACL entries for non-owners (including inheritable ones) are rejected. On Linux, ACLs are not inspected; choose a parent hierarchy without access-granting ACLs.
- Use a distinct socket path per account. Windows is not supported.
- `socketPath` requires `kind: "managed-native"` and cannot be combined with `url`, `httpHost`, or `httpPort`. Omit `receiveMode` or set it to `"manual"`.
- Socket connection or permission failures stop the transport; there is no HTTP fallback.

Without this opt-in, a loopback HTTP bind does not stop another local OS user from reaching the unauthenticated daemon. The socket separates OS users, not processes running as the same user or administrators. Signal pairing and allowlists remain separate message-access controls.

## Access control (DMs + groups)

DMs:

- Default `channels.signal.dmPolicy = "pairing"`: unknown senders get a pairing code (expires after 1 hour) and are ignored until approved with `openclaw pairing list signal` / `openclaw pairing approve signal <CODE>`. See [Pairing](/channels/pairing).
- UUID-only senders (from `sourceUuid`) are stored as `uuid:<id>` in `channels.signal.allowFrom`.

Groups (shared behavior: [Groups](/channels/groups)):

- `channels.signal.groupPolicy = open | allowlist | disabled`. If `channels.signal` is missing entirely, group checks use `allowlist` even when `channels.defaults.groupPolicy` is set.
- `channels.signal.groupAllowFrom` entries can be Signal group IDs (raw, `group:<id>`, or `signal:group:<id>`), sender phone numbers, `uuid:<id>` values, or `*`.
- `channels.signal.groups["<group-id>" | "*"]` overrides `requireMention`, `tools`, `toolsBySender`, `ingest`, and `includeOtherMembersHistoryImages`.
- A populated `channels.signal.accounts.<id>.groups` map replaces the channel-level `groups` map for that account (no merge, so a channel-level wildcard does not carry over). An empty account map still inherits the channel map.
- Allowlisting a group through `groupAllowFrom` does not disable mention gating. A configured `groups["<group-id>"]` entry processes every message unless `requireMention=true`.
- With `requireMention=true`, native @mentions match the bot account phone or `accountUuid`. Plain-text matching uses `agents.entries.*.groupChat.mentionPatterns`, then `messages.groupChat.mentionPatterns`, then patterns derived from the agent's `identity.name` and `identity.emoji`. An explicit `mentionPatterns: []` disables the text fallback but not native @mentions.
- Quote-only replies stay quiet in mention-gated groups. Set `channels.signal.implicitMentions.quotedBot: true` (or `channels.signal.accounts.<id>.implicitMentions.quotedBot`) to count an allowed sender's native reply to an OpenClaw message as a mention. OpenClaw must have a record of sending the quoted message from that account in that group; otherwise use an explicit @mention. `channels.defaults.implicitMentions.quotedBot: false` disables this for all Signal accounts.
- A message skipped by mention gating never starts a turn. It is kept in pending history only when `historyLimit` > 0. Set `ingest: true` on the group entry to also publish it to the `message:received` hook. A group without `ingest` falls back to the `"*"` entry, so an explicit `false` overrides a wildcard `true`. History and hook delivery are independent.

Mention-gated group with bounded context:

```json5
{
  channels: {
    signal: {
      account: "+15551234567",
      accountUuid: "bot-signal-uuid",
      groupPolicy: "allowlist",
      groupAllowFrom: ["group:<signal-group-id>"],
      historyLimit: 8,
      groups: {
        "<signal-group-id>": { requireMention: true },
      },
    },
  },
  messages: {
    groupChat: {
      mentionPatterns: ["\\bopenclaw\\b"],
    },
  },
}
```

Unaddressed messages stay in the pending history window. A later mention (native, text, or opted-in quote reply) can include recent photos from that sender, and a mention that replies to a photo can include that photo.

To include other members' photos in an unquoted mention, set `includeOtherMembersHistoryImages: true` on an exact group entry (the `"*"` entry cannot enable it; named accounts use `channels.signal.accounts.<id>.groups`). Default off.

OpenClaw reads up to four photos per mention, prioritizing the replied-to photo and looking back up to 30 minutes. It applies the account's [context visibility policy](/channels/groups#context-visibility-and-allowlists), `ignoreAttachments`, and the media size limit. View-once and disappearing images are excluded; unretrievable attachments stay as placeholders.

## How it works (behavior)

- Native mode: `signal-cli` runs as a daemon and the gateway reads events via SSE. Container mode: the gateway sends via REST and receives via WebSocket.
- Replies route back to the same number or group and include native Signal quote metadata when the backend accepts it; otherwise they send as normal messages.
- Configure quoting with `channels.signal.replyToMode = off | first | all | batched` or `channels.signal.replyToModeByChatType.direct/group`. Account-level values take precedence.
- Canceling a delivery stops later send attempts. A message already submitted to Signal is not recalled.

## Media + limits

- Outbound text is chunked to `channels.signal.textChunkLimit` (default 4000). Set `channels.signal.streaming.chunkMode="newline"` to split on blank lines first.
- Attachments are supported. Voice notes without `contentType` use the `signal-cli` filename as MIME fallback, so AAC voice memos still transcribe.
- Media cap: `channels.signal.mediaMaxMb` (default 8). `channels.signal.ignoreAttachments` skips media downloads.
- Group history: `channels.signal.historyLimit` (or `channels.signal.accounts.*.historyLimit`), falling back to `messages.groupChat.historyLimit` (default 50). `0` disables.

## Typing + read receipts

- Typing indicators are sent via `signal-cli sendTyping` and refreshed while a reply runs.
- With `channels.signal.sendReadReceipts: true`, OpenClaw forwards read receipts for allowed DMs. `signal-cli` does not expose read receipts for groups.

## Lifecycle status reactions

Set `messages.statusReactions.enabled: true` to show the shared queued/thinking/tool/compaction/done/error reactions on inbound turns. Group reactions target the original sender. Status reactions also need an ack reaction and a matching `messages.ackReactionScope` (`direct`, `group-all`, `group-mentions`, or `all`). Signal restores the initial ack reaction after done/error. `channels.signal.reactionLevel: "off"` disables them.

## Reactions (message tool)

Use `message action=react` with `channel=signal`.

- Targets: sender E.164 or UUID (`uuid:<id>` from pairing output, or a bare UUID).
- `messageId` is the Signal timestamp of the target message.
- Group reactions require `targetAuthor` or `targetAuthorUuid`.

```text
message action=react channel=signal target=uuid:123e4567-e89b-12d3-a456-426614174000 messageId=1737630212345 emoji=🔥
message action=react channel=signal target=+15551234567 messageId=1737630212345 emoji=🔥 remove=true
message action=react channel=signal target=signal:group:<groupId> targetAuthor=uuid:<sender-uuid> messageId=1737630212345 emoji=✅
```

Config:

- `channels.signal.actions.reactions`: enable/disable reaction actions (default true).
- `channels.signal.reactionLevel`: `off | ack | minimal | extensive` (default `minimal`). `off`/`ack` disables agent reactions (message tool `react` errors); `minimal`/`extensive` enables them and sets the guidance level.
- Per-account: `channels.signal.accounts.<id>.actions.reactions`, `channels.signal.accounts.<id>.reactionLevel`.

## Approval reactions

Signal exec and plugin approvals use the top-level `approvals.exec` and `approvals.plugin` blocks; there is no `channels.signal.execApprovals`. Use forwarding mode `session` or `both` for native reaction prompts.

- `👍` approves once.
- `👎` denies.
- Use `/approve <id> allow-always` when a request offers persistent approval.

Approval replies are handled even while an earlier turn is running; ordinary messages keep their order. Reaction approvals require explicit approvers from `channels.signal.allowFrom`, `channels.signal.defaultTo`, or the matching account fields. Without explicit approvers, direct same-chat exec prompts can still suppress the duplicate local `/approve` fallback; group approvals keep it visible.

<a id="question-reactions" />

## Agent questions

Signal does not expose the [`ask_user`](/tools/ask-user) tool. The agent asks in an ordinary message and you reply in plain text. Numbered reactions do not answer questions.

## Delivery targets (CLI/cron)

- DMs: `signal:+15551234567` (or plain E.164).
- UUID DMs: `uuid:<id>` (or bare UUID).
- Groups: `signal:group:<groupId>`.
- Usernames: `username:<name>` (if supported by your Signal account).

## Aliases

Aliases give stable names to recurring targets. They are OpenClaw config only and do not touch Signal contacts.

```json5
{
  channels: {
    signal: {
      aliases: {
        me: "+15557654321",
        jane: "uuid:123e4567-e89b-12d3-a456-426614174000",
        ops: "group:<groupId>",
      },
      defaultTo: "signal:me",
      accounts: {
        work: {
          aliases: {
            ops: "group:<workGroupId>",
          },
        },
      },
    },
  },
}
```

```bash
openclaw message send --channel signal --target signal:ops --message "Deployment is complete"
```

Per-account aliases inherit top-level aliases and can add or override names. `openclaw directory peers list --channel signal` and `openclaw directory groups list --channel signal` list configured aliases; the directory is config-backed and does not query Signal.

## Troubleshooting

Start with the [command ladder](/channels/troubleshooting#command-ladder) and `openclaw pairing list signal`.

- Daemon reachable but no replies: verify `account`, `transport.kind`, the transport URL, and receive mode.
- Event stream repeatedly closes: inspect the daemon or proxy; a healthy idle stream stays open.
- Signal missing from diagnostics: confirm `channels.signal.enabled: true`.

```bash
pgrep -af signal-cli
openclaw logs --plain --limit 500 | grep -i "signal" | tail -20
```

## Security notes

- `signal-cli` stores account keys locally (typically `~/.local/share/signal-cli/data/`). Back them up before server migration or rebuild.
- Keep `channels.signal.dmPolicy: "pairing"` unless you want broader DM access.
- Losing control of the number can complicate re-registration.

## Configuration reference (Signal)

All keys live under `channels.signal`; most also work per account under `channels.signal.accounts.<id>`. Full configuration: [Configuration](/gateway/configuration).

| Key                                                           | Type / values                                    | Default          | Description                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------ | ---------------- | --------------------------------------------------------------------------------------------------- |
| `enabled`                                                     | boolean                                          |                  | Enable/disable channel startup                                                                      |
| `account`                                                     | E.164 string                                     |                  | Bot account phone number                                                                            |
| `accountUuid`                                                 | string                                           |                  | Bot UUID for native @mention detection and loop protection                                          |
| `transport`                                                   | object                                           | managed native   | Account-owned transport                                                                             |
| `transport.kind`                                              | `managed-native \| external-native \| container` |                  | Protocol and lifecycle                                                                              |
| `transport.url`                                               | URL                                              |                  | Required for `external-native` and `container`; optional for `managed-native` connection endpoint   |
| `transport.cliPath`                                           | path                                             |                  | Managed-native `signal-cli` path                                                                    |
| `transport.configPath`                                        | path                                             |                  | Managed-native `signal-cli --config` directory                                                      |
| `transport.httpHost`, `transport.httpPort`                    | host, port                                       | `127.0.0.1:8080` | Managed-native daemon bind                                                                          |
| `transport.socketPath`                                        | absolute path                                    |                  | Managed-native [private UNIX socket](#opt-in-private-unix-socket)                                   |
| `transport.startupTimeoutMs`                                  | ms (1000–120000)                                 | `30000`          | Managed-native startup wait                                                                         |
| `transport.receiveMode`                                       | `on-start \| manual`                             |                  | Managed-native receive mode                                                                         |
| `transport.ignoreStories`                                     | boolean                                          |                  | Managed-native story toggle                                                                         |
| `ignoreAttachments`                                           | boolean                                          |                  | Skip inbound attachment downloads                                                                   |
| `sendReadReceipts`                                            | boolean                                          |                  | Forward read receipts for allowed DMs                                                               |
| `dmPolicy`                                                    | `pairing \| allowlist \| open \| disabled`       | `pairing`        | DM access                                                                                           |
| `allowFrom`                                                   | E.164 or `uuid:<id>`                             |                  | DM allowlist; `open` requires `"*"`. Signal has no usernames                                        |
| `aliases`                                                     | map                                              |                  | OpenClaw-side target aliases; account aliases merge with top-level                                  |
| `groupPolicy`                                                 | `open \| allowlist \| disabled`                  | `allowlist`      | Group access                                                                                        |
| `groupAllowFrom`                                              | group IDs, E.164, `uuid:<id>`                    |                  | Group allowlist                                                                                     |
| `groups`                                                      | map by group ID or `"*"`                         |                  | `requireMention`, `tools`, `toolsBySender`, `ingest`, `includeOtherMembersHistoryImages` (exact ID) |
| `implicitMentions.quotedBot`                                  | boolean                                          | `false`          | Count quote replies to the bot as mentions                                                          |
| `replyToMode`                                                 | `off \| first \| all \| batched`                 | `all`            | Native reply quote mode                                                                             |
| `replyToModeByChatType.direct`, `replyToModeByChatType.group` | same as `replyToMode`                            |                  | Per-chat-type override                                                                              |
| `historyLimit`                                                | number                                           | `50`             | Group context messages; `0` disables                                                                |
| `dmHistoryLimit`                                              | number                                           |                  | DM history in user turns; per user via `dms["<phone_or_uuid>"].historyLimit`                        |
| `textChunkLimit`                                              | number                                           | `4000`           | Outbound chunk size in characters                                                                   |
| `markdown.tables`                                             | `off \| bullets \| code`                         | `bullets`        | Table rendering; `block` falls back to `code`                                                       |
| `streaming.chunkMode`                                         | `length \| newline`                              | `length`         | `newline` splits on blank lines before length chunking                                              |
| `streaming.block.enabled`, `streaming.block.coalesce`         |                                                  |                  | Shared block streaming controls. See [Streaming](/concepts/streaming)                               |
| `mediaMaxMb`                                                  | number                                           | `8`              | Inbound/outbound media cap                                                                          |
| `actions.reactions`                                           | boolean                                          | `true`           | Enable reaction actions                                                                             |
| `reactionLevel`                                               | `off \| ack \| minimal \| extensive`             | `minimal`        | See [Reactions](#reactions-message-tool)                                                            |
| `reactionNotifications`                                       | `off \| own \| all \| allowlist`                 | `own`            | When the agent is notified of others' reactions                                                     |
| `reactionAllowlist`                                           | senders                                          |                  | Senders notified when `reactionNotifications: "allowlist"`                                          |
| `configWrites`                                                | boolean                                          | `true`           | Allow `/config set\|unset` writes                                                                   |
| `responsePrefix`                                              | string                                           |                  | Reply prefix (also per account)                                                                     |

Related global options: `agents.entries.*.groupChat.mentionPatterns` and `messages.groupChat.mentionPatterns` (plain-text mention fallback).

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Reactions](/tools/reactions) - emoji reaction semantics for the `message` tool
- [RPC adapters](/reference/rpc) - the signal-cli JSON-RPC-over-HTTP daemon pattern behind this channel
- [Security](/gateway/security) - access model and hardening
