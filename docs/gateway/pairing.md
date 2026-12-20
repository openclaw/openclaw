---
summary: "Node capability approvals: how nodes gain command exposure after device pairing"
read_when:
  - Implementing node pairing approvals without macOS UI
  - Adding CLI flows for approving remote nodes
  - Extending gateway protocol with node management
title: "Node pairing"
---

Node pairing has two layers, both stored on the paired device record in the
Gateway's SQLite state database:

- **Device pairing** (role `node`) gates the `connect` handshake. See
  [Trusted-CIDR device auto-approval](#trusted-cidr-device-auto-approval)
  below and [Channel pairing](/channels/pairing).
- **Node capability approval** (`node.pair.*`) gates which declared
  capabilities/commands a connected node may expose. The Gateway is the
  source of truth; UIs (macOS app, Control UI) are frontends that approve or
  reject pending requests.

The former standalone node pairing store (`nodes/paired.json` with a per-node
token, retired from the connect path in January 2026) is gone: `openclaw doctor --fix`
folds remaining rows into the device records and archives the
legacy files with a `.migrated` suffix. Legacy TCP bridge support has been
removed.

## How capability approval works

1. A node connects to the Gateway WS (device pairing gates this step).
2. The Gateway compares the declared capability/command surface with the
   approved one; new or widened surfaces store a **pending request** on the
   device record and emit `node.pair.requested`.
3. You approve or reject the request (CLI or UI).
4. Until approval, node commands stay filtered; approval exposes the declared
   surface, subject to the normal command policy.

Pending **node capability** requests do not expire just because time passes.
They survive node disconnects and Gateway restarts, and remain pending until
approved, rejected, superseded by a changed surface, or cleared by the node
lifecycle, such as removal of the node role or a successful reconnect that no
longer needs that approval.

A pending capability request does not grant access. Approval still requires the
operator scopes for the requested commands. Before updating a live connection,
the Gateway checks its pairing identity and generation against the persisted
approval and limits access to the capabilities and commands that connection
declared.

For administrator-managed shared nodes, agent requests and voice transcripts
retain the pairing identity and generation that admitted them. If a turn waits
in the session queue, the Gateway rechecks that authority when the turn is selected, before preflight or
model execution. Removing and re-pairing the node does not restore an older
queued turn. Reconnecting with the same pairing remains valid, and work that
already started may finish.

An initial unapproved surface has no effective commands. While a later expansion
waits, previously approved commands remain effective only if the node still
declares them and Gateway command policy allows them.

The **5-minute expiry** still applies to **device-pairing** requests,
not to capability approvals on an already-paired device.

### Upgrades and older writers

Upgrade the Gateway and any CLI that directly writes the same state database
together. An older app or CLI that only calls the Gateway over RPC is not a
direct database writer; the Gateway handles those requests.

The capability-request storage format is unchanged. Older Gateway or direct CLI
writers still apply the former five-minute expiry and can persist deletion of
aged requests, including during unrelated pairing updates. Downgrading can
therefore restore the old expiry behavior; lifecycle retention is not guaranteed
while an older version writes the database.

On upgrade, an aged request that an older version only hid from its output can
become visible again if it is still stored. It still requires explicit approval.
An upgrade cannot recover an already deleted request: the node must submit a
fresh capability request for the operator to review. Existing device pairing and
previously approved capabilities are separate from that pending request.

## Personal devices on a shared Gateway

A signed-in person can approve the `node` role for their own device without
receiving Gateway-wide pairing or administrator scopes. With an updated Gateway
and iOS app, the app finishes account sign-in first, then approves its exact
pending node-role request through that device's signed operator connection.

The `device.pair.approvePersonal` RPC accepts only `{ requestId }`. It requires
an authenticated personal profile, a proven device key, and existing
`operator.sessions.write` access (or broader write/admin access). The Gateway
binds approval to that connection's device ID, public key, and account. Shared
owner credentials, anonymous callers, assistant/synthetic callers, another
device's request, scope upgrades, and another account's existing personal node
cannot use this path.

Personal enrollment is not capability consent:

- Command surfaces still need their usual separate approval. Personal enrollment
  does not grant `operator.pairing`.
- Personal nodes cannot provide shared execution hosts, shared plugin tools,
  or administrator-sensitive host commands, even when those commands appear in
  a capability approval.
- Other accounts without `operator.admin` cannot see the device in `node.list`
  or `node.describe`, invoke it, or queue work on it. Its personal-node connection
  is also omitted from their live presence inventory, roster rows, and roster
  delta keys. Separate signed-in operator connections retain the ordinary user
  presence rules.
- A pairing manager without `operator.admin` does not see another person's
  personal device in `node.pair.list` or `device.pair.list`, and cannot
  approve or reject its pending device or capability requests, rename it,
  remove its node role, or remove the device. `/pair` commands from an
  admitted run follow the same rule. Rotating or revoking its node token
  requires `operator.admin`, and its other tokens require `operator.admin` or
  being the owner. The `device.pair.*` and `node.pair.*` requested and
  resolved events still reach every `operator.pairing` client, so such a
  manager can see that a personal device asked to pair or was resolved.
  Shared nodes keep the usual `operator.pairing` reach. Administrators manage
  every device.
- Personal node chat and voice requests require an explicit session and the same
  device's active signed-in operator connection. They use that account's normal
  session access. Subscriptions are delivered through the operator connection,
  not the shared-node subscription channel. On a personal device, the iOS app
  sends an `openclaw://agent` link without a `sessionKey` to the chat it has
  open, and shows that session in its confirmation prompt. It learns that the
  device is personal from `personalNode` in the node connection's hello. On a
  shared node such a link still goes to the `node-<nodeId>` session, as before.

Ownership is retained in the existing device-pairing record across Gateway
restarts and node-token rotation. When an administrator merges the owner's
profile into another (`users.merge`, or `users.linkEmail` when it merges the
old holder), the device moves to the surviving profile, together with devices
of profiles merged earlier into the source. Merges made at sign-in (GitHub or
OpenClaw ID) move the device when it next connects as the surviving profile.
If moving the device fails after a merge, the merge stays done, the owner sees
the device again after its next connection, and other ordinary accounts are
still refused. Self-service cannot reactivate an explicitly
revoked node token or adopt an existing shared node. To change a personal device
into a shared node, an administrator must remove its node role and use ordinary
administrator-approved enrollment.

<Warning>
Older Gateways do not enforce personal-node ownership, and older writers may
lose the ownership record. Remove personal node roles before any older Gateway or direct writer
operates on this state, whether through a planned downgrade or a rollback. An
[automatic update rollback](/install/updating/rollback-and-recovery#protected-release-rollback)
can start the previous release without an operator step. This matters for a
personal device enrolled while the first release with this feature is in its
update trial, when that update then fails. The rollback discards such an
enrollment only when the update raised the state database's reader version;
otherwise the enrollment stays for the previous release. Existing shared-node pairings are
unchanged by this feature.
</Warning>

An older Gateway may retain the owner marker when rotating a node token but
still treat the device as shared. Reissuing the token without its owner can
erase the marker. Upgrading again does not reconstruct missing ownership. If
ownership was lost or cannot be verified, an administrator removes the node
role and the owner enrolls the device again from the app.

### Who a personal device is protected from

Personal enrollment keeps one account's device out of other ordinary accounts'
node lists, invocations, and queued work, and out of the reach of pairing
managers who are not administrators. It is not isolation between people
who do not trust each other. These stay trusted, as described in the
[trust model](/gateway/security/trust-model#scope-one-trust-boundary-per-gateway):

- Administrators (`operator.admin`), who can list, invoke, and manage the device.
- The verified channel owner's `/pair` commands, which keep Gateway-wide
  pairing reach.
- Anyone with access to the Gateway host or its state database.
- Approved shared Macs that receive Gateway connection notifications. A
  first-connection alert can show a personal device's name (or its node ID if
  unnamed). That notice does not grant access to list or invoke the device.
- Trusted plugins running in the Gateway.
- Shared agents. A message from the device reaches an agent that other people
  may also operate.

For real separation between people, run separate Gateways.

### Platform support

The iOS and Android apps can enroll themselves as personal devices after the
operator connection signs in. Both apps approve only their own exact pending
request through that connection. Older Gateways that do not advertise personal
enrollment keep the existing manual pairing flow.

A connected personal Android device can finish onboarding and enter chat while
command capability approval is still pending. Completing onboarding does not
approve those commands; the Devices screen continues to show their approval
state. Administrator-managed shared nodes keep their existing onboarding gate.
The personal-device signal comes from the current node connection and is cleared
on disconnect or reconnect to a Gateway that does not provide it.

Apple Watch keeps the owner of a personal iPhone over its HTTP route but has no
personal onboarding of its own. The iOS share extension keeps its own identity
and administrator-approved enrollment.

## One-paste node pairing

In the Control UI Devices page, open the pairing dialog, choose **Node host**,
and copy the generated command to the device:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

The setup link carries the Gateway endpoint, a short-lived single-use bootstrap
token, and a TLS certificate pin when the Gateway directly serves a pinnable
leaf certificate. The bootstrap token expires after 10 minutes. Explicit
`--host`, `--port`, `--context-path`, `--tls`/`--no-tls`, and
`--tls-fingerprint` flags override values from `--pair`.

The bootstrap token and resulting device credential are separate, like a
short-lived Tailscale auth key and the durable device identity it admits.
Revoking or expiring the setup link does not revoke the paired device; remove
the device separately when needed. Administrator-minted bootstrap enrollment
approves the device and its first declared command surface, including `system.run`
when declared, like
[SSH-verified device auto-approval](#ssh-verified-device-auto-approval-default).
Later command, capability, or permission expansion still requires approval.
Gateway command policy and [node-local exec approvals](/tools/exec-approvals)
remain separate gates. Local exec approvals default to `full` with `ask: "off"`;
configure them before using a link if that access is too broad.

## OpenClaw ID nodes (Labs)

An owner-approved OpenClaw ID node invitation replaces the initial manual device
pairing and command-surface approval. The owner must compare the full code (eight characters for v2, six digits for v1)
and explicitly approve the signed redemption, which includes the node's
self-reported name, platform, commands, and capabilities.

On the first connection for each newly approved node listing, the Gateway
automatically pairs the node device once. Only commands and capabilities within
the description the owner approved qualify for automatic surface approval. The
OS permission states the node reports on that first connection are recorded with
the approved surface, so reconnects that declare the same or less access need no
approval. Additional commands, capabilities, or newly granted OS permissions use
the normal `node.pair` approval flow. Gateway command policy, node-local execution
approvals, and OS permissions still apply.

The approval records `approvedVia: "openclaw-id-node"` and its tunnel-key
provenance. Removing the pairing with `openclaw nodes remove` keeps subsequent
pairing requests for that key manual, including after a Gateway restart. It does
not silently repeat the invitation's one-time approval. A second device using the
same key also needs manual approval.

Removing or revoking the node's OpenClaw ID key ends its listing. If the owner
later approves the same key again with a new invitation, the new listing pairs
automatically once more. Approving another invitation for a key that is still
listed keeps the existing listing and does not repeat automatic pairing.

Removing or revoking the node's OpenClaw ID key disconnects it, invalidates its
tunnel-bound device tokens, and removes node-role pairings and approved surfaces
associated with that key. Unrelated device roles remain intact. Synthetic tunnel
addresses are never evidence for trusted-CIDR or SSH-verified auto-approval.

For connection setup, see [OpenClaw ID nodes](/gateway/remote#openclaw-id-nodes-labs).

### Gateway API for owner clients

- Register the signed cap with `openclawId.authority`, action
  `register_node_invite`, using `{cap, proofKey}`; `proofKey` is base64url.
  Owner tunnel clients can also use `POST /_openclaw-id/v1/node-invites` with
  `{cap, proof_key}`. The RPC response includes `discoveryUrl` (null when not
  configured) and `version` so the UI can build ready-to-paste commands locally.
  The secret-bearing join link stays in the browser and is never sent to this
  RPC. Both UI-generated commands must include the configured `--discovery-url`;
  there is no inferred Discovery default.
- Approve, remove, or deny through the same authority RPC's `submit` action,
  carrying an owner-signed `MembershipChange` (`add_node`, `remove_node`, or
  `deny_invite`). The Gateway verifies the signer, capability, and sequence.
- Read `openclawId.people` for the owner-only `{link}` projection. `link.nodes`
  lists admitted nodes; `link.nodeInvites` includes each pending description,
  `verificationCode`, `peerKey`, `requestedAt`, and `decideBy`. Proof keys are
  never returned. Tunnel membership uses the field names `nodes` and
  `node_invites`.
- Refetch this view on the existing keyless `openclawId.people.changed` event.
  Receiving an event or opening the view must not submit an approval.

## CLI workflow (headless friendly)

For manual device admission, first run on the Gateway:

```bash
openclaw devices list
openclaw devices approve <deviceRequestId>
```

Headless node hosts keep reconnecting while device approval is pending, with
exponential backoff capped at 30 seconds. After approval, the next reconnect
creates the separate command-surface request:

```bash
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes status
openclaw nodes describe --node <idOrNameOrIp>
```

If an older client already reports that reconnect is paused, restart the
installed node with `openclaw node restart`, or stop and rerun its foreground
command once.

The device and node request IDs are distinct. To reject a surface request or
manage an existing node instead:

```bash
openclaw nodes reject <nodeRequestId>
openclaw nodes remove --node <id|name|ip>
openclaw nodes rename --node <id|name|ip> --name "Living Room iPad"
```

`nodes status` shows paired/connected nodes and their capabilities.

## API surface (gateway protocol)

Events:

- `node.pair.requested` - emitted when a new pending request is created.
- `node.pair.resolved` - emitted when a request is approved, rejected, or
  cleared by the node lifecycle.

Methods:

- `node.pair.list` - list pending and paired nodes (`operator.pairing`).
- `node.pair.approve` - approve a pending request.
- `node.pair.reject` - reject a pending request.
- `node.pair.remove` - remove a paired node. This revokes the device's `node`
  role in the paired-device store, drops the approved node surface with it, and
  invalidates/disconnects that device's node-role sessions. A **mixed-role**
  device (for example one that also holds `operator`) keeps its row and only
  loses the `node` role; a node-only device row is deleted. Authz:
  `operator.pairing` may remove non-operator node rows; a device-token caller
  revoking its **own** node role on a mixed-role device additionally needs
  `operator.admin`.
- `node.rename` - rename a paired node's operator-facing display name.

Removed in 2026.7: `node.pair.request` and `node.pair.verify`. Pending
requests are created by the Gateway itself during node connects, and the
standalone per-node token they served no longer exists; node auth is the
device pairing token.

Notes:

- Reconnects with an unchanged surface reuse the pending request; repeated
  requests refresh the stored node metadata and the latest allowlisted
  declared command snapshot for operator visibility.
- Requests for additional access use the device's approved name, including changes
  made with `openclaw nodes rename`. First-time requests use the reported name.
- Operator scope levels and approval-time checks are summarized in
  [Operator scopes](/gateway/operator-scopes).
- `node.pair.approve` uses the pending request's declared commands to enforce
  extra approval scopes:
  - commandless request: `operator.pairing`
  - ordinary command request: `operator.pairing` + `operator.write`
  - admin-sensitive request containing `system.run`, `system.run.prepare`,
    `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`,
    or `system.execApprovals.get/set`: `operator.pairing` + `operator.admin`

Here, `fs.listDir` is the node command relayed through `node.invoke`. The
top-level Gateway `fs.listDir` RPC needs `operator.write` for
workspace-contained host browsing and `operator.admin` when `nodeId` is present.

<Warning>
Node surface approval records the durable command/capability ceiling. It does
not grant commands that the node adds later or no longer declares.

- Live commands must be both declared and approved, then pass the Gateway's
  command policy (`gateway.nodes.commands.allow` and `gateway.nodes.commands.deny`).
- Shell allowlist and ask policy for `system.run` live in the node's
  [exec approvals](/tools/exec-approvals), not in the pairing record.

</Warning>

## Node command gating (2026.3.31+)

<Warning>
**Breaking change:** starting with `2026.3.31`, node commands are disabled until node pairing is approved. Device pairing alone is no longer enough to expose declared node commands.
</Warning>

When a node connects for the first time, pairing is requested automatically.
Until that request is approved, all pending node commands from that node are
filtered and will not execute. Once pairing is approved, the node's declared
commands become available, subject to the normal command policy.

This means:

- Nodes that previously relied on device pairing alone to expose commands must
  now also complete node pairing.
- Commands queued before pairing approval are dropped, not deferred.

## Node event trust boundaries (2026.3.31+)

<Warning>
**Breaking change:** node-originated runs now stay on a reduced trusted surface.
</Warning>

Node-originated summaries and related session events are restricted to the
intended trusted surface. Notification-driven or node-triggered flows that
previously relied on broader host or session tool access may need adjustment.
This hardening keeps node events from escalating into host-level tool access
beyond what the node's trust boundary permits.

For an administrator-managed shared node, an `agent.request` event can deliver
a reply and a standard receipt through the named session's saved channel route.
If that session has no saved route, the agent request still runs without external delivery. Clients that need to choose
another recipient or send custom text must use the operator-authorized `agent`
or `send` RPC.

Durable node presence updates follow the same identity boundary: the
`node.presence.alive` event is accepted only from authenticated node device
sessions, and updates pairing metadata only when the device/node identity is
already paired. A self-declared `client.id` value is not enough to write
last-seen state.

## Silent local pairing

The Gateway treats a loopback source address as local. This includes a client
reaching a remote loopback-only Gateway through an SSH port forward: the SSH
server terminates the connection on the Gateway host, so the Gateway sees the
forwarded connection as loopback. This is intentional because ordinary SSH
access already implies local trust, including the ability to read the shared
Gateway token.

By default, trusted local connections silently approve first-time device
pairing plus role and scope upgrades. This keeps normal same-host and SSH
tunnel reconnects convenient. A native app that already paired as an operator
can add its first node role with the same device identity without a device
approval prompt, including retries of a pending request labeled as a repair.
This preserves its operator token. The Gateway also approves the initial node
capability surface directly for a silently paired, non-browser local device,
including a native app using remote mode to connect to a Gateway on the same
machine. No app-side SSH check or approval panel is needed.

This uses the same-machine, same-user trust boundary. Gateway command denies
and node-local OS permissions and exec approvals still apply. Later capability
surface upgrades and explicitly revoked node tokens still require approval.
Remote, trusted-CIDR, browser, and proxy connections do not gain local approval
from a device's earlier silent pairing.

Operators using shell-less, port-forward-only SSH keys or a multi-user Mac can
require explicit approval for every device:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        autoApproveLocal: false,
      },
    },
  },
}
```

With this setting, new pairing requests, role upgrades, scope upgrades, and
initial node capability requests use the normal approval flow even when the
connection is local. Re-enabling local auto-approval allows an unapproved initial
surface to be approved on reconnect, including one previously rejected.
Metadata-only reconnect refreshes remain automatic so routine client or OS metadata changes
do not create approval churn.

## SSH-verified device auto-approval (default)

First-time `role: node` device pairing from a private/CGNAT address is
auto-approved when the gateway can **prove machine ownership over SSH**: it
connects back to the pairing host (`BatchMode`, `StrictHostKeyChecking=yes`),
runs `openclaw node identity --json` there, and approves only when the remote
device id and public key match the pending request exactly. The key match is
what makes this safe: reachability alone never approves, so NAT co-tenants,
other users on a shared host, and LAN spoofing all fall through to the normal
prompt.

Enabled by default. Requirements for it to fire:

- The gateway process user (or `sshVerify.user`) can SSH to the node host
  non-interactively (keys/agent; Tailscale SSH works too), and the host key is
  already trusted.
- `openclaw` resolves on the remote `PATH` for non-interactive `sh -lc`.
- The connecting IP is a direct (non-proxied, non-loopback) private, ULA,
  link-local, or CGNAT address, or matches `sshVerify.cidrs` when set.
- Same eligibility floor as trusted-CIDR approval: fresh scopeless node
  pairing only; upgrades, browsers, Control UI, and WebChat always prompt.

While device approval is pending, the node client is told to keep retrying
(`wait_then_retry`), including while an SSH check is running. If the check fails,
the request remains available for manual approval and the node keeps retrying.
Failed SSH targets get a short cooldown (5 minutes after a key mismatch).

Pairing settings hot-apply without restarting the Gateway. Automatic approvals
recheck the current policy immediately before granting access, even if an SSH
check or store lock was already pending when the policy changed. Changes to SSH
verification settings use a fresh check and do not inherit the previous policy’s
cooldown. Already paired devices remain paired.

Approved devices record `approvedVia: "ssh-verified"` and their first declared
capability surface is approved in the same step — the key match already proves
the node runs under the operator's account on a machine they own, which is the
same claim a manual capability approval asserts. Later surface upgrades still
prompt.

Harden or disable:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        // Disable entirely:
        sshVerify: false,
        // ...or scope/tune the check:
        // sshVerify: { user: "me", identity: "~/.ssh/check", timeoutMs: 7000, cidrs: ["10.0.0.0/8"] },
      },
    },
  },
}
```

