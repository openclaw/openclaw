# Enrollment, invites and the membership authority (v1-draft, OCF-190)

**Status: v1-draft.** Code: `src/invites.ts`, `src/enrollment/sas.ts`, `src/authority/`.
Implements owner-key spec sections 6 and 7 at the protocol level.

## Reference membership authority

`src/authority/` is the Gateway's acceptance rules as pure functions over an in-memory
`AuthorityState`. The Gateway owns persistence (SQLite), the transport, and the side effects;
it either calls these functions or must pass the same acceptance tests (acceptance.md).
Every write returns `{ ok, status, state, events }`; events are the side effects the Gateway
must perform (`disconnect`, `invalidate_tokens`, `cancel_runs`, `notify_owners`,
`publish_snapshot`).

### Channels

| Channel          | Meaning                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `local_operator` | authenticated **direct loopback** (never traffic that came through the tunnel child, even though it arrives on loopback) |
| `tunnel`         | an authenticated device over the iroh tunnel                                                                             |
| `mailbox`        | through Discovery                                                                                                        |

The Gateway also runs the link ceremony (`linkClaw` and its first owner device) on
`local_operator` for an administrator whose direct connection carries a verified personal
identity (Tailscale, a trusted proxy, an enterprise principal), never for a shared token or
password, a member or the tunnel. Every other `local_operator` write, re-bind and owner reset
stay on direct loopback.

### Write rules

| Write                                         | Function                                   | Allowed channels       | Notes                                                                                               |
| --------------------------------------------- | ------------------------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------- |
| Link claw (pin R for good)                    | `linkClaw`                                 | local_operator         | spec 4                                                                                              |
| MembershipChange by an owner device           | `submitStatement`                          | tunnel, local_operator | `seq` must be current + 1; an `add_owner_device` certificate has the change's signer                |
| MembershipChange signed by R (kit enrollment) | `submitStatement`                          | any, incl. mailbox     | `add_owner_device` via mailbox emits `notify_owners: kit_used`                                      |
| Revocation                                    | `submitStatement`                          | any                    | removes keys listed at or before its `seq`, with every owner device they approved (no history kept) |
| InviteCap + proof key                         | `registerInvite`                           | tunnel, local_operator | `secret_hash` must equal SHA-256(proof key); expires within a week; at most 100 per claw            |
| InviteRedemption                              | `submitRedemption`                         | any (normally mailbox) | becomes **pending**, reserves the invite, admits nothing                                            |
| Approve redemption                            | `submitStatement` (`add` with `invite_id`) | tunnel, local_operator | must match the pending account and peer key; role equals invite role exactly                        |
| Deny redemption                               | `submitStatement` (`deny_invite`)          | tunnel, local_operator | consumes the invite                                                                                 |

Root supremacy: an R-signed statement is accepted wherever a device-signed one is, plus over
the mailbox. A refusal leaves the state unchanged and has no events.

### Owner reset (OCF-319)

The person at the machine always wins. Owner reset replaces a claw's root R with a new one R'
from a new recovery kit, for a lost or leaked kit or a claw the owner no longer controls
remotely. It is offered only on the machine: `openclaw id reset` (also with the Gateway
stopped) and a Control UI button on a direct `local_operator` connection. Over the tunnel the
Gateway refuses it with `not_local_operator` and the UI does not show it. Anyone who can run
processes on the Gateway host can reset; that is accepted, because operator access already
implies it.

Reset:

- makes a new kit (S', R'). The kit is shown once and never stored on the Gateway; R' signs the
  new ServerBinding and is dropped;
- removes every owner device, member and invite, closes every tunnel session and invalidates
  every tunnel-bound token. Local access is unaffected;
- keeps K_srv, K_gw, the claw id, the hostname and all claw data. The membership `seq` keeps
  counting up (Discovery and clients order snapshots by it);
- publishes, together, the new binding (signed by R', same claw, hostname, K_srv and K_gw,
  binding_seq + 1) and a `RootReset { claw_id, new_root_pub: R', binding_seq, issued_at }`
  signed by K_gw, the key in the binding being replaced (discovery.md, "Owner reset").

There is no root rotation, no root epoch and no frozen state: `root_epoch` stays in
OwnerDeviceCert, ServerBinding and Revocation as the constant 1 (`ROOT_EPOCH`), and any other
value is `malformed`. Nothing R signed counts under R'.

