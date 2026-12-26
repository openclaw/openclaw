---
summary: "Pairing overview: approve who can DM you + which nodes can join"
read_when:
  - Setting up DM access control
  - Pairing a new iOS/Android node
  - Reviewing OpenClaw security posture
title: "Pairing"
---

"Pairing" is OpenClaw's explicit access approval step.
It is used in two places:

1. **DM pairing** (who is allowed to talk to the bot)
2. **Node pairing** (which devices/nodes are allowed to join the gateway network)

Security context: [Security](/gateway/security)

## 1) DM pairing (inbound chat access)

DM pairing applies to channels that implement OpenClaw's pairing API. With DM
policy `pairing`, unknown senders get a short code and their message is **not
processed** until you approve.

### DM policies

This page owns the DM access rules shared by every DM-capable channel. Each
channel page documents only its sender ID format, its config path, and its
exceptions. Group access is separate; see [Groups](/channels/groups).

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
- Setup and validation require the `"*"` wildcard for public `open` configs. If
  existing state contains `open` with concrete `allowFrom` entries, runtime admits
  only those senders, and pairing-store approvals do not widen `open` access.
- For a one-owner bot, prefer `allowlist` with your own ID over relying on an
  earlier pairing approval.
- Pairing approval grants DM access only. It does not authorize group senders.
  Command ownership is a separate opt-in (see [Approve from the CLI](#approve-from-the-cli)).
- Policy changes apply to new messages. A turn that is already admitted keeps the
  settings it was admitted with.

Pairing codes:

- 8 characters, uppercase, no ambiguous chars (`0O1I`).
- **Expire after 1 hour**. The bot sends a pairing code only when it creates a new request. Repeat DMs from a sender with a pending request get no reply.
- Pending DM pairing requests are capped at **3 per channel account**. When the queue is full, the standard pairing reply asks new senders to try again later, without a code. OpenClaw logs a warning with the `queue-full` reason. Requests can resume after one expires, is approved, or is dismissed.

### Approve from the Control UI

Open **Settings → Channels → DM access requests**. The queue combines pending
requests from every configured channel account whose DM policy is `pairing`.
Filter by channel or account, review the sender ID and metadata, then choose
**Approve**.

Approval grants direct-message access only. It does not grant group access. The
approval dialog also offers these explicit options when supported:

- **Notify the requester after approval**
- **Also make this sender the first command owner**, shown only when no command
  owner exists and you have admin access
- **Link to person**, shown when you have admin access: choose **This is me** to
  link the sender to your own profile, or pick another existing person. The
  sender proved they control the account by messaging the bot; the link records
  your attestation of who they are. See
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

CLI approval grants DM access only, matching the Control UI default. Add
`--owner` to also make the approved sender the first command owner when
`commands.ownerAllowFrom` has no owner configured. This grants owner-only
commands and exec approval prompts, using an entry such as
`telegram:123456789`. Without `--owner`, an owner-less setup prints a reminder
that the sender is not a command owner. After an owner exists, pairing approvals
never replace or add owners, even with `--owner`. In that case, `--owner`
prints the exact configuration command for the operator to run if they want
to add the approved sender as an owner.

Manually allowlisted senders are not automatically command owners. If an
authorized sender has no owner access, owner-only commands reply with the exact
`openclaw config set commands.ownerAllowFrom` command for the operator to run.

### Set up an owner without DM pairing

Run `openclaw channels add` and complete the channel setup. When no command owner
exists, the wizard offers **Set up my operator account** separately from chat
access. Enter your personal user ID and confirm the exact account that may
administer this installation. **Skip for now** leaves ownership unchanged.

When you run channel setup from the Control UI signed in with your own
administrator profile, the wizard then asks whether to also link that account to
your profile. Linking happens after the channel config is saved, and the wizard
reports whether it succeeded. The link uses the personal ID exactly as entered,
so enter it in the form the channel reports for incoming messages (for example,
Signal UUID senders appear as `uuid:<UUID>`). Setup from the CLI, or signed in as the shared
**Owner**, does not offer the link. The DM allowlist step never links anyone: an
allowlist decides who may message the bot, not who they are.

This also works for Discord servers and other group channels with DMs disabled.
An owner can use `/update`, restart the Gateway, change configuration, and approve
commands. Ownership does not grant chat access: existing channel and group access
rules still apply. The wizard never promotes chat allowlists automatically or
replaces an existing owner.

<Note>
WhatsApp's login QR links a WhatsApp account to OpenClaw. DM access requests
approve people who message that account. These are separate flows.
</Note>

Supported channels include: `discord`, `feishu`, `googlechat`, `imessage`, `irc`, `line`, `matrix`, `mattermost`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `sms`, `telegram`, `twitch`, `whatsapp`, `zalo`, `zalouser`.

Installed external plugins can also support DM pairing if they implement
OpenClaw's pairing API. Check the plugin's documentation for version-specific
limitations.

### Reusable sender groups

Use top-level `accessGroups` when the same trusted sender set should apply to
multiple message channels or to both DM and group allowlists.

Static groups use `type: "message.senders"` and are referenced with
`accessGroup:<name>` from channel allowlists:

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

Access groups are documented in detail here: [Access groups](/channels/access-groups)

### Where the state lives

For channels that use OpenClaw's pairing API, state is stored in the shared SQLite
database at
`~/.openclaw/state/openclaw.sqlite`:

- pending requests in `channel_pairing_requests`
- approved senders in `channel_pairing_allow_entries`

Account scoping behavior:

- each request and approved sender is keyed by channel and account
- channels using the pairing API read only the current SQLite rows; they do not merge legacy files

Older gateways wrote `<channel>-pairing.json` and
`<channel>-<accountId>-allowFrom.json` under `~/.openclaw/credentials/`.
`openclaw doctor --fix` imports those files into SQLite and removes each source
after a successful import. Normal Gateway startup leaves these legacy files
unchanged. Treat the SQLite database as sensitive because these rows gate access
to your assistant.

<Note>
The pairing allowlist store is for DM access. Group authorization is separate.
Approving a DM pairing code does not automatically allow that sender to run group
commands or control the bot in groups. First-owner bootstrap is separate config
state in `commands.ownerAllowFrom`, and group chat delivery still follows the
channel's group allowlists (for example `groupAllowFrom`, `groups`, or per-group
or per-topic overrides depending on the channel).
</Note>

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

The button is disabled when the current Control UI session does not have
administrator access. Use the CLI approval flow below from the Gateway host in
that case.

<a id="pair-via-telegram-recommended-for-ios" />

### Pair via Telegram

If you use the `device-pair` plugin, you can do first-time device pairing entirely from Telegram:

1. In Telegram, message your bot: `/pair`
2. The bot replies with two messages: an instruction message and a separate **setup code** message (easy to copy/paste in Telegram).
3. On your phone, open the OpenClaw iOS app → Settings → Gateway.
4. Scan the QR code (`/pair qr`) or paste the setup code and connect.
5. The official mobile app connects automatically. If `/pair pending` shows a
   request, review its role and scopes before approving it.

A verified channel command owner can create setup codes. On Gateway-backed
surfaces, `/pair` and `/pair qr` require `operator.admin`. Callers with
`operator.pairing` keep their existing access to pending requests, permitted
manual approvals, and setup-code cleanup.

The setup code is a base64-encoded JSON payload that contains:

- `url`: the Gateway WebSocket URL (`ws://...` or `wss://...`)
- `urls`: when available, the ordered LAN/Tailnet routes the mobile app can try
- `bootstrapToken`: a single-use bootstrap token for the initial pairing handshake; the Gateway expires it after 10 minutes

Run `/pair cleanup` to invalidate unused setup codes once pairing finishes.

That bootstrap token carries the built-in pairing bootstrap profile:

- a secure `wss://` setup (or same-host loopback) defaults to `node` plus full
  native-mobile `operator` access
- the handed-off `node` token stays `scopes: []`
- the default handed-off `operator` token includes `operator.admin`,
  `operator.approvals`, `operator.questions`, `operator.read`,
  `operator.talk.secrets`, and `operator.write`
- Control UI **Limited access** and `openclaw qr --limited` omit
  `operator.admin` while keeping the other operator scopes
- plaintext LAN `ws://` setup automatically uses the same limited profile;
  configure `wss://` or Tailscale Serve and generate a new code for full access
- later token rotation/revocation remains bounded by both the device's approved
  role contract and the caller session's operator scopes

Treat the setup code like a password while it is valid.

The iOS and Android **Settings → Gateway** pages show **Full** or **Limited**
access. To upgrade a limited phone, first configure a secure `wss://` or
Tailscale Serve route, then generate a new full-access setup code, scan or paste
it in that settings page, and reconnect.

For Tailscale, public, or other remote mobile pairing, use Tailscale Serve/Funnel
or another `wss://` Gateway URL. Plaintext `ws://` setup codes are accepted only
for loopback, private LAN addresses, `.local` Bonjour hosts, and the Android
emulator host. Non-loopback plaintext routes receive limited access. Tailnet
CGNAT addresses, `.ts.net` names, and public hosts are still rejected before
QR/setup-code issuance.

OpenClaw advertises Tailscale setup URLs only when it owns the route through
`gateway.tailscale.mode=serve|funnel`. Legacy external Serve routes that proxy a
`gateway.bind=lan` listener are not advertised because the ordinary listener
rejects Tailscale-shaped proxy ingress. Run `openclaw doctor` to inspect the
route; Doctor leaves the configuration unchanged because it cannot prove route
ownership. If you confirm it is a stale route from an older OpenClaw release,
remove only its root handler with `tailscale serve --yes --https=443
--set-path=/ off` or `tailscale funnel --yes --https=443 --set-path=/ off`, then
configure `gateway.bind=loopback` and `gateway.tailscale.mode=serve` manually and
restart the Gateway. If another service owns the route, leave managed Tailscale
ingress off and configure the explicit `gateway.trustedProxies` compatibility
path. Custom Serve ports and Tailscale Services require manual migration.
For a retired `gateway.tailscale.serviceName` config, Doctor disables managed
ingress and prints the command needed to clear the retained Service route.

### Approve a node device

```bash
openclaw devices list
openclaw devices approve <requestId>
openclaw devices reject <requestId>
```

When an explicit approval is denied because the approving paired-device session
was opened with pairing-only scope, the CLI retries the same request with
`operator.admin`. This lets an existing admin-capable paired device recover a new
Control UI/browser pairing without editing the pairing store by hand. The
Gateway still validates the retried connection; tokens that cannot authenticate
with `operator.admin` remain blocked.

If the same device retries with different auth details (for example different
role/scopes/public key), the previous pending request is superseded and a new
`requestId` is created.

<Note>
An already paired device does not get broader access silently. If it reconnects asking for more scopes or a broader role, OpenClaw keeps the existing approval as-is and creates a fresh pending upgrade request. Use `openclaw devices list` to compare the currently approved access with the newly requested access before you approve.
</Note>

### Optional trusted-CIDR node auto-approve

Device pairing remains manual by default. For tightly controlled node networks,
you can opt in to first-time node auto-approval with explicit CIDRs or exact IPs:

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
scopes. Operator, browser, Control UI, and WebChat clients still require manual
approval. Role, scope, metadata, and public-key changes still require manual
approval.

### Node pairing state storage

Stored in the shared SQLite state database at `~/.openclaw/state/openclaw.sqlite`:

- pending device pairing requests (short-lived; they expire after 5 minutes)
- paired devices + tokens

Older gateways kept this state in `~/.openclaw/devices/*.json`. Stop the Gateway
and run `openclaw doctor --fix` to import those files into SQLite and archive
them with a `.migrated` suffix. Normal startup leaves legacy files unchanged.

### Notes

- The `node.pair.*` API (CLI: `openclaw nodes pending|approve|reject|remove|rename`) manages
  node capability approvals stored on the same paired device records. WS nodes
  still require device pairing; see [Node pairing](/gateway/pairing).
- The pairing record is the durable source of truth for approved roles. Active
  device tokens stay bounded to that approved role set; a stray token entry
  outside the approved roles does not create new access.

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
