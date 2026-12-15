# Discovery API v1 (v1-draft, OCF-191)

**Status: v1-draft.** Code: `src/discovery/` (endpoint table, request/response types, error
codes, descriptor parsing, signed requests, mailbox types).

## What Discovery is, and is not

Discovery is **a mirror and a per-claw mailbox**. The Gateway is the membership authority;
the owner root R is the trust root clients pin. Discovery holds no owner key, no Gateway key
(K_gw), no tunnel key (K_srv) and no device key.

**Invariant: Discovery cannot forge an accepted statement.** Everything a consumer acts on is
a signed statement that the consumer verifies against its own state:

| Data Discovery serves                      | Signed by                          | Verified by                                             | Against                                                     |
| ------------------------------------------ | ---------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| ServerBinding (in the descriptor)          | R only                             | loader / transport hook                                 | the client pin {fp(R), claw_id, binding_seq}                |
| RootReset (in the descriptor)              | K_gw of the replaced binding       | Discovery on publish, loader                            | the stored binding (Discovery), the client pin (loader)     |
| MembershipSnapshot                         | K_gw                               | relay admission (Discovery itself), clients for listing | K_gw of the verified binding                                |
| InviteRedemption (mailbox)                 | invitee's D_I + invite proof       | Gateway                                                 | registered invite (proof key, expiry, audience, single use) |
| R-signed statements, Revocations (mailbox) | R / owner device                   | Gateway                                                 | pinned root and the claw's current owner devices            |
| SAS enrollment messages (mailbox)          | end-to-end (commitment, SAS, AEAD) | the two devices                                         | the user comparing 6 digits                                 |

What Discovery **can** do, by design: withhold, delay, drop, replay or reorder messages and
snapshots; list claws and devices; assert user identity (account id, email, location hint) -
always shown as "reported by OpenClaw ID"; refuse relay admission (availability only).

What it **cannot** do: add a member, an owner device, a node or an invite; approve a redemption
(approvals go **directly** to the Gateway over the tunnel or loopback, never through the
mailbox); change which K_srv a pinned client dials; replace a claw's root (that needs a
RootReset signed by the claw's K_gw); keep a removed member connected (removal takes effect at
the Gateway and the tunnel child, G4).

The API follows from this: every write that matters carries a signed statement; Discovery's
own checks (signatures, sequence numbers) are hygiene that keeps garbage out of the mirror,
never the security boundary.

## Authentication

| Class       | How                                                                   | Used by                                                   |
| ----------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| `user`      | `Authorization: Bearer <OpenClaw ID token>`                           | loader, apps                                              |
| `device`    | `user` + `OpenClaw-Signature` by a device key D bound to that account | owner/member devices reading device mail, binding devices |
| `gateway`   | `OpenClaw-Signature` by the claw's registered K_gw. No bearer secret  | Gateway (control connection)                              |
| `relay`     | static bearer token; relay source address allowlisted at the edge     | iroh-relay `access.http`                                  |
| `statement` | none: the signed statement in the body is the credential              | unlinkClaw                                                |

`OpenClaw-Signature: keyid=ed25519:<hex>,ts=<unix>,sig=<base64url>`, where sig = Ed25519 over
`"openclaw/discovery-request/v1\0" || JCS({ body_sha256, method, path, ts })` (`path` includes
the query; `body_sha256` is hex of the raw body, empty body included). Skew <= 300 s. The
server then checks that `keyid` is the expected key. The tunnel child never talks to
Discovery directly; the Gateway does, and passes the descriptor data it gets from the child's
ready message.

## Endpoints

