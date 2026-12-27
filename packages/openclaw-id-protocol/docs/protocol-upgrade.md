# Upgrading a claw's protocol

**Status: design, v1 → v2 is the first instance.** Code: `src/v2/succession.ts` (handover
record). Related: [v2 proposal](v2-proposal.md) (cutover and recovery decisions),
[versioning](versioning.md), [discovery](discovery.md).

## Goal

An owner whose claw uses an older remote-access protocol updates OpenClaw, sees
**Upgrade remote access** in the local Control UI and finishes in one guided flow of a few
minutes:

1. Sign in to OpenClaw ID once.
2. Keep the claw's address. No new name and no unlink.
3. Save the new recovery kit and confirm the binding.
4. Switch. The old protocol keeps serving until this step. Before it, cancelling or an
   interruption changes nothing. After it, the switch finishes even across a crash.
5. Reconnect people: one screen lists former owner devices, members and nodes with one
   action each, and restores paused automations in one confirmed step.

People who open the address afterwards on an old device see "This claw upgraded its
security. Sign in to reconnect", not "unlinked".

The owner never edits configuration and never unlinks. A claw that has never been linked uses
the same screens without the handover: this is also first-time v2 setup.

Success: an owner linked on v1 reaches working v2 remote access at the same hostname from the
local Control UI alone, and every interruption point either leaves v1 serving or finishes on v2.

## Principles

- **Continuity of address, not of trust.** The handover proves the same machine and the same
  account hold the address. It never carries authority across. This keeps the v2 cutover rule
  in [v2-proposal.md](v2-proposal.md): never translate a v1 pin, signature, grant or session
  into v2 authority. Owners, members and nodes re-establish trust under the new root.
- **One switch point.** Discovery retires the predecessor and installs the successor in one
  transaction. There is never a moment where both or neither serve the address.
- **The Gateway owns the active protocol.** It is recorded in Gateway state, not chosen by
  configuration. Configuration only says which protocol new setups and upgrades use.
- **Fail closed.** When the outcome of the switch is unknown, neither protocol admits remote
  peers until the Gateway learns it. Local access is never affected.
- **Reusable.** Each future protocol declares how much trust its upgrade carries. A full trust
  reset (v1 → v2) is the worst case this flow must support.

## Protocol: the succession record

`ClawSuccession` lets the predecessor's Gateway key hand its address to one exact successor.
It is a v2 record, so v1 readers never parse it, signed by the **v1** Gateway key `K_gw`:

```
domain = "openclaw/claw-succession/v2\0"
body = {
  audience,               // Discovery origin; stops replay to another Discovery
  hostname,               // the address being handed over
  predecessorClawId,      // v1 claw id
  predecessorBindingSeq,  // v1 binding_seq the signer currently holds
  successorClawId,        // v2 claw id
  successorBindingDigest  // v2 binding digest the owner confirmed
}
record = { body, signer: K_gw (Ed25519 public key, v1 encoding), signature }
signature = Ed25519(K_gw, domain || JCS(body))
```

Verification checks the signer equals the stored predecessor binding's `k_gw`, the signature,
the audience, `predecessorBindingSeq` equals the stored binding's `binding_seq`, the hostname
equals the predecessor's hostname, and the successor fields equal the setup request.

The handover also carries an ordinary v1 `ClawUnlink` for the predecessor at the same
`binding_seq`. Discovery stores it as the v1 tombstone, so every existing v1 client verifies
the retirement with the key it already pins. The succession record is stored beside it, so a
newer client that pins the same `K_gw` can also verify where the address went and show the
"upgraded" message instead of "unlinked".

Future upgrades add a succession record signed by the predecessor protocol's Gateway key,
in the successor protocol's domain. The predecessor's own statements never change.

## Discovery

`POST /v2/claws` (setup) accepts an optional `predecessor` with `{ unlink, succession }`.
Without it, setup is unchanged. With it, Discovery:

1. Requires the setup's normal evidence (confirmed enrollment code, fresh account session at
   confirmation, binding receipt, projection, route).
2. Requires a live v1 claw with that hostname owned by the setup account, and verifies
   `unlink` and `succession` against its stored binding as above.
3. In **one D1 transaction**: writes the v1 tombstone (`claw_unlinks`, with the succession
   record and successor claw id), moves the `claw_hostnames` row to the successor, deletes the
   v1 claw and its derived rows, and inserts the v2 claw. If any step does not apply, nothing
   does; a partial outcome must be impossible, enforced in SQL, not by request ordering.
