# PostgreSQL qualification evidence

This file keeps the detailed PostgreSQL qualification records behind the
support claims in the [PostgreSQL operator guide](https://docs.openclaw.ai/gateway/postgresql#qualification-scope).
The public page keeps the support status and user-facing limits; this file keeps
run labels, versions, digests, test counts and measurements for maintainers.

## Physical streaming read/write qualification

Run the paired lane against a **disposable** primary and its physical hot
standby, not an operator database. Use the same database and ordinary runtime
role at both endpoints. The database must allow the role to create its own
schemas; preinstall `pg_trgm`, `unaccent` and `vector` on the primary. Leave
PostgreSQL's default `track_counts` enabled on the standby.

With the two DSNs already supplied in the environment, run:

```sh
OPENCLAW_TEST_POSTGRES_CONFORMANCE_CONNECTION_STRING="$WRITER" \
OPENCLAW_TEST_POSTGRES_CONFORMANCE_READ_CONNECTION_STRING="$READER" \
node scripts/test-database-conformance.mjs --engine postgres --streaming-split
```

Both endpoints are required. The test checks that only the reader is in
recovery before opening any store. The first state and agent reads report the executing
server's recovery state alongside committed data. State also checks a read
snapshot, a write returning rows, and rollback with a read inside the write
transaction. Workboard, Logbook and Team Reports each write a record, read it
back through their store, and require a scan of that store's table on the
standby. The first application read must return the committed data; only the scan counters may need time to update. A maintenance probe also rejects a different database on the same standby. The runner neither starts nor promotes a server; the existing
single-server conformance command does not qualify a physical split.

To verify instance affinity, point the reader setting above at one round-robin
endpoint backed by two physical standbys. Run the same command with
`--streaming-split --multiple-readers`. This lane checks that the endpoint
reaches two different servers and that snapshot imports use the exporting
reader. It also checks the error when no matching instance can be reached.

## App and node qualification

These checks used OpenClaw 2026.11.12 on macOS arm64 with PostgreSQL 17.12.

- A headless node paired, answered `system.which`, and answered again with the
  same device ID after a Gateway restart. This passed with separate node state
  and with a node sharing the Gateway's PostgreSQL-backed state.
- A new browser paired through `openclaw dashboard` and listed the node on the
  Control UI **Devices** page.
- Android 2026.11.110 paired from an `openclaw qr` setup code on an Android 16
  emulator. It connected as both node and operator, opened Overview, and
  answered `device.info` with the same node ID after app relaunch. The app also
  denied a pending approval and the requester received the decision.
- On iPhone 17 and iPad Air simulators running 27.2, the app paired from a setup
  code and registered as both node and operator. Each answered `device.info`
  with the same node ID after app relaunch. The requester received **Allow once**
  from the iPhone and **Deny** from the iPad. Both reconnected after a Gateway
  restart. With the [approval confirmation fix](https://github.com/openclaw/openclaw/pull/209115),
  the iPhone and iPad also displayed the decision made on that device.
- The signed macOS bundle's CLI completed its credential and runtime-pin
  startup check with the database secret unavailable after initial setup. Its
  native approval command saved and reread a policy through the running Gateway.

The Mac app checks below used PostgreSQL 18.7 on an Apple silicon VM running
macOS 26.6.2.

- The signed 2026.11.12 and 2026.11.13 apps completed **On this Mac** setup
  and started a local Gateway. Both could save a scheduled job in PostgreSQL.
- A separate 2026.11.13 app profile connected in **On another computer** mode
  with just the Gateway URL and token. Native chat received a reply from a test
  model. The Mac node answered `system.which` and reconnected with the same
  device ID after the remote app quit and reopened.
- Updating the signed app from 2026.11.12 to 2026.11.13 showed **Gateway update
  needs help**. The Gateway restarted and could still read the original scheduled
  job. Bundled Doctor failed while reading agent credentials. The 2026.12.1 CLI
  includes the [Doctor fix](https://github.com/openclaw/openclaw/pull/208963).
  It repaired the same stopped installation, and its Gateway returned the
  original job. For the app's bundled CLI, see [manual recovery](https://docs.openclaw.ai/platforms/mac/bundled-gateway#manual-recovery).
- Updating the signed app from 2026.11.13 to 2026.12.1 completed bundled
  Gateway repair and showed **Welcome back**. The updated Gateway returned the
  same disabled job and native Mac chat history. The remote Mac node reconnected
  with its original device ID and answered `system.which`.

## Server-major qualification

The Linux run on 2026-11-30 used PostgreSQL 19.0, `unaccent` 1.1, `pg_trgm` 1.6
and `vector` 0.8.7 at source `c0319c74d9e4`. Its pinned image was
`pgvector/pgvector:pg19@sha256:89879f41d564f67b0c1462a491d16fcbc6de39ac10db17e7a4bba2138a5e0ba5`,
with `max_connections=250` and `max_locks_per_transaction=512`.

The unfiltered conformance run completed with 1,822 passed, one failed and 40
skipped tests. The failure was an updater test fixture that created group-writable
staging directories under `umask 0002`; the filesystem safety check correctly
refused them. The same case failed on PostgreSQL 17. Creating those fixture
directories with mode `0700` fixed the case on both majors, and all five updater
preflight/recovery cases passed on PostgreSQL 17 with that umask. No PostgreSQL
19-specific incompatibility was reproduced. The initial full-run failure remains
part of this record; the repaired case was rerun separately.

The `PGQUAL-MAJORS-UPGRADE` runs on 2026-10-19 used Homebrew PostgreSQL 16.15_1,
17.11_1 and 18.6_1 on macOS arm64, with `unaccent` 1.1, `pg_trgm` 1.6 and
`vector` 0.8.7. PostgreSQL 16 required building pgvector with that major's
`pg_config`. No Docker image was used, so these are Homebrew bottle SHA256s,
not container-image digests:

| Major | Bottle SHA256                                                      |
| ----- | ------------------------------------------------------------------ |
| 16    | `d60d675afb25019c6fab16aac94d44b2410534123799d87dfbda6f1485ebbc8b` |
| 17    | `a5bf59bb6b458d858dbf2b69f83277917cb04404fc5add128f47ffd69d0501e2` |
| 18    | `c03f8a2999453ed0c4f0290daba750f25602e3f32ab694d99830c7d252868137` |

The pgvector source SHA256 was
`cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85`.
Full runs used the CI entry point, without target filters:

```bash
node scripts/test-database-conformance.mjs --engine postgres --connection "$OPENCLAW_DATABASE_DSN"
```

| Local run label                  | Source         | Result                                                                                        |
| -------------------------------- | -------------- | --------------------------------------------------------------------------------------------- |
| `pg16-full`                      | `8082bfa81ab3` | 948 passed, 2 failed, 37 skipped; three affected files, including cleanup hooks.              |
| `pg17-comparison` / `pg16-rerun` | `ca36f46d5dc6` | The same three files passed on both majors: 10 tests each, including cleanup.                 |
| `pg18-full`                      | `3ca588744dbc` | 947 passed, 3 failed, 37 skipped; failures in archive restore and temporary-database cleanup. |
| `pg17-final-comparison`          | `1ae8522f56c0` | Archive restore and search-admission files: 9 passed, including cleanup.                      |
| `pg18-final-comparison`          | `1ae8522f56c0` | The same files plus port and recovery integration: 43 passed, including cleanup.              |
| `pg18-journal-phase`             | `c707172ff525` | State port and port-command integration after the published-install repair: 25 passed.        |

The full-run failures remain part of the record. PG16's archive timeout and
cleanup failures did not reproduce in its single focused rerun. PG18's three
failures also passed in its single focused rerun and on PG17. No server-version
incompatibility was reproduced. PG18's initial
malformed-JSON rejection exposed an overly specific conformance assertion:
PG18 may report JSON parse failure before a CHECK violation, while still
rejecting the row. Its first full attempt also exhausted the default lock table.
The recorded full PG18 run used `max_locks_per_transaction=512` with 100
connections; production sizing depends on actual concurrent store use.

## Native Windows qualification

The `PGQUALWIN` qualification on 2026-10-25 used Windows Server 2022 Datacenter
build **20348.5761**, Node **24.22.1**, PostgreSQL **17.11** from the official EDB
Windows installer, and pgvector **0.8.7** built from its official release tag with
MSVC. Extensions were `pg_trgm` **1.6** and `unaccent` **1.1**. Both OpenClaw and
PostgreSQL ran natively on Windows, connected over loopback TLS `verify-full`.
Source pins, commands, timings, and redacted evidence are recorded in
[PR #183512](https://github.com/openclaw/openclaw/pull/183512).

Covered flows include non-interactive onboarding through a file DSN SecretRef,
Doctor/status/models, foreground Gateway readiness and health, scripted turns,
memory indexing/search, and forced Gateway restart continuity. A populated PG
backup was created, verified, and restored into fresh staging with exact canonical
digests and no embedding calls during backup/restore and index rebuild. Path checks
covered spaces/non-ASCII names, drive-letter/backslash SecretRef and `sslrootcert`
paths, and a **324-character state directory**. An unreachable DSN failed without
credential leaks, and Gateway startup rejected invalid config with exit **78**.

The `PGQUALWIN2` follow-up on the same Windows/Node/PostgreSQL versions qualified
native Scheduled Task service lifecycle with a file DSN SecretRef. Patched build
`8f8721740bdb`, whose service fix landed in
[PR #183632](https://github.com/openclaw/openclaw/pull/183632), passed installation,
readiness/health, a scripted turn, and completed graceful shutdown. No Gateway
worker/bridge processes or OpenClaw role backends remained in `pg_stat_activity`.
Start and restart preserved exact six-table, session/history and memory digests.
Uninstall removed the service registration and retained PostgreSQL data, local
anchors and the file SecretRef. Lifecycle checks emitted no embedding calls
before deliberate memory-search probes, which separately embedded their queries.

Host reboot recovery passed on the earlier build `5abc0c66e293`: the Scheduled
Task ran automatically, a subsequent `gateway start` returned `already-running`,
and readiness and continuity checks passed. Reboot was not repeated on the
patched build. The baseline `2f95e977c77d`, target `5abc0c66e293` and patched service
build used state **32** / agent **34**; this run does not qualify the later state
33 / agent 35–36 migrations.

**Package update with PostgreSQL state still needs Windows qualification.**
Published 2026.11.5 supports PostgreSQL state and agent stores. The earlier
Windows service runs used development builds and do not establish package-update
continuity from that release.

The previous-main update and managed rollback attempts did not complete.
Separate handoff-path and candidate-admission fixes landed in
[PR #183622](https://github.com/openclaw/openclaw/pull/183622) and
[PR #183645](https://github.com/openclaw/openclaw/pull/183645). Manual package
replacement followed the documented
[recovery procedure](https://docs.openclaw.ai/cli/update/repair-and-recovery), but does not qualify
managed activation or rollback. Commands, source pins, continuity digests and
timings are recorded in
[PR #183634](https://github.com/openclaw/openclaw/pull/183634).

## Connection budget measurement

A PostgreSQL 17 synthetic workload (four sessions per agent, startup through six
idle minutes, then 130 history reads and a usage refresh) measured:

| Agent stores | Earlier unbounded peak (role limit 200) | Bounded-retention peak (role limit 40) | Backends after six idle minutes |
| ------------ | --------------------------------------- | -------------------------------------- | ------------------------------- |
| 1            | 19                                      | 18                                     | 8                               |
| 4            | 43                                      | 18                                     | 11                              |
| 13           | 101                                     | 24                                     | 12                              |

The final retirement policy was replayed at 1 and 13 stores; the 4-store row is
from the preceding candidate. All bounded runs completed without connection-limit
errors. The 13-store read burst peaked at 16 backends after the idle window.
These are workload measurements, not universal limits.

## Session pooler qualification

On 2026-11-30, Linux qualification at `c0319c74d9e4` exercised PostgreSQL 17.11
with these session poolers:

| Pooler           | Qualified scope                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PgBouncer 1.26.1 | 49 schema-admission, commit-receipt and contention tests; a restricted runtime role; TLS `verify-full` on both hops; password rotation and rejection of plaintext, incorrect passwords and an untrusted CA.                   |
| Supavisor 2.10.2 | Five selected adapter/Gateway tests covering prepared-statement reuse, namespace switching, exec-SecretRef bootstrap, restart continuity and Gateway ownership, with a restricted runtime role and verified TLS on both hops. |

The administrator installed extensions and ran catalog comparison separately;
the application tests did not grant the runtime role superuser, `CREATEDB`,
`CREATEROLE`, or permission to change `track_functions`. These runs qualify the
tested local deployments, not a hosted provider's network, limits or failover.

Size the pooler's **server pool**, not just its client limit, for the
[backend budget](https://docs.openclaw.ai/gateway/postgresql#when-to-use-postgresql). A synthetic four-agent workload with eight seeded
sessions and four concurrent sessions completed eight turns with a PgBouncer
server pool of 40. The same workload hit query timeouts and unavailable session
facts at 20; a pool of 10 failed Gateway startup. These are capacity observations
for that workload, not universal thresholds or latency comparisons. Session
pooling retains a server connection while OpenClaw retains its client session.

## TLS and exec connection qualification

The PostgreSQL conformance suite exercises [CLI onboarding and Doctor](https://github.com/openclaw/openclaw/blob/main/src/infra/database-engine/cli-oneshot.postgres.test.ts)
with an exec connection and [Gateway bootstrap, workers, and restart](https://github.com/openclaw/openclaw/blob/main/src/gateway/server-database-engine.postgres.test.ts)
with the same provider contract. Run it against a TLS-only PostgreSQL server to
exercise those paths with certificate verification:

```bash
node scripts/test-database-conformance.mjs --engine postgres --connection "$OPENCLAW_DATABASE_DSN" -- \
  src/infra/database-engine/cli-oneshot.postgres.test.ts \
  src/gateway/server-database-engine.postgres.test.ts \
  src/infra/database-engine/postgres-search-admission.postgres.test.ts
```

The [PostgreSQL 17 TLS acceptance matrix](https://github.com/openclaw/openclaw/pull/177928)
records the live CLI and Gateway runs, certificate rejection cases, and
secret-redaction checks behind these support claims.

## Physical backup and primary replacement drill

Linux qualification on 2026-11-30 at `c0319c74d9e4` used PostgreSQL 17.11 and
pgBackRest 2.60.1 to restore a real state store to a named restore point. Reopening
its matching local anchor retained the earlier row and excluded later writes.
A separate streaming-replica promotion retained committed state, rejected the
old connection's interrupted transaction, and allowed writes after reopening
the same anchor against the promoted server. This exercises state-store recovery;
it does not provide automated cluster orchestration or shared-store Gateway HA.

Persist PostgreSQL settings in the recovery configuration. The drill initially
failed because `max_locks_per_transaction=512` was supplied only on the primary's
command line; the recovery servers reverted to 64. PostgreSQL requires its
[recovery capacity settings](https://www.postgresql.org/docs/17/hot-standby.html#HOT-STANDBY-ADMIN)
to be at least the primary's values. Verify server readiness and promotion before
reopening OpenClaw. A failed connection or unknown commit outcome is not permission
to replay writes.

## Published-stable upgrade qualification

[OpenClaw 2026.11.5](https://www.npmjs.com/package/openclaw/v/2026.11.5) ships
PostgreSQL support for shared state and agent stores. The Linux published-driver
CI cell installs that release against PostgreSQL 17, writes a session and
transcript through the Gateway, and runs the installed updater with
`--no-restart` against the candidate package. It checks both PostgreSQL schema
versions and reads the same session and transcript from the candidate Gateway.
The matched-backup rollback evidence below comes from the separate 2026.10.5
SQLite upgrade.

The qualification below used [OpenClaw 2026.10.5](https://www.npmjs.com/package/openclaw/v/2026.10.5).
Its packaged configuration schema does not support `database.engine=postgres`,
so a native 2026.10.5-PostgreSQL → current upgrade is **not applicable**. Users on
that version adopt PostgreSQL by updating their SQLite installation first, then using
`openclaw database port --to postgres`.

Published **2026.11.1** supports PostgreSQL for Workboard only. Its database port
command writes `database.engine: "postgres"` while leaving shared state and agent
data on SQLite. Current config reads preserve that meaning when no
`database.families` overrides exist, shared state contains SQLite state objects, and
Workboard has a PostgreSQL anchor. They expose the equivalent current config,
`database.engine: "sqlite"` with
`database.families.workboard.engine: "postgres"`, and log a warning. No database
is moved by a config read, and the source config remains readable without a manual
edit. Config writes record that explicit intent through the normal backup flow.
A scoped database port records it before moving Workboard data, so replacing its
PostgreSQL anchor cannot change the shared-state engine. Later reads no longer
need the compatibility inspection. Empty shared-state files, PostgreSQL
shared-state anchors, and explicit family overrides retain their
configured meaning. This compatibility behavior is separate from the 2026.10.5
upgrade qualification below.

The local `PGQUAL-MAJORS-UPGRADE` lane installed that published package in an
isolated npm global prefix, onboarded on SQLite, created an agent and persisted
session/memory data, and made a verified backup. The installed stable updater
activated the packed candidate from `b1d415c2448f` in run
`d3b04126-11d3-4f28-9dd0-146f9fe914b5` and exited successfully. The installed
build identity was compared with the tarball, since both packages report version
`2026.10.5`. The candidate archive SHA256 was
`262bcd6929ded71c7066752438b7768deca990e1dddb6457905256158abd7491`.

| Cell                                | Result and evidence                                                                                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026.10.5 PostgreSQL → current      | Not applicable: 2026.10.5 has no PostgreSQL configuration schema.                                                                                                                                                                                                                   |
| Published stable SQLite → current   | Passed through the installed updater; run `d3b04126-11d3-4f28-9dd0-146f9fe914b5`.                                                                                                                                                                                                   |
| Current SQLite → PostgreSQL 17      | Passed; port `aae1aaff-ec7e-4dac-afe6-7b46f8589867` moved the populated shared and agent stores and retained recoverable SQLite source captures.                                                                                                                                    |
| Foreground Gateway and continuity   | Passed: Gateway readiness, Doctor/status, agent listing, the existing session and memory search. Doctor also returned exit 2 with `ok: false` for an unreachable DSN.                                                                                                               |
| Rollback to published stable SQLite | Passed: restored the verified pre-upgrade backup and matching stable package, then checked the exact build, foreground Gateway, Doctor/status, agent, session and memory. The direct downgrade dry run reported unsupported state/agent schemas; it was not a PostgreSQL downgrade. |
| Live model turns                    | Skipped: no provider key was available.                                                                                                                                                                                                                                             |

No provider key was available, so live model turns were skipped. Service
activation was covered by the separate signed-Mac/Parallels proof, not by this
local run; this lane uses foreground Gateways and does not install a service.
The native-client support rows above retain their own qualification scope.

## Performance evidence

The recorded PostgreSQL 17 warm-turn census at `f5de32afc6a5` used 16.67 worker
requests, 68.67 round trips and 82.67 SQL statements per traced turn. Its 64-session
run completed 320/320 turns at 5.04 turns/s, with p95 16.86 seconds. A later
census at `d5aeceb2b89e` reduced traced work to 72.33 SQL statements and 59.33
round trips; the matched SQLite workload used 52 statements. PostgreSQL's
transaction and advisory-lock work accounts for part of that difference.

These are workload and host measurements, not a latency SLA. A later apparent
fourfold concurrency slowdown reproduced on an unchanged control under host
load; the remaining roughly 5% difference was confounded by optional cost-summary
work. Measure network latency, concurrency and server load for your deployment.

The [four-service I/O pool qualification](https://github.com/openclaw/openclaw/pull/182888)
measured a synthetic 20-agent installation at 7,714.1 → 1,950.7 MiB idle
process-tree RSS and 337 → 12 I/O workers across three process roots. It did not
reduce server connections: idle backends were 144 → 146. These are fixture
measurements on the original pool candidate, not a memory budget for a deployed
Gateway. The accepted follow-up measured about 0.1 ms higher foreground query
p95 and a 25.2% higher cold-ready p95 across five paired runs, alongside a lower
cold-ready median. The footprint reduction trades some query latency for memory;
the pool does not promise faster queries.

## Workflow regression coverage

These PostgreSQL workflows have focused regression coverage. The broader
[support matrix](https://docs.openclaw.ai/gateway/postgresql#support-matrix) retains the platform-specific
qualification limits, including signed macOS app and native Windows flows.

| Workflow                          | Supported behavior                                                                                                                                                                                                          | Evidence                                                    |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Retained `agent exec --state-dir` | Uses the effective configured engines; temporary and `--isolated` runs use SQLite. See [agent exec](https://docs.openclaw.ai/cli/agent#agent-exec).                                                                         | [#188420](https://github.com/openclaw/openclaw/pull/188420) |
| iMessage with PostgreSQL state    | Recovery cursors use the selected shared-state engine without NUL-containing keys.                                                                                                                                          | [#184919](https://github.com/openclaw/openclaw/pull/184919) |
| Store-backed Gateway credentials  | Local CLI RPC commands resolve `gateway.auth.*` refs from the configured state engine. See the [store provider](https://docs.openclaw.ai/gateway/secrets/secretref-contract#store-provider).                                | [#185238](https://github.com/openclaw/openclaw/pull/185238) |
| Archive backup creation           | `backup create` and Git capture work while the Gateway runs; generic PostgreSQL snapshots and restore still require offline custody.                                                                                        | [#185236](https://github.com/openclaw/openclaw/pull/185236) |
| Retained agent creation           | Missing, uninitialized, or mismatched namespaces refuse reuse; new anchors publish after initialization commits. See [retained-store recovery](https://docs.openclaw.ai/gateway/postgresql#recover-a-retained-agent-store). | [#188350](https://github.com/openclaw/openclaw/pull/188350) |
