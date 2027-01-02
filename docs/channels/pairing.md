---
summary: "Pairing overview: approve who can DM you + which nodes can join"
read_when:
  - Setting up DM access control
  - Pairing a new iOS/Android node
  - Reviewing OpenClaw security posture
title: "Pairing"
---

Pairing is OpenClaw's access approval step. Use it to approve:

1. **DM pairing**: who may talk to the bot.
2. **Node pairing**: which devices may join the Gateway.

See [Security](/gateway/security) for the wider access model.

## 1) DM pairing (inbound chat access)

With DM policy `pairing`, unknown senders get a short code and their message is
**not processed** until you approve.

### DM policies

These rules apply to every channel with DMs. Each channel page lists its sender
ID format and exceptions. Group access is separate; see [Groups](/channels/groups).

Set `channels.<channel>.dmPolicy` (some channels use `channels.<channel>.dm.policy`).
`channels.<channel>.allowFrom` is the DM allowlist.

| `dmPolicy`          | Behavior                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `pairing` (default) | Unknown senders get a pairing code. Their messages are not processed until you approve the code.   |
| `allowlist`         | Only senders in `allowFrom` are admitted. Unknown senders are blocked without a pairing code.      |
| `open`              | Anyone can DM if the effective `allowFrom` includes `"*"`. Otherwise that list decides who can DM. |
| `disabled`          | Inbound DMs are ignored.                                                                           |

Shared rules:

- QQBot is an exception to the `open` row: its `allowFrom` list can also limit only
  approvals. See [QQBot](/channels/qqbot).
- Each channel matches `allowFrom` entries its own way. Where a channel accepts prefixed
  entries, a prefixed `"*"`, such as `mattermost:*`, can match everyone too, under
  `allowlist` as well as `open`.