4. Empties the v1 mailbox afterwards, best effort, as unlink does.

The moved hostname reservation keeps the same lifecycle as a native v2 claw's: after a later
v2 unlink, the same account can set up a new claw at that address, and no other account can.

Requests under `/v1/claws/{predecessor}/` then return `410 unlinked` with the stored
`ClawUnlink`, plus `succession` when present.

**Lost responses.** A repeated identical request after the switch must not fail ambiguously.
Discovery treats a retry whose predecessor tombstone names the same successor and binding
digest, and whose v2 claw exists with that digest, as success and returns the stored result.
Any other mismatch is a refusal.

Migration `0021` adds what this needs (succession and successor columns on the tombstone, and
any trigger changes so the hostname move and v2 insert stay atomic).

## Gateway

### Protocol policy

- Active protocol: stored by the OpenClaw ID state (`v1` linked, `v2` set up, or none).
- `gateway.openclawId.protocol` becomes the **offered** protocol for new setups and upgrades.
  Default: `v2`. An explicit `v1` keeps new setups on v1 and hides the upgrade.
- A v1-linked Gateway that offers v2 keeps serving v1 and offers the upgrade. It no
  longer refuses to start or silently goes dark.
- Once v2 is active, the Gateway never runs v1 again, whatever the configuration says. There is
  no v1 fallback.

The unreleased "this setting does not convert a linked v1 claw" behaviour is replaced.

### Upgrade states

```
none ─► preparing ─► confirmed ─► switching ─► retiring ─► active(v2)
           │             │            │
           └─ cancel ────┘            └─ unknown outcome: fail closed, resolve, then retire
```

- **preparing**: v2 keys and the setup binding are created beside the running v1 link. v1
  keeps serving. Cancel or restart discards the attempt.
- **confirmed**: the owner signed in and confirmed the exact binding (`/v2/claws/confirm`).
- **switching**: the Gateway durably records `{ successor, unlink, succession, request }`
  **before** sending. Before the request leaves, it stops admitting v1 peers, closes existing
  v1 remote sessions, pauses work that runs as remote principals, and stops publishing
  anything that changes the v1 `binding_seq`. These stay quiesced while the outcome is
  unknown, so no v1 session outlives the switch. After a restart it asks Discovery about the
  predecessor:
  - `410` with a succession naming this successor and digest: the switch committed; retire.
  - `410` without it: refuse and stay closed with `upgrade.state = "failed"`.
  - Predecessor live and the confirmed approval not yet expired (with a 60-second clock-skew
    margin): re-send the identical request.
  - Predecessor live and the approval expired (plus margin): the switch can never commit,
    because Discovery refuses expired approvals and codes. Discard the attempt and resume v1,
    which was never retired. The owner can start again.

  Remote access stays closed until one of these resolves.

- **retiring**: runs the v1 unlink's local effects without sending another unlink (Discovery
  already has it): revoke tunnel device tokens, stop the v1 tunnel,
  clear the v1 owner devices, members, nodes and invites. Before clearing, save a
  **former-people snapshot** (labels, account ids, roles, node names). Suspend automations
  that depend on removed principals using the reset suspension path.
- **active(v2)**: start the v2 authority with its registration lease. Prefer an in-process
  service swap. If that is impractical, a single supervised Gateway restart is acceptable when
  the flow resumes from state afterwards.

Every state is durable and restart-safe. Local access works throughout.

### API

- `openclawId.status` adds `protocol: { active, offered }` and
  `upgrade: null | { state, hostname, impact }`. `impact` counts owner devices, members,
  nodes, pending invites and automations that will pause.
- Setup actions (`setup_key`, `setup_prepare`, `setup_commit`) accept the upgrade: when a v1
  link exists, `setup_key` reuses its hostname, and `setup_commit` produces
  the handover. They accept the local operator, or a verified personal sign-in whose current role
  is admin, on one authenticated connection. The role is checked again right before the switch is
  saved. Only the account that owns the v1 claw can approve the binding.
- After an interruption, read `upgrade.state` from `openclawId.status`. The Gateway finishes a
  recorded switch itself. An attempt that never reached the switch is discarded, so start again
  with `setup_key`. `setup_resume` is only for unfinished first-time setup; upgrades refuse it.
