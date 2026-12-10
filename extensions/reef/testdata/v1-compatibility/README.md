# Reef v1 compatibility fixtures

These tests protect the existing Reef v1 envelope, identity, signed receipt, replay, and durable recovery contracts. They do not choose a new protocol, writer, key profile, permission, or retirement policy. The standalone protocol and the bundled plugin remain their own maintained implementations.

The fixture is an **external, independently admitted product artifact**. No vector, receipt, installed-package result, or legacy state is checked in here. Without a fixture path the two opt-in files are skipped, which is not interoperability or recovery proof. Setting either variable without a complete valid pair fails setup. An admission must bind the fixture SHA256 to the exact reviewed candidate, complete source and installed dependency manifests, compiler/build receipts, genuine unchanged-source baselines, and the permitted runtime. A matching hash proves custody; it does not itself establish supplier authenticity, independent acceptance, or runtime permission.

Use the repository wrapper after those prerequisites have been accepted:

~~~sh
OPENCLAW_REEF_V1_FIXTURE=/absolute/admitted/manifest.json \
OPENCLAW_REEF_V1_FIXTURE_SHA256=<independently-accepted-sha256> \
pnpm test extensions/reef/protocol/v1-interoperability.test.ts \
  extensions/reef/src/v1-upgrade-recovery.test.ts --maxWorkers=1
~~~

The fixture must validate against manifest.schema.json. All file paths resolve beneath the fixture directory; each referenced file must appear exactly once in files, with its complete byte length and SHA256. The source/build/installed receipts must cover the full emitted module and installed dependency closure, including provider packages and any symlink targets. The protocol and node entrypoints name the authentic standalone package's emitted dist/index.js and dist/node.js. They are imported only after custody checks. Do not substitute a source shim, copied implementation, mock package, or hand-written declaration file.

Produce one standalone and one bundled vector through each actual maintained seal entrypoint. Use isolated test-only identities, genuine cryptography, and ordinary randomness. Capture the exact body, envelope bytes, canonical envelope bytes, signed receipt bytes, canonical receipt bytes, key identities, source commit/tree, unchanged baselineCommit, and producer command receipt. The receipt must be produced by the actual recipient signReceipt, bind the envelope ID and canonical body hash, and have status accepted. The expected bytes must come from the independent producer capture, not from the consumer under test. No production identity or credential belongs in the fixture.

The recovery fixture additionally needs the actual released/baseline writer's seven legacy files: keys.json, identity.json, setup-session.json, audit.jsonl, replay.jsonl, reviews.json, and delivered.json. Its independent expected-state document uses the schema's recoveryExpected definition. Include a genuine completed receipt/body, an interrupted replay claim, a pending review, a delivered marker, and a real imported peer pin. Preserve the original captured bytes and package/build/installed receipts. The source test copies those bytes into isolated state, invokes the maintained Doctor migrations, closes the physical state database, reopens it, and checks the authoritative stores. It also interrupts after the identity migration and verifies the barrier before resuming. Package references identify actual baseline, candidate, and rollback tarballs; installedSetupReceipt binds the separately accepted package extraction, installed dependency inventory, and loader identity; it is not the final lifecycle verdict. Missing artifacts are setup failures.

| Case | Genuine boundary and decisive evidence |
| --- | --- |
| V1-01 | Standalone emitted writer to bundled reader: exact canonical envelope, plaintext, receipt verification, and identical replay completion. |
| V1-02 | Bundled writer to standalone emitted reader and both fresh writers: genuine ciphertext, opposite receiver, recipient-bound receipt. |
| V1-03 | Both real receivers reject changed version/shape/ID/peer/time/ephemeral key/nonce/ciphertext/signature, missing or wrong pin, recipient, time, and decrypt key. A subsequent legitimate open proves no lasting poisoned claim. |
| V1-04 | Existing standalone relay integration through actual SELF.fetch, D1, and Durable Objects: authenticated device requests, exact epoch, receiver-owned direction, revocation/reapproval, opaque mailbox delivery, receipt forwarding, replay, and capacity recovery. A fake relay is not evidence. |
| V1-05 | Real protocol receipt verifier and durable audit; existing bundled ReefMessageFlow receipt/outbound-state tests plus the admitted real-relay client route bind signer, peer, ID, body hash, retained recipient identity, retransmission, and settlement. |
| V1-06 | Emitted FileReplayStore/JsonlAuditStore distinguish torn tails from terminated corrupt records and retain encrypted completions; real bundled SQLite/Doctor imports and physical close/reopen preserve keys, audit, replay, pending review, delivered markers, cursor, and trust. |
| V1-07 | Source migration interruption/resume is covered here. Installed release-to-candidate-to-rollback-to-restore behavior is a separate required package/lifecycle proof: actual loader, Doctor, Gateway, and state owners; old decrypt/receipt/replay, stable handle, keys, pins and permissions remain usable. Do not infer it from source tests. |

Before generating fixtures, preserve and pass the unchanged-source prerequisites using the exact admitted Node, pnpm, compiler, dependencies, and local resource:

~~~sh
pnpm --filter @openclaw/reef-protocol build
pnpm --filter @openclaw/reef-protocol test src/identity-envelope.test.ts src/canonical.test.ts src/node.test.ts src/pipeline.test.ts src/audit-receipts.test.ts --maxWorkers=1
pnpm --filter @openclaw/reef-relay exec vitest run test/device-auth.test.ts test/relay.test.ts test/mailbox-receipt-cap.test.ts --maxWorkers=1
node scripts/run-vitest.mjs extensions/reef/protocol/identity-envelope.test.ts extensions/reef/protocol/pipeline.test.ts extensions/reef/src/flow-receipts.test.ts extensions/reef/src/friends.test.ts extensions/reef/src/replay-state.test.ts extensions/reef/src/state.test.ts extensions/reef/src/trust-store.test.ts extensions/reef/doctor-contract-api.test.ts extensions/reef/src/transport-capacity-recovery.test.ts --maxWorkers=1
~~~

The first three commands belong in the standalone Reef checkout; the fourth belongs in OpenClaw. They are B01–B04 in the fixture's baseline receipts. Baseline failure is a product/setup question, not permission to weaken assertions or fabricate output. The release owner must identify supported baseline and rollback packages, freeze the actual installed entrypoints and client roster, and admit the installed proof through the repository's plugin lifecycle and Package Acceptance workflows. Reuse valid unchanged-input proof. Required review, exact-head build and CI, source trust, real relay/client behavior, installed upgrade/rollback/recovery, and any later protocol decision remain separate gates.

The maintained executable producer and genuine historical/installed lifecycle contract are in [PRODUCER.md](./PRODUCER.md).