- `allowFrom` entries use the channel's stable sender IDs, or `accessGroup:<name>`
  for a [reusable sender group](#reusable-sender-groups). Prefer IDs over names,
  handles, or display names, which can change.
- For a one-owner bot, prefer `allowlist` with your own ID over relying on an
  earlier pairing approval.
- Pairing approval grants DM access only. It does not authorize group senders.
  Command ownership is a separate opt-in (see [Approve from the CLI](#approve-from-the-cli)).
- Policy changes apply to new messages, not to a turn already running.

Pairing codes:

- 8 characters, uppercase, no ambiguous chars (`0O1I`).
- **Expire after 1 hour**. The bot sends a pairing code only when it creates a new request. Repeat DMs from a sender with a pending request get no reply.
- Pending DM pairing requests are capped at **3 per channel account**. When the queue is full, new senders are asked to try again later and OpenClaw logs a `queue-full` warning. Approve or dismiss a request to free a slot.

### Approve from the Control UI

Open **Settings → Channels → DM access requests**. The queue combines pending
requests from every configured channel account whose DM policy is `pairing`.
Filter by channel or account, review the sender ID and metadata, then choose
**Approve**.

The approval dialog also offers these options when supported:

- **Notify the requester after approval**
- **Also make this sender the first command owner**, shown only when no command
  owner exists and you have admin access
- **Link to person**, shown when you have admin access: choose **This is me** to
  link the sender to your own profile, or pick another existing person. See
  [Channel identity links](/concepts/user-model#channel-identity-links).

After approval, **DM access approved** confirms access even if notifying the
requester, setting the command owner, or linking the sender fails. Do not
approve the request again. If the command owner could not be set, ask an admin
to set one. A sender already linked to another person keeps that link; unlink it
from that person first. The shared **Owner** profile cannot be linked.

Approving from the CLI never links the sender to a person.

Choose **Dismiss** to remove a pending request without approving it. Dismissal is
not a permanent block; the sender can request access again later.

### Approve from the CLI

```bash
openclaw pairing list telegram
openclaw pairing approve telegram <CODE>
```

Add `--notify` to tell the requester on the same channel. Multi-account channels
take `--account <id>`.

Add `--owner` to also make the sender the first command owner when
`commands.ownerAllowFrom` is empty. This grants owner-only commands and exec
approval prompts. If an owner already exists, `--owner` changes nothing and
prints the config command that adds the sender as another owner.

Allowlisted senders are not automatically command owners. When one tries an
owner-only command, the reply shows the `openclaw config set
commands.ownerAllowFrom` command to run.

### Set up an owner without DM pairing

Run `openclaw channels add` and complete the channel setup. When no command owner
exists, the wizard offers **Set up my operator account** separately from chat
access. Enter your personal user ID and confirm the exact account that may
administer this installation. **Skip for now** leaves ownership unchanged.

When you run channel setup from the Control UI signed in with your own
administrator profile, the wizard also offers to link that account to your
profile. Enter the personal ID in the form the channel reports for incoming
messages (for example, Signal UUID senders appear as `uuid:<UUID>`). Setup from
the CLI, or signed in as the shared **Owner**, does not offer the link.

This also works for Discord servers and other group channels with DMs disabled.
An owner can use `/update`, restart the Gateway, change configuration, and approve
commands. Ownership does not grant chat access; channel and group access rules
still apply.

<Note>
WhatsApp's login QR links a WhatsApp account to OpenClaw. DM access requests
approve people who message that account. These are separate flows.
</Note>

Supported channels include: `discord`, `feishu`, `googlechat`, `imessage`, `irc`, `line`, `matrix`, `mattermost`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `sms`, `telegram`, `twitch`, `whatsapp`, `zalo`, `zalouser`.

External channel plugins can support DM pairing too; check their documentation.

### Reusable sender groups

Use `accessGroups` to share one trusted sender set across channels, or across DM
and group allowlists. Reference it as `accessGroup:<name>`:

```json5
{
  accessGroups: {
    operators: {
      type: "message.senders",
      members: {
        discord: ["discord:123456789012345678"],
        telegram: ["987654321"],
        whatsapp: ["+15551234567"],
      },
    },
  },
  channels: {
    telegram: { dmPolicy: "allowlist", allowFrom: ["accessGroup:operators"] },
    whatsapp: { groupPolicy: "allowlist", groupAllowFrom: ["accessGroup:operators"] },
  },
}
```

See [Access groups](/channels/access-groups).

### Where the state lives

Pairing requests and approved senders are stored per channel and account in
`~/.openclaw/state/openclaw.sqlite`. Treat this database as sensitive: it
controls access to your assistant.

Older gateways wrote `<channel>-pairing.json` and
`<channel>-<accountId>-allowFrom.json` under `~/.openclaw/credentials/`. Run
`openclaw doctor --fix` to import them; normal startup does not.

If Doctor set aside the main account's file of a plugin channel in an earlier
update, it's still in that folder. The name ends in
`<channel>-default-allowFrom.json.migrated`, or in `.migrated.2` and so on if
there are several. To restore those pairings:

1. Run `openclaw doctor --fix`. This imports any
   `<channel>-default-allowFrom.json` that's still waiting.
2. If a file with that name is still there afterwards, don't overwrite it.
   Doctor shows why it's still there. Fix that first and run Doctor again.
3. Open the set-aside file, and check that everyone in it should still have
   access.
4. Rename it to `<channel>-default-allowFrom.json`, and run
   `openclaw doctor --fix` again. This adds its people to the ones already
   paired.

If another channel's name and account form the same file name, leave the file
where it is and have those people pair again. For example,
`telegram-business-default` can mean the main account of `telegram-business` or
the `business-default` account of `telegram`.

## 2) Node device pairing (iOS/Android/macOS/headless nodes)

Nodes connect to the Gateway as **devices** with `role: node`. The Gateway
creates a device pairing request that must be approved.

### Pair from the Control UI (recommended)

Use an already connected Control UI session with `operator.admin` access:

1. Open the Control UI and go to **Settings → Devices**.
2. On the **Devices** page, click **Connect a device**.
3. Keep **Full access (recommended)**, or select **Limited access** to omit
   administrative Gateway controls.
4. Click **Create setup code**.
5. On your phone, open the OpenClaw app → **Settings** → **Gateway**.
6. Scan the QR code or paste the setup code, then connect.

Official OpenClaw iOS and Android apps are approved automatically when their
setup-code metadata matches. If **Pending approval** shows a request (for
example, for a non-official client or mismatched metadata), review its role and
scopes before approving it.

The button is disabled without administrator access. In that case, use the
[CLI approval flow](#approve-a-node-device) on the Gateway host.

<a id="pair-via-telegram-recommended-for-ios" />

### Pair via Telegram

Setup codes from the `device-pair` plugin in Telegram are for the OpenClaw mobile app.
For the Control UI, [pair your browser with a code](/web/control-ui/connect-and-pair#pair-a-browser-with-a-code).

1. In Telegram, message your bot: `/pair`
2. The bot replies with two messages: instructions, and a separate **setup code** to copy.
3. On your phone, open the OpenClaw iOS app → Settings → Gateway.
4. Scan the QR code (`/pair qr`) or paste the setup code and connect.
5. The official mobile app connects automatically. If `/pair pending` shows a
   request, review its role and scopes before approving it.

A verified channel command owner can create setup codes. From a Gateway client,
`/pair` and `/pair qr` require `operator.admin`. `operator.pairing` covers
pending requests, permitted manual approvals, and setup-code cleanup.

A setup code works once and expires after 10 minutes. Treat it like a password
while it is valid. Run `/pair cleanup` to invalidate unused codes.

### Full and limited access

- **Full**: the default over `wss://` or same-host loopback. The phone gets
  `operator.admin`, `operator.approvals`, `operator.questions`, `operator.read`,
  `operator.talk.secrets`, and `operator.write`.
- **Limited**: the same scopes without `operator.admin`. Choose **Limited
  access** in the Control UI or run `openclaw qr --limited`. Plaintext LAN
  `ws://` setup is always limited.

The iOS and Android **Settings → Gateway** pages show **Full** or **Limited**
access. To upgrade a limited phone, first configure a secure `wss://` or
Tailscale Serve route, then generate a new full-access setup code, scan or paste
it in that settings page, and reconnect.

For Tailscale, public, or other remote mobile pairing, use Tailscale Serve/Funnel
or another `wss://` Gateway URL. Plaintext `ws://` setup codes are accepted only
for loopback, private LAN addresses, `.local` Bonjour hosts, and the Android
emulator host. Tailnet addresses, `.ts.net` names, and public hosts need `wss://`.

Setup codes include a Tailscale URL only when `gateway.tailscale.mode` is `serve`
or `funnel`. A Serve route you created outside OpenClaw is not used. Run
`openclaw doctor` to inspect the route. If it is left over from an older OpenClaw
release:

1. Remove its root handler with `tailscale serve --yes --https=443 --set-path=/ off`
   or `tailscale funnel --yes --https=443 --set-path=/ off`.
2. Set `gateway.bind=loopback` and `gateway.tailscale.mode=serve`.
3. Restart the Gateway.

If another service owns the route, leave `gateway.tailscale.mode` off and
configure `gateway.trustedProxies`. Custom Serve ports and Tailscale Services
need manual migration. If your config had `gateway.tailscale.serviceName`, Doctor
prints the command that clears the old Service route.

### Approve a node device

```bash
openclaw devices list
openclaw devices approve <requestId>
openclaw devices reject <requestId>
```

Requests expire after 5 minutes. If the device retries with a different role,
scopes, or key, it gets a new `requestId`; run `openclaw devices list` again.

<Note>
A paired device that asks for more scopes or a broader role keeps its current access and creates a new pending request. Compare the two in `openclaw devices list` before you approve.
</Note>

### Optional trusted-CIDR node auto-approve

On a tightly controlled network, you can auto-approve first-time nodes from
explicit CIDRs or exact IPs:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        autoApproveCidrs: ["192.168.1.0/24"],
      },
    },
  },
}
```

This only applies to fresh `role: node` pairing requests with no requested
scopes. Operator, browser, Control UI, and WebChat clients, and any change to an
already paired device, still need manual approval.

### Node pairing state storage

Pending requests, paired devices, and tokens are stored in
`~/.openclaw/state/openclaw.sqlite`. Older gateways used
`~/.openclaw/devices/*.json`: stop the Gateway and run `openclaw doctor --fix` to
import those files.

<a id="notes" />

`openclaw nodes pending|approve|reject|remove|rename` manages what a paired node
may do; the device itself must be paired first. See
[Node pairing](/gateway/pairing).

## Related docs

- Security model + prompt injection: [Security](/gateway/security)
- Updating safely (run doctor): [Updating](/install/updating)
- Channel configs:
  - Telegram: [Telegram](/channels/telegram)
  - WhatsApp: [WhatsApp](/channels/whatsapp)
  - Signal: [Signal](/channels/signal)
  - iMessage: [iMessage](/channels/imessage)
  - Discord: [Discord](/channels/discord)
  - Slack: [Slack](/channels/slack)
- [`openclaw pairing`](/cli/pairing) — drive pairing from the CLI
