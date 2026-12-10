# Genuine fixture producer

This test-only command requires an independently accepted input JSON and SHA-256. It does not install dependencies, build packages, contact a relay, select a release, or start another process. Custody is private: generated fixtures contain throwaway secret keys and genuine setup-session material. Never commit or publish them.

The bundled entrypoint is the real `extensions/reef/protocol/index.ts`, compiled by OpenClaw’s maintained `scripts/tsx.mjs` loader. The standalone entrypoints are the actual `packages/protocol/dist/index.js` and `dist/node.js` emitted by that package’s TypeScript build. Preserve their complete installed dependency layout inside custody. No product export or distribution path is manufactured.

## Source and package inputs

- Standalone: `openclaw/reef@0e251dc90498ac7a8a5a56a988ef1d7aa35d937e`; pnpm 12.15.0, unchanged lockfile, `pnpm install --frozen-lockfile`, then `pnpm --filter @openclaw/reef-protocol build`.
- Candidate: the exact independently reviewed OpenClaw child containing this producer; pnpm 12.15.0 with the packageManager integrity in package.json, unchanged lockfile, `pnpm install --frozen-lockfile`, `pnpm build:package`, and normal `pnpm pack --pack-destination <private-artifacts>`.
- Historical writer and rollback proposal: `openclaw/openclaw@54d98a47251d3216443f9446830dec1a0aaddc43`, tree `dfe6dae1303df6f389a54ed58821902a6bbdf1bc`, tag `v2026.7.2-beta.2`, package version `2026.7.2-beta.2`. Its normal packageManager is pnpm 11.2.2 with its declared integrity; its commands are `pnpm install --frozen-lockfile`, `pnpm build`, and `pnpm pack --pack-destination <private-artifacts>`. An authenticated published tarball may replace the source build only after release-owner selection and source/artifact correspondence. This document does not admit or select a package.

Use an independently admitted Node version satisfying all three engines. Every install/build/package command and lifecycle script needs its exact artifact, resource and network admission. An offline install is permissible only when the complete exact cache is independently accepted; an offline miss must not trigger an implicit online fetch.

## Custody and phases

Each admission follows `producer-admission.schema.json`. Its parent is the custody root. Every `files` item is a complete regular-file identity relative to that root. Stage authentic emitted files and the entire executable dependency graph inside the same root; realpaths must remain inside custody. A sourceManifest is JSON `{root, commit, tree, files}` with a complete independently accepted source inventory. The bundled root must be the candidate repository containing this command. The historical root must be the admitted complete historical source/installed tree. Receipt fields contain external evidence, not producer-created success claims. B01–B04 must already have independent acceptance.

From the candidate repository with the admitted Node/pnpm/tsx graph:

```sh
node --import ./scripts/tsx.mjs extensions/reef/testdata/v1-compatibility/produce.mjs keys /custody/keys-admission.json <sha256>
node --import ./scripts/tsx.mjs extensions/reef/testdata/v1-compatibility/produce.mjs prepare /custody/prepare-admission.json <sha256>
node --import ./scripts/tsx.mjs extensions/reef/testdata/v1-compatibility/produce.mjs seal /custody/generated/prepared.json <sha256> /custody/installed-acceptance.json <sha256>
```

The keys phase creates a fresh `generated/legacy` directory and invokes the released `generateAndStoreKeys` writer. Between keys and prepare, run the installed historical registration path using that directory, a separately admitted local relay/account, and normal `reef register --email ... --handle ... --token ... --relay ... --state-dir ... --guard-provider ... --guard-model ... --guard-env ... --guard-policy ... --json`. Capture the genuine session-file bytes while registration is interrupted, complete registration, and restore that exact captured session file into fixture state. The accepted registration receipt binds `sourceCommit`, `status:"passed"`, and exact `keys`, `identity`, and `setupSession` file identities. This proves successful binding and interrupted-session recovery without inventing a session. Do not inject a production token or contact the public relay.

Prepare requires one genuine pending ReviewRequest and the receipt of the historical pipeline that produced it. The receipt binds `sourceCommit`, `status:"passed"`, and `reviewSha256`. The separately admitted baseline guard/review path owns this request; the producer does not emulate a guard or duplicate its approval-digest algorithm. The config input is the independently captured baseline config, including its genuine legacy friend snapshot.

Prepare uses each maintained implementation’s ordinary identity/ULID/randomness/seal/signReceipt functions. It writes exactly two attributable vectors and records their complete canonical bytes. The standalone vector’s recipient is the real historical identity so recovery can reopen that envelope. The released `openStores` owns encrypted audit/replay JSONL; `ReviewApprovalStore.request` owns reviews; the released `writePrivateJson` used by `ReefMessageFlow` owns delivered markers. Keys, identity and setup-session retain their installed registration bytes. Expected durable state comes from writer inputs/results and historical readback before candidate migration. No candidate import result is its own oracle. `generated/prepared.json` is not yet an accepted runtime-proof fixture.

## Installed lifecycle and seal

The release owner must accept one exact baseline/candidate/rollback package tuple and genuine local resource. Use private installation prefixes and one task-owned state directory. Install the pinned baseline tarball normally, inspect/enable Reef, perform registration and real relay delivery, and capture the package/plugin/installed graph. Quiesce Gateway, close all state holders, and create a restorable state/config/legacy-file backup. Install the candidate tarball, run `plugins inspect reef --json`, `doctor --fix --non-interactive`, repeat Doctor for idempotence, and perform actual Gateway startup/status/shutdown with the admitted relay and credentials. Preserve the physical SQLite database. Restore the accepted pre-upgrade backup before installing the rollback tarball; reopen through the normal baseline loader and verify exact keys, binding, replay/completion, audit, reviews and delivery identities. Restore the candidate snapshot and physically reopen it again. A source test does not establish downgrade safety.

The independent installed-acceptance JSON has `format:"reef-v1-installed-acceptance-1"`, `status:"passed"`, `preparedSha256`, exact `packages:{baseline,candidate,rollback}` identities, `files`, and `installedSetupReceipt`. It includes raw command/exit, package inventory, relay/device-auth, plugin-loader, Doctor, Gateway, backup/restore and physical reopen evidence. Seal verifies every byte and emits `/custody/fixture.json`; stdout contains only its file identity. Independently admit that hash before setting `OPENCLAW_REEF_V1_FIXTURE` and `OPENCLAW_REEF_V1_FIXTURE_SHA256`.

Run the unchanged B01–B04 commands and all V1-01..07 routes in README.md. V1-04 remains the real standalone relay’s SELF.fetch/D1/Durable Object tests. Both candidate tests use the maintained forked database-worker routing and real SQLite close/reopen. Installed lifecycle proof is additional. Any absent source, package, compiler, dependency, credential, baseline acceptance, registration/review receipt or resource disables the dependent step. Stop on the first failed/incomplete action; clean up only admitted task resources.