## Manual approval (macOS app)

The macOS app shows node and device requests in one OpenClaw approval panel.
Each request keeps the name, platform, source address, and all requested access
visible. System-command execution and device admin access are highlighted.
Node requests that Gateway classifies as requiring administrator approval also
show a warning for the whole request. Expand **Details**
for the full identity, app/core versions, and request metadata.

**Approve Node** approves the node's declared capabilities; it does not rotate
the device's access token. **Command-Return** approves only a single displayed
request. Return alone does not approve. **Not Now** or **Escape** hides the panel
without resolving requests. Device-pairing requests retain their normal
expiry; node capability requests remain pending until their lifecycle resolves
them.

For multiple requests, **Approve All** and **Reject All** apply only to the
displayed requests. Requests arriving after that view was displayed are not
included in the decision.

## Auto-approval (macOS app)

The macOS app can attempt a **silent approval** of node capability requests
when:

- the request is marked `silent` (the gateway marks the first capability
  surface silent when device pairing was approved non-interactively), and
- the app can verify an SSH connection to the gateway host using the same
  user.

If silent approval fails, it falls back to the normal Approve/Reject prompt.

## Trusted-CIDR device auto-approval

WS device pairing for `role: node` stays manual by default. For private node
networks where the Gateway already trusts the network path, operators can opt
in with explicit CIDRs or exact IPs:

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

