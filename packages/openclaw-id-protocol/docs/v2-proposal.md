# OpenClaw ID v2: remote trust and recovery

**Proposal, not deployed.** The package implements the browser device, recovery and ownership proof APIs below.
The [v1 draft](README.md) still describes the active protocol. Other sections describe
proposed semantics, not assigned fields, endpoints or error codes.

## Cutover and recovery decisions

Cut over before launch. Accounts can stay, but each claw enrolls afresh under a new root.
Replace kits, approve devices and nodes again, and invite members again. Retire v1 admission
and close existing v1 sessions at cutover. Never translate a v1 pin, signature, grant or
session into v2 authority. An unsupported peer must update and enroll, not negotiate down.

After cutover, a claw belongs to the **complete, current installation**, not the hardware.
Move the installation or restore a complete backup on another computer, VPS or container
host without changing the claw ID, hostname, generation or current grants. Stop the old
Gateway if possible, then start the restored one. There is no Move button, owner-approved migration,
hardware check, reset or unlink step. A recovery kit alone cannot move a claw.

Choose the action that matches the problem:

- **Approve another device** when a trusted approver is available. Confirm the new device
  against the request on both ends. Grant only the approved scope; keep existing access.
- **Use your recovery kit** when an approver is unavailable. Enroll a
  client for the same owner or member at the active Gateway. Use only the recovery key.
  A member kit cannot exceed current membership. Recovery does not invalidate a copied kit.
- **Reset all remote access** when trust is lost. Initiate at the Gateway and independently
  approve the exact reset through the owning OpenClaw ID account. Neither step alone
  suffices. No old kit or working remote client is required.