A browser pinned to R that reads the new descriptor gets `owner_reset` from
`verifyBindingForPin` when the reset is valid and signed by the K_gw its pin stored: it opens no socket, keeps no new pin and shows
"The owner reset access to this claw. Set up this browser again." It is set up again with the
new kit (kit enrollment below) or an approval from a new owner device. A root change without a
valid RootReset is still `root_mismatch`, the substitution warning.

Trade-off: K_gw now vouches for a root change, so whoever holds K_gw (the machine) can reset
the claw. Moving a claw to new machine keys is a separate operation, not designed yet.

### Unlinking a claw (OCF-281)

Unlinking ends a claw's link to OpenClaw ID for good. Like owner reset, the person at the
machine wins: part 1 is offered only on the machine, `openclaw id unlink` and an Unlink item
on a direct `local_operator` Control UI connection. Over the tunnel the Gateway refuses it with
`not_local_operator` and the UI does not show it. Before anything happens the owner is shown how
many people and devices lose access, that the address stops working at once and that the claw's
name can never be used again, by any account.

Unlinking needs Discovery to hold the current binding, because Discovery accepts a ClawUnlink
only for the binding it stores. While a move to new keys or an owner reset is not yet published
(the binding is newer than the one Discovery confirmed), the Gateway refuses with
`binding_unpublished` and keeps everything; the owner publishes first (`openclaw id status`,
`openclaw id publish`). A claw that was never registered at Discovery unlinks locally only.

Unlinking:

- signs `ClawUnlink { claw_id, binding_seq }` with the K_gw of the current binding;
  `binding_seq` names that binding, so the statement cannot be replayed against a later one and
  no older K_gw can sign one Discovery accepts;
- removes every owner device, member, member device, node and invite, stops the tunnel child,
  closes every tunnel session and invalidates every tunnel-bound token, and clears the link and
  binding. Local access, conversations and other claw data stay;
- sends the statement to Discovery (`unlinkClaw`, discovery.md "Unlinking"). If Discovery
  cannot be reached, the Gateway has still unlinked locally; it keeps the signed statement as a
  pending unlink and sends it when Discovery is next reachable. Discovery's `unlinked` answer to
  a repeat means the earlier send arrived.

Re-linking the machine later is a new claw: a new claw id and a new name, with no members.

A pinned client that reads the claw gets `unlinked` from Discovery with the ClawUnlink. It runs
`verifyClawUnlinkForPin`: signed by the K_gw the pin stored, for the pinned claw, not for an
older binding than the pin has seen. A verified unlink is final: the client clears the pin,
opens no socket, does not retry and shows "This claw was unlinked by its owner." An unlink that
does not verify is not final; the client keeps its pin and treats the claw as unavailable.