Security boundary:

- Disabled when `gateway.nodes.pairing.autoApproveCidrs` is unset.
- No blanket LAN or private-network auto-approve mode exists; SSH-verified
  auto-approval (above) requires a cryptographic device-key match, never
  network locality alone.
- Only a fresh `role: node` device pairing request with no requested scopes is
  eligible.
- This approves the device only. Its first command surface still needs
  `openclaw nodes pending` and `openclaw nodes approve <nodeRequestId>`.
- Operator, browser, Control UI, and WebChat clients stay manual.
- Role, scope, metadata, and public-key upgrades stay manual.
- Same-host loopback trusted-proxy header paths are not eligible, because that
  path can be spoofed by local callers.

## Silent pairing supersede cleanup

Non-interactive approvals record their provenance on the paired-device row:
same-host local policy approvals as `silent`, trusted-CIDR node approvals as
`trusted-cidr`, SSH-verified node approvals as `ssh-verified`. Clients whose state directory is ephemeral (temporary homes,
containers, per-run sandboxes) mint a fresh device keypair per run, and every
run silently re-pairs as a brand-new device — without cleanup the paired list
grows one stale row per run.

When the Gateway silently approves a **local** device pairing, it retires
older `silent`-approved records that belong to the same client cluster
(matching `clientId`, `clientMode`, and display name) and are not currently
connected. Local clients run on the gateway host itself, so the cluster key
cannot match a different machine. Retired rows lose their tokens immediately;
any matching legacy node pairing entry is cleared and a `node.pair.resolved`
removal event is broadcast.