- `openclawId.formerPeople` returns the snapshot for the reconnect screen; it is cleared when
  the owner dismisses it, which only the local operator can do.
- CLI: `openclaw id status` shows the offered upgrade and its progress. The flow itself runs
  in the Control UI, because saving the kit and confirming the binding need a browser.

## Control UI

One dialog serves first-time setup and upgrade, opened from the account menu and from an
**Upgrade remote access** banner when `upgrade.state` is available.

1. **What changes**: the address stays, the impact counts, and that people reconnect
   afterwards. Continue or Cancel.
2. **Sign in** with OpenClaw ID: a popup on the claw's computer, a device code on a personal
   sign-in.
3. **Address**: upgrade shows the current hostname, read-only. First-time setup reuses the
   name check from Make reachable.
4. **Recovery kit**: the Control UI issues the kit in the browser (`issueOwnerKit`, WebCrypto
   ML-DSA-87 and Ed25519). The kit and private keys never reach the Gateway. The owner
   downloads it and ticks "I saved it" before continuing. Browsers without native ML-DSA-87
   use this package's pinned libcrux module. If it can't be loaded or verified, the Control
   UI stops before sign-in; nothing is half-created.
5. **Confirm** the binding with the comparison code, then **Switch**. Progress shows the
   switch and retirement; a reconnect or Gateway restart resumes on the same step.
6. **Reconnect people**: owner devices (open the address on that device and approve it here),
   members (invite again), nodes (pair again), and paused automations (turn back on). A personal
   sign-in shows the list and opens the claw's address, where the owner connects with the kit and
   approves from an enrolled device. An account alone never approves a device. Paused automations are
   turned back on locally or from an enrolled device.

## Remote clients

- **Loader hosting**: owners upgrade one at a time, so the loader chooses its build per
  hostname. Discovery serves `GET /v2/hostnames/{hostname}/protocol` →
  `{ "protocol": "v1" | "v2" }` (`404` for unknown or retired names, public, cacheable for 60
  seconds), and the loader Worker serves the v1 or v2 assets on that origin accordingly. A v2
  assembly is never served on an origin whose protocol is v1.
- **Loader**: when a browser holds v1 state for an address now served by v2, or receives
  `410 unlinked` with a verified `succession`, it shows "This claw upgraded its security.
  Sign in to reconnect" and continues into v2 enrollment: an owner gets the approval or kit
  path, a member is told to ask the owner for a new invitation.
- **Mac app**: verifies the unlink and succession against the Gateway key it pinned, stops
  retrying, and offers sign-in with the successor already chosen. The v1 pairing stays saved
  until the v2 one is installed or the person removes it. A present but unverifiable
  `succession` is treated as unverified, not as a plain unlink. `OpenClawIDRetirement` in
  OpenClawKit owns the check; `fixtures/v2/retirement.json` holds the shared cases.
- **iOS app**: follow-up on the same OpenClawKit check. Older app versions show a connection
  error.
- **Later protocols**: the protocol lookup is unsigned, so clients only use an unknown value
  to ask for an update. How a v2 claw announces a later protocol is not defined yet.

## Delivery

| PR  | Repository  | Scope                                                                              |
| --- | ----------- | ---------------------------------------------------------------------------------- |
| 1   | openclaw    | This design and `ClawSuccession` in the protocol package                           |
| 2   | discovery   | Handover in v2 setup, atomic switch, retry, `410` with succession, protocol lookup |
| 3   | openclaw    | Gateway policy, upgrade states, retirement, snapshot, status, CLI, docs            |
| 4   | claw-loader | Per-hostname build, upgraded-claw message, continuation                            |
| 5   | openclaw    | Control UI setup/upgrade dialog and reconnect screen                               |

PRs 2–4 build on PR 1. PR 5 builds on PR 3. The Mac app followed; iOS messaging remains.

## Proof

One recorded run on an isolated Gateway against local Discovery and loader: link on v1,
reach the claw remotely, upgrade from the Control UI, reach the same address on v2 from a
fresh browser, and show the old v1 browser's upgraded message. Interruption tests cover
restart in every upgrade state, a lost switch response and a cancelled attempt.

## Open questions

- Whether D-29 (cutover sequencing) becomes "ship the flow, owners upgrade" rather than one
  coordinated switch day.
- Whether the email at cutover (D-30) links straight to the upgrade banner.
