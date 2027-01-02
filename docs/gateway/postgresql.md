---
summary: "Choose SQLite or PostgreSQL storage, then set up, migrate, back up, update and recover a PostgreSQL-backed Gateway"
read_when:
  - Choosing between SQLite and PostgreSQL for a Gateway
  - Setting up PostgreSQL for an OpenClaw Gateway
  - Migrating an existing installation between SQLite and PostgreSQL
  - Planning PostgreSQL backups, updates, or disaster recovery
  - Observing database statements or worker requests
title: "PostgreSQL operator guide"
doc-schema-version: 1
---

<a id="postgresql-operator-guide" />

OpenClaw uses **SQLite by default**, and most installations should keep it. PostgreSQL 16–19 is a **supported alternative** for five store families: shared state, agent databases, Workboard, Logbook and Team Reports. Some families can use PostgreSQL while others stay on SQLite.

## When to use PostgreSQL

Choose PostgreSQL when you want Gateway data on a separately managed database server, and can run its access control, availability and backups. It does not add failover, replication or several active Gateways.

## Support matrix

| Area                                                              | Status                 | Notes                                                                                 |
| ----------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------- |
| Families `state`, `agent`, `workboard`, `logbook`, `team-reports` | Supported              | Matrix account data follows `state`. Logbook frames stay local.                       |
| CLI, setup, Doctor, Gateway                                       | Supported              | `onboard --reset` refuses PostgreSQL.                                                 |
| Moving data in both directions, backup, restore                   | Supported              | Memory indexes are rebuilt.                                                           |
| Updates                                                           | Qualification pending  | Back up first. See [updates](#updates-and-schema-migrations).                         |
| Mixed engines                                                     | Supported              | One PostgreSQL connection for all families.                                           |
| Independent Gateways on one server                                | Supported              | Use one database for each.                                                            |
| Several active Gateways on one store                              | Not supported          |                                                                                       |
| Memory and transcript search                                      | Supported              | Needs the `unaccent`, `pg_trgm` and `vector` extensions. Ranking differs from SQLite. |
| Plugins that use SDK stores                                       | Supported              | Private plugin databases and LanceDB keep their own storage.                          |
| PostgreSQL 16–19, UTF8                                            | Supported              | Newer majors are experimental.                                                        |
| Gateway on Linux (including WSL2) and macOS                       | Supported              |                                                                                       |
| Gateway on native Windows                                         | Supported, with limits | See [Windows](#native-windows-qualification).                                         |
| Control UI and apps                                               | Supported              | They connect to the Gateway, not to PostgreSQL.                                       |

### What stays local

Keep the local state and agent directories. Each PostgreSQL store has a small SQLite **anchor** at its usual database path. The anchor and its PostgreSQL data belong together: back them up and restore them together.

<Warning>
Never delete an anchor to change engines. If an agent's namespace is lost, follow
[retained-store recovery](#recover-a-retained-agent-store).
</Warning>

These also stay local:

- Recovery and update journals, and `<state-root>/control/services.sqlite`
- Client credentials in `client/credentials.sqlite`
- Device caches and files, including `logbook/frames` and archived transcripts
- The `memory-lancedb` plugin's store
- [Knowledge](/plugins/knowledge#where-knowledge-keeps-data) data under `knowledge/`

Incognito sessions stay in memory. When shared state uses PostgreSQL and the server is unreachable, commands that need approval are refused.

### Connection budget

For one Gateway with up to 13 agents, allow at least 40 connections for the runtime role and `max_connections` of at least 100. For several Gateways, add up their budgets. Check `pg_stat_activity` during startup and busy periods.

## Configure the engine

| Key                                          | Type                                    | Default             | Meaning                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database.engine`                            | `"sqlite"` \| `"postgres"`              | `"sqlite"`          | Default engine. Changing it does not move data.                                                                                                                  |
| `database.families.<id>.engine`              | `"sqlite"` \| `"postgres"`              | Inherit             | Override for `state`, `agent`, `workboard`, `logbook` or `team-reports`. See [mixed engines](#mixed-engines).                                                    |
| `database.postgres.connection`               | DSN string or env/file/exec SecretRef   | None                | Required when any family uses PostgreSQL.                                                                                                                        |
| `database.postgres.schemaPrefix`             | string                                  | `"openclaw"`        | Prefix for new schemas: 1–27 lowercase letters, digits or underscores, starting with a letter or underscore, but not `pg` or `pg_`. Existing stores keep theirs. |
| `database.postgres.recoveryCaptures`         | `"portable"` \| `"server"`              | `"portable"`        | Where [rollback copies](#server-recovery-captures) are kept.                                                                                                     |
| `database.postgres.recoveryCaptureRetention` | `{ maxEntries?, maxAgeDays? }`          | Keep all            | Per-store [Doctor retention](#doctor-capture-retention).                                                                                                         |
| `database.postgres.ownership`                | `"state-directory"` \| `"installation"` | `"state-directory"` | See [Gateway ownership](#gateway-ownership-in-postgresql).                                                                                                       |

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

`OPENCLAW_DATABASE_DSN` is only the name of the secret in this example.

Restart the Gateway after you change any of these, or the variable that holds the connection.

OpenClaw never falls back to SQLite when PostgreSQL fails. If a store already has data in the other engine, it refuses to open. [Move the data](#migrate-an-existing-installation) instead of changing the setting.

## Requirements

### Provision a database and runtime role

Use **PostgreSQL 16–19** with UTF8 and one database per Gateway. As an administrator, create the role and database, then set the role's password:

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

If `vector` is older, upgrade the server's pgvector package and run `ALTER EXTENSION vector UPDATE`.

- OpenClaw never installs extensions. On Amazon RDS, Google Cloud SQL, Neon and Supabase, check that they are available.
- Keep the `CREATE` grant after setup. Updates need it.
- The runtime role must own its schemas and tables. Keep that ownership when you restore or change roles.
- If your administrator removed PostgreSQL's default public privileges, grant the role access to the extension functions and types.

### Connection poolers

Connect directly, or use a pooler in **session mode**. Transaction mode is **not supported**. This includes PgBouncer with `pool_mode=transaction` and Supavisor transaction mode. Size the pooler for the [connection budget](#connection-budget); with too few connections, queries time out or the Gateway does not start.

- **Neon:** use the direct endpoint, not `-pooler`.
- **RDS Proxy:** not tested. Expect it to hold one backend per connection.
- **Supabase:** choose the direct or the **session** connection from the [Connect panel](https://supabase.com/docs/guides/database/connecting-to-postgres).

### Supply the connection securely

Keep the DSN in a secret manager and reference it with an env, file or exec [SecretRef](/gateway/secrets/secretref-contract). Do not put it in `openclaw.json`, shell history or logs. A store-backed SecretRef does not work, because it is in the database you want to open.

- The Gateway hides an env secret from agent commands and sandboxes, unless you set it there yourself.
- CLI commands that read stored data need the same secret, such as `doctor`, `onboard`, `agents add`, `models list` and `config set`.
- While the Gateway is stopped, `config set`, `config patch` and `config unset` can repair settings under `database` without a connection.

Put TLS options in the DSN. For example (the password is a placeholder):

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@db.example.com:5432/openclaw?sslmode=verify-full&sslrootcert=/etc/openclaw/postgres-ca.pem
```

Use `sslmode=verify-full`. Omit `sslrootcert` when the host already trusts the CA. `sslcert` and `sslkey` supply client certificates. URL-encode special characters. Use `sslmode=disable` only for a local connection.

**Unix socket.** When PostgreSQL runs on the Gateway host, it can listen only on a socket (`listen_addresses = ''`):

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@localhost/openclaw?host=/path/to/socket-dir&sslmode=disable
```

Sockets do not support TLS. Without `sslmode=disable` you can get "The server does not support SSL connections".

Set `unix_socket_permissions = 0700` when both run as the same account. Otherwise use a shared group with `unix_socket_group` and `0770`. Authenticate with a `local ... scram-sha-256` line in `pg_hba.conf`.

**DSN from a private file:**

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

For a private CA, use an absolute `sslrootcert` path and install the certificate on every host that runs the Gateway or its maintenance commands. The server certificate must include the DSN hostname. To require encryption, set `ssl = on` and use a `pg_hba.conf` rule like this, with no matching `host` rule:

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

The executable must meet the [exec provider trust rules](/gateway/secrets/secretref-contract#exec-provider).

## Set up a fresh installation

1. Create the database, role, extensions and connection secret.
2. Add the PostgreSQL config before the first start, then run the normal [setup](/start/getting-started). If SQLite stores already exist, [migrate](#migrate-an-existing-installation) instead.
3. Start the Gateway. Each store is created when it is first used.
4. Check it:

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

Set `database.families` to give a family a different engine. For a new installation, this keeps everything but shared state on SQLite:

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

To move a family that already has data, leave the engine setting as it is and run a port for that family. It updates the setting for you:

```bash
openclaw database port --family workboard --to postgres --dry-run
openclaw database port --family workboard --to postgres
openclaw database port --family agent --to postgres
openclaw database port --family workboard --to sqlite
```

With mixed engines, `--family` is required.

## Run independent Gateways on one server

Give each installation its own state directory and run exactly one Gateway on it. Never share a state directory or copy its anchors between Gateways.

- **Recommended: one database per Gateway,** each with its own role, secret and extensions.
- <a id="one-database-with-separate-namespaces" />**One database with separate namespaces.** Give each installation a distinct `database.postgres.schemaPrefix`, such as `installation_a` and `installation_b`, and install the extensions once. A prefix is not an access boundary: use separate roles and schema grants when you need one. Changing the prefix does not move an existing anchor.

### Gateway ownership in PostgreSQL

By default, a lock file stops a second Gateway on the same host only. When every family uses PostgreSQL, the server can stop a second one on any host:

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

This needs `database.engine: "postgres"` with no family on `sqlite`. A second Gateway or maintenance command is refused, and the error names the process and host that hold the store.

If the Gateway loses this ownership, it closes. Check the connection, then restart it. Keep the server's `tcp_keepalives_*` and `tcp_user_timeout` above 20 seconds.

## Migrate an existing installation

<a id="port-existing-stores" />

### Prepare and port to PostgreSQL

1. While the installation still uses SQLite, run `openclaw doctor --fix`.
2. Set up PostgreSQL and add `database.postgres.connection`. Do not change `database.engine`. Keep plugins such as Team Reports installed.
3. Stop the Gateway and anything else that writes to its data.
4. Check, then move the data:

   ```bash
   openclaw database port --to postgres --dry-run
   openclaw database port --to postgres
   ```

5. Check `openclaw memory status`. If an index is missing, run `openclaw memory index --agent <id>` while the Gateway is stopped.
6. Start the Gateway and run `openclaw doctor`, `openclaw status` and `openclaw health`.

If your cache directory is on a network drive, set `XDG_CACHE_HOME` to a local directory first.

The port moves all stores and then changes your config. It keeps a copy of the originals under `<stateDir>/recovery/database-port/<operation-id>/`. Keep that directory until you are sure everything works. Old PostgreSQL schemas are not deleted.

If a port is refused, follow the repair in the message. Common causes are a running writer, pending `doctor --fix` migrations, missing `--family` with mixed engines, and NUL characters in stored text. Never edit store metadata or delete an anchor to get past a refusal.

<a id="understand-refusals" />

### Recover an interrupted port

After an incomplete port, the Gateway does not start and names a manifest. Keep it stopped and choose one:

```bash
openclaw database port --resume <stateDir>/recovery/database-port/manifest.json
openclaw database port --rollback <stateDir>/recovery/database-port/manifest.json
```

Resume finishes the move. Rollback restores the original stores and config. After a completed port, do not use rollback; [move the data back](#roll-back-to-sqlite) instead.

### Move an exact stopped source between disposable hosts

An ordinary backup leaves out pending deliveries and recovery state. To move a SQLite installation from a host that you will retire, make an exact capture:

1. Stop the Gateway and every other writer, and keep them stopped.
2. Create a fresh filesystem archive, then run:

   ```bash
   openclaw database migration-capture capabilities --json
   openclaw database migration-capture create --base-archive /private/filesystem.tar.gz --output /private/migration-capsule --json
   openclaw database migration-capture restore /private/migration-capsule --manifest-sha256 <producer-manifest-digest> --target /private/new-staging --json
   ```

3. Use the returned `archiveRoot`, `targetPath` and `exactMigration` to put state and config in place, then run the database port.

Both output directories must be new and outside the state and config directories. The new host must use the same state and config paths. The capture contains credentials, so keep it private.

## Backup and restore

### Capture both server data and local state

Online or offline:

```bash
openclaw backup create --output ~/Backups/openclaw --verify
```

Protect this archive of files, config, anchors, rows and possible credentials.

- Server dumps, anchors or `openclaw backup sqlite` alone cannot restore PostgreSQL stores.
- Save connection secrets separately. Store exports omit them.
- Back up private plugin databases separately, including [Knowledge](/plugins/manifest/surfaces#backupresources-reference) with the Gateway stopped. Reinstall matching plugins before restoring.

### Physical backups and primary replacement

You can recover the server with tools such as pgBackRest or a promoted replica. Stop OpenClaw, then restore the anchors, config and files from the same point in time. Keep `max_locks_per_transaction` and [similar settings](https://www.postgresql.org/docs/17/hot-standby.html#HOT-STANDBY-ADMIN) at or above the old server's values.

### Restore all PostgreSQL stores

```bash
openclaw backup verify <archive>
openclaw backup restore <archive> --target <directory>
```

Point the archived config’s connection secret at the recovery server or pass `--postgres-connection-env <NAME>`. Keep originals untouched until you verify the new directory and schemas.

#### Run an isolated restore drill

The Gateway can keep running.

1. [Provision staging](#provision-a-database-and-runtime-role). Export its DSN as `STAGING_PG_DSN`, allowed by the archived config’s secret policy.
2. Restore a trusted archive outside the installation:

   ```bash
   archive=/path/to/trusted-backup.tar.gz
   drill_dir="$(mktemp -d)"
   mkdir -m 700 "$drill_dir/cli"

   OPENCLAW_STATE_DIR="$drill_dir/cli" \
     OPENCLAW_CONFIG_PATH="$drill_dir/cli/openclaw.json" \
     openclaw backup restore "$archive" --target "$drill_dir/restored" \
       --postgres-connection-env STAGING_PG_DSN
   ```

3. Inspect without starting: the config still targets production.

### Recover a retained agent store

Creating an agent is refused when its anchor exists but its PostgreSQL data is missing or belongs to another store.

1. Check that `database.postgres.connection` points at the right server and database.
2. If the data was lost, stop the Gateway and all writers, restore a matching backup, and put the whole restored set in place:

   ```bash
   openclaw backup restore <archive> --target <fresh-recovery-directory>
   ```

   You can also [recover single stores from Git](#disaster-recovery-from-git).

3. If you do not need the history, keep the writers stopped. Move the anchor named in the error, with any `-wal`, `-shm` or `-journal` files, out of the state and agent directories. Then run `openclaw agents add` again. Keep the old files until the new agent works.

### Disaster recovery from Git

```bash
openclaw backup git init --repository ~/Backups/openclaw-git
openclaw backup git create --repository ~/Backups/openclaw-git --all --exclude-secrets
openclaw backup git log --repository ~/Backups/openclaw-git
```

Git backups work while the Gateway runs. They do not include config and other files, so keep a normal backup too. Keep the repository private. `openclaw backup git verify` checks a backup without a database connection.

To recover:

1. Stop all writers. Set up a server, database, role and extensions.
2. Restore the config and files, set the connection secret, and keep the same `database.engine` and `database.families`. Use a compatible OpenClaw version and the same plugins.
3. Restore each store from the **same commit** to a new path:

   ```bash
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --global --target ./recovered/openclaw.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --agent main --target ./recovered/main/openclaw-agent.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --store workboard --target ./recovered/workboard.sqlite
   ```

4. While offline, move the restored anchors to the installation's database paths. Restore every store before you start.
5. Run `openclaw doctor`, start the Gateway, and check sessions, search and plugins. Review old pending approvals. Channels may need to be linked again.

## Updates and schema migrations

<a id="updates-and-target-compatibility" />

1. Back up off-server before migrating.
2. `openclaw update` checks engine compatibility; `--dry-run`, npm, pnpm and Homebrew don’t. If incompatible, keep your version or [switch to SQLite](#roll-back-to-sqlite). Switch before package-manager downgrades.
3. Restart migrates in place (manually with `--no-restart`). Budget time and disk for indexing.

- Offline, stop the Gateway. The new `openclaw doctor --fix` saves a `.postgres.bak` before migrating. `openclaw update repair` applies identical migrations.
- To undo migrations, restore a matching backup and version. Missing migrations, newer schemas or drift require compatible software or restoration. Never edit versions or delete schemas.

Admission reads the anchored server store without migrating it. Unsupported
schemas and mismatched anchor identities refuse the update. Startup migrates the
configured namespaces **in place**, under exclusive writer ownership, without
running Doctor on a private tree or swapping replacement live stores.

For floor-raising migrations, all-PostgreSQL installations can prepare recovery
images while the Gateway serves. After shutdown, startup verifies each image and
source generation under ownership. Unchanged images are reused; changed, missing
or unverifiable images are recaptured before migration. Both updater and target
must support this handoff. Older updaters and mixed-store installations retain
startup capture. No new setting is required.

Compatible migrations need no image. The restore-manifest format is unchanged.
This protection is not a trial namespace, anchor-only rollback, or an off-server
backup. Migration waits for a verified image; failed recapture prevents it.
Uncertain cleanup retains artifacts rather than discarding recovery evidence.

For failed updates, see [Repair and recovery](/cli/update/repair-and-recovery).

Keep manifests and images together: rollback requires a preimage and a compatible
binary. Installing an older package cannot undo an in-place migration.
`--no-restart` defers migrations and capture-freshness checks until the next
Gateway start.

**Upgrade from an older version:**

| From               | What to do                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 2026.11.5 or newer | Update normally.                                                                                                       |
| 2026.11.1          | Update normally. Only Workboard uses PostgreSQL there. Its old setting still works, with a warning, and no data moves. |
| 2026.10.5 or older | Update the SQLite installation first, then [move the data](#migrate-an-existing-installation).                         |

After a PostgreSQL major-version upgrade, run `REINDEX` on the `idx_memory_index_sources_exact_path`, `idx_memory_index_sources_basename` and `idx_memory_index_sources_stem` indexes.

### Server recovery captures

Restarts don’t clone unchanged stores. If the minimum reader version rises, the Gateway copies affected stores into same-server `restore_<uuid>` schemas for rollback, even with `database.postgres.recoveryCaptures: "portable"`. Budget disk and WAL for rows and indexes. Temporary `openclaw_check_<uuid>` and `port_verify_<uuid>` schemas check definitions without copying rows.

Doctor and pre-migration update snapshots default to local exports. `recoveryCaptures: "server"` keeps them in PostgreSQL except shared-state update snapshots. Successful updates retire their snapshots. Keep a separate [backup](#capture-both-server-data-and-local-state). Remove unsupported settings before downgrading.

#### Doctor capture retention

Set `recoveryCaptureRetention.maxEntries` (minimum 2), `maxAgeDays` or both. Each store’s first verified and latest copies per run count but survive both limits. Doctor warns and skips unverifiable copies. Ownership or anchor changes stop cleanup.

Retirement requires `track_counts=on`; reclaiming orphans doesn’t. Automatic limits require standalone Doctor, server captures, two connections and directory sync. Single-connection lock waits: one second.

Startup, update and legacy copies don’t count. [Review legacy copies](/cli/backup#review-historical-postgresql-copies) with `openclaw backup cleanup-postgres --dry-run`. Match `openclawCapture.captureId` in `\dn+ restore_*` to `*.pre-startup-migration-<captureId>.postgres.bak`. Stop writers before deleting directories. Doctor can reclaim orphans on the next capture. Never drop by prefix: restored stores can be live.

**Before downgrading**, stop writers. Older Doctors can delete recoverable schemas after interrupted retirement.

1. Check beside each anchor for `*.postgres.bak.retiring-<schema>` and in `\dn+ restore_*` for `"retiring":true`.
2. **Keep:** Remove `recoveryCaptureRetention`. Only with intact `manifest.json` and `anchor.sqlite` and an unflagged matching schema, strip `.retiring-<schema>` without overwriting. Otherwise seek recovery help before retrying.
3. **Delete:** Keep server captures enabled. Resolve `PostgreSQL recovery cleanup pending` warnings. Run the current `openclaw doctor --fix` even without migrations.
4. After a local commit, retries may omit `Removed pre-migration PostgreSQL backup`. Once replication recovers, verify the staged directory is gone and `\dn+ <schema>` on the primary finds no match.
5. **Recheck both. Never downgrade while either remains.**

### Timeouts and durability

Fixed limits override role, database and DSN settings:

| Limit                                                                   | Value      |
| ----------------------------------------------------------------------- | ---------- |
| Connection wait                                                         | 60 seconds |
| `lock_timeout`                                                          | 60 seconds |
| `statement_timeout`                                                     | 90 seconds |
| `statement_timeout` for migrations, search rebuilds, ports and restores | 1 hour     |
| Supported `tcp_keepalives_idle`/`_interval`/`_count`                    | 60s/30s/4  |
| Extra wait for a statement still running                                | 5 minutes  |

After timeouts, check load, locks, network and storage.

Manual cleanup respects `synchronous_commit`. Automatic retirement preserves `remote_apply`, otherwise uses `on`. If confirmation stalls, restore replication and rerun `openclaw doctor --fix`. Using `off` risks losing recent writes.

## Search on PostgreSQL

| Search                                         | Required extensions               |
| ---------------------------------------------- | --------------------------------- |
| Memory keywords, transcripts, standing intents | `unaccent`                        |
| Memory with the trigram tokenizer              | `unaccent`, `pg_trgm`             |
| Semantic or hybrid memory search               | `unaccent`, `vector` 0.7 or newer |

If an extension is missing, the store does not open and the error shows the SQL to run. Without pgvector, use keyword-only memory:

```json5
{
  memory: {
    search: { provider: "none" },
  },
}
```

Memory status then reports `provider: "none"` and `searchMode: "fts-only"`.

`SearchExtensionDefinitionChangedError` means the index no longer matches your settings, for example after a new embedding size. Run `openclaw memory index --force`.

Differences and limits:

- Results can be in a different order than on SQLite. Vector search is approximate, with up to 16,000 dimensions.
- Memory queries accept 4,096 characters and 128 terms, and return at most 200 hits.
- Transcript queries accept 4,096 characters and return at most 25 hits. A very large message may not be found.
- Standing intents match at most three per message.

## Monitoring and troubleshooting

With PostgreSQL selected, an invalid Gateway config exits with status 78 and a Doctor hint. An unreadable config file exits with status 1.

### Recover missing local client credentials

If `client/credentials.sqlite` is missing, restore its backup or run `openclaw doctor --fix`. Doctor asks before it creates new credentials; `--yes` accepts, and `--non-interactive` alone changes nothing. Clients on this host must then pair again. Remote devices keep their pairing.

### Read the Doctor and status store report

`openclaw doctor` and `openclaw status --all` list every store:

| Field                              | Meaning                                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `default`, `override`, `effective` | Engine in your config.                                                                                     |
| `observed`                         | Engine found on disk. On a mismatch, stop the Gateway and port the family, or restore the matching config. |
| `schema`, `expected`, `pending`    | Store version against the installed version.                                                               |
| `degraded`                         | Keyword search only. Install the named extension and grant `USAGE` on its schema.                          |
| `connectivity` unreachable         | Check the server, port, TLS and `database.postgres.connection`.                                            |
| `custody`, `lease`                 | Which process owns the store.                                                                              |
| `backup=unknown`                   | No backup was recorded. One may exist.                                                                     |
| `legacy=pending`                   | Run `openclaw doctor --fix` before porting.                                                                |

With `--json`, Doctor lists stores in `databaseStores` and status in `databaseEngines.stores`.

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

The write may or may not have been saved, and OpenClaw does not repeat it. Check the result before retrying; repeating it blindly can send a message or make a charge twice. If a store stays unavailable, restart the Gateway.

### Slow queries

After a bulk import, run `ANALYZE` on the affected tables or check autovacuum. A statement that takes 100 ms or more logs a `slow database statement` warning without its SQL.

PostgreSQL needs more round trips than SQLite, so keep the server close to the Gateway.

### Observe database work

In `pg_stat_database`, successful OpenClaw runtime snapshots count toward `xact_commit`. Failed reads, isolated plugin callbacks, standalone reader statements and offline port snapshots still count toward `xact_rollback`.

Subscribe to `openclaw.database.statement`, `openclaw.database.slow_statement` and `openclaw.database.request` in each Node.js process or worker you measure.

```js
import { channel } from "node:diagnostics_channel";

channel("openclaw.database.statement").subscribe((event) => {
  // Count by event.engine, or inspect event.durationMs and event.outcome.
});
```

Events report `engine`, `threadId`, `outcome` (`"ok"` or `"error"`) and `durationMs`. Statements add `sql` without values.

In `pg_stat_activity` and logs with `%a`, store sessions use `<schemaPrefix>:<family>:<pid>`, for example `openclaw:state:1` or `installation_a:agent:1`. Older ported stores can show `openclaw:other:1`. Inherited and pooler-assigned names are preserved.

Override the prefix with a short, non-secret ASCII DSN label. For `application_name=west`, expect `west:state:1`. Monitor with `application_name LIKE 'west:%'` instead of `application_name = 'west'`. Only the label shrinks to fit 63 bytes.

## Roll back to SQLite

1. Keep the current version and the PostgreSQL secret, and stop all writers.
2. If you set [installation ownership](#gateway-ownership-in-postgresql), change `database.postgres.ownership` to `state-directory`. If an earlier port was interrupted, [roll it back](#recover-an-interrupted-port) first.
3. Move the data. With mixed engines, add `--family <family>` and move one at a time.

   ```bash
   openclaw database port --to sqlite --dry-run
   openclaw database port --to sqlite
   ```

4. Start the Gateway and check Doctor, health and the features you use.

Do not restore an old SQLite copy instead. That loses everything written since.

<a id="native-windows-qualification" />
<a id="qualification-scope" />

## Native Windows limits

- You cannot move data between engines on Windows. Start with a new PostgreSQL installation, or run the port on Linux or macOS.
- `openclaw update` is not tested with PostgreSQL. See [Repair and recovery](/cli/update/repair-and-recovery) for manual replacement.
- Uninstall keeps PostgreSQL data, anchors and the connection secret.

For tested versions, see the [PostgreSQL qualification evidence](https://github.com/openclaw/openclaw/blob/main/contributing/gateway/postgresql-qualification.md).

## Related

- [Database schemas](/reference/database-schemas)
- [Backups](/install/backups)
- [Backup CLI](/cli/backup)
- [Secrets](/gateway/secrets)
- [Configuration reference](/gateway/configuration-reference)