Boundaries:

- Each browser profile and each macOS or Linux desktop install keeps its own
  pairing, even on a shared computer. If you stop using one, remove its pairing
  with `openclaw devices remove <deviceId>`.
- Only records whose latest approval was same-host local (`silent`) are
  eligible, as trigger and as target. Trusted-CIDR and SSH-verified pairings
  cross hosts where display metadata is not a machine identity, so they are
  never removed automatically — use the Control UI cleanup or
  `openclaw nodes remove` for those.
- Owner-approved and QR/setup-code (bootstrap) pairings are never removed
  automatically. Records approved before provenance existed stay protected,
  even after a later silent re-approval of the same device id.
- Currently connected devices are skipped, so concurrent local sessions with
  separate state directories keep their tokens while live. Records approved
  within the last minute are also skipped, so simultaneous pairing handshakes
  cannot retire each other before their connections register.
- Affected clients are local by construction, so they re-pair silently on
  their next connection.

## Metadata-upgrade auto-approval

On an already-paired Mac, the CLI and probe can use `macos` or `darwin`
alongside the native app's versioned macOS label without re-pairing. The pinned
device family must still match.

When an already-paired device reconnects with only non-sensitive metadata
changes (for example display name or client platform hints), OpenClaw treats
that as a `metadata-upgrade`. Trusted non-browser local reconnects, including
same-host native app reconnects after OS version metadata changes, retain their
existing silent refresh behavior even when
`gateway.nodes.pairing.autoApproveLocal` is `false`.