| Name                    | Method and path                                       | Auth                                      | Request -> response                                                                                |
| ----------------------- | ----------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| createEnrollmentCode    | `POST /v1/enrollment-codes`                           | user                                      | - -> `{ code, expires_at }` (one-time, 10 min)                                                     |
| checkClawName           | `POST /v1/claw-names`                                 | gateway (any K_gw; the code is not spent) | `{ code, name }` -> `{ name, account_tag, hostname, available }`                                   |
| registerClaw            | `POST /v1/claws`                                      | gateway (key = binding.k_gw)              | `{ code, descriptor }` -> `{ claw_id, owner_account_id }`                                          |
| getRegistration         | `GET /v1/claws/{claw_id}/registration`                | gateway (current registered K_gw only)    | -> `{ claw_id, owner_account_id, descriptor }`; no account-session fallback                        |
| listClaws               | `GET /v1/claws`                                       | user                                      | -> `{ claws: [{ claw_id, hostname, name, relationship, role, online, descriptor_published_at }] }` |
| publishDescriptor       | `PUT /v1/claws/{claw_id}/descriptor`                  | gateway (stored K_gw, or see Re-bind)     | `{ descriptor, snapshot?, code? }` -> 204; `stale_binding` if binding_seq decreases                |
| getPublishedDescriptor  | `POST /v1/claws/{claw_id}/published-descriptor`       | gateway (any key) + owner-account code    | `{ code }` -> `{ descriptor }`; code not spent (Re-bind)                                           |
| getDescriptor           | `GET /v1/claws/{claw_id}/descriptor`                  | user                                      | -> `{ descriptor }`                                                                                |
| publishSnapshot         | `PUT /v1/claws/{claw_id}/snapshot`                    | gateway                                   | `{ snapshot }` -> 204; `stale_snapshot` unless newer by (seq, issued_at)                           |
| getSnapshot             | `GET /v1/claws/{claw_id}/snapshot`                    | user                                      | -> `{ snapshot }`                                                                                  |
| bindDevice              | `POST /v1/devices`                                    | device (signer = device_pub)              | `{ device_pub, peer_key, label, ts, peer_key_proof }` -> `DeviceEntry`                             |
| listDevices             | `GET /v1/devices`                                     | user                                      | -> `{ devices: [...] }`                                                                            |
| unbindDevice            | `DELETE /v1/devices/{device_fp}`                      | user                                      | -> 204                                                                                             |
| sendMail                | `POST /v1/claws/{claw_id}/mailbox`                    | user (device-signed when a device sends)  | `{ to, payload }` -> `{ message_id, expires_at }`                                                  |
| receiveMail             | `GET /v1/claws/{claw_id}/mailbox?after=&wait=`        | gateway                                   | -> `{ messages, cursor }` (to `gateway`)                                                           |
| receiveDeviceMail       | `GET /v1/claws/{claw_id}/mailbox/device?after=&wait=` | device                                    | -> `{ messages, cursor }` (to `owners` if an owner device, and to its own fp)                      |
| ackMail / ackDeviceMail | `POST .../mailbox/ack`, `POST .../mailbox/device/ack` | gateway / device                          | `{ cursor }` -> 204                                                                                |
| unlinkClaw              | `POST /v1/claws/{claw_id}/unlink`                     | statement (ClawUnlink)                    | `{ unlink }` -> `{ claw_id, hostname, unlinked_at }` (Unlinking)                                   |
| irohAdmit               | `POST /iroh/admit`                                    | relay                                     | header `X-Iroh-Endpoint-Id` -> body `true` / `false`                                               |

Types for every body are in `src/discovery/api.ts`; the endpoint table is
`DISCOVERY_ENDPOINTS`.

### Freshness (freshness/v1)

