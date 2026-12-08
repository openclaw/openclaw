# j13i combined head

Code head: `0574baca30c2c1169df998b3edb77b9ebba980c4` on `codeagent/j13i-combine`. Historical upstream authority: `8695ff13fb513388bbd2c66b630fab11cbea1163`. Full ref identities, fixture changes, regression controls, all 30 session-identity cap classifications, and deletion sweep are in `RESOLUTION.md`. The final proof-only commit and its origin equality are reported at completion.

## Changes

- Merged `codeagent/j13g-owner` (`411d14546e61a27e0df61c0d233ebe50ce79933c`) into j13h base (`47a3e9debe633e16d18c1ac232a0b0bee8b77337`), producing `0cffc78f40f295de06134e5e17e39dabd495dbc2`. Its guard checks for a source owner only when released delegates exist.
- Added real custody-stage owner refusal regression in `234ad23fd3527728ad4f6028d661d50f8021ca49`. A disposable rejected SHA with the guard removed is `ec2f06581399198e18a103e494254c8dc439f3ba`; its selected test RED receipt is recorded in `RESOLUTION.md`. The guarded successor is GREEN.
- Rebuilt Doctor v47 and participant v17/v18/v20 test fixtures from historical DDL in `4207448332296238af5c0518efcfd2551cb1b5cd`, removing current-v48-as-history construction. The merged pre-fix SHA had exactly six expected failures in the two files (28 other tests passed); the successor passed 32/32. True historical stores follow maintenance/refusal paths without admission writes. Malformed v47 metadata claiming floor 48 fails closed, and v48 still refuses an older reader. No production admission changed.
- Fixed two test assertion lint errors and a shadowed fixture parameter in `0574baca30c2c1169df998b3edb77b9ebba980c4` (lint RED at `42074483`, GREEN at `0574baca`).

## Focused validation

All local tests used the repository runner with one worker. On the final code head:

| Command / surface                                                                                                                                                                                                                                                                                                                |  Result |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------: |
| `node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/auto-reply/reply/post-compaction-delegate-dispatch.ownership.test.ts src/flows/doctor-health.update-schema.test.ts src/state/openclaw-agent-participants-migration.test.ts`                                                      |   36/36 |
| Same runner/config, post-compaction dispatch delivery-guards/lifecycle/ownership/recovery plus six continuation sibling files                                                                                                                                                                                                    | 127/127 |
| Same runner/config, post-compaction dispatch plus queueing-policy siblings                                                                                                                                                                                                                                                       |   25/25 |
| `node scripts/run-vitest.mjs run --config test/vitest/vitest.agents-support.config.ts --maxWorkers=1` with two registry post-compaction acceptance/restart custody files                                                                                                                                                         |   31/31 |
| Infra config, `src/state/openclaw-agent-db.recipient-authority-migration.test.ts`                                                                                                                                                                                                                                                |   29/29 |
| Infra config, `test/whatsapp-queued-swipe-quote.integration.test.ts`                                                                                                                                                                                                                                                             |     1/1 |
| `node scripts/run-vitest.mjs run --config test/vitest/vitest.unit-src.config.ts --maxWorkers=1 src/state/openclaw-schema-metadata.test.ts src/state/openclaw-agent-db-schema.creation.test.ts`                                                                                                                                   |   28/28 |
| `node scripts/test-database-conformance.mjs --engine postgres --connection postgres://postgres@127.0.0.1:32836/postgres -- src/infra/database-engine/agent-recipient-authority-migration.postgres.test.ts src/state/state-upgrade.postgres.test.ts --maxWorkers=1` against isolated loopback PostgreSQL with `unaccent`/`vector` |   17/17 |

The exact sibling invocations were:

```bash
OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 \
  src/auto-reply/reply/post-compaction-delegate-dispatch.delivery-guards.test.ts \
  src/auto-reply/reply/post-compaction-delegate-dispatch.lifecycle.test.ts \
  src/auto-reply/reply/post-compaction-delegate-dispatch.ownership.test.ts \
  src/auto-reply/reply/post-compaction-delegate-dispatch.recovery.test.ts \
  src/auto-reply/continuation/delegate-dispatch-post-compaction.test.ts \
  src/auto-reply/continuation/post-compaction-rejection.test.ts \
  src/auto-reply/continuation/delegate-store-post-compaction.test.ts \
  src/auto-reply/continuation/post-compaction-chain-charge.test.ts \
  src/auto-reply/continuation/delegate-dispatch.post-compaction-recovery.test.ts \
  src/auto-reply/continuation/post-compaction-durable-handoff.test.ts
OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.auto-reply-reply.config.ts --maxWorkers=1 \
  src/auto-reply/reply/post-compaction-delegate-dispatch.test.ts \
  src/auto-reply/reply/post-compaction-delegate-dispatch.queueing-policy.test.ts
OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.agents-support.config.ts --maxWorkers=1 \
  src/agents/subagents/registry/subagent-registry.post-compaction-acceptance-custody.test.ts \
  src/agents/subagents/registry/subagent-registry.restart-terminal-custody.test.ts
OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 \
  src/state/openclaw-agent-db.recipient-authority-migration.test.ts
OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 \
  test/whatsapp-queued-swipe-quote.integration.test.ts
```

The first PostgreSQL attempt lost its disposable container mid-matrix and ended with a connection-terminated error. A fresh retained container with a larger tmpfs passed 17/17 against unchanged source. It was stopped and removed; no named container or volume remains. The first exit cause is unknown because its `--rm` container was gone before logs could be read.

## Static validation

The static job ran from a separate same-host physical copy pinned to the code head with a lock-matched install and lane-local stable pnpm cache. No project install ran inside this linked worktree. Knip was proven as `6.40.0` from the lane-local cache.

- `node --import ./scripts/tsx.mjs scripts/ci-baseline-ratchets.mts --base 8695ff13fb513388bbd2c66b630fab11cbea1163 --no-merge-base`: all 14 checks passed, including session identity and mock exports.
- `pnpm format:check`: passed, 62,190 files. `pnpm tsgo:core`, `pnpm tsgo:scripts`, and `pnpm tsgo:core:test`: passed.
- `OPENCLAW_LOCAL_CHECK_MODE=full node --import ./scripts/tsx.mjs scripts/run-lint.mts --base 8695ff13fb513388bbd2c66b630fab11cbea1163`: passed with zero errors and exactly the same 320 warning lines as the prior upstream-classified j13h receipt.
- `pnpm deadcode:dependencies`: reported the inherited seven production unused exports and exited 1. `pnpm deadcode:exports`: script scan zero, production seven, full tree six, exit 1. `pnpm deadcode:unused-files`: production zero, full tree two, exit 1. The exact finding sets match the upstream-classified j13h receipts; none are candidate additions. Scanner exit 1 is retained in the record.
- Rename-aware upstream deletion sweep (`-M50% -B`, `diff.renameLimit=5000`): 612 genuine upstream deletes, 47 upstream renames, zero candidate revivals or changes to rename targets. `src/skills/**` has zero diff against upstream.

## Independent review

Local autoreview used the canonical helper (`source-sha256:ec092712f5a3015e50c3edeb1762895809ee1682d8959c3336c0c6fc9cef43d4`) against base `47a3e9debe633e16d18c1ac232a0b0bee8b77337`, code head `0574baca30c2c1169df998b3edb77b9ebba980c4`, and the working proof files. It returned validated `scoped-clean` for P0–P2 with no findings. The reviewer considered supplied source context and validation receipts; it did not execute tests itself. Its first sandbox preflight stopped before reviewer launch because the home-directory Codex installation was inaccessible in the read-only sandbox. A byte-identical, uniquely named system-path copy passed the same preflight and completed the review; that temporary copy was removed afterward.

## Acceptance and uncertainty

**CI path: focused-only**, as this workorder explicitly forbids a new Mode-B dispatch and the Gate 3g fallback. Historical run `48057972621` was not canceled. No PR, deploy, presentation push, or seat write occurred. The only unresolved observation is the first disposable PostgreSQL container exit; the unchanged-code rerun and all authority rows passed.