For Control UI and WebChat clients, metadata upgrades follow the local
scope-upgrade rule: the connection must be local, local auto-approval must not
be disabled, and the current handshake must use `none`, shared `token`, or
`password` authentication. This avoids an approval prompt that the same local
caller could bypass by pairing a fresh browser key.

Remote browser clients and browser handshakes authenticated with a device token,
Tailscale, or trusted proxy still require explicit metadata approval.
`gateway.nodes.pairing.autoApproveLocal: false` also keeps browser metadata
changes explicit. This does not change the separate approval rules for scope
upgrades, role upgrades, or public-key changes.

The Gateway loads paired devices once during startup. Reconnects use those
committed, process-owned records for pairing lookups. Pairing writes publish updated records before the next authorization
check. Access metadata is recorded after the hello response and coalesced across
tabs of the same device; last-seen-only refreshes within one minute may be skipped.
This bookkeeping never grants access and cannot update a replacement approval.

## QR pairing helpers

`/pair qr` renders the pairing payload as structured media so mobile and
browser clients can scan it directly.

In Control UI, the QR image stays beside the pairing details during chat history
refreshes until it expires. The setup secret is not saved in the transcript or
the browser's disk cache. Reloading, reconnecting, or changing authentication
discards the live QR; run `/pair qr` again for a fresh code.
Browser snapshots saved by older versions also discard QR credentials on restore;
the remaining history is preserved and the sanitized snapshot replaces the old cache entry.

