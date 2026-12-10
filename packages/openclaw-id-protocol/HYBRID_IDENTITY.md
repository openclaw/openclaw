# Central hybrid identity authentication evaluation

Hybrid identity authentication is an opt-in identity upgrade for an existing OpenClaw ID owner device.
It does not create a claw, root, device, peer identity, role, scope, token grant,
or alternate membership authority. Existing v1 statements and legacy Gateway
device authentication remain the default.

The portable protocol exports canonical envelope parsing, signing-provider
interfaces, dual verification, and membership application. Each envelope contains
the `ed25519-ml-dsa-87` profile and exactly one Ed25519 and one ML-DSA-87 signer, sorted by recomputed SHA-384 key ID.
Both sign the same domain-separated canonical bytes. The Node Gateway supplies
ML-DSA through `node:crypto`; an unavailable provider fails the operation. The
protocol package never creates or stores private keys.

An evaluation Gateway sets `OPENCLAW_HYBRID_IDENTITY_EVALUATION=1`. Through the
existing `openclawId.authority` RPC, a currently admitted owner calls
`identity_upgrade_prepare`, signs the returned body with both explicit providers,
and passes the canonical text to `identity_upgrade_commit`. The prepared body
binds the current claw/root/device, next membership sequence, connection admission,
physical SQLite store, operation ID, and proposed signers. The existing authority
and worker transaction persist the binding and schema-43 reader fence together.
An exact replay returns the committed result; reusing an operation ID for different
bytes fails.

The device remains at `legacy1` after binding. Following a real Gateway restart,
the current owner uses its existing recovery kit to root-sign an ordinary owner
recertification through `identity_upgrade_recover`. The authority records that
accepted recovery in the same durable state. `identity_upgrade_status` returns
the current binding and recovery observation. A separate dual-signed
`set_identity_floor` statement is submitted through `identity_upgrade_floor`.
It must name that current recovery observation and sequence. A committed floor
cannot be lowered. The existing device lifecycle retires its admitted transports;
the client reconnects with its explicit hybrid identity signer.

Device-auth v4 binds the current challenge, time, claw audience, host/origin,
stable device and client IDs, role/scopes, metadata, and credential digest. A
valid dual signature establishes identity only. Existing pairing, operator
admission, capability ceilings, and TurnGrant still decide permission. A supplied
invalid hybrid identity proof never falls back to v2/v3. Persisted floors remain enforced
when the evaluation switch is turned off.

Ordinary schema-43 stores advertise reader floor 42. The first durable hybrid identity
metadata raises that physical store's floor to 43. A schema-42 binary must refuse
the upgraded store. Rollback uses a compatible runtime and current authoritative
state; copying an old snapshot over a committed floor is not a recovery operation.

The source-owned isolated proof entrypoint is
`scripts/hybrid-identity-evaluation.ts`. Its admitted supervisor supplies a pinned
candidate, source/resource/installed-graph receipts, the genuine unchanged
issuer/Discovery/relay/Gateway baseline, and disposable synthetic keys. Its phases
observe inventory, binding, restart, current-root recovery, floor enforcement,
and compatible rollback over real Gateway RPC. The supervisor separately records
authentic old-runtime refusal and owns all process lifetimes. Source preparation,
unit tests, and the entrypoint alone are not a completed compatibility verdict.