- **[Unlink](#account-unlink)** from the account to retire the claw ID permanently, for
  any reason, whether the Gateway is online or offline. Do not unlink to move a claw.

## Portable identity and active registration

The installation carries the Gateway's identity keys and durable trust state. Keep the
external owner's kit separate. A data-only copy, the account, a kit, or an old binding
alone cannot establish current authority. Moving an installation does not change keys
or advance the trust generation. Signing upgrades and resets are separate operations.

Discovery allows one renewable active registration per claw. Each Gateway run creates a
fresh run identity outside the copied installation and backups. A copied registration
or saved session cannot resume the old run. **The first valid registration wins.** Concurrent
starts must resolve atomically. Only the current run can renew or release its registration;
a delayed renewal, release or write from an earlier run cannot displace a later holder.
Starting a second copy never evicts a live holder. Report that the claw is already active
elsewhere, not that the second installation is local-only.

The production registration lasts 300 seconds. Discovery reports a conservative 299-second
window to allow for whole-second timestamps. The Gateway schedules renewal one third of
the way through that window (about 100 seconds), measured from when it sent the request.
Tests can use shorter grants. A clean shutdown releases the lease;
if a copy stops without releasing it, the lease can block another copy for up to 5 minutes.

After release or expiry, a contender may register only after proving the current binding
and reconciling the current generation, membership revision and grant commitment with
independently verified state. Check live grants and revocations before serving clients.
A newer local or published change must not be silently overwritten. If the copies diverge,
current authority cannot be established, or a reset is pending, block normal ID access
until reconciled. Expiry during an interrupted reset must not let another copy take over
with the retired state. An older backup cannot republish stale keys, restore a revoked grant,
undo a reset or revive an unlinked claw. A lease never grants membership.

Only the holder can serve OpenClaw ID clients or publish Gateway updates. Check that
registration at admission, renewal, publication and before ID-dependent effects. Stop
serving ID on release, on learning of supersession, or at expiry even while offline.
Refuse ID admissions, end ID sessions under Gateway control and stop work relying on
that authority. A returning run must register afresh. A disconnected run cannot learn
of supersession immediately; never promise instant shutdown across a partition.

This coordinates OpenClaw ID access, not all networking. It neither disables independently
configured self-hosted access nor kills arbitrary external sessions. It is **not theft
protection**: someone with a complete current copy may register first. Protect backups
like the running installation. A valid key proves possession, not which computer is genuine.

### Gateway signing key exposure

Anyone who can run commands as the Gateway's OS user can read `openclaw-id/gateway-v2.key`
in the state directory, including members using an unsandboxed tool-enabled agent.
Protect the staged `gateway-v2.next.key`, `endpoint.key`, its staged copy and the
node keys under `node-openclaw-id/` too. Refuse access through built-in file tools,
including sandbox file bridges. That guard does not block shell access. On claws with
members, [sandbox their tools](https://docs.openclaw.ai/gateway/sandboxing) without
mounting the state directory or granting host execution.

The signing key alone can take remote access offline through forged newer state and
impersonate the claw while the real Gateway does not hold the registration. It cannot
read data, change roles or membership, or approve devices on the real claw. Secure
the host and perform a full remote access reset after key exposure.

## Proposed trust model

Trust Discovery and the signed-in OpenClaw ID account to tell a device which claw is
its own and where to find it: the current binding and pin, route and Gateway key.
Clients do not need a separate trusted record or a history of bindings.

**Discovery and the account alone can never let anyone in.** The Gateway requires
something only the owner has: local control of the claw’s machine, an already-enrolled
device or the recovery kit. It checks the new device’s proof and the exact approval or
kit signature before enrollment, then enforces live grants at admission and use. Reset
still requires both local initiation and fresh account approval of that exact reset.

An iroh endpoint identifies a transport peer, not a grant. Bind it to the signed
enrollment and require fresh mutual channel proof before application traffic. Changing
a route does not change membership. A reset keeps the claw ID but retires every old grant.

## Browser channel proof (isolated integration)

The browser and Gateway negotiate `openclaw/tunnel/2` for this exchange. The existing
`openclaw/tunnel/1` transport is unchanged and is not a fallback. Enroll through the
separate account and enrollment path first. A transport endpoint alone is not a grant.

On each established connection both parties obtain the 32-byte `tls-exporter` channel
binding from [RFC 9266 section 2](https://www.rfc-editor.org/rfc/rfc9266#section-2).
Use it locally, never as a wire field, stored credential or diagnostic value. Each side
supplies `src/v2/channel.ts` with the account’s current binding and route, observed
endpoints, enrolled key pair, role, grant and scope. Do not infer a device from a relay
listing. The Gateway must resolve the current grant and hold the active registration.

Use one browser-initiated control stream before HTTP or WebSocket traffic. The exact
payload lengths, in order, are 32 bytes (browser challenge), 4659 (Gateway challenge
and signature), 4691 (both browser signatures) and 4627 (Gateway acceptance signature).
Check sizes before allocation. The browser verifies the Gateway before signing. The
Gateway checks current access before and after signing the receipt. The browser must
verify that receipt before exposing the session. Abort on refusal, cancellation, timeout
or malformed exchange. Reconnects must repeat the exchange; a liveness probe or an old
receipt cannot authorize another connection. The shared helpers implement the proof,
not the transport or continued enforcement after admission.

## Browser device identity decision

Enroll one browser device identity with two public keys: Ed25519 and ML-DSA-87. The
Ed25519 private key must be a non-extractable WebCrypto key. For enrollment proof and
every subsequent device signature, require **both** signatures over identical canonical
bytes covering the algorithm-labeled public key pair, role, profile and statement context.
Check both against the same approved pair. Neither key alone identifies an alternate signer.
Missing capabilities or a failed signature must stop the operation, never trigger a
single-signature mode or a different browser signer class.

Keep key generation, persistence, signing and verification behind a replaceable provider
interface. The protocol owns canonical bytes and the two-signature rule. A software
ML-DSA-87 provider is allowed where necessary, but its key does not have the custody
guarantees of a non-extractable WebCrypto key. Before removing it, prove native support
across supported browser engines, interoperability with existing implementations and key
persistence across restart and upgrade. Existing v2 devices must retain the same enrolled
pair or complete explicit re-enrollment before losing provider support. Never silently
replace a key. Native availability does not change signature policy.

### Package API

Call `createBrowserDevice(provider)` only for new enrollment. Store `handles` by structured
clone, separately from the approved public `signer.keys`. On reload, call
`restoreBrowserDevice(approvedKeys, handles, provider)`; it checks both keys against a fresh
local challenge. Never create a replacement on restore failure. Use `nativeMlDsa87` where
available or inject a pure ML-DSA-87 implementation through `softwareMlDsa87(ml_dsa87)`.
The software adapter encrypts the expanded key with a per-device, non-extractable AES-GCM
key. Signing still exposes plaintext to the software provider in memory.

`signer.sign(context)` and `verifyBrowserDeviceProof(approvedKeys, context, proof, verifier)`
use `browserDeviceSigningBytes`: UTF-8 of `openclaw/browser-device/v2` followed by a zero
byte and UTF-8 JCS of `v` (2), `profile` (`Ed25519+ML-DSA-87`), `keys`, `clawId`,
`generation`, `role` (`owner` or `member`), `purpose` (`enroll`, `channel` or `statement`)
and `payload`. Keys and proofs each contain exactly `ed25519` and `mlDsa87`. Binary fields
use unpadded base64url. The verifier supplies the expected context and enrolled keys,
not values selected by the proof. Callers must construct the payload from the complete
challenge or canonical statement and check freshness and current grants separately.

## Proposed signed statements

Sign a domain-separated, deterministic encoding of the entire unsigned statement: protocol
and version, kind, crypto profile, signer key or key pair and role, claw ID, generation
and typed body.
Bind each mutation to its exact predecessor revision and digest and to a unique operation ID.
Cover any validity bounds in the signature. Reject ambiguous encodings, duplicate or unknown
fields, unsupported profiles, missing required signatures and wrong key classes before effects.
Never select a weaker profile from unverified input.

- **Binding:** the external owner and Gateway attest to the hostname, Gateway key
  and binding revision. **Route:** Gateway
  signs the binding digest, endpoint and route revision. Pin revisions and digests per
  stream; reject rollback or different content at the same revision.
- **Grant or revoke:** a currently authorized approver signs the subject, device or node
  key, scope and request digest or exact grant being revoked. Require proof of the new key
  and consume the matching unexpired request once. An invitation alone is not a grant.
  The recovery key signs only enrollment for its registered subject. Notify owners
  on use. Check current authority again at commit, including after removal and re-addition.
- **Snapshot:** Gateway signs the binding digest, membership revision and resulting grant
  set digest. A mirror snapshot never overrides local revocations. A stale writer must
  reload and obtain a new approval for changed content, not silently rebase a signature.
- **Reset:** old Gateway signs the exact old binding digest and successor binding and
  snapshot digests, preserving claw ID and hostname. Require a fresh root and Gateway key,
  a new generation, a new root signature on the binding and new Gateway signature on the
  publication. Old-key evidence explains discontinuity; it cannot authorize publication
  alone. Clients must enroll again under the new generation.

## Proposed reset and interruption behavior

1. Initiate from the local Control UI or the CLI running on the Gateway host, including
   over SSH. A shell on the host can start the request, not approve it. Do not accept
   initiation through an OpenClaw ID tunnel or proxy. The CLI displays a URL and a
   short-lived code. Open the URL on a separate device and enter the code there.
   The code identifies the pending request; it is not owner approval.
2. On the independent OpenClaw ID surface, require the owning account to reauthenticate,
   verify the named claw and hostname, and explicitly approve the exact reset. Show the
   verified impact before confirmation: **All OpenClaw ID devices, including yours, lose
   access. Members, kits, invites, pending approvals, nodes and ID sessions become invalid.
   Work relying on those grants stops. The claw keeps its address and data. Independent
   self-hosted access and work continue.** Saving the new kit is a separate acknowledgment.
   Bind approval to the operation, exact predecessor and prepared successor, not just a
   login, code, account or claw. Changed plans require new confirmation.
3. Serialize with registration changes, unlink and other authority changes. Discovery
   independently verifies the active holder, owning account, reauthentication, unexpired
   approval and exact plan. The Gateway rechecks local initiation, holder, impact consent,
   kit acknowledgment and predecessor before commit. If ID is unavailable, wait; never
   bypass approval. Cancellation or failure before commit leaves trust unchanged. Normal
   registration expiry still applies. Self-hosted operations do not depend on ID uptime.
4. Commit the new generation, keys, sole fresh owner registration and pending publication
   together. Reject old grants, tokens, resumptions and approvals immediately. Close ID
   sessions under Gateway control and suspend affected runs, schedules and retries before
   further effects. Never silently substitute local authority. Discovery must recheck and
   consume approval atomically with conditional publication and retirement of the old key.
   Do not put the short code or approval credentials in public evidence.
5. After interruption, read the operation outcome before retrying. If committed locally,
   report **reset complete locally, publication pending**. Keep ID access closed until
   confirmed. Reconcile the exact successor by operation ID and reset digest. Resume only
   with valid approval for that plan. If it expired, request fresh approval. Never roll
   back to old grants, silently overwrite a conflict or treat a retry as a second reset.
   Re-enroll after publication.

## Cross-language acceptance gate

Before freezing bytes, share fixtures across browser, Worker, Node and native consumers.
Each case supplies raw input bytes, expected signing bytes, fixed keys, clock, prior pins
and grants, expected decision and resulting state. Run independent producers and verifiers
in both directions. Include these cases, not just successful signature checks:

- Same statement across runtimes; reject duplicate fields, invalid text, out-of-range
  counters, changed kind, claw, generation, role or profile, partial proofs and v1 input.
- Verify software and native browser proofs across engines and native clients in both
  directions. Reject either signature alone, either invalid signature, mixed device keys,
  signatures over different bytes and attempts to switch signer class. Confirm Ed25519
  private key export fails. With either provider unavailable, do not downgrade.
- Reload, restart and upgrade with stored keys. Verify both public keys remain unchanged
  and can sign after a provider change, or require explicit re-enrollment. Test loss of
  either key and verify native support alone never changes the required signatures.
- Accept a newer bound route with fresh channel proof; reject a swapped endpoint, replayed
  proof, stale route or same-revision fork. No credentials released on failure.
- Accept scoped approval and same-member recovery; reject replay, expired request, removed
  member kit, node-as-owner and stale revocation against a newly issued grant.
- Move a complete installation after clean release. Restore after a crash and wait for
  expiry. Race two current copies: only one holds registration. Reject a stale renewal,
  release or publication. Stop ID service on holder loss, including expiry while offline.
- Reject kit-only takeover, stale binding or grants, a revoked device after restore and
  a copy predating reset or unlink. Test account Unlink online and offline for any reason.
  Retry safely and confirm no copy restores the retired claw. Reuse the hostname with
  a new claw ID and generation on the same account. Reject a different account, the
  retired ID or generation, and the old devices, invitations and routes.
- Exercise local UI and host CLI initiation over SSH. Reject ID-tunnel initiation, a code
  without independent reauthentication and approval, wrong account, changed plan, expired
  request, unchanged keys and stale predecessor. Verify reset preserves address and data,
  not pins or grants. Test dependent work and an independent self-hosted schedule.
- Interrupt ID service before approval and after local commit. Verify the waiting and
  publication-pending states, restart, duplicate submission and competing publication.
  Expect at most one transition, no restored authority and no disruption to independent
  self-hosted operations.

## Decisions still open

- Choose provider implementations, signature profiles for other key classes, key exchange,
  and remaining size limits. Identity signatures alone
  do not provide post-quantum transport confidentiality. Specify remaining canonical bytes and key IDs.
- Specify registration lifetime, renewal timing, how a run proves it holds the current
  registration, and how to reconcile divergent or incomplete backups without restoring
  stale authority. Decide whether to rotate iroh endpoints on reset.
- Specify kit replacement policy, reset approval expiry, durable outcome lookup and
  conflict handling between Gateway and Discovery, including a reservation if needed.
  These are implementation choices, not alternatives to independent owner approval.

## External ownership and signing upgrades (local proposal)

Call `issueOwnerKit({accountId, clawId, generation}, initialGatewayKeyId, provider)` on
the owner’s client. Use the Gateway key ID from the account’s setup or reset request. Save one
kit and register its two distinct public keys through confirmed setup. The owner secret
controls both purposes; copying the kit compromises both. Never place it or either private
key on the Gateway. Member kits have only a recovery registration. An account, Gateway,
recovery signature or unregistered key is not external proof of ownership.

Derive the initial ownership key **before** encoding the kit. Use HKDF-SHA-256 on the same
32-byte secret as recovery, salt `openclaw/ownership/v2`, info UTF-8 JCS of `accountId`,
`clawId`, `generation`, `profile` (`ML-DSA-87`) and `keyRevision` (initially 0). Use the
32-byte result as the pure ML-DSA-87 seed. No pin or current binding enters this derivation.
`kitKeyId(purpose, publicKey)` commits to `{profile, purpose, publicKey}` with purpose
`ownership` or `client-recovery`. `initialTrustPin(identity, ownerKeyId, gatewayKeyId)`
commits to `{accountId, clawId, generation, ownerKeyId, gatewayKeyId}` at setup. These
commitments are SHA-256 of UTF-8 `openclaw/key-id/v2` or `openclaw/initial-trust/v2`,
respectively, one zero byte and UTF-8 JCS of the indicated fields. Binary values use
unpadded base64url. The initial `rootPin` stays unchanged through upgrades. Clients can
get it from the signed-in account’s current binding. Recovery includes this immutable pin,
not a rolling key ID. `ownerPublicKey(kit, context, keyRevision, provider)` derives the
public key for a trusted revision; a revision number never authorizes a change.

`proveOwnership(kit, expected, provider)` signs only a scoped `OwnershipChallenge`.
Use UTF-8 `openclaw/ownership-proof/v2`, one zero byte and UTF-8 JCS of `v: 2`,
`profile: "ML-DSA-87"`, the five owner context fields, `ownerKeyId`, `keyRevision`,
`bindingDigest`, `audience`, `challenge` and `intent`. Use a fresh random 32-byte
challenge, 32-byte IDs and digests, and a nonblank verifier audience. `prove-ownership`
has no mutation authority. `unlink-lost-host` is a historical proof vector, not an
authorization for account unlink or transfer. `upgrade-signing-keys` additionally requires the exact
`successorDigest`. `establish-binding` and `accept-signing-keys` prove possession for
setup and a proposed successor respectively. Neither substitutes for current approval.
`accept-reset` proves possession only for the fresh owner and exact reset transcript.
No other intent or payload is supported. Show the owner the intended
action and verifier before signing. `verifyOwnership(expected, registeredOwnerKey,
signature, verifier)` checks a 4627-byte signature against trusted state. The verifier
must issue, expire and consume the exact challenge once and recheck the current binding,
account and registration at commit. A signature is not a session or an operation receipt.

For a planned upgrade require both this owner approval and independent current Gateway
approval over the same predecessor and successor, with proof of the successor keys. Check
the active holder, claw, hostname, generation, initial pin and owner. Advance signing key
IDs and revisions without resetting grants, memberships, kit registrations or automations.
Carry registrations forward atomically; discard pending proofs bound to the old digest.
Never accept a Gateway-only owner replacement. Portability requires no signing upgrade.
For future profiles specify new derivation labels and verification rules before use. Do not silently
change profile or reissue a kit. Full reset is a separate confirmed operation establishing
a fresh generation and pin, not an upgrade. Publication, live state and reset authorization
remain outside these proof helpers.

`fixtures/v2/ownership.json` uses secret bytes 0 through 31, challenge bytes all 0x04,
and SHA-256 of `synthetic gateway key` and `synthetic binding` as example inputs. Node
HKDF, sorted JSON and WebCrypto generated the independent IDs and transcript digest.

## Account Unlink

Offer **Unlink** in the owning OpenClaw ID account, whether the claw is online or
offline, even if both the host and recovery kit are lost. Require a fresh authorization-code
sign-in with recent `auth_time` (the same rule as reset approval) and explicit confirmation
of the selected claw and permanent loss of its remote identity. Account control is sufficient.
No recovery kit, owner device or Gateway signature is required. A local Control UI or CLI
shortcut only opens this account flow. It cannot authorize the operation, and is not
available over the tunnel. The machine-signed [v1 unlink](discovery.md#unlinking) is unchanged.

Discovery checks the owning account, confirmation, hostname and current binding digest
at commit. Serialize with setup, publication, upgrade, reset and registration lease changes.
Atomically record the outcome under the account and operation ID, permanently retire
the claw ID, withdraw routing and end the registration. Reconcile a lost response
against the recorded outcome, not a second operation. Do not expose account information
or credentials in public retirement responses.

Only the same account can reuse the hostname (`<name>-<account tag>.<domain>`) in
normal setup. Discovery requires a new claw ID and a fresh generation. The account
tag stays reserved to its owner. Reusing the address never restores the retired claw:
reject its devices, invitations and routes even when the hostname matches. An old
copy cannot reclaim the address or retire the replacement.

On renewal or next startup, a definitive retirement from Discovery for this claw ends
remote access. Stop the tunnel and clear v2 registration, grants and trust. A missing
route, refused lease or network error is not retirement. Keep local data, configuration
and automations; work depending on remote access follows the usual access-loss rules.
Members see a connection error. To enable remote access again, use normal setup.
Unlink never grants access, moves a claw, wipes a machine or proves it has stopped running.

## Joint binding evidence (local proposal)

Owner, Gateway and Discovery each call `prepareClawBinding(request)` for the same plan. This is one pure ML-DSA-87 test profile, not a production provider choice
or an algorithm negotiation mechanism. Use `gatewayKeyId(publicKey)` for the initial
Gateway ID (the key commitment above with purpose `gateway`). Use different owner and
Gateway keys. Keep the owner kit on the client. Never send a private key between parties.

- **Setup:** require no existing authority for this enrollment. Supply `kind: "setup"`
  and `initial` (the account’s owner context and canonical lowercase ASCII
  `hostname`). Recompute the initial pin from both public keys. Start binding `revision`
  and owner `keyRevision` at zero with a null `predecessorDigest`.
- **Upgrade:** supply `kind: "upgrade"`, the verified `current` binding and separately
  pinned `currentDigest`. Never let the submitted receipt select the predecessor. Keep
  the account, claw, hostname, generation and initial pin. Advance the binding revision
  once and the ownership derivation revision only when its public key changes. Require a
  key change; reject crossing the two roles. The owner client checks the proposed owner
  key against its own kit at that revision before approval. No reset intent is supported.
- **Both:** supply proposed `ownerKey` and `gatewayKey`, the verifier's `audience`, a
  fresh 32-byte `challenge` and an independently verified `grantDigest` of the live
  authority to carry forward, including grants, scopes and recovery registrations.
  It excludes the binding digest itself. Grants may have changed since the last key
  rotation. Never take that commitment from the proposed successor. The authority owner
  must recheck the snapshot below atomically with the pinned predecessor,
  challenge expiry and single use. Persist the new binding and unchanged relationships
  together. Reject stale or forked publications, including after restart.

`bindingDigest` is SHA-256 of UTF-8 `openclaw/claw-binding/v2`, one zero byte and UTF-8
JCS of `binding`: `v: 2`, `kind: "claw-binding"`, `profile: "ML-DSA-87"`, the five
owner context fields, hostname, both public keys, both revisions, predecessor and grant
digests. Binary fields use unpadded base64url. `owner` is the successor challenge for
`proveOwnership`; `gateway` is the byte string for the corresponding Gateway signature.
Both cover the new digest. For upgrades also sign `currentOwner` and `currentGateway`
with the incumbent keys over the old and new digests, even when one key is unchanged.
The Gateway signs UTF-8 `openclaw/gateway-binding/v2`, one zero byte and UTF-8 JCS of
`v: 2`, `profile: "ML-DSA-87"`, `role: "gateway"`, `intent`, `bindingDigest`, `audience`,
`challenge` and, only for incumbent approval, `successorDigest` from the paired challenge.

Call the plan's `verify(text, verifier)` on exact JCS text of `{binding, owner, gateway}`
plus `currentOwner` and `currentGateway` for an upgrade. All four proof fields are
signatures, not challenges. Accept the prepared binding only after verification and
local authorization. Setup is not a replacement route. A valid chain proves key and
hostname continuity, not physical host continuity. Check the active registration and
current authority before committing an upgrade. Restoring a complete current installation
needs no upgrade. Full reset requires separate initiation, independent owner approval and
a fresh generation.

## Canonical grant snapshot (local proposal)

Call `prepareGrantSnapshot({...ownerContext, bindingDigest}, {subjects, nodes})` on a
complete, consistent projection of the current authority. The Gateway supplies all live
owner and member grants, **not** just the recovery store or reset inventory counts. Require
one owner matching the pinned account. Each subject supplies:

- `grant`: the live `{accountId, role, grantId, scopeDigest}`. A grant ID identifies one
  incarnation. Rejoining requires a new grant, new device approvals and a separately
  approved registration before recovery can resume.
- `registration`: the independently approved Gateway record for this exact account,
  role, grant ID, claw, generation, initial pin and binding digest, with `recoveryKey`.
  Use `null` for a member without a kit. Do not infer approval from submitted keys.
  Before an initial binding exists use `bindingDigest: null` on both the context and
  prepared registration. This cannot produce a recovery grant.
- `devices`: every currently admitted `{keys: {ed25519, mlDsa87}, scopeDigest}` pair,
  excluding enrollment timestamps and operation IDs. Resolve effective device scope
  against current authority before projection. Digest equality alone cannot test scope
  containment. A stored but revoked or out-of-scope pair is not live authority.

Nodes are a separate set of `{nodeId, grantId, keyId, scopeDigest}`, never operator
accounts. The node authority supplies a 32-byte key commitment, not a transport endpoint.
Scope digests commit to the effective rights determined by their authority owners. This
contract defines neither new rights nor a node signing profile. Fail closed if the complete
inventory, approval, key separation or scope projection cannot be established.

`text` is UTF-8-ready JCS of `{v: 2, kind: "grant-snapshot", clawId, generation, rootPin,
subjects, nodes}`. Each subject flattens the four grant fields, `devices` and the approved
`recoveryKey` or null. Sort subjects by `accountId`, each device list by `keys.ed25519`
and nodes by `nodeId` in ascending UTF-16 code-unit order, without locale folding. Reject
duplicate accounts, grant IDs, node IDs, node keys and reused device or recovery keys.
Use canonical unpadded base64url. `grantDigest` is SHA-256 of UTF-8
`openclaw/grant-snapshot/v2`, a zero byte and UTF-8 `text`. It excludes binding keys,
the rolling binding digest, revision counters, pending requests and notices.

Pass this live `grantDigest` to `prepareClawBinding`. Discovery compares it to the
independently authenticated current snapshot commitment, not the candidate's own claim.
Keep membership revision and binding digest in the signed publication envelope. Advance
registrations to the jointly verified binding atomically; the same grants then hash to
the same value. Full reset starts a fresh generation, pin and owner grant, not a copy.
`recoveryGrant(accountId)` returns the registered subject fields for a recovery request
or null. Recheck against live authority at commit. The Gateway recovery store's
`predecessorDigest` covers its own binding, revision and records; it is **not** `grantDigest`.

## Compact signed grant publication (local proposal)

Keep the complete `prepareGrantSnapshot` inventory and its `text` local. Only the
commitment travels in this evidence. It contains no account list, scope details,
device or recovery keys, node identifiers, kit secrets or authentication codes. It
cannot rebuild Discovery's account listings, per-member visibility or relay admission
rows. Do not authorize access from it or substitute it for those checks. Use the separate
signed projection and server route below. No new endpoint, retention rule or active
v1 behavior is implied.

1. Supply `state = {binding, bindingDigest, previous}` from authenticated state, never
   from the incoming publication. For setup or a key upgrade, first reconstruct the
   binding from independent inputs and require `await plan.verify(receipt, verifier)`.
   Recomputing its digest checks consistency, **not** approval. For ordinary updates
   use the currently pinned binding. Load the latest accepted checkpoint as `previous`;
   use null only for initial setup or inside the reset-only proof below to prepare the
   new generation. Never discard a predecessor to recover a missing checkpoint.
2. On the Gateway call `signGrantPublication(state, {membershipRevision, grantDigest,
   issuedAtMs}, sign)` with the live membership authority's nonnegative safe-integer
   revision and matching snapshot digest from one consistent read. `sign` uses the
   bound Gateway's pure ML-DSA-87 key. The output is exact JCS text.
3. Discovery calls `verifyGrantPublication(state, text, verifier)` with the existing
   ML-DSA-87 verifier. Reject null. On success, recheck the pinned binding and exact
   predecessor under the writer and commit the checkpoint atomically with any approved
   binding transition. An older concurrent writer must reload. Keep request authentication,
   freshness policy, operation deduplication and local revocation checks separate.

The Gateway signs UTF-8 `openclaw/grant-publication/v2`, one zero byte and UTF-8 JCS of
`{v: 2, kind: "grant-publication", profile: "ML-DSA-87", bindingDigest, predecessorDigest,
membershipRevision, grantDigest, issuedAtMs}`. Add `signature` (4627 bytes) for the wire
record. Binary values use unpadded base64url. The returned `GrantCheckpoint` contains
`bindingDigest`, `membershipRevision`, `grantDigest`, `issuedAtMs` and `publicationDigest`
(SHA-256 of the exact signing bytes, independent of signature randomness). The next
`predecessorDigest` is this publication digest, not the recovery-store or binding digest.

- Initial evidence requires a revision-zero binding, null predecessor and its exact
  grant digest. Membership revision is independent of binding revision.
- On the same binding accept a higher membership revision or refresh the same revision
  with the same grant digest and a strictly later timestamp. Reject forks and rollback.
- For a jointly verified immediate successor, the successor Gateway signs the same
  membership revision and grant digest as the prior checkpoint and the digest must match
  the new binding. Do not restart the membership counter. Publish pending membership
  changes before rotating. A full reset needs its own authorization and publication path.
- `issuedAtMs` is a positive safe-integer Unix timestamp in milliseconds and cannot
  decrease. It does not establish wall-clock freshness. Verify the exact prior state
  even for a valid signature; never treat a replay as a new write.

At 256 members with ten browser pairs each, 20 owner devices, 256 nodes and maximally
escaped test IDs, the local snapshot exceeds 9 MiB. The largest signed record is 6497
ASCII bytes, within Discovery's 80 KiB general and 1 MiB snapshot body budgets. The
parser caps input at 8192 code units before decoding. Enforce route byte limits separately.

`fixtures/v2/grant-publication.json` is public synthetic data for Node and workerd.
Prepare `request`, verify `receipt`, then verify `publication` with the plan's binding
and digest and null previous checkpoint. Compare to `checkpoint`. Independent sorted
JSON, Node SHA-256 and ML-DSA-87 signatures generated the vector. Use the runtime's
real verifier; a missing algorithm is not permission to skip verification.

## Discovery listing and relay evidence (local proposal)

Preserve the current listing and relay rows, not a public copy of the grants. The Gateway
projects one consistent, independently approved membership read into exactly four lists:

- `members`: `{accountId, role}` for every listed member, including members with no
  endpoints. Keep the existing opaque ID (1–256 UTF-16 code units, no normalization)
  and member role name. The owner remains the separately established account.
- `ownerPeerKeys`, `memberPeerKeys`, `nodePeerKeys`: three disjoint sets of current
  `iroh:` endpoint keys. Do not attach a member's keys to their account. Verify per-device
  and per-member limits before flattening. The mirror checks at most 256 members, 200
  owner keys, ten keys times the number of members in aggregate, and 256 node keys.

Sort members by exact account ID and each key set by endpoint text, ascending UTF-16
code units. Reject duplicates and extra fields. Do not include signing or recovery keys,
grant or node IDs, scopes, invites or the server endpoint. The projection authenticates
what the Gateway reported, not its completeness or the full local grants. It confers no
operator, node-certificate, device approval or mailbox rights. Keep existing request
authentication, account visibility, relay rules, retention and expiry unchanged.

Use `state = {binding, bindingDigest, previous}` with the independently verified current
binding and latest `DiscoveryCheckpoint` (null only when preparing the first record of a generation). Call
`signDiscoveryProjection(state, publication, projection, sign, verifier)` on the Gateway
and `verifyDiscoveryProjection(state, publication, text, verifier)` at Discovery. Both
verify the exact compact grant publication above. Reject null. The result contains the
canonical `projection` and its `checkpoint`, the grant checkpoint plus `projectionDigest`.
For the same membership revision, including refresh and joint key rotation, the projection
must be unchanged. Publish changed rows only with a higher membership revision. The
Gateway must independently check that the rows and grant commitment agree before signing.

The projection digest is SHA-256 of UTF-8 `openclaw/discovery-rows/v2`, a zero byte and
UTF-8 JCS of the four lists. The signed body contains `v: 2`, `profile: "ML-DSA-87"`,
`kind: "discovery-projection"`, `bindingDigest`, `publicationDigest`, `predecessorDigest`
(the previous projection digest or null) and `projection`. For both projection and route,
sign UTF-8 `openclaw/<kind>/v2`, a zero byte and UTF-8 JCS of the body with the current
Gateway key. Add the 4627-byte `signature` as unpadded base64url and transmit exact JCS.

The server route has its own `previous` checkpoint. Call `signDiscoveryRoute(state,
serverKey, sign)` and `verifyDiscoveryRoute(state, text, verifier)` with that route state,
not a membership checkpoint. The signed body contains `v: 2`, `profile: "ML-DSA-87"`,
`kind: "discovery-route"`, `bindingDigest`, `serverKey`, `revision` and `predecessorDigest`.
Start at revision zero and null predecessor on the initial binding; advance by one against
the current route digest, including when signing under the immediate successor binding.
The verifier returns null or `{serverKey, checkpoint}`. The route checkpoint holds the
binding digest, revision and `routeDigest` (SHA-256 of the signing bytes). Never infer a
server route from peer keys. A route update does not change membership or its checkpoint.

At commit compare the exact stored predecessors, enforce existing server-key uniqueness
and atomically replace the corresponding current rows. Use only verified route evidence
for `server`, and the three peer sets for their respective relay sources. Never carry
stale rows across a binding change. Require fresh channel proof separately before use.
The escaped-ID cap test wraps the signed projection, initial binding receipt, publication
and signed route in 746,476 bytes, below the 1 MiB snapshot/descriptor budget. Enforce
byte limits before parsing; do not raise the general 80 KiB limit.

## Full reset evidence (local proposal)

A reset is neither setup over an existing record nor a signing upgrade. It requires the
host-side initiation and independent owning-account approval described above. Never ask
for the old owner kit. The Gateway and Discovery independently load `current = {binding, bindingDigest,
checkpoint, route}`: the pinned binding, its digest, latest Discovery checkpoint and
server route checkpoint. Refuse missing or divergent state; never infer it from the
submitted proof. The Gateway must also pin its exact local recovery-store predecessor.

1. On the active installation generate a fresh Gateway key. On the independent owner client
   call `issueOwnerKit` for the same claw and account, new generation and new Gateway key
   ID. Derive the public recovery key from that same kit and confirm it was saved. Never
   send the kit or private keys to the Gateway. The client checks its own keys, pin and
   the complete proposed reset before signing.
2. Gateway calls `prepareResetSuccessor(current, inventory, replacement)` against the
   complete approved live inventory. Supply the new `generation`, `rootPin`, `ownerKey`,
   `gatewayKey`, `recoveryKey`, `grantId` and `scopeDigest`. This checks the old inventory
   against its checkpoint and constructs exactly one new owner grant and registration,
   no devices, members or nodes. Only the new generation, pin, binding public keys and
   grant digest leave this step. Do not publish the registration, grant ID or scope.
   After verification store the new registration with the new binding digest. Check key
   freshness and historical non-reuse locally; different public keys cannot prove that
   the client generated a fresh secret.
3. Each participant reconstructs `plan = await prepareClawReset({current, successor,
   operationId, challenge, audience})` with the confirmed plan, a unique operation ID,
   fresh public 32-byte challenge and expected verifier. **Never use the short-lived
   pairing code as a challenge or operation ID.** Keep it out of the transcript, receipt and logs.
   The new generation starts at binding and owner key revision zero with the same claw,
   hostname and owner account and a newly computed initial pin.
4. The successor Gateway signs the new generation's first publication, empty projection
   (all four lists empty) and explicit server route using the existing helpers with the
   plan's binding and digest and `previous: null`. These are provisional, not permission
   to replace a claw. `proof = await plan.prepareProof({publication, projection, route},
   verifier)` checks the three records. It rejects nonempty public rows. Discovery cannot
   infer the private owner-only inventory from its commitment; the local check in step 2
   and independent confirmation of that exact successor are required.
5. The retiring Gateway signs `proof.currentGateway`: UTF-8 `openclaw/reset-remote-access/v2`,
   a zero byte and UTF-8 JCS of `{v: 2, kind: "reset-remote-access", profile: "ML-DSA-87",
   before, after, operationId, challenge, audience}`. Each side commits to `bindingDigest`,
   `publicationDigest`, `grantDigest`, `projectionDigest`, `routeDigest`, `membershipRevision`,
   `issuedAtMs` and `routeRevision`. SHA-256 of those signing bytes is `resetDigest`.
   The fresh owner signs `proof.owner` through `proveOwnership`; the fresh Gateway signs
   `proof.gateway`. Both use the role-specific binding transcripts with `accept-reset`,
   the successor binding digest and `resetDigest` as their challenge.
6. Call `await proof.verify(text)` with exact JCS of `{binding, owner, gateway,
   currentGateway}` using the successor binding and three base64url signatures. Reject
   errors or null. The returned successor checkpoints and server key are evidence only.
   No setup, upgrade, unlink or recovery signature substitutes for reset evidence.

Recheck host-side initiation, impact consent, current registration and the exact
predecessor under the Gateway writer. Discovery independently enforces owning-account
reauthentication and explicit approval of this exact operation and reset digest, not
possession of the CLI code. Recheck and consume the approval with conditional publication.
Serialize against unlink and reconcile retries as described above. No proof grants a
session, replaces active registration or transfers a device grant across a reset.
Endpoint rotation policy is unchanged.

## Client recovery kit codec (local proposal)

For initial owner setup use `issueOwnerKit`, not a caller-selected pin. The lower-level
`issueClientRecoveryKit(context)` issues recovery material against an existing pin, not
an ownership registration. Supply
`role` (`owner` or `member`), `accountId`, `clawId`, `generation` and `rootPin` as nonblank
strings of at most 256 UTF-16 code units each. Kits carry only a fresh 32-byte
`secret`; recovery always supplies the context from trusted state.

The recovery code is `OCK2-` for owner kits or `OCM2-` for member kits, followed by
Crockford base32 of `secret || checksum`. `checksum` is the first three bytes of SHA-256 of
UTF-8 `openclaw/client-recovery-code/v2`, a zero byte, the four-character prefix, then
`secret`. The 56 payload characters are written in hyphen-separated groups of four. Readers
accept any case, spaces, hyphens, line breaks and the Crockford aliases O, I and L. They find
the code inside a longer kit document, accept the same code repeated, and reject two
different codes. The checksum catches typos, not forgery. The prefix names the role, so a kit
for the other role, a v1 `OCK1`/`OCM1` code or a truncated code fails with a specific error
before any secret is used.

`clientRecoveryKitLines` formats the kit document: the code, optional kit ID and account
label, claw address, creation date, `Account ID` and `Claw ID` lines, and a warning. The two
ID lines let `clientRecoveryKitSubject` route sign-in before the kit is checked. They are not
trusted.

Kits issued before the code existed are exact JCS text (at most 8192 code units) of the
context fields plus `v: 2`, `kind: "client-recovery"`, `secret` and `checksum`. The checksum
is SHA-256 of UTF-8 JCS without `checksum`; both binary values use unpadded base64url.
Readers still accept that artifact, after trimming surrounding whitespace, only when it
rebuilds exactly against the expected context. The code and the artifact derive the same
keys from the same secret.

`withClientRecoverySeed(text, expected, consume)` reads the code or legacy artifact and binds
it to the expected context before calling the client-side consumer. HKDF-SHA-256 uses the secret,
UTF-8 salt `openclaw/client-recovery/v2` and UTF-8 JCS of the context plus `v` and `kind`
as info. The 32-byte output is cleared when the callback settles. Never send the kit
or seed to the Gateway. Strings and copies made by a consumer cannot be cleared by the codec.

## Browser client recovery enrollment (local proposal)

Register `clientRecoveryPublicKey(kit, expected, provider)` through an independently
approved setup or replacement flow. Store the key against that exact identity and grant
incarnation. It is the raw 2592-byte public key of pure ML-DSA-87 (FIPS 204, empty
context, no prehash) with the codec's 32-byte output as the key generation seed. This
key is only for client recovery. It is not the root, a host binding, a reset credential or
a session opener. No active wire version changes.

On the active Gateway, verify the current pinned binding, authenticate the account and
check the live grant. Create a short-lived pending request for the new browser pair. Supply these eight
`ClientRecoveryEnrollment` fields from trusted state, not the submitted proof:

- The five kit identity fields and the registered `recoveryKey`.
- `challenge`: a fresh, unpredictable, single-use 32-byte Gateway nonce.
- `requestDigest`: SHA-256 of the exact approved enrollment request. Its canonical bytes
  must commit to the current verified Gateway binding, operation ID, predecessor revision and
  digest, subject and grant incarnation, scope, new device pair, relay endpoint, method, challenge and expiry.
  The Gateway supplies the live grant. The client checks its own identity and endpoint.

`clientRecoveryEnrollmentForRequest(request)` computes the eight fields above. Hash UTF-8
`openclaw/client-recovery/request/v2`, one zero byte and UTF-8 JCS of the flat request
plus `v: 2`, `kind: "client-recovery-request"` and `profile: "Ed25519+ML-DSA-87"`.
The request contains the five kit identity fields, `recoveryKey`, `bindingDigest`,
`grantId` (unique per incarnation), `scopeDigest`, `predecessorRevision` (nonnegative
safe integer), `predecessorDigest`, `operationId`, `keys` (`ed25519`, `mlDsa87`),
`peerKey` (iroh endpoint), `method` (`kit` or `approval`), `challenge` and `expiresAtMs`
(positive safe integer, Unix milliseconds). IDs are opaque
nonblank strings of at most 256 UTF-16 code units. The root pin and digests are 32-byte
SHA-256 commitments supplied by the pinned trust and grant owners; their input formats
belong to the corresponding v2 statements. Reject duplicate fields before decoding.

The Gateway prepares a request from authenticated, active v2 authority and an
independently approved registration. It lasts 30 minutes when a member asks the owner to
approve and five minutes otherwise, including kit recovery. Retain that exact pending request. The client
checks the account binding, Gateway signature, method, time, local endpoint and signer
pair and takes the grant and scope from that challenge. At completion the authority owner must run the supplied decision
inside its atomic consume-and-enroll transaction with fresh authority and pending state.
A null decision means no effects. Otherwise consume once, enroll only the returned pair
under that same grant and record owner notification together. The decision is not a
session credential. V1 authority and channel admission do not implement this transaction.

The Gateway's `clientRecovery` operations use the existing serialized claw writer. The
trusted setup owner supplies an independently approved public registration and root pin;
`register` accepts only an account selector. Authentication and live grant lookup are
owner dependencies, not proof fields. One pending request per account survives restart;
a new one replaces it. A membership change keeps other accounts' waiting requests, with the
same code. A request is invalid once its own account is removed or its grant, role,
recovery key or devices change, and after a reset, unlink, upgrade or new binding. The
request's predecessor revision and digest record the state it was issued against;
completion checks the live grant, scope and binding and commits against the current
revision. A signed approval still names the current revision and digest, so an approver
must sign again if membership changes first.
A rejoined member needs a newly approved key matching the new live grant. Replacing
the old registration drops that incarnation’s devices and pending request atomically.
`complete` stores the pair, consumes the request and queues a `kit_used` owner notice
in one replacement. Call `deliverOwnerNotices` after enrollment and at startup; the sink
must deduplicate by claw and operation reference, including after a lost acknowledgment.

Only the independent reset approval owner can supply the confirmed successor and exact
predecessor. A local reset stores the replacement public owner registration, no devices,
and the pending operation and predecessor together. Treat missing, changed or pending
`clientRecovery.status()` as unavailable for dependent operations. Only confirmation
of the same operation, binding, revision and digest permits enrollment to reopen on the
active holder. This is the
local state transition, not an account approval verifier, root custodian or Discovery publisher.
No trust source is installed by default; no v1 records are converted.

A local UI or host CLI operator (including over SSH) can initiate a reset preview.
For v2 the trusted inventory owner’s `resetInventory(binding, nowMs)` supplies the verified
hostname and complete current member, device, node, open invitation and pending approval
totals for that binding.
A missing projection or unavailable field is `null`, not zero. The separate `recovery`
counts cover only registered kits matching current grant incarnations, their paired
devices within current scope and unexpired pending requests. Never add these counts
to the complete totals or infer all membership from them. While publication is pending,
finish that reset before previewing another. Preview neither grants nor revokes access.

For v2, derive the retiring scheduler lineage `{v: 2, clawId, generation}` from the
verified predecessor binding. Saved owner and member authority also carries `grantId`;
recheck the current grant incarnation before running work. A joint signing-key upgrade
preserves this lineage. Removing and re-adding a member does not revive the old grant.
A full reset retires the entire predecessor generation, not a public key or pin.
Missing verified lineage or unavailable inventory blocks reset before commit. Persist
the retiring lineage and scheduler store key with the local reset.
The scheduler checks that owner and intent at write admission, suspends matching jobs
and revokes their standing grants. Record the result through the claw writer. After an
interruption, replay this step before recovering queued work or starting new jobs, even
if the scheduler committed and only its receipt was lost. `stopRequested` counts stop
requests, not confirmed exits. Reconcile after settlement; do not clear the reset on
publication until suspension has succeeded with no outstanding stop requests.

Use unpadded base64url for binary fields. On the client call
`proveClientRecoveryEnrollment(kit, expected, signer, provider)` with the new browser
signer. Its ML-DSA key must differ from the recovery key. The returned object contains only `device` (both browser signatures) and
`recovery` (4627-byte ML-DSA-87 signature). The browser transcript above uses `enroll`
and the UTF-8 JCS payload `{kind: "client-recovery-enrollment", profile: "ML-DSA-87",
accountId, rootPin, recoveryKey, challenge, requestDigest}`. The kit signs UTF-8
`openclaw/client-recovery/enroll/v2`, one zero byte and that full browser transcript.

`verifyClientRecoveryEnrollment(expected, pendingKeys, proof, verifier)` checks all three
signatures. Reject duplicate JSON fields at decode. Verification is stateless: at commit,
atomically recheck the unexpired request, account, active Gateway registration, exact
binding, generation, recovery key registration and current membership and scope. Consume
the challenge once and enroll only that pair and peer. Invalidate registrations on removal even
after rejoin. Notify owners on use.
Require normal channel admission separately. Client recovery cannot claim an active registration.

`nativeRecoveryMlDsa87` requires WebCrypto ML-DSA-87 `raw-seed` import, non-extractable
signing, `getPublicKey` and public JWK export.
For software recovery, pass `softwareRecoveryMlDsa87(ml_dsa87)` a trusted implementation
(this package ships [libcrux](../libcrux/README.md)) whose `keygen(seed)` is deterministic for the 32-byte seed and never retains it. Check
against the member fixture before selecting a provider. The adapter wraps the expanded
key in memory for the operation and clears its temporary key bytes. Do not persist the
recovery signer. Stop if seeded derivation is unavailable; never substitute random keys
or weaker algorithms.

`fixtures/v2/client-recovery.json` was built independently with Node HKDF, manually
ordered JSON, WebCrypto ML-DSA key import and `node:crypto` signatures. Public test data
only: member kit secret bytes 0 through 31, Ed25519 and device ML-DSA seeds and challenge
respectively 32 copies of 0x02, 0x03 and 0x04. The synthetic request is the UTF-8 string
`synthetic enrollment request`. Compare transcript SHA-256 values and verify signatures;
randomized signatures need not reproduce byte for byte.

## Ceremony relay through Discovery (local proposal)

Setup, reset approval and client enrollment need the owner's client and the Gateway to
exchange public ceremony messages before either can reach the other directly. Discovery
relays them. It never holds a kit, private key or session credential of the other party,
and relaying grants nothing: every message is an existing signed statement or public key
that the receiving side verifies itself. Discovery additionally enforces account ownership
and reauthentication where this document requires independent approval.

**Authentication.** The Gateway sends `x-openclaw-registration-holder: <holder>` from
its live [registration lease](#portable-identity-and-active-registration); a stale holder
gets `409 conflict`. Clients send `Authorization: Bearer <credential>`. A _session_
call accepts an ordinary Discovery account session. A _fresh_ call requires a verified,
unexpired OpenClaw ID token from the authorization-code flow with `auth_time` no more
than 300 seconds old and not in the future. An account session (`ds_`) is not fresh;
a CLI device-grant token lacks `auth_time` and cannot approve. The only alternative for
the browser is the derived ceremony bearer below, and only for the listed calls.

**Same-tab browser sign-in.** Only the configured account host (`claws.crabd.xyz`)
handles OIDC. Neither an issuer token (including a refresh token) nor an account-wide
Discovery session reaches the claw origin or Gateway.

1. At the claw origin, save a single-use `{hostname, clawId?, flow, state, verifier,
   expiresAtMs, code?, inviteId?, accountId?, requestId?, operationId?}` in `sessionStorage`
   for ten minutes. Use `location.hostname` and include `clawId` whenever known from a
   pin, enrollment or pending reset. Navigate in the same tab to the account host with
   only the validated `hostname`, `flow`, random `state`, S256 `challenge` (unpadded
   base64url of SHA-256 of the random ASCII `verifier`) and, for reset continuation
   only, the identifier below. Keep invitation secrets, reset codes, device material
   and kits at the claw origin.
2. Bind this handoff to independent OIDC state. Use a separate nonce and PKCE verifier
   and the account host's registered `/auth/callback`. Send `prompt=login&max_age=0` for
   every flow except `member` and `join`. Validate the response and use the new ID token,
   never a cached or refreshed session. For those two, an active issuer session is enough,
   unless the person signed out on this browser. Before minting a ticket, show the claw and
   the signed-in account, and wait for the person to confirm or choose another account
   (`prompt=login&max_age=0`). A link alone must never send a request or accept an invitation.
3. From that exact account `Origin`, call Discovery `POST /v2/origin-tickets` with
   `Authorization: Bearer <new ID token>` and `{hostname, flow, state, challenge,
   requestId?, operationId?}` → `{ticket, origin, expiresAt}`. Discovery verifies the
   token and active sign-in, and refuses the ticket at or after the flow's sign-in deadline:
   the token's `exp` for `member` and `join`, otherwise the earlier of `exp` and
   `auth_time + 300`. It resolves the exact live v2 hostname to one claw ID, derives its HTTPS origin and checks the account against
   the flow below. Reject reserved, unknown, ambiguous or retired names. Store only a hash
   of the opaque ticket, bound to that claw ID, hostname and origin, the verified account, email and verification status, issuer
   `sid`, `iat`, `auth_time` and `exp`, flow, state and challenge. The ticket expires
   at the earlier of 60 seconds after minting and that sign-in deadline.
4. The account host checks `origin` against the validated target and redirects only to
   that origin's `/_loader/#ticket=…&state=…`. Accept no return URL, custom path or
   forwarded query. Capture and immediately scrub the fragment with `history.replaceState`
   before handling invitations or navigating. Require matching, unexpired pending state
   in the initiating tab. Missing, mismatched, expired or different-tab state requires
   a restart, never automatic continuation.
5. The claw page calls Discovery `POST /v2/origin-sessions` with `{ticket, state, verifier}`
   → `{session, accountId, clawId, origin, flow, expiresAt, freshUntil, requestId?,
   operationId?}`. Discovery checks the exact claw `Origin`, state, S256 challenge,
   ticket expiry, active sign-in and current hostname-to-claw binding, then atomically
   consumes the ticket once. The page checks the returned canonical HTTPS origin
   (`origin === location.origin`), `pending.hostname === location.hostname`,
   `flow === pending.flow` and, whenever known, `clawId === pending.clawId`. Check reset
   continuation fields as below. Clear the handoff and resume only on success. Keep
   `session` in memory only. V2 tickets and sessions are distinct from v1.

**Derived bearer scope.** Discovery checks the bound origin, claw, account, flow,
current access and logout status on every call. Check the actual request ID, method
and approver against that scope, not just the route. `expiresAt` and `freshUntil` are
Unix seconds. The session expires 15 minutes after redemption and cannot be renewed.
Redemption sets `freshUntil` to the earlier of the session's `expiresAt` and the sign-in
deadline from step 3, using the original `exp` and `auth_time` from the verified ID token.
For every fresh call Discovery rejects requests at or after `freshUntil`. The longer
deadline for `member` and `join` is safe because both grant nothing until the owner
compares the code and approves. A raw ID token still needs a recent `auth_time`
for every fresh call, including `askOwner`. Neither minting nor redemption restarts that
clock. Record the original `auth_time` for reset approval.
Ordinary calls may finish after freshness expires, but never after session expiry or logout.

| `flow`      | Required account                            | Fresh calls                                                                                 | Session calls                                                                        |
| ----------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `approval`  | Owner or current member                     | Create enrollment with `method: "approval"`, no `askOwner`                                  | Claw lookup and enrollment follow-up                                                 |
| `member`    | Current member in the membership projection | Create enrollment with `method: "approval", askOwner: true`                                 | Claw lookup and enrollment follow-up                                                 |
| `join`      | Invitee; no prior membership required       | Create a member join request matching the signed target                                     | Poll that account's join result only                                                 |
| `recover`   | Owner or current member                     | Create enrollment with `method: "kit"`                                                      | Claw lookup and enrollment follow-up                                                 |
| `reset`     | Owner                                       | Submit successor keys, approve the exact reset digest, then create successor kit enrollment | Claw lookup, code lookup, read that reset plan and follow up on successor enrollment |
| `reconnect` | Owner or current member                     | None                                                                                        | Claw lookup to verify the current address only                                       |

Enrollment follow-up means reading the challenge, submitting device proof (plus kit
proof for `kit`), cancelling or polling the matching enrollment. Only `member` can set
`askOwner`. For `join`, Discovery matches the verified account to the signed target,
supplies verified email when available and rechecks the session on result reads. After
session expiry, return through the account host to resume the existing pending join request.
Never accept the derived bearer for setup, account unlink, v1,
another claw, session renewal or any unlisted operation. Native raw-token calls and
ordinary account sessions retain their existing permissions.

**Reset approval session** (one active request per claw; replacement only before local commit):

1. Gateway, local operator only: `POST /v2/claws/:clawId/reset-requests` (holder)
   `{gatewayKeyId, impact, expiresAtMs}`. `gatewayKeyId` names the fresh successor Gateway
   key; `impact` holds the nullable totals of `resetInventory`. Discovery caps expiry at
   ten minutes and answers `201 {requestId, code}`. `code` is eight characters from
   `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, shown once and stored only as a hash.
2. Client: `POST /v2/reset-requests/lookup` (session of the claw's owning account)
   `{code}` → `{requestId, clawId, hostname, gatewayKeyId, impact, expiresAtMs}`. Any
   other account, a spent or expired code, or more than five failed lookups per request
   gets `404`. For a `reset` bearer check the bound claw and owner **before** spending
   the code; bind the bearer to the returned `requestId` and discard the spent code.
3. Client, after the user confirms the impact and saves a new kit for
   `{clawId, accountId, generation: fresh, gatewayKeyId}`: `POST
   /v2/reset-requests/:requestId/keys` (fresh) `{generation, ownerKey, rootPin,
   recoveryKey, acknowledged: {impact: true, savedKit: true}}` → `204`. Once only.
4. Gateway: `GET /v2/claws/:clawId/reset-requests/:requestId` (holder) →
   `{state, keys?, approval?}` with `state` one of `waiting_keys`, `keys`, `planned`,
   `approved`, `published`, `expired`, `cancelled`.
5. Gateway, with those keys as `PublicationResetOwner.inputs()`: `POST
   /v2/claws/:clawId/reset-requests/:requestId/plan` (holder) `{plan, evidence}`, where
   `plan` is the exact `prepareClawReset` request JSON and `evidence` is the successor
   Gateway's signed `{publication, projection, route}` → `204`. Discovery stores both
   verbatim and checks that `evidence` verifies against the plan's successor binding.
6. Client: `GET /v2/reset-requests/:requestId` (session) → `{plan, evidence}`. It
   reconstructs the plan, runs `plan.prepareProof(evidence)` to obtain `resetDigest`, checks
   its own keys, the claw, hostname and predecessor, and signs `proof.owner`.
   `POST /v2/reset-requests/:requestId/approve` (fresh) `{operationId, resetDigest,
   owner}` → `204`. Discovery records the account, `auth_time`, operation and digest.
7. Gateway, after the local commit: `POST /v2/claws/:clawId/reset-requests/:requestId/publish`
   (holder) `{proof, publication, projection, route}`. Discovery verifies the full reset
   evidence against its current pin and the recorded approval (same operation and digest,
   unexpired), then atomically replaces the pin, installs the successor checkpoints and
   route, clears the holder and marks the request `published` → `201 {checkpoints}`.
   Retain the original lookup result, submitted public inputs, approved plan and evidence
   across request expiry. If only expiry blocks this verified post-commit call, record
   the exact operation and digest as pending publication for this claw and owner in the
   reset relay. Do not publish until the holder retries with fresh approval. Approval
   alone does not establish local commit.
8. Anyone: `GET /v2/reset-outcomes/:operationId` → `{resetDigest, checkpoints}` once
   published, else `404`. It holds only public evidence; the operation ID is 32 random bytes.

**Reset continuation.** Repeat same-tab sign-in with new `state` and `verifier` when
freshness expires or the bearer lacks scope for the next step. Send `flow: "reset"`
and the identifier below to the account host and `POST /v2/origin-tickets`. Only
`reset` continuation accepts either identifier, never both. At mint and redemption,
Discovery verifies the same owner, claw and continuation state. Redemption returns
exactly the identifier supplied at mint. Require it and the returned `accountId` to
match the pending continuation before resuming. Never repeat lookup or extend the
original request deadline.

**Before local commit (`requestId`).** After lookup, require the current predecessor
and an active, unexpired request whose code was spent by that owner. Bind both ticket
and bearer to that request, including its plan's `operationId` once assigned. Allow
only the remaining steps on that request.

Keep `accountId`, `clawId` and `requestId` in the pending handoff. At the claw origin
retain the lookup result, predecessor, completed step, successor public inputs and any
verified plan operation and digest across navigation. Have the owner reopen the saved
kit and verify it against those inputs; never store kit secrets in the handoff. Submit
keys only if not already submitted. Recheck the plan and evidence before approval.
If the request expired, was cancelled or replaced, or local state cannot establish the
same request and keys, stop: the spent code cannot restore them. Only after confirming
the Gateway did not commit may the local operator start a replacement reset.

**Committed locally, publication pending (`operationId`).** The local Gateway shows
the owner the pending `operationId` on the host or in the local Control UI, even after
restart. If request or approval expiry blocks publication, the owner can launch fresh
`reset` sign-in at the claw origin from there or enter that ID on the claw page. With
no prior tab state, take `accountId` and `clawId` from the saved successor owner kit
for the pending handoff. Never put the kit itself in the handoff.

At mint, redemption and each call, require the relay to show that exact operation and
`resetDigest` pending publication for this claw, owner and current predecessor. Bind the
ticket and bearer to that pair and the original `requestId`. In place of the general
`reset` scope, allow only these two calls:

1. `GET /v2/reset-operations/:operationId` (session, once per bearer) → `{request,
   keys, current, plan, evidence, resetDigest}`. Return the original step 2 lookup
   result (including `requestId`), step 3 public inputs `{generation, ownerKey, rootPin,
   recoveryKey}`, Discovery's current predecessor, the verbatim step 5 plan and evidence
   and the pending digest. No other reads are allowed.
2. Reopen the saved successor kit. Check its identity, derived public keys and pin
   against `keys`, `request.gatewayKeyId` and `plan.successor`. Repeat the step 6
   plan and evidence checks, matching `plan.current` to `current`, `plan.operationId`
   to the handoff and the recomputed digest to `resetDigest`. Stop on any mismatch.
   Show `request.impact` and require explicit confirmation before signing `proof.owner`.
   Send `POST /v2/reset-requests/:requestId/approve` (fresh) as in step 6, using only
   `request.requestId` and that exact operation and digest.

Fresh approval permits the holder to retry publication of that pair without reopening
the request or extending its deadline. Never accept new successor keys, spend another
code, start a replacement reset or use this bearer for enrollment.

**Published (`operationId`).** The successor Gateway acquires a new lease against the
new pin. After verified publication, a `reset` bearer with enrollment scope may start
`method: "kit"` enrollment only for that operation's verified successor on the same claw,
not the predecessor or any other replacement. Check the approved operation and digest
rather than requiring an unchanged predecessor pin. For a new sign-in use the published
`operationId`. At mint and redemption verify the owner, claw and published outcome
against the current successor and bind the ticket and bearer to that operation for
successor enrollment only.

**Account lookup.** `GET /v2/account/claws` (session) returns published claws visible
to the account as `[{current, routeText, serverKey, memberRole?}]`. For a derived bearer
Discovery filters the result server-side to the bound claw only, subject to the table above.
`current` includes the binding and checkpoints and identifies the predecessor for reset.
For the owner, `current.binding.accountId` equals the caller's account ID and `memberRole`
is absent. Otherwise Discovery requires the caller's current projected membership and
returns its exact role string as `memberRole`. For `member`, Discovery requires this
member row and role, not ownership. The client checks the signed challenge's member
account and `scopeDigest` against the caller and `memberScopeDigest(memberRole)`. The listing
contains no grant ID. The Gateway checks the live grant incarnation, role and scope
when issuing the challenge and again before committing enrollment.

**Client enrollment** (one open request per account and claw):

A member's request for owner approval (`askOwner: true`) lasts 30 minutes. Approval from
the account's own device and kit recovery last five minutes. Discovery, the Gateway and
the client each apply this limit, and the earliest deadline wins. An accepted create
request from the same account replaces its own waiting approval request, so the earlier
code can no longer be approved. A kit request, or an approval the Gateway has claimed, returns `409` until it
settles or expires.

A member's request can outlast the 15-minute browser session. If the session ends while the
page is polling for the owner's approval, polling stops and the page says the request is
still open. If it ends earlier, the page says the sign-in expired. Either way, continuing
returns to the account host, where an active issuer session is enough, and the request, its
code and its deadline don't change. Until that deadline, the same browser can redeem a new
`member` ticket and continue the saved request: read the challenge, submit proof or read the result.
It doesn't create another request. The owner may approve while the page isn't polling, but
enrollment completes only after the device has submitted its proof. If the owner's
approval expires first, the owner approves again.

1. Client: `POST /v2/claws/:clawId/enroll-requests` (fresh) `{keys, peerKey, method, askOwner?}`
   → `201 {requestId}`. The holder lists requests at the same path with `GET`.
2. Gateway: `POST .../:requestId/challenge` (holder) `{request, gatewaySignature}`.
   Sign UTF-8 `openclaw/enrollment-challenge/v2`, a zero byte and UTF-8 JCS of the request
   with the bound Gateway key. The client reads both fields with `GET .../:requestId`
   (session), verifies the challenge and signs its digest with both device keys.
3. **Approve another device:** compare the two groups of four symbols on both devices
   (for example, `ABCD-2345`). Both can display the code before either confirms.
   Confirm on the new device first to submit `{device}`
   as `proof` to `POST .../:requestId/proof` (session). Approve the matching request and
   scope in the local Control UI or over an enrolled owner’s tunnel. The code identifies
   the request; it grants nothing. **Use your recovery kit** instead to submit a device
   proof and the kit signature together. The first device after reset can use the new kit.
4. Gateway: verify the proof and authorization, consume the pending request and commit
   the exact device, endpoint and scope together. `POST .../:requestId/result` (holder)
   `{ok, route?}`. The new device reads the result and connects over `openclaw/tunnel/2`.

Use the raw 32-byte `requestDigest` for the comparison code, not its base64url text.
Read complete five-bit groups most significant bit first. Skip 31 and map 0–30 to
`23456789ABCDEFGHJKMNPQRSTUVWXYZ` in order. Display the first eight accepted symbols
as `XXXX-XXXX` and compare ASCII letters case-insensitively. Never pad; if fewer than
eight symbols are available, fail the request. This gives 31⁸ possible codes (about
39.6 bits). The device still signs the full digest. For digest bytes `00` through `1f`
in ascending order, the code is `222J-62T6`.