Deleting a device also sweeps any stale pending pairing requests for that
device id, so `nodes pending` does not show orphaned rows after a revoke.

## Locality and forwarded headers

Gateway pairing treats a connection as loopback only when both the raw socket
and any upstream proxy evidence agree. If a request arrives on loopback but
carries `Forwarded`, any `X-Forwarded-*`, or `X-Real-IP` header evidence, that
forwarded-header evidence disqualifies the loopback locality claim, and the
pairing path requires explicit approval instead of silently treating the
request as a same-host connect. See
[Trusted Proxy Auth](/gateway/trusted-proxy-auth) for the equivalent rule on
operator auth.

## Storage (local, private)

Pairing state lives on the paired device records in the shared SQLite state
database under the Gateway state directory (default `~/.openclaw`):

- `~/.openclaw/state/openclaw.sqlite` (paired devices with device auth,
  approved node surfaces, pending surface requests, pending device pairing
  requests, and bootstrap tokens)

If you override `OPENCLAW_STATE_DIR`, the database moves with it. Stop the Gateway
and run `openclaw doctor --fix` to import stores from older releases. Doctor leaves
`devices/*.json.migrated` and `nodes/*.json.migrated` archives behind. It imports
device approvals before folding node capabilities; existing SQLite approvals
take precedence. Normal Gateway startup reports pending legacy stores without
changing them.

Security notes:

- Device tokens are secrets; treat the state database as sensitive.
- Rotating a device token uses `openclaw devices rotate` /
  `device.token.rotate`.

## Transport behavior

- The transport is **stateless**; it does not store membership.
- If the Gateway is offline or pairing is disabled, nodes cannot pair.
- In remote mode, pairing happens against the remote Gateway's store.

## Related

- [Channel pairing](/channels/pairing)
- [Gateway protocol auth](/gateway/protocol/auth) — the wire contract for device identity, pairing signatures, and device tokens
- [Nodes CLI](/cli/nodes)
- [Devices CLI](/cli/devices)
