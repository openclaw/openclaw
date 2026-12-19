# SQLite Release Fixtures

Agent schemas 14 and 16 preserve the DDL from tags `v2026.7.2-beta.4` and
`v2026.7.2-beta.6`. The historical media-migration test checks both digests.
`openclaw-agent-schema-v21.sql` freezes commit
`f69617aa3818d805889692918ee7f51bef666597` as an independent schema-21 migration input.
Agent schema 19 preserves commit
`fb380bd4879be34aa160675d653560bb79690db9`, the last schema-19 commit before the
schema-20 cold-storage migration, for container image replacement startup tests.
Agent schema 22 preserves the deployed FTS ownership DDL from
commit `00caa84ce72c0b4edd584cfa225bd262cd10ba49` ([#153834](https://github.com/openclaw/openclaw/pull/153834)).
It contains `(session_id, fts_rowid)` ownership and nullable `fts_row_count`,
not the unpublished compressed schema-22 draft.

Golden source contracts:

- Schema 19: 28,402 bytes; Git blob `c7034eff720b35a8f78f48ce07c3d2a554f5124e`;
  SHA-256 `fe93217454642e911608f81afc53c9fb3bb7c20cc32bc73f8f6eeaaf232b91b8`.
- Schema 21: 34,836 bytes; Git blob `3dda3eb4928efc3fb74ff3a37337417cc7d30e74`;
  SHA-256 `8deb7d7000eab7c43bbee427f2e7a9b603bc549562594088a14eecf7c8cc5926`.
- Schema 22: 35,110 bytes; Git blob `9c6c775549e92a021ea7f5b43d749718ba1189c7`;
  SHA-256 `23f2a1e85494a512bce3f32623aed2beaf4e82bbeeb4362f6cc33d5dd3b8a6ea`.

Test support reconstructs agent v14, v16, v19, v22, v24, v25, v27, and shared
state v24 from frozen agent v21/v26 and shared state v35 SQL. SHA-256 checks
pin each output. The published-driver Docker proof reads the raw v26 fixture.

`openclaw-agent-schema-v31.sql` is the exact SQLite DDL from
`3483558acbfd50d5bfe9723e52b50b4480115230` (Git blob
`2cd8721c3db180afd9ff935f5128c659d52bd38d`, SHA-256
`57f4523156caf6b8446afbd95e0fede01f1c917771242cd05c61c1b48b7e157e`).
The PostgreSQL-only schema steps 32–36 leave those SQLite bytes unchanged.
`openclaw-agent-schema-v37.sql` is the exact DDL from
`d4ae3a73118767a3f9bf80625a91733d19055393` (Git blob
`549814ada5d497dcc2ff71ee9c69a5ed09c55c41`, SHA-256
`9ffa671518cafee606f88dd17bfdfa9792d9deece5f6773e3cae4de2c10fc84b`).
PostgreSQL-only step 38 leaves those SQLite bytes unchanged.

`openclaw-agent-schema-v39.sql` through `openclaw-agent-schema-v45.sql` are the exact agent
DDL of upstream's schemas 39 to 45: Git blobs `2e1c9fa973` (commit `b8b054c13a`),
`94ea951a61` (commit `480d503053`), `99031ffc21` (commit `401a1de38b`), `43b1886c29`
(commit `6691acaed5`, the last schema-42 commit), `2a6bb4587c` (commit `703c82d20c`),
`53c336a2a9` (commit `9959708b7d`, the last schema-44 commit) and `2cc5b2898c` (commit
`3fa253a2dc`, unchanged through `d31aefeac1`) of `src/state/openclaw-agent-schema.sql`. They are
the pre-46 inputs to the recipient-authority migration tests.

`openclaw-state-v2026.7.1-2.sqlite.gz` is a deterministic fixture for the
shared state database created by OpenClaw tag `v2026.7.1-2` at commit
`0790d9f593ad30c940ed93b5872a8cf6d6f3cf8c`.

The tagged runtime, whose package version is `2026.7.1`, created the database
with Node `v26.7.0` and SQLite `3.51.0`. The fixture then received fixed
synthetic rows for durable state, audit sequence preservation, diagnostic
ordering, task foreign keys, cron history import, and one representative
commitment. The commitment exists solely to prove irreversible retirement of
shipped commitment data; it is not archived or exported. Metadata timestamps
are fixed, the WAL is checkpointed, and the database is vacuumed before
deterministic Node `gzipSync(raw, { level: 9, mtime: 0 })` compression.

The sorted `sqlite_schema` rows are byte-identical to a database initialized
from `src/state/openclaw-state-schema.sql` at the commit above. Synthetic data
and metadata normalization do not alter the released schema.

Fixture contract:

- raw SQLite SHA-256:
  `8511bb91f02d104f818c70b08397a678045d04741c931b0ee7ce6650b5519e85`
- gzip SHA-256:
  `c775499d9a46462ae2368090a0c4ec75877784c40694046dd3af63df77b8737c`
- sorted `sqlite_schema` SHA-256:
  `f2fd6488e283470718547fb45886f04cc940b1de798e52fbf34a3a3408ae25e4`
- 73 application tables
- 103 named indexes
- zero `STRICT` tables

## Legacy agent-deletion upgrade fixture

`openclaw-state-v2026.9.9.sql` and `openclaw-agent-v2026.9.9.sql` preserve
synthetic databases produced and closed by the v2026.9.9 writers at
`bcfc88812a35243893585dbeca87ca41b48272ca`. They contain shared schema 19 and
agent schema 24, including an unfinished deletion with no `phase` column.

The shared catalog has 221 objects; the agent catalog has 132. These are the
actual writer-created catalogs, including first-use tables, rather than current
schemas relabeled with old version numbers. The tagged shared and agent DDL
blobs are `856050a460099db81928a15b9e859490451930f9` and
`f487190069e23ceaa32f68f8706883be0527d990`. The existing schema-v24 fixture is a
later additive shape and cannot substitute for this published-version fixture.

The dump restores settled rows before installing triggers. SQLite reconstructs
FTS shadow tables from their original virtual-table DDL and logical FTS rows.
Restoration was verified against the original catalogs and retained writer rows,
with integrity and foreign-key checks passing.

Only producer-specific config diagnostics, config-health observations, and the
config last-touched timestamp were omitted. Journal paths use `__FIXTURE_ROOT__`;
the historical transcript's cwd uses a synthetic path with its byte count
updated. The helper changes the synthetic agent name to reuse the same schema
for two independent databases. No candidate storage owner initializes the fixture.

## Telegram Home binding upgrade fixture

`telegram-home-bindings-v2026.12.7.sqlite.gz.base64` is a cleanly closed agent
database from release `v2026.12.7` (`717efdcffbbea0a66b5c6113889e1d0562550e3c`, agent schema 45).
In an empty synthetic state directory the released `replaceSessionEntrySync`
writer saved a DM address, then a General-topic reply address, on the same Home
session. Both were recorded as direct participant links; the serialized
`session_nodes.entry_json` contains the latter address. No conversation rows
were edited. The historical transcript writer then appended one synthetic Home
message, `Home before upgrade`. No messages were sent externally. Only the agent
database is included.

Raw SQLite SHA-256: `88d4fb7041a4167301913ffe96a09211cee71e9eb4aaefad43db0e0c7ad4064d`.
The confirmed-visible-message integration test checks the digest, runs the normal
agent schema upgrade, inspects both retained rows, and reopens the store to check
DM and General recovery. It does not run a binding migration.

The same session and transcript writes on the pre-PR main commit
`265e5d67bc7cc9c1966ded959ff09e7eaabc9c56` produced
`telegram-home-bindings-pre-218155.sqlite.gz.base64` (agent schema 47;
raw SHA-256 `21967934705236aa042c2e0db21766cea8405916184ef0cb14586b89e18b9989`).
This second case cold-opens directly when the schema is current. Both snapshots
passed SQLite integrity checking. Neither contains live account data.