Part 2 (OCF-597) unlinks from OpenClaw ID home when the machine is lost. It reuses the same
statement body and endpoint with another signer (the recovery kit's R, or an owner device). The
body names no signer kind, so neither needs a new statement type. Accepting R needs only the
pin's `root_fp`. Accepting an owner device is more than a new signer: part 2 must also define
the evidence that the device was a current owner (for example the K_gw-signed snapshot
Discovery stored), which Discovery keeps in its tombstone and serves with `unlinked`, and how a
pinned client judges its freshness and a device's removal.

Owner device certificates have **no expiry unless the person approving the device enters
one** (`expires_at: null`). A device stops being an owner when its certificate expires or
it is removed from the claw's allowlist.

`ownerDeviceCertBody` is the certificate builder approvers use: `expires_at` defaults to
null, and an explicit expiry must be after the issue time. Approval UIs (SAS approval, owner
devices) offer the expiry as an optional field.

### Admission

`isAdmitted(state, peerKey, now)` is what the tunnel child asks for every connection: the
key belongs to a listed member or to a listed owner device active at `now` (certificate
issued no later than `now` plus 300 seconds of clock skew and not expired).
Enrollment refuses a certificate outside its window (`expired`, `not_yet_valid`). An owner
device stays active when its approver expires or is dropped for inactivity; only an explicit
revocation removes the devices it approved. `recordSeen` and `dropInactive` maintain the
inactivity clocks (statements.md, The allowlist model).
`nextOwnerExpiry(state, now)` gives the next expiry boundary, at which the Gateway closes the
sessions that device already has open. Discovery is not consulted; withholding a
snapshot cannot keep a removed key admitted (G4).

`snapshotBody(state, bindingSeq, now)` builds the MembershipSnapshot the Gateway signs with
K_gw for Discovery (relay admission, listings).

Not modeled here (Gateway work): pending-redemption expiry after 7 days, and persistence.

## Invites (spec 6.3)

1. The owner device generates `invite_id` (128 bits) and a 32-byte link secret, derives the
   **proof key** = HKDF-SHA-256(secret, salt `openclaw/invite/v1`, info `proof-key`), signs an
   InviteCap with `secret_hash = SHA-256(proof key)`, and registers cap + proof key
   **directly** at the Gateway. Discovery never sees the secret or the proof key.
2. Link: `https://<host>/_loader/invite#i=<invite_id>.<base64url secret>&r=<fp(R) hex>`. Email invitations append an opaque
   `invite_token`. The owner Control UI requests it with `returning: "invite_token"` on its Gateway
   registration RPC. Older callers and the tunnel HTTP API keep email-only invitations. After checking and recording the owner's invite, the Gateway confirms its issuer advertises
   `openclaw_invite_comparison_endpoint` in OIDC discovery, then posts only the invite's
   email audience and expiry to the configured issuer's `/invite-comparison` endpoint under
   its auth API. The issuer returns a fresh, expiring comparison token. The link contains no
   email. A missing token (including issuer unavailability) leaves email sign-in available.
   The loader reads the optional sign-in field from the original fragment, separately from the
   redemption fields. Neither the link secret nor the proof key is sent to the issuer. The
   Gateway checks the signed audience at redemption. The invitation has a dedicated loader
   path even without a token. Older loaders cannot open it. The current loader also accepts
   historical `/join` links and directs them to email sign-in when they lack a token.
3. The invitee signs in, makes D_I and W_I, and mails a self-signed `InviteRedemption` with
   required display `label` and
   `proof = HMAC-SHA-256(proof key, "openclaw/invite-proof/v1\0" || JCS({ account_id,
   claw_id, device_pub, invite_id, peer_key }))`.
4. The Gateway verifies (`verifyInviteRedemption`): self-signature, invite match, expiry,
   proof, audience (account id or email asserted by OpenClaw ID). Result: **pending**.
5. An owner approves (`add` with `invite_id`) or denies (`deny_invite`) **directly**.
   Approval must name the invite's exact role; any different name is `target_mismatch`.
   Roles are opaque names, not ranked privileges (see statements.md, "Statement types").

The Gateway keeps an invite only while it can matter. `registerInvite` refuses a cap that has
expired or expires more than a week from now, deletes spent records first, and refuses a new
invite while the claw holds 100. A record is spent once its cap expired (plus the clock skew)
and no redemption is pending on it (`withoutSpentInvites`); the Gateway also deletes spent
records before its other writes. Removing an owner device deletes the open invites it
registered.

## SAS approval of a new owner device (spec 6.1)

| Step | Message                                                                          | Function                                      |
| ---- | -------------------------------------------------------------------------------- | --------------------------------------------- |
| 1    | N -> E `start` {request_id, claw_id, device_pub, peer_key, label, commit}        | `sasCommitment(eph_N, start)` = SHA-256(eph_N |                                                   | JCS(start))                   |
| 2    | E -> N `accept` {eph_E, device_pub(D_E)}                                         |                                               |
| 3    | N -> E `key` {eph_N}                                                             | E: `verifySasCommitment`                      |
| 4    | both: ss = X25519, T = SHA-256(JCS({start, commit, eph_e, eph_n, device_pub_e})) | `sasSharedSecret`, `sasTranscript`            |
| 5    | both show 6 digits: HKDF(ss, info `openclaw/sas/v1`                              |                                               | hex(T)) mod 10^6                                  | `sasCode`                     |
| 6    | user confirms "matches" on both screens                                          |                                               |
| 7    | E -> Gateway (direct): MembershipChange `add_owner_device`                       | authority                                     |
| 8    | E -> N: AES-256-GCM under HKDF(ss, `openclaw/sas-mac/v1`                         |                                               | hex(T)) of {R pub, binding, OwnerDeviceCert(D_N)} | `sealHandoff` / `openHandoff` |
| 9    | N verifies the binding under R and the binding host, pins, connects              | `verifyBindingForPin`                         |

Why the commitment matters: a relay in the middle must fix the key it gives E (inside the
commitment it forwards) before it sees eph_E, and the key it gives N before it sees eph_N.
It cannot grind, so each attempt matches with probability 10^-6. X25519 needs WebCrypto
X25519 (current Chrome, Firefox, Safari; qualify alongside Ed25519).

### Approval from the original local Control UI (OCF-287)

The original linking browser retains its non-extractable owner-device key D in IndexedDB,
scoped to that exact origin. It signs the same certificate and membership change as the loader
approver, using `ownerDeviceCertBody` and the SAS helpers above. The Gateway
holds neither D nor the recovery-kit root. Direct-loopback operator access alone cannot sign.

The local browser sends its account token and exact D-signed Discovery request through the
owner-only `openclawId.authority` `device_mail` relay. The relay constructs only fixed device
binding/mailbox paths, preserves request bytes/signature, prohibits redirects and checks current
owner authorization before and after the request. It never signs device mail with K_gw.
This avoids adding loopback origins to Discovery's CORS policy.

For mail addressing, the browser binds D with a separate non-extractable mailbox-only peer
proof key W. W is not added to its owner certificate, membership, or tunnel admission.
Discovery's optional `OpenClaw-Owner-Certificate` header names the request's own D (the
certificate's `device_pub` must equal the signing device). Discovery then requires D in the
`owner_devices` of the claw's K_gw-signed snapshot for the current binding, with
`approve_device` among the caps listed there, for the claw's owner account. It does not trust
the certificate's own caps, signature or window: the snapshot is the authority. This
lets a local certificate with no peer keys read owner mail. It does not grant
membership or give an account session owner-device authority.

A single connection-owned mailbox long poll updates the notification and **Signed-in devices →
Approve a new device** without refreshing. Approval requires matching six-digit numbers.
Expiry is optional and defaults to none. Failed or uncertain membership submissions are not
resubmitted by the attempt; no sealed handoff is sent before confirmed admission.

Manual verification on an existing claw:

1. Use the original browser profile and exact local origin that linked the claw. `localhost`
   and `127.0.0.1` have different IndexedDB key stores. Sign in to OpenClaw ID if needed.
2. Open the claw's remote address in a separate fresh browser profile. Sign in as the same
   owner and choose **Approve from another device**.
3. In the original local Control UI, open the new-browser notification or **Signed-in devices →
   Approve a new device**. Compare all six digits on both screens; deny if they differ.
4. Leave expiry blank for no expiry, or enter the desired number of days. Confirm matching
   numbers on both screens and approve. The new browser must reach the Control UI on its own.
5. For a test browser, revoke its named device from the original browser's **Signed-in devices**
   afterward. Confirm that its remote connection ends. Do not revoke the original device,
   reset the profile, or paste a recovery kit to make this test pass.

## Member devices

An approved invite redemption records its signed `device_pub` and required `label` in
`MemberRecord.devices[peer_key]`, with `approved_by: { kind: "invite", invite_id }`.
The pending invite keeps both fields until approval. Labels are untrusted display text,
bounded to 256 UTF-16 code units like owner labels. A peer without this metadata still
connects but cannot sign; remove and re-invite it. There is no claim or migration path.

Members approve their own additional devices without an owner step or an invite. Reuse the
owner SAS commitment, transcript, six-digit code and all five mailbox steps unchanged:
N sends `start` to `"self"`; E is an admitted device of the same account. After the user
confirms the code, E signs `add_member_device { account_id, peer_key, device_pub, label }`
with its D and submits it over the tunnel **before** sending `sealed`. The sealed handoff
carries the same pinning contents as owner SAS. If no admitted member device is available, the new browser may ask an owner instead.
Its SAS start includes `member_account_id`, which is covered by the commitment and transcript.
The account is a claim, not authentication: the owner must compare the six digits with that
person over a trusted channel. The owner signs the existing `add_member_device` only after
that comparison; the Gateway refuses an account that is no longer a member at commit time.
The resulting device is an independent owner-approved root of the member device tree.
Ordinary member self-approval has no `member_account_id` and stays unchanged.
A saved member recovery kit can also restore a browser after losing every device (below).

The device inherits its member's current role. R and owners with `manage_members` may also
add one. Unknown accounts, full device lists, peer keys listed anywhere and signing keys
already used by an owner or member device are refused. A member cannot add to another account.
A successful add publishes the snapshot and sends owners `member_device_added` with the
new peer key's fingerprint. SnapshotMember is unchanged; device metadata stays at the Gateway.

Member browsing devices may sign only `add_member_device`, `set_member_recovery_kit` and `revoke_device`, directly over the tunnel,
never through the mailbox. They may revoke another device of their own account, not the
signing device. Removing a member peer key by any signer also removes every device of that
member whose `approved_by: { kind: "member_device", device_fp }` chain leads to it,
transitively, disconnecting and invalidating tokens for all removed peers. Invite and owner
approvals (`{ kind: "owner", by: "root" | fp(D) }`) are independent roots of that member tree.
`remove` and `set_role` keep their owner-only behavior.

## Member recovery kit

One optional `MemberRecord.recovery_kit.device_pub` lists a recovery-only member device.
Its `saved_at` is the signed registration statement’s `issued_at` in Unix seconds, exposed
through the existing member and owner membership projections for display.
It has no peer key and is never admitted to the tunnel, included in relay snapshots or bound
as a Discovery device. Its only authority is signing `add_member_device` for that same current
account, including over the mailbox. Normal member-device approvals still require the tunnel.
It cannot replace itself, revoke browsers, change roles, invite, or act for another account.

An admitted member D signs `set_member_recovery_kit { account_id, device_pub }` directly for its
own account. R and owners with `manage_members` may also manage the listing, but kit creation
is a member-browser ceremony. `device_pub: null` removes it; a fresh key replaces it. A key
already listed in another class or account is refused. The kit does not expire for inactivity.

Browsers it admits inherit the member's current role and record
`approved_by: { kind: "member_recovery_kit", device_fp }`. The verified kit takes effect
immediately at the isolated `admitRecoveredMemberDevice` decision point. There is no owner
approval gate. Each acceptance emits the existing `member_device_added` owner notice; the
Gateway atomically retains an owner-only use record naming the member, browser and admission
time. The owner Inbox displays that record even after browser/member removal. These display
records are not published in snapshots and never grant authority. Replacing or deleting the kit
invalidates its future approvals but keeps already admitted browsers. Remove those browsers
through the existing device controls, whose member-device descendant cascade is unchanged.

### Admission policy and owner evidence

Immediate admission lets a member recover while the owner is unavailable. Possession of the kit
and control of the same signed-in account are sufficient to add a browser. The owner receives a
warning Inbox item that names the member, browser and Gateway-observed time. Dismissing the
item on one browser does not erase the retained use record in Access → People. Refused or
replayed statements do not create successful-use records.

Requiring owner approval for every kit use is a separate design option. It prevents admission
until an owner reviews the new browser, but makes recovery depend on owner availability. That
option needs pending-request expiry, refusal, and revalidation of the account, kit and membership
sequence when the owner approves. It is not implemented or exposed as a configuration flag.
`admitRecoveredMemberDevice` is the decision point after key/account validation; the public
owner-evidence record is independent of that policy choice.

The Gateway stores each use in a separate `member-recovery-use:<seq>` row in its claw namespace,
in the same transaction as membership. Records retain the display name at admission and survive
kit replacement, browser revocation and member removal. Only the owner People response exposes
them. No record contains a kit secret, and no record grants admission. History remains with the
claw record; no age-based deletion policy is applied.
Removing the member deletes the whole MemberRecord, including its kit; re-invitation creates
no recovery key. A saved signature still needs the current membership sequence and listed key.

`createMemberRecoveryKit` generates a 128-bit secret and derives an Ed25519 member key using
HKDF-SHA-256 salt `openclaw/member-recovery/v1`, info `ed25519-seed`. It never derives R.
The JSON export contains `kind: "openclaw-member-recovery-kit"`, `claw_id`, `account_id`,
`hostname`, `root_fp` and a checksummed `OCM1-` code. OCM1 uses the OCK1 payload encoding,
but its distinct prefix and derivation domain prevent an owner-kit interpretation.
The whole artifact is required: its saved root pin authenticates the claw after site-data loss.
The secret and signer exist only during creation/recovery, never on Gateway or Discovery.

Recovery checks the signed-in account, claw and hostname against the artifact, verifies the
binding under its root pin and the K_gw snapshot, then signs the new browser's D/W admission
at snapshot seq + 1. `member_recovery` mail carries that single signed MembershipChange.
The Gateway independently verifies the current recovery-key listing and same-account target.
Mailbox receipt is not admission; the browser waits for its key in a verified snapshot.

## Kit enrollment (spec 6.2)

N decodes the kit (`decodeKit`), derives R (`deriveRootSigner`), checks fp(R), verifies the
binding against R, then signs with R its own OwnerDeviceCert and `MembershipChange
add_owner_device` (recorded as approved by `root`). These go to
the Gateway through the mailbox; the Gateway emits `notify_owners: kit_used`. N drops R.

N signs its `add_owner_device` at the seq of Discovery's snapshot + 1. When that snapshot lags
the Gateway (a failed publication), the Gateway refuses the statement as `seq_conflict`,
republishes its snapshot and mails N's device fingerprint a `notice` with `event: "seq_conflict"`
and `ref` = its current seq. While N still holds R it re-reads the K_gw-signed snapshot, checks
it is at least `ref`, and signs again at that seq + 1; otherwise it asks the user to retry.

## Headless node enrollment

Nodes have their own W key class: no account, member role, owner device D or owner
capabilities. W is generated and kept locally by the node. A node must never be enrolled as
an owner device or member to make connectivity work. The authority rejects overlap in either
direction, including an owner D or R with the same raw bytes as node W.

1. An owner device with `invite` (or R) creates an invite ID and 32-byte secret with
   `generateInviteSecret`, derives the existing `deriveInviteProofKey(secret)`, signs
   `NodeInviteCap { claw_id, invite_id, label, created_at, expires_at, secret_hash }`, and
   calls `registerNodeInvite(state, cap, proofKey, context)` directly. K_gw alone cannot
   register one. Node invites are always single-use; no audience/account or role is present.
   Creators default to `DEFAULT_NODE_INVITE_LIFETIME_SECONDS` (600 seconds / 10 minutes).
   Registration enforces `MAX_NODE_INVITE_LIFETIME_SECONDS` (3600 seconds / 1 hour) from
   creation and from registration, without a clock-skew extension. Expired caps are refused.
2. `buildNodeJoinLink` encodes `NodeJoinLink` as
   `openclaw-node://join#i=<invite_id>.<base64url secret>&c=<claw_id>&r=<fp(R) hex>&h=<hostname>&relay=<URL>[&d=<Discovery origin>]`.
   Values are URL-encoded. `parseNodeJoinLink` is the strict CLI/deep-link decoder. The five
   required fields must occur exactly once and the optional `d` at most once; unknown fields,
   query, path, credentials and malformed secrets/pins/origins are refused. `d` must be an
   HTTPS origin (HTTP only on localhost testbeds) without credentials, path, query or fragment.
   The relay must be HTTPS (HTTP only on localhost testbeds),
   without credentials, query or fragment. The link has no long-lived key. Treat the whole
   fragment as a secret: never put it in logs, analytics or an HTTP request target.
3. The node generates W locally, computes `computeNodeRedemptionProof(proofKey, parts)`:
   HMAC-SHA-256(proof key, `"openclaw/node-invite-proof/v1\0"` || JCS({ claw_id, invite_id,
   peer_key })), lowercase hex. The existing proof-key derivation is shared, but the HMAC
   domain and signed statement type are separate from member invitations.
4. W signs `NodeRedemption { claw_id, invite_id, peer_key, description, proof, requested_at }`. The
   envelope's `signer` is `ed25519:` with the same raw 32 bytes as `peer_key` (`iroh:`).
   The node sends `node_redemption` mail with W-signed Discovery authentication, no bearer
   token. `submitNodeRedemption(state, input, now)` checks W, invite, expiry and HMAC, then
   records **pending**, including the signed self-reported `description`, reserves the invite
   and notifies owners. It admits nothing. A pending redemption cannot be replaced in place.
5. The node terminal and owner approval dialog both show `nodeVerificationCode` for the
   pending redemption. The dialog shows its display name, platform, commands and capabilities.
   The owner must compare the codes and review that surface, then **explicitly click Approve**.
   Opening or leaving the dialog open never approves a node automatically.
   An owner with `manage_members` (or R) signs `MembershipChange` at current seq + 1,
   `add_node { peer_key, label, invite_id }`, directly at the Gateway. It must match the
   pending node W; it consumes the invite and retains its approved description in `NodeRecord`. `deny_invite { invite_id }` also handles nodes.
   Owner-device approval through the mailbox is refused. R retains its existing mailbox
   supremacy, but must still name a matching pending node redemption.
6. The node polls `getNodeDescriptor` using W, honoring rate-limit backoff. Only when W is
   in the verified current-binding snapshot's `node_peer_keys` may Discovery return the
   descriptor and snapshot. The node checks the link's claw ID, root fingerprint and hostname
   with `verifyBindingForPin`, applies `assessFreshness` to the snapshot, and dials only the
   verified K_srv. A pending/denied node gets no descriptor through node authentication.
   No node mailbox-read permission or user sign-in is needed.

### Verification code and self-reported surface

`NodeDescription` is `{ display_name, platform, commands: string[], caps: string[] }`.
It is required in W-signed `NodeRedemption.description`, retained in
`NodeInviteRecord.pending.description` and copied to `NodeRecord.description` on approval.
The name/platform describe what the node claims to be; they are not verified identity or authority.
Render them as untrusted text, never HTML, terminal escapes or instructions.

The strict schema rejects missing/unknown fields, duplicate list entries, malformed Unicode,
empty strings, C0 controls and DEL. Lengths use UTF-16 code units: display name at most
`MAX_NODE_DISPLAY_NAME` (128), platform `MAX_NODE_PLATFORM` (64); commands and caps each
contain at most `MAX_NODE_SURFACE_ITEMS` (64) unique names of at most
`MAX_NODE_SURFACE_NAME` (128) units each. Empty command/capability lists are allowed.
These bounds also bound the serialized signed description; no free-form nested payload is allowed.

`nodeVerificationCode({ claw_id, invite_id, peer_key, description })` computes SHA-256 over
UTF-8 `"openclaw/node-verification-code/v1\0"` followed by JCS of exactly those four fields.
Interpret the first four digest bytes as an unsigned big-endian integer, reduce modulo
1,000,000 and display six decimal digits with leading zeroes. List order is signed and stays
unchanged for code calculation. Proof and timestamps are excluded so Gateway receipt time
cannot change the code. The fixture `node_invite.verification_code` is a cross-language vector.
The code is for human comparison, not a credential, signature or automatic-approval signal.

### Discovery bootstrap routing

A claw hostname and an iroh relay URL may both differ from Discovery; clients **must not
infer** the API origin from either. The creating Gateway therefore states its configured
Discovery origin explicitly in the link's optional `d` field, so one link is enough. The
headless command contract is `openclaw node join <link> [--discovery-url <https-origin>]`.
An explicit flag wins over the link's `d`, which wins over the node's saved deployment
configuration; a distribution may supply a documented deployment default only when none
exists. CLIs that predate `d` refuse a link carrying it as malformed. This protocol defines no
universal production origin. With no configured origin, fail before generating W or sending
mail and request `--discovery-url`. The Control UI's copyable join command must include its
configured Discovery origin, especially for staging and independently hosted deployments.

The Discovery base is an HTTPS origin without userinfo, path (except `/`), query or fragment;
HTTP is permitted only for localhost testbeds. API paths in `DISCOVERY_ENDPOINTS` are resolved
against that origin. Store the chosen origin alongside the node's enrollment for subsequent
polling/reconnect. This is routing configuration, not authority: the link's claw ID, hostname
and root fingerprint must still verify the descriptor, binding and snapshot before dialing.
Never send the invite secret or proof key to the configured Discovery origin.

### Owner device node

A native app (the macOS app first) signs in with OpenClaw ID and becomes an **owner device**, not
a node-invite node. Its node is an implementation detail bound to that same approval:

- The app holds D and an owner peer key W in its own process, and a separate node key W_node
  that is the only key its node worker sees. W_node never holds human authority.
- **SAS approval.** `start` gains an optional `node { peer_key: W_node, description }`. The
  commitment and transcript cover it, so the six compared digits bind D, W and W_node and the
  surface the approver shows ("will also be able to run tools"). A browser's `start` has no
  `node` and commits exactly as before. Discovery relays `start` unparsed.
- **Kit enrollment.** The app derives R in-process and signs the cert and the change with the
  same `node`; it arrives over the mailbox as a `root_statement` (owners get `kit_used`).
- `add_owner_device { cert, node }` lists the device, then binds the node:
  `NodeRecord { owner_device: fp(D), added_by, description, … }` with no `invite_id`. The key
  must not be a human key (R, any D, any owner/member peer key, including the new device's) or
  another node's key; a device has at most one node, and binding a new key replaces the old one.
  A change without `node` leaves a listed device's node as it is.
- The node is listed in `node_peer_keys`, so tunnel and relay admission work unchanged, and its
  auto-pairing is bounded by the approved `description`, as for invited nodes.
- **Stop using for tools:** `remove_node { peer_key }` removes only the node; the device stays.
  The device (or anyone who may re-add it) turns it back on with a re-add carrying `node`.
- **Removing the device removes its node:** a Revocation of the device (directly or through the
  device that approved it) and an inactivity drop of the device remove the bound node with the
  usual node-removal events. A node from an invite is never bound to its approver.
- **An explicit expiry covers both keys:** when the device certificate expires, its human and
  bound node keys lose admission together. The Gateway closes their sessions, retires ID-derived
  node pairings and omits the node from snapshots and active listings. Independently approved
  descendant devices and invite-enrolled nodes keep their own lifetimes. Renew before expiry
  to retain the node's existing pairing; after expiry cleanup, certificate renewal alone does
  not restore the consumed automatic pairing. Pair the node explicitly again, or remove its
  listing and enroll it again.

### Node authority and lifecycle

`AuthorityState.nodes` is keyed by W. `NodeRecord` holds `label`, `listed_seq`, `added_by`
(root or approving owner fingerprint), `last_seen`, `description`, and either `invite_id` (from a
node invite) or `owner_device` (bound to an owner device, above). `node_invites` is a
separate map of `NodeInviteRecord`. Both invite maps share an ID namespace and a total
`MAX_INVITES` cap (100) and spent-record cleanup. Node links have the stricter one-hour
registration limit above; the member-invite lifetime is unchanged.
Removing an owner deletes the open node invites it registered, as for member invites;
already admitted nodes do not become owner approval descendants.

`MAX_NODES` is 256. Reapproving a still-listed node through a fresh pending invitation
preserves its listing seq and inactivity clock. `isAdmitted` includes node keys; `isNode`
distinguishes node-only principals. `snapshotBody` includes sorted `node_peer_keys` in the
K_gw-signed snapshot, never in owner/member lists.

When loading a claw persisted before node enrollment, the Gateway initializes the missing
unsigned `nodes` and `node_invites` maps before exposing its authority. Existing membership,
listing sequences and signed statements remain unchanged. The upgrade schedules a newly
signed snapshot with `node_peer_keys`; it never inserts fields into an old signed envelope.

`remove_node { peer_key }` and `Revocation { target_kind: "peer_key" }` remove nodes.
Revocation obeys the existing listing-seq rule, so replay cannot remove a fresh reapproval.
Removal emits `disconnect`, `invalidate_tokens`, `remove_node_pairings` (all naming W),
and `publish_snapshot`. The Gateway removes only node-role pairings whose provenance is
that W, never unrelated pairings. The authority itself stores no device pairing IDs.

`recordSeen` rate-limits node `last_seen` writes to hourly. The Gateway calls it for node
admission and authenticated node tunnel activity (including heartbeats), so a healthy
long-lived connection does not expire just because it has not reconnected. `InactivityWindows.nodeSeconds`
defaults to `NODE_INACTIVITY_SECONDS` (30 days); `nextInactivityDrop` includes nodes.
`dropInactive` returns the dropped peer keys and node-removal `events`; the Gateway performs
its existing owner/member inactivity effects too and advances/publishes its membership state.
As for existing member invites, expiry of an unresolved pending redemption after seven days
belongs to the Gateway's persistence/scheduling owner.

On the first node-role connect after signed admission, the Gateway may automatically approve
that W's node device pairing and initial command surface **only within the owner-approved
`NodeRecord.description.commands` and `.caps`**. Both announced sets must be subsets of those
stored sets (exact names, no wildcard expansion). Any additional command or capability goes
through normal capability approval; do not silently approve it or overwrite the stored consent.
The self-reported description by itself is informational: only the explicit owner approval
establishes this upper bound, and existing execution policy still applies. This is a one-time Gateway action,
not owner/member authority. A later manual pairing removal must suppress automatic re-pairing;
it does not silently become a new invitation. The Gateway owns that provenance and suppression.
