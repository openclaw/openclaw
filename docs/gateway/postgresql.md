---
summary: "Select SQLite or PostgreSQL storage, then set up and operate a PostgreSQL-backed Gateway: support boundaries, ports, backups, updates, and recovery"
read_when:
  - Choosing between SQLite and PostgreSQL for a Gateway
  - Setting up PostgreSQL for an OpenClaw Gateway
  - Migrating an existing installation between SQLite and PostgreSQL
  - Planning PostgreSQL backups, updates, or disaster recovery
  - Counting database statements or worker requests
title: "PostgreSQL operator guide"
doc-schema-version: 1
---

# PostgreSQL operator guide

OpenClaw uses **SQLite by default**. Omitting `database` keeps every store on
SQLite.

PostgreSQL 16–19 is a **supported alternative** for five store families: shared
state, agent databases, Workboard, Logbook, and Team Reports. One Gateway can keep
some families in PostgreSQL and others on SQLite.

## Support matrix

Supported means the named flow has PostgreSQL conformance or live acceptance proof.
It does not promise identical search ranking or latency across engines. See
[qualification scope](#qualification-scope) for tested versions.

| Area                                                                                            | Status                         | Scope                                                                                                                    |
| ----------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `state` (including Matrix account/token roots), `agent`, `workboard`, `logbook`, `team-reports` | Supported                      | Runtime, port in both directions, matched backup/restore. Logbook frames and Team Reports collection scratch stay local. |
| CLI, setup, Doctor, Gateway turns                                                               | Supported                      | `onboard --reset` refuses PostgreSQL.                                                                                    |
| Updates and forward migrations                                                                  | In-place qualification pending | See [updates](#updates-and-schema-migrations) and [tested upgrade paths](#published-stable-upgrade-qualification).       |
| Port, backup, restore, disaster recovery                                                        | Supported                      | All families and mixed engines. Memory indexes need a rebuild. No cluster/PITR orchestration.                            |
| Mixed engines                                                                                   | Supported                      | One shared PostgreSQL connection.                                                                                        |
| Independent Gateways on one server                                                              | Supported                      | Separate databases recommended.                                                                                          |
| Multiple active Gateways sharing a store                                                        | Not supported                  | No failover or active-active.                                                                                            |
| Memory/search and standing intents                                                              | Supported                      | Ranking differs per engine.                                                                                              |
| Plugins using SDK stores                                                                        | Supported                      | Private plugin databases and LanceDB are outside engine selection.                                                       |
| PostgreSQL 16–19, UTF8                                                                          | Supported                      | Other majors from 16 up are experimental.                                                                                |
| `unaccent`, `pg_trgm`, `vector`                                                                 | Required for search            | Administrators install them.                                                                                             |
| DSN as env, file, or exec SecretRef; TLS                                                        | Supported                      | Use `verify-full`. See [TLS and exec setup](#tls-and-exec-connection-qualification).                                     |
| Headless Linux (including WSL2) and macOS                                                       | Supported                      | CLI, setup, and Gateway.                                                                                                 |
| Control UI, macOS, Android, iPhone, and iPad apps, headless macOS nodes                         | Supported for verified flows   | See [app and node qualification](#app-and-node-qualification).                                                           |
| Native Windows                                                                                  | Supported, with limits         | No database port; managed package update not qualified. See [Windows](#native-windows-qualification).                    |

## When to use PostgreSQL

Choose PostgreSQL when you want Gateway stores on a separately managed database server
and can operate its availability, access control, and backups. Keep SQLite when you do
not want that dependency. PostgreSQL does not add multiple active Gateways, automatic
failover, or replication management.

### What stays local

Keep the local state directory and agent directories. Each PostgreSQL store has a small
SQLite **anchor** at its usual database path that records the store UUID, engine, and
server namespace (`<schemaPrefix>_<store>_<uuid-prefix>`). An anchor and its PostgreSQL
data are one recovery unit.

<Warning>
Never delete an anchor to change engines. If an agent's namespace is lost, follow
[retained-store recovery](#recover-a-retained-agent-store).
</Warning>

These stay local with any engine:

- Quarantine, managed-update, and package-activation journals.
- Daemon runtime pins in `<state-root>/control/services.sqlite`.
- Client credentials in `client/credentials.sqlite`. See the [native credential contract](/reference/database-schemas/versioning#local-client-credentials).
- Device caches and file artifacts, including `logbook/frames` and cold transcript blobs.
- The `memory-lancedb` plugin's store.
- The [Knowledge](/plugins/knowledge#where-knowledge-keeps-data) provider's `registry.sqlite`, per-store `state.sqlite`, and `vault/` under `knowledge/`.

Incognito storage stays in memory. When shared state uses PostgreSQL, exec approvals
need it to be reachable and fail closed if it is not.

### Connection budget

Each worker keeps its active connections plus at most two idle ones, which expire after
three minutes. Budget approximately `isolates × (active + 2)`. Chat history uses up to
four isolates on hosts with three or more CPUs.

For one Gateway with 1–13 agent stores, use a runtime role limit of at least 40 and
server `max_connections` of at least 100. For several Gateways, add their peak budgets,
other clients, and PostgreSQL's reserved slots. Check `pg_stat_activity` during startup
and bursts.

An `openclaw.postgres.pool.self-root` diagnostic means an SDK or plugin worker started
its own PostgreSQL I/O services.

## Configure the engine

| Key                                  | Type                                    | Default             | Meaning                                                                                                                                                                                                              |
| ------------------------------------ | --------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database.engine`                    | `"sqlite"` \| `"postgres"`              | `"sqlite"`          | Default engine for the five families. Changing it does not migrate data.                                                                                                                                             |
| `database.families.<id>.engine`      | `"sqlite"` \| `"postgres"`              | Inherit             | Override for `state`, `agent`, `workboard`, `logbook`, or `team-reports`. See [mixed engines](#mixed-engines).                                                                                                       |
| `database.postgres.connection`       | DSN string or env/file/exec SecretRef   | None                | Required when any family uses PostgreSQL. Shared by all of them. Store-backed refs are rejected.                                                                                                                     |
| `database.postgres.schemaPrefix`     | string                                  | `"openclaw"`        | Prefix for new store schemas: 1–27 lowercase letters, digits, or underscores, starting with a letter or underscore. `pg` and prefixes starting with `pg_` are rejected. Existing anchors keep their recorded schema. |
| `database.postgres.recoveryCaptures` | `"portable"` \| `"server"`              | `"portable"`        | Where rollback captures keep PostgreSQL rows. See [server recovery captures](#server-recovery-captures).                                                                                                             |
| `database.postgres.ownership`        | `"state-directory"` \| `"installation"` | `"state-directory"` | Scope of Gateway state ownership. See [Gateway ownership](#gateway-ownership-in-postgresql).                                                                                                                         |

```json5
{
  database: {
    engine: "postgres",
    postgres: {
      connection: { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
      schemaPrefix: "openclaw",
    },
  },
}
```

`OPENCLAW_DATABASE_DSN` is the secret this example references; it does not select the
engine. Per-family connections and prefixes are not supported, and unknown or
fixed-local family keys are rejected.

Restart the Gateway after changing the connection, its environment variable source,
prefix, or engine map.

A store never falls back to SQLite when PostgreSQL fails. Existing SQLite content
refuses a PostgreSQL choice, and a PostgreSQL anchor refuses SQLite. Use
[`openclaw database port`](#migrate-an-existing-installation) to move data.

`openclaw doctor` shows the default, override, and effective engine for each family.
These are configured choices, not evidence that a store has opened.

## Requirements

### Provision a database and runtime role

Use **PostgreSQL 16–19** with **UTF8 server and client encoding** and a separate
database per Gateway. The runtime role must connect, create schemas, and own the
objects it creates. It does not need superuser, role-administration, or
database-creation privileges.

As an administrator, run the following, then set the role's password with your
credential tooling:

```sql
CREATE ROLE openclaw_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE openclaw ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE openclaw FROM PUBLIC;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE openclaw TO openclaw_runtime;
```

In the new `openclaw` database, install the search extensions:

```sql
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
GRANT USAGE ON SCHEMA public TO openclaw_runtime;
```

For semantic or hybrid memory search, also install **pgvector 0.7 or newer**:

```sql
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
```

If an older `vector` is installed, upgrade the server's pgvector package and run
`ALTER EXTENSION vector UPDATE` before reopening the store.

- The engine never installs extensions. On Amazon RDS, Google Cloud SQL, Neon, and Supabase, verify extension versions and privileges in the database you select.
- Keep the database `CREATE` grant after setup. Migrations and server-major upgrades also need it.
- The runtime role must own its store schemas and objects. Keep that ownership when restoring or changing roles; table grants alone are insufficient.
- If your administrator revoked PostgreSQL's default public privileges, grant the role access to the required extension functions and types. Do not grant it extension installation or other installations' schemas.

### Connection poolers

Connect directly, or use a pooler in **session mode**. Transaction-mode poolers,
including PgBouncer with `pool_mode=transaction` and Supavisor transaction mode, are
**not supported**, because OpenClaw relies on session settings, advisory locks, and up
to 256 named prepared statements per connection.

PgBouncer 1.26.1 and Supavisor 2.10.2 in session mode are qualified with TLS
`verify-full` on both hops. Size the pooler's **server pool** for the
[connection budget](#connection-budget). In a four-agent test, 40 server connections
completed all turns, 20 hit query timeouts, and 10 failed Gateway startup.

- **Neon:** use the direct endpoint. The [`-pooler` endpoint uses transaction pooling](https://neon.com/docs/connect/connection-pooling). Wake-from-idle is not qualified.
- **RDS Proxy:** not qualified. [Session settings and advisory locks cause pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html), so expect dedicated backends. Measure `DatabaseConnectionsCurrentlySessionPinned`.
- **Supabase:** choose the direct connection or the shared pooler's **session** connection from the [Connect panel](https://supabase.com/docs/guides/database/connecting-to-postgres).

### Supply the connection securely

Store the DSN in your secret manager and reference it with an env, file, or exec
[SecretRef](/gateway/secrets/secretref-contract). Do not put the DSN in `openclaw.json`,
shell history, logs, or diagnostic captures. A store-backed SecretRef cannot open the
database that holds it.

- With an env SecretRef or a whole-value `${NAME}` substitution, the Gateway withholds that variable from host exec and sandbox environments. Explicit command overrides and operator-configured sandbox values remain available.
- Offline commands need the same secret, including `models auth paste-api-key`, `onboard`, `setup --wizard`, `crestodian`, `agents add`, `models list`, `models status`, `config set`, and `doctor`. So do remote Gateway setup and local RPC commands that use store-backed `gateway.auth.*` refs.
- Help, version, log retrieval, and database-only repairs work without it. While the Gateway is stopped, `config set`, `config patch`, and `config unset` can repair paths under `database` without a connection, but not in a batch with other settings.
- If config cannot be parsed, interactive setup offers Doctor's file-only repair first. Doctor reports database checks as **unknown** and never creates fallback SQLite state.
- `onboard --reset` refuses PostgreSQL before changing anything. Rerun without `--reset`, or port to SQLite first.

TLS options are DSN query parameters. For example (the password is a placeholder):

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@db.example.com:5432/openclaw?sslmode=verify-full&sslrootcert=/etc/openclaw/postgres-ca.pem
```

Use `sslmode=verify-full` for certificate and hostname verification. Omit `sslrootcert`
when the runtime already trusts the CA. `sslcert` and `sslkey` supply client certificate
files. URL-encode special characters. Use `sslmode=disable` only for a local connection.

When PostgreSQL runs on the Gateway host, it can listen only on a Unix socket
(`listen_addresses = ''`):

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@localhost/openclaw?host=/path/to/socket-dir&sslmode=disable
```

Unix sockets do not accept TLS: any other `sslmode`, or `PGSSLMODE` without
`sslmode=disable` in the DSN, fails with "The server does not support SSL connections".

Set `unix_socket_permissions = 0700` when PostgreSQL and the Gateway run as the same
account. For different accounts, use a shared group with `unix_socket_group`,
`unix_socket_permissions = 0770`, and a socket directory that group can traverse. Either
way, authenticate with a `local ... scram-sha-256` line in `pg_hba.conf`. A file
SecretRef can read the DSN from a private file:

```json5
{
  secrets: {
    providers: {
      pgdsn: { source: "file", path: "~/.openclaw/secrets/postgres-dsn", mode: "singleValue" },
    },
  },
  database: {
    postgres: {
      connection: { source: "file", provider: "pgdsn", id: "value" },
    },
  },
}
```

### TLS and exec connection qualification

For a private CA, install its certificate on every host that runs the Gateway or
maintenance commands and use an absolute `sslrootcert` path. The server certificate must
include the DSN hostname in its subject alternative names. To require encryption, set
`ssl = on` with the certificate and key in `postgresql.conf`, and use a `pg_hba.conf`
rule like this without a matching plaintext `host` rule:

```text
hostssl openclaw openclaw_runtime 127.0.0.1/32 scram-sha-256
```

A resolver that prints only the DSN needs `jsonOnly: false`:

```json5
{
  secrets: {
    providers: {
      postgres: {
        source: "exec",
        command: "/usr/local/libexec/openclaw-postgres-dsn",
        jsonOnly: false,
      },
    },
  },
  database: {
    engine: "postgres",
    postgres: {
      connection: { source: "exec", provider: "postgres", id: "database-dsn" },
    },
  },
}
```

The executable must satisfy the [exec provider trust rules](/gateway/secrets/secretref-contract#exec-provider).
With `jsonOnly: true`, return the documented protocol-v1 response instead. Keep the DSN
out of command arguments. A failed provider or empty output refuses the connection.

## Set up a fresh installation

1. Provision the database, role, extensions, and connection secret above.
2. Add the PostgreSQL config before the installation creates its first stores, and
   configure the rest through the normal [setup flow](/start/getting-started). If SQLite
   stores already exist, follow [migration](#migrate-an-existing-installation) instead.
3. Start the Gateway through its normal service owner. Each store's anchor and schema are
   created when it first opens, so an unused plugin need not have one yet.
4. Verify from the same installation, then exercise the agents and plugins you enabled:

   ```bash
   openclaw doctor
   openclaw status
   openclaw health
   ```

Doctor's `Database engines` section should include:

```text
Shared state: default=postgres, override=inherit, effective=postgres (configured)
Agent data: default=postgres, override=inherit, effective=postgres (configured)
```

## Mixed engines

<a id="mixed-engines-experimental" />

`database.families` overrides the engine of a whole family. Any combination of state,
agent, and plugin engines is supported. Matrix account roots follow the state family.

For fresh stores, this selects PostgreSQL shared state and keeps everything else on
SQLite:

```json5
{
  database: {
    engine: "sqlite",
    families: { state: { engine: "postgres" } },
    postgres: {
      connection: { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
    },
  },
}
```

To keep only agents local, set `engine: "postgres"` and
`families: { agent: { engine: "sqlite" } }`.

To change an existing family, configure the connection, leave the engine choice
unchanged, and use a scoped port:

```bash
openclaw database port --family workboard --to postgres --dry-run
openclaw database port --family workboard --to postgres
openclaw database port --family agent --to postgres
openclaw database port --family workboard --to sqlite
```

Each operation ports every store of that family, including retained ones, and writes
only its override. Mixed selections require `--family`. Do not change a populated
family's engine to get past a refusal.

Local agents still depend on shared state, so measure latency for your workload.

## Run independent Gateways on one server

Each installation needs its own state directory and exactly one Gateway.

- **Recommended: one database per Gateway.** Use a separate database, role, and connection secret for each. Install extensions in **each database**.
- <a id="one-database-with-separate-namespaces" />**One database with separate namespaces.** Give each installation a distinct `database.postgres.schemaPrefix`, such as `installation_a` and `installation_b`, and install the extensions once. A prefix is not an access boundary: use separate roles and schema grants when you need one. Changing the prefix does not move an existing anchor.

Do not mount one state directory on multiple Gateways or copy its anchors to build HA or
failover.

### Gateway ownership in PostgreSQL

By default, Gateway ownership is a lock file next to the state directory, so it only
excludes processes on the same host. When every family uses PostgreSQL, you can hold
ownership on the server:

```json5
{
  database: {
    engine: "postgres",
    postgres: {
      connection: { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
      ownership: "installation",
    },
  },
}
```

Validation rejects this unless `database.engine` is `postgres` and no family overrides
it to `sqlite`. A second Gateway or maintenance command with the same database and
`schemaPrefix` is then refused on any host, and the error names the holder's PID, host,
and backend PID. Give each installation in a shared database its own prefix.

If the owner's session ends or a heartbeat fails, the Gateway refuses state work and
closes. Check the PostgreSQL connection, then restart it. Keep server-side
dead-connection settings (`tcp_keepalives_*`, `tcp_user_timeout`) above 20 seconds so a
successor cannot start while the former Gateway still admits work.

## Migrate an existing installation

<a id="port-existing-stores" />

### Prepare and port to PostgreSQL

1. While the installation still selects SQLite, run `openclaw doctor --fix`. Port refuses
   pending legacy migrations and reserved-incognito session keys, and names the repairs.
   If a plugin's migration contract fails to load, fix or remove the plugin.
2. Provision PostgreSQL and add `database.postgres.connection`, but leave the engine
   selections unchanged. Keep matching separately installed plugins such as Team Reports
   available.
3. Stop the Gateway through its service owner, and stop embedded writers. Port never
   stops services for you.
4. Run the port. The dry run checks read-only prerequisites and copies nothing. Add
   `--json` for machine-readable results.

   ```bash
   openclaw database port --to postgres --dry-run
   openclaw database port --to postgres
   ```

5. Check `openclaw memory status`. Port rebuilds memory indexes and reuses embeddings for
   unchanged chunks. If a rebuild fails, the port still completes; retry with
   `openclaw memory index --agent <id>` while the Gateway is stopped. See the
   [memory CLI](/cli/memory).
6. Start the Gateway and run Doctor, status, and health.

What to expect:

- The port covers all registered stores, including retained roots and disabled plugin data. Stores of agents no longer in config need that config before a memory rebuild.
- Sources and config are captured under `<stateDir>/recovery/database-port/<operation-id>/`. Keep this private directory until recovery is confirmed. Config switches last and preserves SecretRefs and includes. Old PostgreSQL namespaces are not dropped.
- Cold transcripts and file artifacts, including `logbook/frames`, stay in place.
- Retired tables such as `fleet_cells` are skipped when empty and refuse the port when populated. Archive that data first.
- When you move state from a backup archive, use `openclaw backup restore` so client credentials are rebound to the new state file.
- Set `XDG_CACHE_HOME` to a local filesystem if the cache is network-backed.
- A legacy memory sidecar found later stays unchanged; normal reindexing may re-embed its sources, so keep them.

### Recover an interrupted port

An incomplete port blocks startup and names its manifest. Keep the Gateway stopped and
choose one action:

```bash
openclaw database port --resume <stateDir>/recovery/database-port/manifest.json
openclaw database port --rollback <stateDir>/recovery/database-port/manifest.json
```

Resume finishes the operation; rollback restores the original stores and config. Neither
can be combined with `--family`, `--to`, or `--dry-run`. Preserve damaged manifests and
their captures. A completed manifest is not an undo after the Gateway has written data.

### Understand refusals

Port refuses live or unverifiable writers, unscoped mixed selections, pending legacy
migrations, unsupported or drifted schemas, mismatched anchors, insufficient ownership,
and changed recovery evidence. Source text containing NUL characters and duplicate-key
voice JSON also refuse. Follow the reported repair and keep the original data; never edit
metadata or discard an anchor.

### Move an exact stopped source between disposable hosts

An ordinary backup sanitizes delivery and recovery state, so it is not an exact
migration source. To migrate a SQLite host that will be retired, capture it while its
filesystem is still available.

1. Stop the Gateway and every embedded or external writer, and keep them stopped.
   Stopping the whole replica first may discard its only local files.
2. Create a fresh verified filesystem archive, then run:

   ```bash
   openclaw database migration-capture capabilities --json
   openclaw database migration-capture create --base-archive /private/filesystem.tar.gz --output /private/migration-capsule --json
   openclaw database migration-capture restore /private/migration-capsule --manifest-sha256 <producer-manifest-digest> --target /private/new-staging --json
   ```

3. Use the returned `archiveRoot`/`targetPath` and `exactMigration` receipt to promote
   state and config, then run the ordinary database port.

The output directory must not exist and must be outside the state/config roots. Restore
needs the same logical state/config paths and a new empty target. PostgreSQL sources and
external database/config roots are refused. `verified: true` confirms the artifacts, not
that the base archive is consistent. Keep the capsule private; it includes credentials.

## Backup and restore

### Capture both server data and local state

Run this while the Gateway is up or stopped:

```bash
openclaw backup create --output ~/Backups/openclaw --verify
```

With the Gateway running, each PostgreSQL store is exported from its own consistent
snapshot; stores are not captured at one shared instant. `openclaw backup sqlite` refuses
PostgreSQL anchors. Generic local snapshots and restores of a PostgreSQL source need the
Gateway stopped, and refuse with “stop through the service owner, then rerun.”

- The archive holds local files, config, and each store's anchor with its exported rows. It may contain credentials, so protect it. The DSN is not in the store exports; supply external SecretRef values separately during recovery.
- Neither a server dump alone nor a copied anchor covers the installation. Keep Logbook images, cold transcript blobs, workspaces, and config includes with the backup.
- `--exclude-secrets` applies to both engines in Git exports. See [Git backup redaction](/cli/backup#versioned-git-backups).
- Copy the Knowledge registry, stores, and vaults together while the Gateway is stopped, including stores adopted in place. See [plugin backup resources](/plugins/manifest/surfaces#backupresources-reference).
- Private plugin PostgreSQL stores need their own backup. Keep separately installed plugins installed for port, backup, and restore.
- Existing format-1 SQLite backups remain readable.

### Physical backups and primary replacement

Tools such as pgBackRest or a promoted replica can recover the server. Restore the
matching local anchors, configuration, and files for the same point, with writers
stopped. Keep PostgreSQL's
[recovery capacity settings](https://www.postgresql.org/docs/17/hot-standby.html#HOT-STANDBY-ADMIN),
such as `max_locks_per_transaction`, at or above the primary's values, and verify
promotion before reopening OpenClaw.

### Restore all PostgreSQL stores

```bash
openclaw backup verify <archive>
openclaw backup restore <archive> --target <directory>
```

Restore extracts into a fresh staging directory and imports every captured store into a
fresh namespace. It publishes anchors and config only after all stores pass
verification. Original namespaces stay untouched; keep them until recovery is confirmed.

- Restore uses the archive's own configuration and family selections. Point its connection SecretRef at the recovery server first.
- Older archives without a store inventory recover only the global and agent snapshots. If restore warns about unlisted exports, rerun the backup with this version on the source.
- `openclaw backup sqlite restore` is SQLite-only.
- Git restore supports `--global`, `--agent <id>`, and `--store <id>`, using the identity recorded under `stores/`.

#### Run an isolated restore drill

You can rehearse a restore while the source Gateway runs by giving the CLI its own state
directory.

1. [Provision a staging database and role](#provision-a-database-and-runtime-role). Export
   its DSN as `STAGING_PG_DSN`. If the archived config's environment secret provider has
   an allowlist, it must include that name.
2. Restore a trusted archive outside the source installation's directories:

   ```bash
   archive=/path/to/trusted-backup.tar.gz
   drill_dir="$(mktemp -d)"
   mkdir -m 700 "$drill_dir/cli"

   OPENCLAW_STATE_DIR="$drill_dir/cli" \
     OPENCLAW_CONFIG_PATH="$drill_dir/cli/openclaw.json" \
     openclaw backup restore "$archive" --target "$drill_dir/restored" \
       --postgres-connection-env STAGING_PG_DSN
   ```

3. Inspect the staged files and stores. Keep the restored installation offline: its
   config still points to the archived connection.

### Recover a retained agent store

`agents add`, Gateway `agents.create`, and guided creation refuse an anchor whose
namespace is missing, uninitialized, or belongs to another identity.

1. Check that `database.postgres.connection` resolves to the intended server and
   database.
2. If the namespace was lost, stop the Gateway and embedded writers, restore a matching
   backup, and activate it as a set. Do not pair an old anchor with a restored namespace.

   ```bash
   openclaw backup restore <archive> --target <fresh-recovery-directory>
   ```

   You can also [recover selected stores from Git](#disaster-recovery-from-git).

3. If the history is intentionally gone, keep writers stopped and move the exact anchor
   named in the error, with any `-wal`, `-shm`, or `-journal` sidecars, outside the state
   and agent directories. Then rerun `openclaw agents add`. This discards the old
   identity. Keep the old files until the new agent is verified.

### Disaster recovery from Git

Capture works while the Gateway runs, including scheduled Git backups:

```bash
openclaw backup git init --repository ~/Backups/openclaw-git
openclaw backup git create --repository ~/Backups/openclaw-git --all --exclude-secrets
openclaw backup git log --repository ~/Backups/openclaw-git
```

`--all` covers configured agents, PostgreSQL plugin stores, and retained roots. Record
the commit and keep the repository private. Git backups do not replace file/config
backups. `openclaw backup git verify` checks hashes and anchors without connecting to
PostgreSQL.

To recover:

1. Keep all writers stopped. Provision a compatible server, fresh database, role, and
   extensions.
2. Set the recovery installation's state/config paths, agent directories, and connection
   secret. Preserve the matching `database.engine` and `database.families` selections, and
   use a compatible OpenClaw version and plugins. Recover the non-database files too.
3. Restore each scope from the **same commit** to a new local target:

   ```bash
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --global --target ./recovered/openclaw.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --agent main --target ./recovered/main/openclaw-agent.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --store workboard --target ./recovered/workboard.sqlite
   ```

4. Put the verified anchors at the installation's shared-state, agent, or plugin database
   paths while offline. Restore every required store before starting, and keep the old
   installation until recovery is confirmed.
5. Run `openclaw doctor`, start through the service owner, then check `openclaw health`,
   `openclaw status`, representative sessions, search, and plugins. Review pending
   approvals and channel relinking, because the state is historical.

## Updates and schema migrations

<a id="updates-and-target-compatibility" />

Use `openclaw update`. Updates keep each store's engine and never fall back to SQLite.

- Before changing anything, the updater checks that the target supports your engines, families, and overrides, including retained stores of disabled plugins. If it does not, stay on the current version or reverse-port to SQLite with the current binary. See [update admission](/cli/update#candidate-owned-admission). `openclaw update --dry-run` does not run this check.
- npm, pnpm, and Homebrew bypass it. Reverse-port before downgrading through them.
- Gateway startup applies forward migrations **in place**. `--no-restart` defers them to the next Gateway start.
- Back up before you start a newer Gateway: an ordinary startup migration saves no copy. The startup trial inside `openclaw update` does keep a preimage of each store whose minimum reader version (`min_reader`) rises. Recovery needs the preimage or backup and a compatible binary; reinstalling an older package does not undo the migration. Keep a verified off-server backup as well.
- For offline repair, stop the Gateway and embedded writers, then run the target release's `openclaw doctor --fix`. Doctor backs up state first, and its `.postgres.bak` exports remain for recovery. `openclaw update repair` applies the same migrations.
- Independent writes or uncertain outcomes prevent automatic rollback, and the captures are kept. See [original state captures](/cli/update/repair-and-recovery#original-state-captures).
- Missing migrations, newer schemas, and drift refuse admission. Use a compatible binary or restore a matched backup. Never edit version metadata, lower version markers, or drop namespaces.
- If an older build cannot open a migrated store, use a build compatible with the schema, or restore a pre-migration backup with its matching release. Check which installation the managed service selects.

Release packages declare supported engines in `openclaw.databaseEngines` in
`package.json`, next to `openclaw.updateAdmissionProtocol`. An absent array means
`["sqlite"]`. PostgreSQL targets also declare `openclaw.postgresFamilies`.

Older binaries cannot open a store after these PostgreSQL migrations; they need the
pre-upgrade backup and matching build:

| Schema                                                                       | Change                                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| State 32, agent 34                                                           | Nullability-aware index ordering.                                               |
| State 33, agent 35, Logbook 3                                                | The same for partial indexes that exclude nulls.                                |
| [Agent 36](/reference/database-schemas/agent-schema-history#agent-schema-36) | Three memory keyword path indexes.                                              |

Agent 47 folds letter case before [keyword matching](#search-on-postgresql). Older builds that accept reader version 43 can still open the store; see [agent schema history](/reference/database-schemas/agent-schema-history).

Contributors can read the [ordering migration contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#postgresql-index-ordering-migrations)
and [generated state DDL checks](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#shared-state-postgresql-schema-generation).

After a PostgreSQL major-version upgrade, `REINDEX` the
`idx_memory_index_sources_exact_path`, `idx_memory_index_sources_basename`, and
`idx_memory_index_sources_stem` indexes.

### Server recovery captures

By default, rollback captures are portable: each `.postgres.bak` or `.postgres` directory
holds `anchor.sqlite`, `database.sqlite`, and `manifest.json`, and restores without the
original server.

With `database.postgres.recoveryCaptures: "server"`, rows are copied into a frozen
`restore_<uuid>` schema in the same database, and only `anchor.sqlite` and
`manifest.json` (with `carrier: "postgres-schema"`) are written locally.

- Losing the server loses the capture. For an off-server copy, run `openclaw backup create`.
- Captures use server disk space. A verified update drops its own; rolled-back or refused updates keep theirs.
- To remove a Doctor capture, delete its directory. Doctor drops the schema before that store's next capture.
- Shared `state` update captures and [original state captures](/cli/update/repair-and-recovery#original-state-captures) stay portable.
- Older releases reject the setting. Remove it before downgrading below the release that added it.

### Timeouts and durability

These bounds are fixed:

| Bound                                            | Value                    |
| ------------------------------------------------ | ------------------------ |
| Connection wait                                  | 60 seconds               |
| Runtime `lock_timeout` (session level)           | 60 seconds               |
| Runtime `statement_timeout` (session level)      | 90 seconds               |
| Synchronous bridge deadline, runtime requests    | 120 seconds              |
| Schema admission, migrations and search rebuilds | 1-hour statement timeout |
| Bridge deadline for that maintenance work        | 1 hour plus 30 seconds   |
| Offline port and restore materialization         | 1-hour statement timeout |
| Connection setup and idle validation queries     | 10 seconds               |
| TCP keepalive initial delay                      | 10 seconds               |

They override role, database, and DSN settings. After a timeout, inspect server load,
locks, network, and storage before retrying. Do not delete recovery state.

OpenClaw inherits the server's `synchronous_commit`. The default `on` makes acknowledged
commits durable. For higher throughput you can run
`ALTER ROLE <openclaw_role> SET synchronous_commit = off`; a server or operating-system
crash can then lose recent commits, without corruption. Ports and backups always commit
durably.

## Search on PostgreSQL

| Search mode                                                     | PostgreSQL implementation                                           | Required extensions                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Memory body keywords, transcript text, standing-intent keywords | Full text with literal terms, phrases, and supported prefix queries | `unaccent`                                                                       |
| Memory trigram tokenizer                                        | Literal contains matching with similarity ranking                   | `unaccent`, `pg_trgm`                                                            |
| Memory semantic or hybrid retrieval                             | Binary prefilter followed by exact cosine reranking                 | `unaccent`, `vector` 0.7+; also `pg_trgm` when the trigram tokenizer is selected |

A missing extension refuses the store and reports its name and SQL. Run that SQL in the
selected database and reopen the store. Semantic search without vector support raises
`DATABASE_SEARCH_CAPABILITY_UNAVAILABLE`.

Without pgvector, select keyword-only memory before opening the store (or set the
agent-specific override):

```json5
{
  memory: {
    search: { provider: "none" },
  },
}
```

Memory status then reports `provider: "none"` and `searchMode: "fts-only"`.

Changing a search definition, including its vector dimension, fails with
`SearchExtensionDefinitionChangedError` until its index is rebuilt. For memory, run
`openclaw memory index --force`.

| Behavior or limit              | Detail                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Ranking                        | Expect different ordering from SQLite. Hybrid merging keeps the default weights of 0.7 vector and 0.3 text. |
| Vector search                  | Approximate, with up to 16,000 dimensions. SQLite vector search is exact, so neighbors can differ.          |
| Keyword matching               | Ignores letter case (agent schema 47) and punctuation. Unicode normalization differs from SQLite.           |
| Memory queries                 | At most 4,096 UTF-16 code units, 128 terms, 200 hits, and 700-character snippets.                           |
| Transcript queries             | At most 4,096 UTF-16 code units, 25 hits, and 500-character excerpts.                                       |
| Very large transcript messages | Saved in full, but not found by search when PostgreSQL cannot index them.                                   |
| Transcript recall in memory    | Filters visibility after 200 candidates, as on SQLite.                                                      |
| Standing intents               | At most 256 candidates and three matches within 1,200 characters.                                           |

Upgrading to agent schema 47 scans transcripts and search tables. Allow disk space for
the new columns, indexes, and write-ahead log. Startup waits for the migration, and an
interrupted build retries at the next startup.

Plugin owners can register search definitions with
`admitStoreSearch(connection, definition, { extension: name })` on an admitted worker
connection.

## Monitoring and troubleshooting

With PostgreSQL selected, invalid Gateway configuration exits with status 78
(`EX_CONFIG`) and a Doctor hint. An unreadable config file exits with status 1. For
retired settings such as `agents.defaults.heartbeat`, run `openclaw doctor --fix`.

### Recover missing local client credentials

If `client/credentials.sqlite` is missing but PostgreSQL state survives, restore its
matching backup or run `openclaw doctor --fix`. Doctor asks before creating replacement
identities; `--yes` accepts, and `--non-interactive` alone leaves them unchanged. Clients
on this host must then pair again; remote devices keep their pairing. A mismatched or
corrupt credential store is not overwritten.

### Read the Doctor and status store report

`openclaw doctor` lists every physical store, including retained Matrix roots. Local
journals and credentials are labeled **local by design**.

| Field                              | Meaning                                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `default`, `override`, `effective` | Configured engine.                                                                                                               |
| `observed`                         | Engine found in the file or anchor. On a mismatch, keep the Gateway stopped and port the family, or restore the matching config. |
| `schema`, `expected`, `pending`    | Store version against the installed version. A match does not prove full integrity.                                              |
| `degraded`                         | Keyword-only operation, missing vector support. Install the named extension, grant `USAGE` on its schema, and reopen the store.  |
| Connectivity unreachable           | The anchor is readable but the server is not. Check the service, port, TLS, and `database.postgres.connection`.                  |
| `custody`, `lease`                 | Verified owner, no owner, or unverifiable. Not permission to take over a store.                                                  |
| `backup=unknown`                   | No recorded backup was found; one may exist.                                                                                     |
| `legacy=pending`                   | Run `openclaw doctor --fix` before porting.                                                                                      |

Doctor JSON lists every store in `databaseStores`, and store findings repeat the fields in
`details`. Status JSON has `databaseEngines.stores` and the configured
`families`; `status --all` also shows implicit defaults, and rows with `source=admitted` are not live probes, so some fields can be unknown.

This excerpt shows an unported SQLite state store after PostgreSQL was selected:

```text
state (~/.openclaw/state/openclaw.sqlite); default=postgres, override=inherit, effective=postgres; observed=sqlite (mismatch); schema=26, expected=26, pending=0; connectivity=local
```

Stop the Gateway and run `openclaw database port --family state --to postgres`, or
restore the matching engine configuration.

### Errors

These are exact error strings or stable prefixes:

| Error text                                                                                                                                             | Next step                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `PostgreSQL requires version 16 or newer and UTF8 server/client encoding; upgrade the server or port to a UTF8 database and set client_encoding=UTF8.` | Upgrade PostgreSQL or select a UTF8 database/client connection.                               |
| `PostgreSQL bootstrap cannot use a store-backed SecretRef; use env, file or exec.`                                                                     | Move the connection secret to an external source.                                             |
| `Cannot open PostgreSQL connection:`                                                                                                                   | Check the SecretRef environment, DSN/TLS, network, role, and server availability.             |
| `PostgreSQL search capability unavailable: insufficient CREATE privilege.`                                                                             | Restore creation privileges and store ownership.                                              |
| `DATABASE_SEARCH_CAPABILITY_UNAVAILABLE`                                                                                                               | Run the named extension SQL, or choose keyword-only memory when only vectors are unavailable. |
| `Missing PostgreSQL anchor; restore the matching PostgreSQL schema and anchor.`                                                                        | Restore the complete matched set. Do not create an anchor manually.                           |
| `Invalid PostgreSQL anchor identity. Restore a matching backup.`                                                                                       | Restore the original anchor and server data.                                                  |
| `PostgreSQL database identity mismatch:`                                                                                                               | Restore the matching pair.                                                                    |
| `PostgreSQL schema drift detected.`                                                                                                                    | Use the compatible binary or restore matching data; do not edit metadata.                     |
| `PostgreSQL connection lost; transaction rolled back`                                                                                                  | Restore connectivity and retry.                                                               |
| `PostgreSQL connection lost; outcome unknown`                                                                                                          | Check whether the operation committed before repeating it.                                    |

### Outcome unknown after a connection loss

A lost connection or expired deadline does not prove that the write rolled back.
OpenClaw never replays the operation. After connectivity recovers, check the result in
the feature that made it, and do not blindly repeat anything that could send a message,
charge an account, or have another external effect. If a store remains unavailable,
restart the Gateway through its service owner.

### Slow first search after a bulk import

Port runs `ANALYZE` after copying data and only warns if it fails. If queries stay slow,
have the database operator check autovacuum or run `ANALYZE` on the affected tables.

### Observe database work

The engine publishes Node.js `diagnostics_channel` events on
`openclaw.database.statement`, `openclaw.database.slow_statement`, and
`openclaw.database.request`. Statement events are emitted in the database worker and
request events on the host, so subscribe in each process or worker you want to measure:

```js
import { channel } from "node:diagnostics_channel";

channel("openclaw.database.statement").subscribe((event) => {
  // Count by event.engine, or inspect event.durationMs and event.outcome.
});
```

Both events include `engine` (`"sqlite"` or `"postgres"`), `threadId`, `outcome` (`"ok"`
or `"error"`), and `durationMs`. Statement events also include `sql` with literals
redacted. Neither includes bindings.

A statement at or above 100 ms logs a `slow database statement` warning with `engine`, a
SHA-256 `id`, `operation`, `durationMs`, optional `rows`/`changes`, `outcome`,
`threadId`, and `isMainThread`, without SQL text.

Slow-transaction warnings can name the lock holder (`holderAtWaitStart`,
`holderAtEnqueue`, `pairingLockWait`) with its `operation`, `threadId`, and `heldMs`.
This is the holder seen at entry, not every writer.

## Roll back to SQLite

1. Use the current compatible binary, keep the PostgreSQL secret available, and stop all
   writers.
2. If you enabled [installation ownership](#gateway-ownership-in-postgresql), set
   `database.postgres.ownership` to `state-directory` or remove it. If an earlier port was
   interrupted, [roll it back](#recover-an-interrupted-port) before editing the config.
3. Run a **new reverse port**. For a mixed installation, add `--family <family>` and port
   one family at a time.

   ```bash
   openclaw database port --to sqlite --dry-run
   openclaw database port --to sqlite
   ```

4. Start the Gateway and verify Doctor, health, and the affected features.

Do not restore an old SQLite capture instead; that loses later writes. PostgreSQL
namespaces are kept. Reverse-port before downgrading to a build without PostgreSQL
support.

## Qualification scope

Run labels, versions, and measurements are in the
[PostgreSQL qualification evidence](https://github.com/openclaw/openclaw/blob/main/contributing/gateway/postgresql-qualification.md).

### Server-major qualification

Linux CI runs PostgreSQL 17 daily and 16, 18, and 19 weekly. Full conformance also passed
on macOS arm64 with Homebrew 16, 17, and 18. PostgreSQL 16 on Homebrew required building
pgvector with that major's `pg_config`. A full conformance run needed
`max_locks_per_transaction=512`; production sizing depends on concurrent store use.

### Native Windows qualification

Windows Server 2022 with Node 24.22.1, PostgreSQL 17.11 (EDB installer), and pgvector
0.8.7 is qualified over loopback TLS `verify-full`. This covers onboarding, Doctor,
turns, memory search, backup restore, non-ASCII paths, and the Scheduled Task service.
Uninstall keeps PostgreSQL data, anchors, and the SecretRef.

Limits:

- **Managed package update with PostgreSQL state is not qualified.** Manual replacement can follow the [recovery procedure](/cli/update/repair-and-recovery).
- Database port, including dry-run, resume, and rollback, is refused. Start with fresh PostgreSQL state on Windows, or run the port on Linux/macOS.

### App and node qualification

Only the Gateway host needs the PostgreSQL connection secret. Pair Android, iPhone, and
iPad with a setup code from [`openclaw qr`](/cli/qr), and connect a Mac through
[remote control](/platforms/mac/remote).

Verified flows: node and browser pairing, node commands, reconnect after a Gateway
restart, `device.info`, approvals, the macOS app's **On this Mac** and **On another
computer** modes, and the signed macOS app update from 2026.11.13 to 2026.12.1. If an app
update shows **Gateway update needs help**, see
[manual recovery](/platforms/mac/bundled-gateway#manual-recovery).

### Published-stable upgrade qualification

| From                                                            | Path                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [2026.11.5](https://www.npmjs.com/package/openclaw/v/2026.11.5) | Ships PostgreSQL support for shared state and agent stores. Linux CI covers the upgrade on PostgreSQL 17.                                                                                                                                    |
| 2026.11.1                                                       | Supports PostgreSQL for Workboard only, but its port writes `database.engine: "postgres"`. Current versions read that as `database.engine: "sqlite"` with `database.families.workboard.engine: "postgres"` and log a warning; no data moves. |
| [2026.10.5](https://www.npmjs.com/package/openclaw/v/2026.10.5) | No PostgreSQL support. Update the SQLite installation first, then run `openclaw database port --to postgres`.                                                                                                                                |

### Performance

PostgreSQL turns run more statements and round trips than SQLite. There is no latency
guarantee; measure network latency, concurrency, and server load for your deployment.

See [Database schemas](/reference/database-schemas) for store contracts, and
[Configuration reference](/gateway/configuration-reference) for other Gateway settings.