The Gateway re-signs its MembershipSnapshot at startup, on every membership or binding change and
at least every `SNAPSHOT_REPUBLISH_SECONDS` (1 h) even when nothing changed: the same `seq`, a
new `issued_at`. Discovery orders snapshots by (`seq`, `issued_at`) (`isOlderSnapshot`) and
refuses an older one with `stale_snapshot`. The snapshot carries current state only; there is no
revocation list to publish or serve. Clients apply `assessFreshness` (statements.md, "Pins and
rollback").

### Descriptor

```json
{ "v": 1, "claw_id": "<32 hex>", "transport": "iroh", "relay_url": "https://.../",
  "root_pub": "ed25519:<hex>", "binding": <ServerBinding>,
  "reset"?: { "previous_root_pub": "ed25519:<hex>", "previous_binding": <ServerBinding>,
              "statement": <RootReset> },
  "published_at": 1793318400 }
```

- No `endpointId`: the client dials `binding.body.k_srv` after `verifyBindingForPin`.
- No `rotations`: a root changes only by owner reset, carried in `reset` (below).
- `relay_url` must be https (http only for localhost testbeds). It is a hint.
- `v` is checked first: a well-formed version this build does not implement is
  `unsupported_version`. Descriptor v1 is the stable bootstrap old clients read
  (versioning.md, "Bootstrap").
- Unknown fields are rejected. On publish, Discovery runs `checkDescriptorConsistency`
  (binding verifies under the descriptor's own root, and `reset`, if present, is a valid reset
  into that binding) and refuses a lower binding_seq; neither is a security property.
- The owner account is Discovery's own record (from the enrollment code), returned by
  registerClaw and listClaws, never part of the signed data.

### Owner reset

After an owner reset on the machine (enrollment.md), the Gateway publishes the new descriptor
with `reset`: the root and binding it replaced and the RootReset signed by that binding's K_gw.
The RootReset travels in the descriptor, not as a separate object, because a client pinned to
the old root reads only the descriptor before it decides anything, and Discovery stores the
descriptor as one row. The request is signed by the same K_gw (a reset keeps it).

- **Accepting a new root.** When a republished descriptor's root differs from the stored one,
  Discovery accepts it only if `checkDescriptorRootReset(stored, next)` passes: `reset` names the
  stored root and the exact stored binding (`reset_mismatch`), and `verifyRootReset` passes with
  the stored binding as the current one: signed by the stored K_gw, same claw, binding_seq
  higher than the stored one, the new binding signed by `new_root_pub` with the same hostname,
  K_srv and K_gw. A new root without `reset` is `root_mismatch`. Refusals are
  `invalid_statement`.
- **Same root.** A republished descriptor with the stored root is checked as before
  (`verifyBindingForPin` with the stored root as the pin); `reset` is ignored there but still
  checked by `checkDescriptorConsistency`.
- **How long `reset` stays.** The Gateway includes `reset` with the binding the reset created and
  drops it on the next binding change. After the new root's first binding change, a browser
  that missed the reset sees `root_mismatch` and is set up again; this is accepted.
- **Rows.** A reset leaves the claw id, hostname, K_srv, K_gw and owner account unchanged. The
  stored snapshot is for the old binding_seq, so owner and member relay rows drop until the
  Gateway publishes the snapshot for the new binding (it has no owner devices or members, so
  this matches the claw).

### Unlinking

`POST /v1/claws/{claw_id}/unlink` with `{ unlink: <ClawUnlink> }` ends a claw's link for good
(enrollment.md, "Unlinking a claw"). It has no bearer and no request signature: the statement is
the credential. Discovery accepts it only when `verifyClawUnlink(unlink, stored binding)`
passes: signed by the stored binding's K_gw, the path's claw id, exactly the stored
binding_seq. A refusal is `invalid_statement` and changes nothing. A replayed statement for an
older binding is `rollback`; one signed by an older K_gw is `wrong_signer`.

On success Discovery, in this order:

1. retires the hostname for good (no account, including the owner's, can register it again;
   `checkClawName` reports it unavailable) and keeps a tombstone `{ claw_id, hostname, unlink,
   unlinked_at }`;
2. deletes the claw, its descriptor and snapshot, its member mirror and its relay keys, so
   relay admission refuses K_srv and every owner, member and node peer key at once;
3. empties the claw's mailbox and closes its Gateway sockets.

From then on every request that names the claw id (descriptor and snapshot reads and
publications, mailbox reads and sends, registration, a repeated unlink) is refused with
`unlinked` (410) carrying `unlink`, the stored ClawUnlink. The claw leaves every `listClaws`
result. A Gateway that sent the unlink before (a pending unlink) treats `unlinked` as done.

Part 2 (OCF-597) adds signers, not a new endpoint: the same body signed by R or a current owner
device, checked against the stored descriptor's root and snapshot. This replaces
`scripts/retire-claw.mjs` for owners.

### Claw addresses

A claw's hostname is `<name>-<account tag>.<claw origin domain>`, e.g.
`studio-k7x2q.crabd.me`. The owner picks the name when linking; the account tag is random (not
derived from the account id), 5 lower-case Crockford base32 characters, created at the account's
first link, shared by all of its claws and never given to another account. The address carries
no identity: clients trust `claw_id` and the pinned key, and check `binding.hostname ==
location.host`.

- `checkClawName` answers which hostname the code's account would get for `name` and whether
  it is free. Names are 1-57 characters of `a-z`, `0-9` and single hyphens, start with a
  letter and do not end with a hyphen (the whole label stays within 63); some names are
  reserved for service hostnames. Invalid names are `bad_request`.
- `getRegistration` lets a Gateway recover a lost local registration receipt without relinking.
  Only the currently registered K_gw can read it; wrong keys and unknown claws get the same 404.
  Before retaining the account ID, the Gateway must match the returned claw ID, root public key
  and complete signed binding to its own committed identity. It must not adopt remote authority.
- `registerClaw` refuses a binding hostname that is not `<valid name>-<the code account's
  tag>` (`bad_request`) or that any claw ever had (`conflict`). Hostnames are never reused:
  a retired claw's hostname stays assigned.
- `listClaws` returns `name` (the `<name>` part), or null for a hostname of another form.

### Device binding

`bindDevice` links D and W to the signed-in account so Discovery can address device mail and
list devices. `peer_key_proof` is a base64url Ed25519 signature by W over
`"openclaw/peer-key-proof/v1\0" || JCS({ account_id, device_pub, peer_key, ts })`.
Binding grants nothing at any claw: admission comes from the Gateway's membership.
`peer_key` must be `iroh:`; a `nodekey:` key is `transport_mismatch`.

### Mailbox

Store-and-forward of messages for one claw. Recipients: `gateway`, `owners` (every owner
device in the latest snapshot), or one device fingerprint (`fp:<hex>`). Payload kinds:

| kind                     | Sent by                          | To          | Reader's check                                                                            |
| ------------------------ | -------------------------------- | ----------- | ----------------------------------------------------------------------------------------- |
| `invite_redemption`      | invitee                          | gateway     | `InviteRedemption` self-signature + invite proof; result is only a **pending** redemption |
| `root_statement`         | a device holding the kit         | gateway     | R-signed statements under the pinned root                                                 |
| `revocation`             | owner device                     | gateway     | signer must be R or a current owner device of the claw                                    |
| `enrollment`             | new device / owner device        | fp / owners | SAS protocol (below)                                                                      |
| `notice`                 | Gateway                          | owners / fp | none: a hint; the device confirms at the Gateway directly                                 |
| `member_browser_request` | bound device of a current member | gateway     | current local membership; display-only Inbox metadata, never admission                    |
| `member_recovery`        | signed-in member with kit        | gateway     | current recovery-only key, same account, add_member_device only                           |

Notice events are `MAILBOX_NOTICE_EVENTS`. `seq_conflict` goes only to the one device fingerprint
whose `root_statement` the Gateway refused for a stale seq (`noticeRecipientAllowed`); its `ref` is
the Gateway's current seq in decimal (`parseSeqConflictRef`). Discovery delivers it only to a
device of the claw's owner account, in the control lane. The Gateway sends every other event
through its owner-notification path.

A mailbox ACK settles delivery. If the Gateway verifies the invite proof and the signed-in
account's verified email differs from the invited address, the Gateway records a refusal.
The ACK includes a signed `incorrect_email` query parameter for each recorded message ID.

If ACKs fail and all 200 receipt slots are full, the Gateway stops at the first message
that needs another receipt. If its invitation expires before a slot opens, the Gateway
can settle the message as expired without recording `incorrect_email`. A later request
from the intended recipient can also expire while waiting behind it.

The sending browser can check `GET /v1/session/invite-redemptions/{message_id}` with its
claw-scoped session and device signature until the original message expires. Discovery returns
`{ "code": "incorrect_email" }` for that sender's refusal and 204 when it has no result for
that sender. The response contains neither email address. The browser saves a confirmed
refusal with that submission. An unresolved submission stops waiting at the `expires_at`
returned by the send.

`redemption_resolved` is an owner notice carrying an invite reference. Approved same-account/key
replays are accepted silently, and refused reused invites are diagnosed in Gateway logs.
Clients confirm admission from the current membership snapshot.

The Gateway accepts only `GATEWAY_MAILBOX_KINDS` (`invite_redemption`, `root_statement`,
`node_redemption`, `member_recovery`, `revocation`, `member_browser_request`) from the mailbox. A browsing-device-signed
MembershipChange through the mailbox is refused. Only a current recovery-only member key
may add its own account's browser through `member_recovery`; the Gateway checks signature,
current key listing, claw, target and seq. Discovery checks the payload shape, signed-in account
and current relationship for routing only. This never admits the recovery key to the relay.

Limits: payload <= 64 KiB, TTL 7 days, long-poll `wait` <= 30 s, rate limits per claw, per
account and per source address (`rate_limited` with `retry_after`).

#### Member browser Inbox hint (v1-draft)

`member_browser_request` has exactly `kind`, `request_id` (16 random bytes, lowercase hex),
`action` (`request` or `cancel`), `member_account_id` (1–256 characters), `label`
(1–256 characters), and `expires_at` (integer Unix seconds). It contains no D/W keys,
certificates or admission data. For `request`, Discovery accepts only a bound device of that same
current member account, only to `gateway`; owners and nonmembers cannot send requests. The existing
per-account/control-lane mailbox limits apply. A bound **current owner device** may send
`cancel` for a current member, but never `request`. Account ownership alone is insufficient:
Discovery checks its current owner-device mirror or the existing owner-certificate path.
Expiry must be in the next 1800 seconds
(`MEMBER_BROWSER_REQUEST_TTL_SECONDS`), using Discovery's clock.

The Gateway independently checks its current membership, rejects future `received_at`,
and requires expiry after its own current time and at most `received_at + 1800`. One live
notice per account is kept in local claw metadata, with at most three accepted requests
per rolling 1800 seconds. Replacements and cancellations do not refund that budget. Exact
request-ID receipts last for that local window, preventing a canceled or replaced request
from becoming live again. Approving a new member device retires that account's notice while
preserving its rate/replay receipts. Removed accounts lose their notice and receipts; expired notices
are never projected. Name and email come from the Gateway's canonical member profile, not
mailbox sender claims. Label and bounded location are untrusted display hints.

The Gateway saves each accepted browser request or cancellation and its delivery
marker in the same write, including the first message on a page. The marker contains
only the mailbox message ID and expiry, separate from the member's request history.
Removing and rejoining cannot make a delivered notice reappear after a restart.
An acknowledgment clears only the markers it covers, without waiting for another
read. Otherwise each marker expires at its deadline. The Gateway never sends these
IDs as wrong-email results.

Only the existing owner-authorized People view exposes the notice. It changes neither the
membership sequence nor any key or role, and creates no profile. Approval and denial still
use the direct, authenticated owner signing flow; clients send a matching `cancel` after
either terminal result (or explicit cancellation) to retire this display hint; an owner's
matching cancel retires denial without waiting for member confirmation or polling. Mailbox
acceptance is not proof that the Gateway displayed it or approved a browser.

Enrollment `data` per step (spec 6.1; messages are relayed verbatim):

| step     | data                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| `start`  | `{ claw_id, device_pub, peer_key, label, commit }` - commit = hex SHA-256(eph_N                                |     | JCS(start fields)) |
| `accept` | `{ eph_pub, device_pub }` - E's X25519 ephemeral key (hex) and D_E                                             |
| `key`    | `{ eph_pub }` - N's X25519 ephemeral key; E checks the commitment                                              |
| `sealed` | `{ nonce, ciphertext }` - AEAD under HKDF(ss, `openclaw/sas-mac/v1`) of {R pub, binding, OwnerDeviceCert(D_N)} |
| `abort`  | `{ reason }`                                                                                                   |

### Relay admission (`POST /iroh/admit`)

Unchanged from the spike's iroh-relay `access.http` contract: header
`X-Iroh-Endpoint-Id: <64 lowercase hex>`, `Authorization: Bearer <token>`; body exactly
`true` or `false`; malformed id -> `false`; missing/wrong bearer -> 401 (the relay fails
closed); log only `fp:` labels. v1 admits:

- the K_srv of each claw's latest descriptor;
- owner and member peer keys listed in each claw's latest **verified** snapshot (K_gw
  signature checked against the stored binding). A removed key is simply absent.

