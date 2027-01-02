---
summary: "Signal support via signal-cli (native daemon or bbernhard container), setup paths, and number model"
read_when:
  - Setting up Signal support
  - Debugging Signal send/receive
title: "Signal"
---

Signal is a downloadable channel plugin (`@openclaw/signal`). The gateway talks over HTTP to a `signal-cli` daemon or the [bbernhard/signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) container.

## The number model (read this first)

The gateway connects as a **Signal device** for the `signal-cli` account. On **your personal Signal account** the bot ignores your own messages. For "I text the bot and it replies," use a **separate bot number**.

## Quick setup

1. Install the plugin from ClawHub (or use `npm:@openclaw/signal`):

   ```bash
   openclaw plugins install @openclaw/signal
   ```

2. Run the guided setup:

   ```bash
   openclaw channels add
   ```

   When `signal-cli` is not on `PATH`, the wizard offers to install it. It then prompts for the bot number and `signal-cli` path. For non-interactive setup, `openclaw channels add --channel signal` accepts `--signal-number <e164>`, `--http-host <host>`, and `--http-port <port>` (default `127.0.0.1:8080`).

3. Link an account by [QR code](#setup-path-a-link-existing-signal-account-qr) or [register a dedicated number](#setup-path-b-register-dedicated-bot-number-sms-linux).
4. Run `openclaw channels status --probe`, send a first DM, and approve it with `openclaw pairing approve signal <CODE>`.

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

For multiple accounts, use `channels.signal.accounts` ([shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels)). Each named account needs its own `transport`; the top-level transport belongs only to the implicit `default` account.

<a id="what-it-is" />

## Setup path A: link existing Signal account (QR)

Install `signal-cli`, run `signal-cli link -n "OpenClaw"`, scan the QR in Signal, then configure Signal and start the gateway.

## Setup path B: register dedicated bot number (SMS, Linux)

<Warning>
Registering a phone number with `signal-cli` can de-authenticate the main Signal app session for that number. Use a dedicated bot number, or QR link mode to keep your existing phone app setup.
</Warning>

1. Get a number that can receive SMS (or voice verification for landlines).
2. Install `signal-cli` on the gateway host:

```bash
VERSION=$(curl -Ls -o /dev/null -w %{url_effective} https://github.com/AsamK/signal-cli/releases/latest | sed -e 's/^.*\/v//')
curl -L -O "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux-native.tar.gz"
sudo tar xf "signal-cli-${VERSION}-Linux-native.tar.gz" -C /opt
sudo ln -sf /opt/signal-cli /usr/local/bin/
signal-cli --version
```

Keep `signal-cli` updated; old releases can break as Signal server APIs change.

3. Register and verify the number:

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register
```

If a captcha is required, open `https://signalcaptchas.org/registration/generate.html`, complete it, and copy the `signalcaptcha://...` link target from "Open Signal". Tokens expire quickly; use the same external IP as the browser when possible:

```bash
signal-cli -a +<BOT_PHONE_NUMBER> register --captcha '<SIGNALCAPTCHA_URL>'
signal-cli -a +<BOT_PHONE_NUMBER> verify <VERIFICATION_CODE>
```

4. Configure OpenClaw, then run `openclaw doctor` and `openclaw channels status --probe`. Restart the Gateway if you changed the service's `PATH`.
5. Message the bot number, then run `openclaw pairing approve signal <PAIRING_CODE>`.

See the [signal-cli README](https://github.com/AsamK/signal-cli) and its wiki pages on [captchas](https://github.com/AsamK/signal-cli/wiki/Registration-with-captcha) and [linking](<https://github.com/AsamK/signal-cli/wiki/Linking-other-devices-(Provisioning)>).

## Transports

| `transport.kind`    | Behavior                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `"managed-native"`  | OpenClaw starts `signal-cli`. `url` may select a connection endpoint distinct from the daemon bind |
| `"external-native"` | Connect to a native `signal-cli` daemon you run                                                    |
| `"container"`       | Connect to the bbernhard container                                                                 |

OpenClaw does not detect or switch transports at runtime.

### External native daemon mode

To manage `signal-cli` yourself (slow JVM cold starts, container init, shared CPUs):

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

For a slow managed daemon, raise `channels.signal.transport.startupTimeoutMs` instead.

### Managed daemon environment

A managed daemon inherits only `PATH`, `HOME`, user, locale (`LANG`, `LC_*`), `TZ`, temp directories, `XDG_*`, Java launcher inputs (`JAVA_HOME`, `JAVA_OPTS`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `SIGNAL_CLI_OPTS`), `SIGNAL_CLI_CONFIG`, `SIGNAL_CLI_USER_AGENT`, native library paths (`LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`), and common Windows system variables. Provider keys, Gateway tokens, and other secrets do not reach it.

Proxy and trust-store variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`) are not inherited either; the Gateway and `openclaw doctor` warn when any is set. Instead:

- Pass Java properties through `JAVA_TOOL_OPTIONS`:

  ```bash
  JAVA_TOOL_OPTIONS="-Dhttps.proxyHost=proxy.example -Dhttps.proxyPort=3128 -Dhttp.nonProxyHosts=localhost|127.0.0.1"
  ```

  For a private CA, add `-Djavax.net.ssl.trustStore=/path/to/truststore.p12 -Djavax.net.ssl.trustStoreType=PKCS12`.

- Or point `channels.signal.transport.cliPath` at a wrapper script that sets what it needs, then runs `signal-cli "$@"`.
- Or use [external native daemon mode](#external-native-daemon-mode).

### Container mode (bbernhard/signal-cli-rest-api)

Register or link your Signal account inside the container first. It **must** run with `MODE=json-rpc`; with `MODE=normal`, `/v1/about` looks healthy but receiving fails.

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

```bash
openclaw channels add --channel signal --signal-number +15551234567 \
  --http-url http://signal-cli:8080 --signal-transport container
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

Attachments, typing, receipts, reactions, groups, and styled text work where the container exposes matching APIs.

### Opt-in private UNIX socket

A loopback HTTP bind does not stop another local OS user from reaching the unauthenticated daemon. On POSIX systems, a managed daemon can listen on a UNIX socket instead. Set `transport.socketPath` to an absolute path (at most 103 UTF-8 bytes, no `.` or `..` segments):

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

- The socket's directory must belong to the Gateway OS user with mode `0700`. OpenClaw creates it if missing (when the parent exists) but does not repair permissions.
- Symlink paths are rejected. On macOS, access-granting ACL entries for non-owners are rejected. On Linux, ACLs are not inspected; choose a parent hierarchy without them.
- Use a distinct socket path per account. Windows is not supported.
- `socketPath` cannot be combined with `url`, `httpHost`, or `httpPort`. Omit `receiveMode` or set it to `"manual"`.
- Failures stop the transport; there is no HTTP fallback.

The socket does not separate processes running as the same user or administrators.

## Access control (DMs + groups)

DMs: `channels.signal.dmPolicy` defaults to `"pairing"`. Codes expire after 1 hour; use `openclaw pairing list signal` and `openclaw pairing approve signal <CODE>`. See [Pairing](/channels/pairing).

Groups (shared behavior: [Groups](/channels/groups)):

- `channels.signal.groupPolicy` is `open`, `allowlist` (default, also when `channels.signal` is missing), or `disabled`.
- `channels.signal.groupAllowFrom` accepts group IDs (raw, `group:<id>`, or `signal:group:<id>`), sender phone numbers, `uuid:<id>`, or `*`. It does not disable mention gating.
- `channels.signal.groups["<group-id>" | "*"]` sets `requireMention`, `tools`, `toolsBySender`, `ingest`, and `includeOtherMembersHistoryImages`. A configured `groups["<group-id>"]` entry processes every message unless `requireMention=true`.
- A populated `channels.signal.accounts.<id>.groups` map replaces the channel-level `groups` map for that account, including its wildcard.
- With `requireMention=true`, native @mentions match the bot phone or `accountUuid`. [Mention patterns](/channels/groups#mention-gating-default) also work.
- Set `channels.signal.implicitMentions.quotedBot: true` (or `channels.signal.accounts.<id>.implicitMentions.quotedBot`) to count a quote reply to the bot's message as a mention. `channels.defaults.implicitMentions.quotedBot: false` disables this for all Signal accounts.
- A skipped message is kept as context when `historyLimit` > 0. Set `ingest: true` on the group entry to also publish it to the `message:received` hook; an explicit `false` overrides a wildcard `true`.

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

A mention includes up to four recent photos from that sender (up to 30 minutes back), plus a photo it replies to. To include other members' photos, set `includeOtherMembersHistoryImages: true` on an exact group entry, not `"*"`. The [context visibility policy](/channels/groups#context-visibility-and-allowlists), `ignoreAttachments`, and media limit apply. View-once and disappearing images are excluded.

<a id="how-it-works-behavior" />

## Messages and media

<a id="media-+-limits" />
<a id="media-limits" />
<a id="typing-+-read-receipts" />
<a id="typing-read-receipts" />

- DMs share the agent's main session; groups get their own (`agent:<agentId>:signal:group:<groupId>`) by default.
- Replies quote the original message when Signal accepts it. Control this with `channels.signal.replyToMode` or `channels.signal.replyToModeByChatType.direct/group`.
- Outbound text is chunked at `channels.signal.textChunkLimit` (default 4000). Set `channels.signal.streaming.chunkMode: "newline"` to split on blank lines first.
- `channels.signal.mediaMaxMb` (default 8) caps media. `channels.signal.ignoreAttachments` skips downloads.
- `channels.signal.historyLimit` falls back to `messages.groupChat.historyLimit` (default 50). `0` disables it.
- `channels.signal.sendReadReceipts: true` forwards read receipts for allowed DMs. Groups are not supported.
- `/config set|unset` from Signal requires `commands.config: true`. Disable it with `channels.signal.configWrites: false`.

## Lifecycle status reactions

Set `messages.statusReactions.enabled: true` to show queued/thinking/tool/compaction/done/error reactions. They also need an ack reaction and a matching `messages.ackReactionScope` (`direct`, `group-all`, `group-mentions`, or `all`). `channels.signal.reactionLevel: "off"` disables them.

With the default `messages.ackReactionScope`, a message that joins a running task gets 👍 if it has no status reaction. This includes DMs, and works without `messages.statusReactions`. An empty `ackReaction`, `reactionLevel: "off"`, or any other scope turns it off. In chats where the agent replies only through the message tool, it does not appear.

## Reactions (message tool)

```text
message action=react channel=signal target=uuid:123e4567-e89b-12d3-a456-426614174000 messageId=1737630212345 emoji=🔥
message action=react channel=signal target=+15551234567 messageId=1737630212345 emoji=🔥 remove=true
message action=react channel=signal target=signal:group:<groupId> targetAuthor=uuid:<sender-uuid> messageId=1737630212345 emoji=✅
```

`messageId` is the Signal timestamp of the target message. Group reactions require `targetAuthor` or `targetAuthorUuid`.

`channels.signal.actions.reactions` (default true) enables reaction actions. `channels.signal.reactionLevel` is `off | ack | minimal | extensive` (default `minimal`); `off` and `ack` disable agent reactions. Both also work per account under `channels.signal.accounts.<id>`.

## Approval reactions

Signal exec and plugin approvals use the top-level `approvals.exec` and `approvals.plugin` blocks; there is no `channels.signal.execApprovals`. Use forwarding mode `session` or `both` for native reaction prompts.

- `👍` approves once; `👎` denies.
- Use `/approve <id> allow-always` when a request offers persistent approval.

Reaction approvals require explicit approvers from `channels.signal.allowFrom`, `channels.signal.defaultTo`, or the matching account fields.

<a id="question-reactions" />

## Agent questions

Signal does not expose the [`ask_user`](/tools/ask-user) tool. The agent asks in an ordinary message and you reply in plain text. Numbered reactions do not answer questions.

## Delivery targets (CLI/cron)

| Target   | Form                                                    |
| -------- | ------------------------------------------------------- |
| DM       | `signal:+15551234567` (or plain E.164)                  |
| UUID DM  | `uuid:<id>` (or bare UUID)                              |
| Group    | `signal:group:<groupId>`                                |
| Username | `username:<name>` (if supported by your Signal account) |
| Alias    | `signal:<alias>`                                        |

### Aliases

Aliases give stable names to recurring targets. They do not touch Signal contacts. Account aliases add to or override top-level ones.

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
    },
  },
}
```

```bash
openclaw message send --channel signal --target signal:ops --message "Deployment is complete"
```

`openclaw directory peers list --channel signal` and `openclaw directory groups list --channel signal` list configured aliases.

## Troubleshooting

Start with the [command ladder](/channels/troubleshooting#command-ladder) and `openclaw pairing list signal`.

- Daemon reachable but no replies: verify `account`, `transport.kind`, the transport URL, and receive mode.
- Event stream repeatedly closes: inspect the daemon or proxy.
- Signal missing from diagnostics: confirm `channels.signal.enabled: true`.

```bash
pgrep -af signal-cli
openclaw logs --plain --limit 500 | grep -i "signal" | tail -20
```

## Security notes

Back up the account keys that `signal-cli` stores locally (typically `~/.local/share/signal-cli/data/`) before a server migration or rebuild. Losing control of the number can complicate re-registration.

## Configuration reference (Signal)

Keys live under `channels.signal`; most also work per account under `channels.signal.accounts.<id>`. Full configuration: [Configuration](/gateway/configuration).

| Key                                                           | Type / values                                    | Default          | Description                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------ | ---------------- | --------------------------------------------------------------------------------------------------- |
| `enabled`                                                     | boolean                                          |                  | Enable/disable channel startup                                                                      |
| `account`                                                     | E.164 string                                     |                  | Bot account phone number                                                                            |
| `accountUuid`                                                 | string                                           |                  | Bot UUID for native @mention detection and loop protection                                          |
| `transport.kind`                                              | `managed-native \| external-native \| container` | managed native   | Protocol and lifecycle                                                                              |
| `transport.url`                                               | URL                                              |                  | Required for `external-native` and `container`                                                      |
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
| `allowFrom`                                                   | E.164 or `uuid:<id>`                             |                  | DM allowlist; `open` admits everyone only with `"*"`                                                |
| `aliases`                                                     | map                                              |                  | OpenClaw-side target aliases                                                                        |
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

A managed-native `url` on another port, including a root-path local proxy such as `http://127.0.0.1:8082`, stays the client endpoint and does not move the daemon onto that port. Set `httpPort` when the daemon should bind a non-default port. Remote, HTTPS, path-prefixed, and cross-family URLs stay independent. A URL that already addresses the daemon bind is updated when that bind is reallocated.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Reactions](/tools/reactions) - emoji reaction semantics for the `message` tool
- [RPC adapters](/reference/rpc) - the signal-cli daemon pattern behind this channel
- [Security](/gateway/security) - access model and hardening