This is an **abuse and cost filter, not access control**. If Discovery serves a stale
snapshot, a removed key may still reach the relay; the tunnel child still refuses it
(`not_a_member`). Production adds a relay-side rate limit and a short deny cache.

## Errors

`{ "error": { "code": "<code>", "message": "...", "retry_after"?: <seconds> } }`. Clients
match `code` only.

| code                 | HTTP | When                                                                        |
| -------------------- | ---- | --------------------------------------------------------------------------- |
| `bad_request`        | 400  | malformed JSON or parameters                                                |
| `invalid_statement`  | 400  | a statement fails shape or signature checks                                 |
| `unauthorized`       | 401  | missing/invalid token or request signature                                  |
| `forbidden`          | 403  | authenticated but not allowed (not the claw's K_gw, not an owner device...) |
| `transport_mismatch` | 403  | key type does not match the claw's transport                                |
| `not_found`          | 404  | unknown claw, device or message                                             |
| `conflict`           | 409  | already registered / duplicate                                              |
| `stale_binding`      | 409  | descriptor binding_seq lower than stored                                    |
| `stale_snapshot`     | 409  | snapshot not newer than stored by (seq, issued_at)                          |
| `code_invalid`       | 410  | enrollment code unknown, used or expired                                    |
| `unlinked`           | 410  | the claw id was unlinked by its owner; carries `unlink` (Unlinking)         |
| `payload_too_large`  | 413  | mailbox payload over 64 KiB                                                 |
| `rate_limited`       | 429  | per claw / account / address limit                                          |
| `unavailable`        | 503  | temporary failure                                                           |

A descriptor publish refused with `stale_binding`, or with `conflict` for a different binding at
the same binding_seq, carries `binding`: the ServerBinding Discovery publishes. Only a caller
whose binding verified under the claw's root and who signs with its K_gw gets this far. The
Gateway verifies it under the root: naming other keys, this machine is `binding_superseded`
(restored from an older backup, or someone with the kit moved the claw); not verifying, it is
an integrity error.

## Open questions

- Should `getDescriptor` be readable without a session (invite links before sign-in)? v1:
  user auth required.
- Device mail for `owners`: Discovery decides "is an owner device" from the snapshot's
  `owner_peer_keys` (or `owner_devices` and their caps for a certificate reader) and its own
  device bindings; withholding it only delays enrollment.
- Claw retirement by the owner is unlinking (above). Retiring a claw whose owner can no longer
  reach the machine is part 2 (OCF-597).

## Accountless node authentication

`DiscoveryAuth: "node"` is an `OpenClaw-Signature` by W, with **no bearer token** and no
account/device binding. Use `signDiscoveryRequest` unchanged: `keyid=ed25519:<W raw hex>`.
`verifyDiscoveryRequest` authenticates possession; it does not itself authorize any route.
A node key never gains user, device, Gateway, owner or member permissions.

| Name                | Method and path                           | Request / response                                      | Authorization                                              |
| ------------------- | ----------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| `sendNodeMail`      | `POST /v1/claws/{claw_id}/mailbox/node`   | `SendNodeMailRequest` -> `SendMailResponse`             | W possession, even before admission                        |
| `getNodeDescriptor` | `GET /v1/claws/{claw_id}/node/descriptor` | -> `GetNodeDescriptorResponse { descriptor, snapshot }` | W in this claw's verified current-binding `node_peer_keys` |

`sendNodeMail` accepts only `{ to: "gateway", payload: { kind: "node_redemption",
redemption: <NodeRedemption> } }`. Reject unknown fields and all other kinds/recipients.
The request W, redemption signer and `redemption.body.peer_key` must be the same raw key;
the URL claw ID must equal `redemption.body.claw_id`. Verify the statement signature and
strict schema. Discovery never receives the invite secret/proof key and cannot validate the
HMAC; only the Gateway can. Mail delivery does not add a node. Deduplicate a repeated
redemption within its mailbox lifetime; never duplicate a pending request on HTTP retry.
Rate-limit by claw, W **and source address** (new W generation must not bypass the limit),
with the existing 64 KiB payload / seven-day TTL bounds and `rate_limited` / `retry_after`.
The stored `ReportedNodeSender` has null account/email/display name and `device_fp = fp(W)`;
it is display-only, not an owner-device identity. `node_redemption` is in
`GATEWAY_MAILBOX_KINDS`. Node authentication cannot read/ack mail, bind devices, list claws,
publish descriptors/snapshots, send root statements or send owner approvals.

For `getNodeDescriptor`, Discovery verifies the snapshot against the currently stored binding's
K_gw, requires equal claw ID and `binding_seq`, and finds W in `node_peer_keys`. No usable
snapshot, a pending/removed W or a different claw -> `forbidden`; never fall back to user
or member auth. Return that descriptor and snapshot together, so a headless client can apply
the existing freshness contract without a user-only `getSnapshot` request. Rate-limit polling
by claw, W and source address, with backoff. A stale mirror may delay admission or removal;
the Gateway's live authority always decides tunnel admission and node principal privileges.

`POST /iroh/admit` also admits `node_peer_keys` from verified current-binding snapshots.
Pending requests/invites alone never authorize relay admission. This remains an abuse filter,
not a membership authority; a removed node cannot keep a tunnel alive using a stale snapshot.

## Member device self-mail

`MailboxRecipient` includes `"self"`: the sender's own account's devices at this claw.
A user sender must have a bound device and be the owner or a listed member; unrelated
accounts receive the same uniform 404 as other hidden claws. Discovery stores this mail for
the sender's account. A device reader receives it only while still bound to that same
account, never for another account. Existing mailbox rate limits apply. The Gateway cannot
send to `"self"`, including notices.

Member SAS sends `start` to `"self"`, with the existing accept/key/sealed/abort messages
replied to the same-account device fingerprint. Payloads, commitments and codes are unchanged.
The approving member submits its signed `add_member_device` directly over the tunnel before
sending `sealed`; the mailbox never accepts member-signed authority changes.
`member_device_added` is an owner notice with the added peer key's fingerprint as `ref`.
