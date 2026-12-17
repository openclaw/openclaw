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
SQLite, so ordinary updates need no configuration or data migration.

PostgreSQL is a **supported alternative** for five configurable store families on
qualified PostgreSQL 16–19 runtimes: shared state, agent databases, Workboard,
Logbook, and Team Reports. One Gateway can keep some families in PostgreSQL while
others stay on SQLite. Selecting PostgreSQL does not move every local file into
the server. Review the [support matrix](#support-matrix) before deployment.

Use this guide to choose an engine, provision PostgreSQL for one Gateway, move
existing data, and operate the resulting installation.

## Support matrix

Supported means the named flow has PostgreSQL conformance or live acceptance
proof. It does not promise identical search ranking or latency across engines.
Full conformance covers PostgreSQL 16–19 with UTF8 and the search extensions
below. See [qualification scope](#qualification-scope) for the tested versions
and limits.

| Family or surface                                 | Status                                  | Scope or remaining proof                                                                                                                                                                                           |
| ------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state`, including Matrix account/token roots     | Supported                               | Runtime, bidirectional port, matched backup/restore and schema migrations.                                                                                                                                         |
| `agent`                                           | Supported                               | Runtime, transcripts, memory/search, bidirectional port and matched backup/restore.                                                                                                                                |
| `workboard`                                       | Supported                               | Runtime, bidirectional port and matched backup/restore.                                                                                                                                                            |
| `logbook`                                         | Supported                               | Runtime, bidirectional port and matched backup/restore; frame files stay local.                                                                                                                                    |
| `team-reports`                                    | Supported                               | Runtime, bidirectional port and matched backup/restore; collection scratch stays session-local.                                                                                                                    |
| CLI and interactive setup/onboard                 | Supported                               | Includes one-shot commands and Doctor; PostgreSQL `onboard --reset` deliberately refuses.                                                                                                                          |
| Gateway turns and CLI parity                      | Supported                               | Real agent turns, tools, compaction, restart, child sessions and plugin operations.                                                                                                                                |
| Doctor                                            | Supported                               | Per-store configured/observed engines, schema, extensions, reachability and custody; unknown evidence stays unknown.                                                                                               |
| Update admission, forward migrations and recovery | In-place qualification pending          | Gateway startup migrates in place through existing store owners. Only migrations that raise the derived minimum reader version require a preimage.                                                                 |
| Published stable 2026.10.5 → current upgrade      | Supported, qualified scope              | Published 2026.10.5 SQLite → current → PG17 port, foreground Gateway and matched-backup rollback verified. See [upgrade qualification](#published-stable-upgrade-qualification).                                   |
| Published stable 2026.11.5 PostgreSQL upgrade     | Linux CI coverage                       | Linux CI upgrades both PostgreSQL 17 stores, then checks that the candidate foreground Gateway can read the original session and transcript. See [upgrade qualification](#published-stable-upgrade-qualification). |
| Port, backup, restore and disaster recovery       | Supported                               | All five families, retained roots and mixed engines; memory indexes require the documented rebuild step. No cluster/PITR orchestration.                                                                            |
| Mixed engines                                     | Supported                               | All four state/agent pairs and independently selected plugin families; one shared PostgreSQL connection configuration.                                                                                             |
| Independent Gateways on one server                | Supported                               | Separate databases recommended; distinct namespaces in one database also tested. One live Gateway per store.                                                                                                       |
| Multiple active Gateways sharing a store          | Not supported                           | No shared-store failover or active-active ownership protocol. Use independent stores.                                                                                                                              |
| Memory/search and standing intents                | Supported                               | Real indexing, rebuild, filtering, bounds, forget/reset and missing-extension refusal; ranking is engine-local.                                                                                                    |
| Plugins using SDK stores                          | Supported                               | SDK shared-state stores and registered family owners; arbitrary private plugin databases and LanceDB are outside this selection.                                                                                   |
| Warm-path performance                             | Supported, measured                     | No equal-latency guarantee. Measure network latency, concurrency and server load for your deployment.                                                                                                              |
| PostgreSQL 16–19, UTF8                            | Supported                               | Local Homebrew 16.15/18.6, Linux 19.0 full-suite qualification and PG17 CI/live proof; [scope](#server-major-qualification).                                                                                       |
| Other admitted PostgreSQL majors                  | Experimental                            | The admission floor is 16. Majors outside 16–19 need their own full conformance run.                                                                                                                               |
| DSN with env/file SecretRef                       | Supported                               | Host resolution, missing-secret refusal and CLI/Gateway use.                                                                                                                                                       |
| Exec SecretRef                                    | Supported                               | CLI/Gateway host resolution, worker propagation, restart, and failed/empty provider refusal; [setup](#tls-and-exec-connection-qualification).                                                                      |
| TLS DSN                                           | Supported                               | `verify-full` with an absolute `sslrootcert` path; certificate/hostname verification and invalid-certificate/plaintext refusal; [setup](#tls-and-exec-connection-qualification).                                   |
| `unaccent`, `pg_trgm`, `vector`                   | Supported requirements                  | Positive and missing-extension cases tested; administrators install extensions.                                                                                                                                    |
| Headless Linux, including Linux under WSL2        | Supported                               | Linux PostgreSQL conformance and CLI/Gateway paths.                                                                                                                                                                |
| Headless macOS CLI                                | Supported                               | Real PostgreSQL CLI, interactive setup and Gateway runs.                                                                                                                                                           |
| Headless macOS node host                          | Supported, qualified scope              | Pairing, command invocation and reconnect after a Gateway restart. See [app and node qualification](#app-and-node-qualification).                                                                                  |
| Control UI Devices page                           | Supported, qualified scope              | Browser pairing and listing a paired node. See [app and node qualification](#app-and-node-qualification).                                                                                                          |
| Android, iPhone and iPad apps                     | Supported for the verified client flows | Setup-code pairing, reconnect, `device.info` and approvals on an Android emulator and iPhone and iPad simulators. See [app and node qualification](#app-and-node-qualification).                                   |
| macOS app as a remote client                      | Supported for the verified client flows | Direct connection, native chat, node commands and reconnect after app relaunch. See [app and node qualification](#app-and-node-qualification).                                                                     |
| Native Windows + PostgreSQL                       | Supported                               | Native Windows client and PG17 server, including fresh backup restore; [qualification and limits](#native-windows-qualification).                                                                                  |
| Native Windows managed service                    | Supported                               | Install, readiness, turns, graceful stop, restart continuity and data-preserving uninstall; [qualification](#native-windows-qualification).                                                                        |
| Native Windows package update with PG state       | Qualification pending                   | 2026.11.5 supports PostgreSQL state and agent stores. A published-package upgrade on Windows still needs qualification. [Details](#native-windows-qualification).                                                  |
| Native Windows database port                      | Not supported yet                       | Use fresh PostgreSQL state on Windows, or run the port on Linux/macOS; [details](#native-windows-qualification).                                                                                                   |
| macOS app managing a local Gateway                | Supported for the verified app flows    | Interactive setup and the signed 2026.11.13 to 2026.12.1 app update. See [app and node qualification](#app-and-node-qualification).                                                                                |

Anchors, client credentials, daemon runtime pins, quarantine, managed-update and
package-activation journals remain **local by design**, not missing PostgreSQL
families. There are no other configurable families. Device caches, external
read-only sources and file artifacts also remain outside engine selection.

## When to use PostgreSQL

Choose PostgreSQL when you want supported Gateway stores on an independently
managed database server and can operate its availability, access control, and
backups. Keep SQLite when you want the default local installation without that
server dependency. PostgreSQL does not add multiple active Gateways for one
installation, automatic failover, or automatic replication management.

### What stays local

Keep the local state directory and configured agent directories. Each PostgreSQL
store still has a small SQLite **anchor** at its usual database path. It records
the store UUID, engine, and server namespace, not the server's application rows.
New schemas are named `<schemaPrefix>_<store>_<uuid-prefix>`. An anchor and its
matching PostgreSQL data are one recovery unit. Never delete an anchor to change
engines. If an agent's namespace is lost, follow the
[retained-store recovery procedure](#recover-a-retained-agent-store).

These stay on the local host whatever engine you select:

- The quarantine, managed-update, and package-activation safety journals (local SQLite).
- Daemon runtime pins in `<state-root>/control/services.sqlite`, so service
  recovery and the macOS app do not need a running Gateway or PostgreSQL.
- Client credentials in the fixed-local `client/credentials.sqlite` store. When
  those credentials are ready, the macOS app can prepare its local runtime pins
  without resolving the PostgreSQL connection secret. Credential recovery that
  needs shared state still requires a resolvable connection. See the
  [native credential contract](/reference/database-schemas/versioning#local-client-credentials).
- Device-local caches and file artifacts, including Logbook frame images under
  `logbook/frames` and cold transcript blobs.
- The `memory-lancedb` plugin's LanceDB store, which `database.engine` does not switch.
- The [Knowledge](/plugins/knowledge#where-knowledge-keeps-data) memory provider's
  `registry.sqlite`, per-store `state.sqlite`, and `vault/` under `knowledge/`
  in the Gateway state directory.

Incognito storage remains memory-only. Exec approvals go through the shared-state
owner; when that family uses PostgreSQL, they require PostgreSQL to be reachable
and fail closed if it is unavailable.

Managed-update notifications use the selected shared-state engine. PostgreSQL
handoffs report through the running Gateway, or through an admitted offline owner
while it is stopped. A missed notification is reported in the handoff log without
blocking service recovery.

### Connection budget

Each worker isolate keeps its checked-out connections plus **at most two returned
idle transports across all stores**. Returned transports expire after three
minutes idle or on worker shutdown. An open transaction is never returned to the
cache. User statements are never replayed after a connection failure.

Budget PostgreSQL backends as approximately `isolates × (active + 2)`, where
active means a checked-out connection, including dedicated writable and
maintenance handles, even when PostgreSQL reports it as idle. This is a retention
bound, not a process-wide connection limit. The chat history lane counts up to
four isolates on hosts with three or more CPUs during concurrent history reads.

For one Gateway with 1–13 agent stores, use a runtime role limit of at least 40
and server `max_connections` of at least 100, leaving room for administration and
other clients. For multiple Gateways, budget each role separately and add their
peak budgets, other clients, and PostgreSQL's reserved slots to `max_connections`.
More concurrent work or plugin workers can require a larger budget; check
`pg_stat_activity` during startup and representative bursts.

An externally constructed SDK or plugin worker without inherited pool endpoints
starts its own PostgreSQL I/O services on first use. It emits a once-per-thread
warning and an `openclaw.postgres.pool.self-root` diagnostic with the worker label
and thread ID.

## Configure the engine

| Key                                  | Type                                    | Default             | Meaning                                                                                                                                                                                                              |
| ------------------------------------ | --------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database.engine`                    | `"sqlite"` \| `"postgres"`              | `"sqlite"`          | Default engine for the five configurable families. Changing it does not migrate existing data.                                                                                                                       |
| `database.families.<id>.engine`      | `"sqlite"` \| `"postgres"`              | Inherit             | Override for `state`, `agent`, `workboard`, `logbook`, or `team-reports`. Each override requires `engine`. See [mixed engines](#mixed-engines).                                                                      |
| `database.postgres.connection`       | DSN string or env/file/exec SecretRef   | None                | Required when any effective family uses PostgreSQL. Shared by every PostgreSQL family. Store-backed refs are rejected.                                                                                               |
| `database.postgres.schemaPrefix`     | string                                  | `"openclaw"`        | Prefix for new store schemas: 1–27 lowercase letters, digits, or underscores, starting with a letter or underscore. `pg` and prefixes starting with `pg_` are rejected. Existing anchors keep their recorded schema. |
| `database.postgres.recoveryCaptures` | `"portable"` \| `"server"`              | `"portable"`        | Where update and Doctor rollback captures keep PostgreSQL rows. See [server recovery captures](#server-recovery-captures).                                                                                           |
| `database.postgres.ownership`        | `"state-directory"` \| `"installation"` | `"state-directory"` | Scope of Gateway state ownership. `installation` requires every configurable family to use PostgreSQL. See [Gateway ownership](#gateway-ownership-in-postgresql).                                                    |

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

`OPENCLAW_DATABASE_DSN` is the secret referenced by this example, not an
engine-selection environment variable. Per-family connection and prefix options
are not supported. Unknown family keys and fixed-local families are rejected.

Restart the Gateway after changing the connection, its environment variable
source, prefix, or engine map; these are fixed for the process. A different family
map, connection, or prefix in the same process is refused. When all effective
families use SQLite, an unused PostgreSQL connection is not resolved.

A supported store never silently falls back to SQLite when its PostgreSQL
connection or admission fails. Existing SQLite content refuses a PostgreSQL
choice, and a PostgreSQL anchor refuses SQLite. Use
[`openclaw database port`](#migrate-an-existing-installation) to move existing
data, and never remove an anchor or data to switch engines.

Run `openclaw doctor` to see the default, override, and effective engine for each
family. These are configured choices, not evidence that a store has opened.
Doctor warns about engine mismatches, missing capabilities, or other actionable
problems; selecting PostgreSQL alone is not a warning.

## Requirements

### Provision a database and runtime role

Use a qualified **PostgreSQL 16–19** runtime with **UTF8 server and client encoding**.
Admission accepts 16 or newer, but other majors are experimental. Provision a
separate database per Gateway. The runtime role must be able to connect, create
schemas, and own the objects it creates. It does not need superuser,
role-administration, or database-creation privileges.

For a fresh database, an administrator can run the following, then set the
runtime role's password using the administrator's credential-management tooling:

```sql
CREATE ROLE openclaw_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE openclaw ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE openclaw FROM PUBLIC;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE openclaw TO openclaw_runtime;
```

In the new `openclaw` database, install the search extensions as an administrator:

```sql
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
GRANT USAGE ON SCHEMA public TO openclaw_runtime;
```

For semantic or hybrid memory search, also install **pgvector 0.7 or newer**:

```sql
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
```

If `vector` is already installed at an older version, upgrade the server's
pgvector package, then have an administrator run `ALTER EXTENSION vector UPDATE`
in the selected database before reopening the store.

`unaccent` is required for full-text search; `pg_trgm` is required when a store
declares trigram search. The engine never installs extensions. Install any
missing server extension packages before running the SQL. Extensions are
database-wide; a store's schema declaration identifies their namespace when it
differs from `public`.

Managed-service documentation lists pgvector for Amazon RDS, Google Cloud SQL,
Neon, and Supabase, but availability and version depend on the instance, major
version, and per-database enablement. Verify all required extensions and
privileges in the actual database you select.

`CREATE` on the database is needed beyond the first store: schema verification
can create and drop a private comparison namespace during bootstrap, migrations,
and server-major upgrades. `TEMPORARY` supports memory rebuild staging and
session-local plugin scratch tables. The runtime role owns its store schemas,
tables, sequences, indexes, functions, and text-search configurations; keep that
ownership when restoring or changing roles. Port and restore check namespace
ownership, so table grants alone are insufficient.

The grants above assume PostgreSQL's default public execution privileges for
extension functions and usage privileges for extension types. If your
administrator has revoked those defaults, also grant the runtime role access to
the required extension functions and types. Do not grant the runtime role
permission to install extensions or access other installations' schemas merely
to make admission pass.

### Connection poolers

Connect directly to PostgreSQL or use a pooler in **session mode**. Transaction-mode
poolers, including PgBouncer with `pool_mode=transaction`, Supavisor transaction
mode, and similar services, are **not supported**. The bridge relies on
per-connection session state: `lock_timeout`, `statement_timeout`, `search_path`,
and named prepared statements (up to 256 per connection). A pooler must preserve
that session for the life of the connection.

PgBouncer 1.26.1 and Supavisor 2.10.2 in session mode are qualified with a
restricted runtime role and TLS `verify-full` on both hops. This covers the tested
local deployments, not a hosted provider's network, limits or failover.

Size the pooler's **server pool**, not just its client limit, for the
[connection budget](#connection-budget). In a four-agent test workload, a
PgBouncer server pool of 40 completed all turns; 20 hit query timeouts, and 10
failed Gateway startup. Session pooling retains a server connection while
OpenClaw retains its client session.

For common hosted services:

- **Neon:** use its direct endpoint. The [`-pooler` endpoint uses transaction
  pooling](https://neon.com/docs/connect/connection-pooling), which cannot preserve
  OpenClaw's session settings and advisory locks. Hosted wake-from-idle behavior
  still needs deployment-specific qualification.
- **RDS Proxy:** [session settings and advisory locks cause
  pinning](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html).
  Expect dedicated backends for those sessions; do not size it as a transaction
  multiplexer. Measure `DatabaseConnectionsCurrentlySessionPinned` under the
  actual workload. RDS Proxy is not qualified.
- **Supabase:** choose the direct connection or the shared pooler's **session**
  connection from the [Connect panel](https://supabase.com/docs/guides/database/connecting-to-postgres).
  Its transaction and dedicated transaction poolers are outside this contract.
  Hosted authentication, networking and service limits remain unqualified.

### Supply the connection securely

Store the DSN in your secret manager and make it available to both the Gateway
service and offline maintenance commands. Reference it from config with an env,
file, or exec [SecretRef](/gateway/secrets/secretref-contract); do not put the DSN
itself in `openclaw.json`. A store-backed SecretRef cannot bootstrap the database
that holds that secret; `openclaw doctor` reports invalid connection refs. The
host resolves the connection before passing it to workers; workers do not
resolve SecretRefs. Treat the DSN as a credential and keep it out of shell
history, logs, and diagnostic captures.

When the connection uses an env SecretRef or a whole-value `${NAME}` substitution,
the Gateway withholds that environment variable from inherited host exec and
sandbox environments, including custom variable names. Explicit command overrides
and operator-configured sandbox environment values remain available.

Offline commands use the configured engine before the Gateway starts, so supply
the same DSN SecretRef to them. This includes model credential commands such as
`models auth paste-api-key`, setup (`onboard`, `setup --wizard`, and the legacy
`crestodian` entry), and one-shot commands such as `agents add`, `models list`,
`models status`, `config set`, and `doctor` (including `--fix`). With PostgreSQL
selected, credentials are stored on the server. Interactive remote Gateway setup
also needs the local PostgreSQL credential to resolve before setup starts.
Local CLI RPC commands that use store-backed `gateway.auth.*` refs read them from
the configured state engine, so PostgreSQL state requires its connection
SecretRef even for loopback calls. Help, version, log retrieval, and
database-only connection repairs work without database credentials.

If existing config cannot be parsed, interactive setup offers Doctor's file-only
repair before selecting a database. Declining repair or leaving the config
unparseable stops setup without creating application state. When Doctor itself
cannot parse config, it reports database checks as **unknown** with a config
repair step, and never creates fallback SQLite state.

`onboard --reset` refuses PostgreSQL before changing configuration or data:
onboarding reset retains database state and cannot discard its PostgreSQL routing.
Rerun without `--reset`, or explicitly port supported stores to SQLite first.

If the connection SecretRef is unavailable, `config set`, `config patch`, and
`config unset` can still repair paths under `database` while the Gateway is
stopped. These repairs leave database files untouched. A batch that also changes
other settings requires the configured database connection as usual.

TLS options are DSN query parameters handled by the PostgreSQL driver, not
additional `database.postgres` config keys. For example, the **secret value**
could have this shape (the password is a placeholder):

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@db.example.com:5432/openclaw?sslmode=verify-full&sslrootcert=/etc/openclaw/postgres-ca.pem
```

Use `sslmode=verify-full` for certificate and hostname verification. Omit
`sslrootcert` when the server uses a certificate trusted by the runtime's normal
CA configuration. `sslcert` and `sslkey` can supply client-certificate file paths
when required by the server. Those files must be readable on the Gateway and
maintenance host. URL-encode special characters in credentials and paths.
`sslmode=disable` disables TLS; reserve it for a deliberately local connection.

When PostgreSQL runs on the Gateway host, the server can accept connections only
on its Unix socket (`listen_addresses = ''`). Put the socket directory in the
DSN's `host` query parameter and disable TLS for it:

```text
postgresql://openclaw_runtime:<URL_ENCODED_PASSWORD>@localhost/openclaw?host=/path/to/socket-dir&sslmode=disable
```

PostgreSQL does not accept TLS on a Unix socket: keeping `sslmode=verify-full`
or another TLS mode from a network DSN, or a `PGSSLMODE` environment variable,
fails with "The server does not support SSL connections". Drop the certificate
options and keep `sslmode=disable` in the DSN, which takes precedence over
`PGSSLMODE`.

The socket file belongs to the OS account that runs PostgreSQL, and
`unix_socket_permissions` applies to that file, not to its directory. When
PostgreSQL and the Gateway run as the same account, `unix_socket_permissions =
0700` limits the socket to that account. When they run as different accounts,
put both in a shared group, set `unix_socket_group` to it with
`unix_socket_permissions = 0770`, and make the socket directory traversable by
that group. Either way, authenticate the runtime role with a
`local ... scram-sha-256` line in `pg_hba.conf`. A file SecretRef can read the
DSN from a private file:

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
maintenance commands. Use an absolute `sslrootcert` path: the driver opens that
file in the process making the connection. The server certificate must include
the DSN hostname in its subject alternative names. To require encryption on the
server, use a `pg_hba.conf` rule such as this, without a matching plaintext
`host` rule:

```text
hostssl openclaw openclaw_runtime 127.0.0.1/32 scram-sha-256
```

Enable `ssl = on` and configure the server's certificate and private key in
`postgresql.conf`. A client using `sslmode=disable` then receives a `pg_hba.conf`
refusal with `no encryption`; it cannot silently use plaintext.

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
Alternatively, retain `jsonOnly: true` and return the documented protocol-v1
response. Keep the DSN out of command arguments and provider configuration;
retrieve it from the secret manager inside the executable. A failed provider or
empty output refuses the connection, and the DSN is never persisted in config or
diagnostics.

## Set up a fresh installation

1. Provision the database, role, extensions, and connection secret above.
2. Add the PostgreSQL config before the installation creates its first stores.
   Configure other Gateway settings through the normal [setup flow](/start/getting-started).
   If it has already created SQLite stores, follow [migration](#migrate-an-existing-installation)
   instead of changing the engine setting directly.
3. Start the Gateway through its normal service owner. First open creates each
   store's local anchor, a UUID-qualified PostgreSQL schema, and the current
   generated schema. Stores are created as their owners open them; an unused
   plugin need not have a namespace yet.
4. Verify from the same configured installation:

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

The `(configured)` suffix matters: these lines describe selection, not a
successful open of every store. Doctor also reports physical shared-state roots
and namespaces, including mismatches and repair steps. Verify Gateway health and
exercise the agent and plugin features you enabled.

## Mixed engines

<a id="mixed-engines-experimental" />

`database.families` can override `state`, `agent`, `workboard`, `logbook`, and
`team-reports`. Every override requires an `engine`. All PostgreSQL families
share the same `database.postgres` connection and schema prefix. Fixed-local
journals cannot be overridden. An override applies to the whole family: all
shared-state fragments together, all agent databases together, or the named
plugin store.

For fresh stores, this selects PostgreSQL shared state, including Matrix account
roots, while keeping SQLite agents and plugin stores:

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

Or keep agents local while everything else uses PostgreSQL:

```json5
{
  database: {
    engine: "postgres",
    families: { agent: { engine: "sqlite" } },
    postgres: {
      connection: { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
    },
  },
}
```

Both SQLite and PostgreSQL agents are supported with either shared-state engine.
Workboard, Logbook, and Team Reports can independently select either engine.
Matrix account and token-hash roots belong to the state family and follow its
effective engine, including retained and disabled accounts.

| Configuration                                                    | Runtime support                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| All SQLite, including no database config                         | Supported default.                                                              |
| PostgreSQL default for every configurable family                 | Supported runtime, including agents; safety stores stay local SQLite by design. |
| PostgreSQL state with SQLite agents/plugins                      | Runtime, scoped ports, matched backup/restore, and compatible updates.          |
| SQLite state with PostgreSQL Workboard, Logbook, or Team Reports | Runtime, scoped ports, matched backup/restore, and compatible updates.          |
| PostgreSQL state and agents with either engine for plugins       | Runtime, matched backup/restore, and compatible updates.                        |
| SQLite state with PostgreSQL agents                              | Runtime, scoped ports, matched backup/restore, and compatible updates.          |

Use a scoped port to change an existing family. Configure the shared connection
first and leave the current engine choice unchanged:

```bash
openclaw database port --family workboard --to postgres --dry-run
openclaw database port --family workboard --to postgres
openclaw database port --family agent --to postgres
openclaw database port --family workboard --to sqlite
```

Each operation ports every existing physical store of that family, including
retained stores, and publishes only its override. The default and unrelated
families remain unchanged. A destination equal to the default removes the
redundant override. Unscoped ports keep whole-installation behavior for
homogeneous eligible families; mixed selections require `--family`.

Mixed installations support matched backup/restore and compatible updates.
Updates require candidate proof of family-override support as well as support
for each selected or retained PostgreSQL family. Do not change a populated
family's engine to evade a refusal: configuration does not migrate data.

Mixed storage still requires one Gateway per store. Local agents may avoid their
own PostgreSQL round trips, but still depend on shared-state registration and
leases; measure latency for your workload.

## Run independent Gateways on one server

Several independent installations can share one PostgreSQL server. Each
installation needs its own state directory and exactly one Gateway.

**Recommended: one database per Gateway.** Use a separate PostgreSQL database,
runtime role, connection secret, and local state directory for each Gateway. Each
database may use the default `schemaPrefix: "openclaw"`. Install extensions in
**each database**; extensions installed in one database are not available in
another.

<a id="one-database-with-separate-namespaces" />

**One database with separate namespaces.** Give each installation a distinct
`database.postgres.schemaPrefix`, such as `installation_a` and `installation_b`.
Install `unaccent`, `pg_trgm`, and `vector` once in the shared database's `public`
schema (or the declared extension schema); all installations reuse them. Pairing
one installation's anchor with another installation's namespace refuses
admission. Changing the configured prefix does not move an existing anchor.

In both layouts, the runtime role needs `CONNECT` and database `CREATE` privilege
to bootstrap its store schemas, plus ownership of its store objects and `USAGE`
on the extension schema. A prefix is a naming convention, not an access-control
boundary: use separate roles and schema grants when installations also need a
PostgreSQL permission boundary.

There is still **one Gateway per store**. Do not mount the same state directory
on multiple Gateways or copy its anchors to make an HA or failover installation.
A live or unverifiable previous owner prevents takeover. Advisory writer locks
protect transactions; they do not provide multi-Gateway ownership, routing, or
failover.

### Gateway ownership in PostgreSQL

By default, Gateway state ownership is a lock file next to the state directory,
so it only excludes processes that see the same state directory on the same
host. When every configurable family uses PostgreSQL, you can also hold
ownership in PostgreSQL:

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

Config validation rejects `ownership: "installation"` unless `database.engine`
is `postgres` and no family overrides its engine to `sqlite`. The setting only
changes Gateway ownership: store anchors, `client/credentials.sqlite`,
`control/services.sqlite`, the local lock files, and the local safety journals
all stay.

With `installation`, every process that takes Gateway state ownership also takes a
session-level `pg_try_advisory_lock` keyed by the database and
`database.postgres.schemaPrefix`. Give each installation that shares a database
its own schema prefix. A second Gateway or maintenance owner with the same
database and prefix is refused on any host. The error names the schema prefix
and the holder's PID, host, and PostgreSQL backend PID.

The owner connection must reach PostgreSQL directly or through a session-mode
pooler. Connection startup and every heartbeat query time out after 10 seconds,
and a half-open session is detected within about 20 seconds.

The owner loses ownership when its session ends (a crash, a terminated backend,
or a network failure) or when a heartbeat fails. The Gateway then refuses new and
queued state work and closes (or its in-process restart waits for ownership
again). Check the PostgreSQL connection, then restart it. Keep server-side
dead-connection settings (`tcp_keepalives_*`, `tcp_user_timeout`) above 20
seconds so a successor cannot start while the former Gateway still admits work.

## Migrate an existing installation

<a id="port-existing-stores" />

### Prepare and port to PostgreSQL

While the installation still selects SQLite, run:

```bash
openclaw doctor --fix
```

This is the legacy migration gate. Port preflight refuses pending declared
migrations, including native task assignments, Matrix inbound dedupe, and legacy
memory-index sidecars, and names the repairs required. Upgrade older shared state
with a compatible binary and Doctor before retrying. Agent schema upgrades can run
in the port's private copy. A scoped port checks only migrations declared for that
family. Fresh Matrix roots without legacy inbound-dedupe rows do not require a
completion receipt. Port also refuses reserved-incognito session keys: run
`openclaw doctor --fix` on the SQLite installation before retrying; PostgreSQL
Doctor leaves such stores unchanged and requires re-adoption from a repaired
SQLite source. If a selected plugin's Doctor migration contract fails to load,
preflight stops before copying and names the plugin; fix or remove it, then retry.

These legacy migrations are SQLite-only. On PostgreSQL, Doctor records that they
are not applicable. A legacy memory sidecar found after selecting PostgreSQL stays
unchanged; normal memory reindexing rebuilds the index from memory sources and may
re-embed them, so keep those sources available.

Provision PostgreSQL and add `database.postgres.connection`, but leave the source
engine selections unchanged. Stop the Gateway through its service owner and stop
embedded writers using the same state directory. Port refuses a live owner and
never stops or restarts services for you.

```bash
openclaw database port --to postgres --dry-run
openclaw database port --to postgres
```

The dry run inventories sources and checks read-only prerequisites. It does not
create a recovery manifest, copy data, create destination namespaces, or complete
checks that need private migration or a privilege probe. Add `--json` for
machine-readable results without connection strings or row payloads.

Empty retained retired tables such as `fleet_cells` are skipped with an inspection
note. Populated retired tables refuse the port so their rows cannot be silently
discarded; preserve the SQLite store and archive the retired data through its owner
before retrying. Unrecognized tables still require complete descriptor coverage.

The real port includes registered shared-state, agent, Workboard, Logbook, and
Team Reports stores, including retained roots and disabled plugin data. Keep
matching separately installed plugins such as Team Reports available so their
schema owners can be loaded. Local client credentials must be bound to the exact
shared state database file; when moving state from a backup archive, use
`openclaw backup restore` so the credential binding is revalidated.

Source files and config, including includes, are captured under
`<stateDir>/recovery/database-port/<operation-id>/` before publication. Keep this
directory private and retain the complete set until recovery is confirmed.
Destination stores are privately migrated and verified; config switches last and
preserves SecretRefs, environment references, and includes. Former PostgreSQL
namespaces are not dropped automatically. Migration uses the existing private
cache root; set `XDG_CACHE_HOME` to a local filesystem if the cache is
network-backed or cannot be classified.

After committing the copy, port runs `ANALYZE` on the destination tables with a
10-second statement timeout and a 1-second lock timeout. A failure is a warning
and preserves the verified data for autovacuum to analyze later.

Cold transcript references and file-artifact paths remain in place. Logbook
frame files stay under `logbook/frames`. Compressed transcript events become plain
JSON on PostgreSQL, and transcript search is rebuilt before publication.
Rebuildable memory indexes are omitted from the agent port; canonical memory
origins, tombstones, the embedding cache, and stored chunk vectors are retained.
After publication, the command acquires fresh offline ownership and rebuilds each
ported agent through the selected memory plugin. Agents rebuild up to four at a
time, bounded by the host's CPU count and free memory; hosts with two or fewer CPUs
or under 2 GiB of free memory rebuild one agent at a time. Unchanged chunks reuse
their embeddings only when provider, model, provider settings, input format, hash,
and dimensions match. Per-agent results appear in the command output and `--json`.
When memory search is disabled for an agent, the port reports `disabled` for that
agent without a retry warning.

A rebuild failure warns without failing the completed port and includes
`openclaw memory index --agent <id>` to retry while the Gateway remains stopped.
Retained stores outside the active agent configuration require that original
configuration before rebuilding. Check Memory Core before relying on recall:

```bash
openclaw memory status
```

These commands require offline ownership. See the [memory CLI](/cli/memory)
for per-agent selection and other memory plugins. Then start the Gateway through
its service owner and run Doctor, status, and health.

### Recover an interrupted port

An incomplete operation blocks startup using the active manifest at
`<stateDir>/recovery/database-port/manifest.json`. Startup checks it before
reading config and again after acquiring Gateway or embedded-writer custody. An
absent or completed manifest permits startup; an incomplete, unreadable,
malformed, or unknown one refuses startup and names the recovery artifact. Keep
the Gateway stopped and choose one action:

```bash
openclaw database port --resume <stateDir>/recovery/database-port/manifest.json
openclaw database port --rollback <stateDir>/recovery/database-port/manifest.json
```

Resume revalidates captured evidence and finishes the operation. Rollback
restores its original stores and config. These options are mutually exclusive
and cannot be combined with `--family`, `--to`, or `--dry-run`. Preserve unreadable
or damaged manifests and their captures for diagnosis. A completed, archived manifest is
not an undo operation after runtime writes have resumed.

### Understand refusals

Port refuses live or unverifiable writer ownership, an ambiguous unscoped mixed
selection, pending legacy migrations for the affected families, unsupported
stores or source schema, schema drift, mismatched anchors, insufficient namespace
ownership/privileges, and changed recovery evidence. An unrecognized PostgreSQL
anchor refuses and names the supported families. PostgreSQL text cannot contain
NUL characters, so invalid source data can refuse a port. Duplicate-key voice JSON
also refuses, with a hashed row locator. Follow the reported repair and retain the
original data; never edit metadata or discard an anchor to force admission.

### Move an exact stopped source between disposable hosts

An ordinary user backup intentionally sanitizes delivery and recovery state. It
is not an exact migration source. When an external supervisor must retire a
SQLite host before an offline migration job can run, use the native exact
migration capture while the original host's filesystem is still available.
Stop its Gateway and every embedded writer first; stopping the whole replica
before capture may discard its only local files.

Create a fresh verified filesystem archive for that quiesced installation, then:

```bash
openclaw database migration-capture capabilities --json
openclaw database migration-capture create --base-archive /private/filesystem.tar.gz --output /private/migration-capsule --json
openclaw database migration-capture restore /private/migration-capsule --manifest-sha256 <producer-manifest-digest> --target /private/new-staging --json
```

Creation requires exclusive offline ownership and an absent output directory
outside the state/config roots. The private capsule contains the filesystem
archive, exact native SQLite snapshots, and authored configuration/includes.
Codex and other opaque application files remain in the filesystem archive; their
own processes must already have closed them. PostgreSQL sources and unsupported
external database/config roots refuse rather than being silently omitted.

Restore requires the producer's manifest digest, the same logical state/config
paths, and a new empty staging target outside live state. It verifies the
artifacts, extracts the filesystem archive, then overlays the exact database and
config images inside that staging tree. The returned `archiveRoot`/`targetPath`
and `exactMigration` receipt let the external lifecycle owner promote state and
config before running the ordinary database port.

`verified: true` confirms artifact validation, not temporal consistency of an
arbitrary base archive. Create the base after the Gateway and every embedded or
external writer have stopped, and keep them stopped through capture. Keep the
complete capsule private; it includes credentials and records deliberately absent
from portable user backups. This command does not create an active database-port
manifest, import PostgreSQL namespaces, start services or enable multiple active
Gateways.

## Backup and restore

### Capture both server data and local state

Run this while the Gateway is up or stopped:

```bash
openclaw backup create --output ~/Backups/openclaw --verify
```

With the Gateway running, each PostgreSQL store is exported from its own
`REPEATABLE READ READ ONLY` snapshot while the Gateway keeps serving; stores are
not captured at one shared instant. Sequence allocation facts are read inside
that snapshot, so a restored store never reissues a captured row ID. Git capture,
including scheduled Git backups, uses the same online snapshots.

Generic local snapshots and restores whose selected source is PostgreSQL require
the Gateway stopped; if it is running they refuse with “stop through the service
owner, then rerun.” They never stop the Gateway automatically.
`openclaw backup sqlite` refuses a PostgreSQL anchor and directs you to
`openclaw backup create`.

The archive combines local files and SQLite images with each captured PostgreSQL
store's matched **format-2 envelope**: original anchor, portable SQLite export
image, and manifest containing identity, schema versions, active fragments,
allocation facts, sizes, and hashes. The DSN is not in that envelope. The
surrounding archive contains config and may contain other credentials; protect it
accordingly. Supply external SecretRef values separately during recovery.
Existing format-1 SQLite backups remain readable. An anchor alone contains no
PostgreSQL rows; preserve the complete matched set.

User backups apply the owning stores' sanitization rules. They are not the
exact unsanitized captures used for updater recovery. SQLite and PostgreSQL Git
exports apply the same `--exclude-secrets` policy, including credential tables,
machine-state keys, generated model-catalog credentials, and identified bundled
plugin credential namespaces. Nonsecret plugin state and blobs remain in redacted
exports; see [Git backup redaction](/cli/backup#versioned-git-backups)
for the credential scopes and restore requirements. Keep Logbook images, cold
transcript blobs, workspaces, config includes, and local state with the database
backup. Neither a server dump alone nor a copied anchor covers the installation.

Copy the Knowledge registry, store databases, and vaults together while the
Gateway is stopped. Include the paths of any stores adopted in place. The
archive copies included unmanaged SQLite files as ordinary files. See
[plugin backup resources](/plugins/manifest/surfaces#backupresources-reference)
for snapshot coverage.

Built-in PostgreSQL port, backup, and restore cover the five supported store
families. Arrange backup and recovery for private plugin PostgreSQL stores
through the plugin owner. Keep matching separately installed plugins installed
for port, backup, and restore.

### Physical backups and primary replacement

External tools such as pgBackRest can restore the PostgreSQL cluster to a chosen
point in time, and a streaming replica can be promoted. Preserve the matching
local anchors, configuration and files for that recovery point, and keep writers
stopped while restoring the set. A server backup does not capture the Gateway's
local files. OpenClaw does not provide automated cluster orchestration or
shared-store Gateway HA.

Persist PostgreSQL settings in the recovery configuration. PostgreSQL requires its
[recovery capacity settings](https://www.postgresql.org/docs/17/hot-standby.html#HOT-STANDBY-ADMIN),
such as `max_locks_per_transaction`, to be at least the primary's values. Verify
server readiness and promotion before reopening OpenClaw. A failed connection or
unknown commit outcome is not permission to replay writes.

### Restore all PostgreSQL stores

`openclaw backup verify <archive>` checks the PostgreSQL capsules declared by the
backup producer, including plugin stores and retained Matrix roots: their archive
path, manifest hash, artifact hashes, and matching anchor.

`openclaw backup restore <archive> --target <directory>` verifies and extracts
into a fresh staging directory, then imports every captured PostgreSQL store into
a fresh namespace: shared state, agents, Workboard, Logbook, Team Reports, and
retained Matrix roots. It publishes matching anchors only after all stores pass
verification. A failed restore discards its new namespaces and cleans the
incomplete staging tree. Original namespaces are left untouched; keep them until
recovery is confirmed.

Restore imports and consumes only producer-declared capsules. A copied export
in a workspace or another archived directory is ordinary user data: restore
preserves it without importing it.

Older archives without the capsule inventory can automatically recover only the
global and agent snapshots declared by their database inventory. Verification
and restore warn when an older archive contains unlisted exports: re-run backup
with this version on the source installation to capture plugin PostgreSQL stores
before activating a full recovery. Unmanaged SQLite files also remain opaque.

Archive restore validates its captured configuration under offline custody and
uses its family selections. Supply the captured configuration's external
connection SecretRef before restoring; point that secret at the recovery server
when recovering to another server. The live installation's selections do not
override the archive. Restore publishes the recovered configuration last, after
all stores and their matching anchors pass verification.
`openclaw backup sqlite restore` remains SQLite-only.

Git restore supports `--global`, `--agent <id>`, and `--store <id>` for recorded
plugin or additional-root identities. Use the identity recorded under `stores/`
in the Git repository. Each restore creates a fresh namespace and publishes its
matching local anchor after verification.

#### Run an isolated restore drill

To rehearse a full archive restore while the source Gateway runs, give the
restore CLI its own state directory and config path. The CLI needs offline
ownership of its selected state directory even when the import uses a separate
PostgreSQL database.

1. [Provision a dedicated staging database and role](#provision-a-database-and-runtime-role)
   with the extensions required by the captured stores. Export its DSN as
   `STAGING_PG_DSN` using your secret manager. If the archived config's default
   environment secret provider has an allowlist, it must include that name.
2. From a shell with that variable set, use a trusted backup archive. Use a
   temporary directory outside the source installation's state, config, and
   agent directories. The example creates a fresh CLI directory and a separate
   restore target under that temporary directory.

   ```bash
   archive=/path/to/trusted-backup.tar.gz
   drill_dir="$(mktemp -d)"
   mkdir -m 700 "$drill_dir/cli"

   OPENCLAW_STATE_DIR="$drill_dir/cli" \
     OPENCLAW_CONFIG_PATH="$drill_dir/cli/openclaw.json" \
     openclaw backup restore "$archive" --target "$drill_dir/restored" \
       --postgres-connection-env STAGING_PG_DSN
   ```

3. Check that restore reports success and inspect the staged files and restored
   stores in the staging database. Keep the restored installation offline during
   the drill. The DSN override applies only to the import, and the restored
   config still points to the archived connection.

### Recover a retained agent store

An agent's local PostgreSQL anchor and its initialized server namespace form one
store. `agents add`, Gateway `agents.create`, and guided creation refuse a retained
anchor whose namespace is missing, uninitialized, or belongs to another identity.
They leave its anchor, requested workspace, and configuration unchanged instead
of creating an empty replacement under the retained identity.

1. Check that `database.postgres.connection` resolves to the intended server and
   database. Restore connectivity or the correct connection if the store still
   exists there.
2. If the namespace was lost, stop the Gateway and embedded writers and restore a
   matching backup:

   ```bash
   openclaw backup restore <archive> --target <fresh-recovery-directory>
   ```

   Restore uses fresh namespaces and publishes their matching anchors. Activate
   the restored installation as a matched set; do not pair an old anchor with a
   newly restored namespace. See [archive restore](#restore-all-postgresql-stores)
   or [selected-store recovery from Git](#disaster-recovery-from-git).

3. If the history is intentionally gone and a fresh agent is wanted, keep writers
   stopped and move the exact anchor named in the error, together with any of its
   `-wal`, `-shm`, or `-journal` sidecars, to a recovery directory outside the state
   and agent directories. Then rerun the same `openclaw agents add` command. Move
   only that store's files; preserve the old files until the new agent is verified.
   This explicitly discards the old identity rather than restoring its history.

New agent anchors are published only after PostgreSQL commits the schema and agent
identity, so an interrupted first creation can be retried. An anchor left by an
interrupted creation on an older version cannot be distinguished from lost
retained history and uses the same recovery procedure.

### Disaster recovery from Git

Prepare explicit Git recovery points alongside the full archive. Capture works
while the Gateway runs, including scheduled Git backups; each store uses its own
read-only snapshot, as with archive capture. Restore still requires offline custody:

```bash
openclaw backup git init --repository ~/Backups/openclaw-git
openclaw backup git create --repository ~/Backups/openclaw-git --all --exclude-secrets
openclaw backup git log --repository ~/Backups/openclaw-git
```

`--all` captures configured agents and discovered PostgreSQL plugin stores and
retained roots with distinct identities. Record the resulting commit and keep
the repository private. Git database backups do not replace file/config backups.

`openclaw backup git verify` checks PostgreSQL export hashes and the matched
anchor locally. It does not connect to PostgreSQL or create a scratch namespace.
Verification and restore reject a capsule copied from another store. Keep a
capture's complete scope artifacts together when editing Git history.

To recover these scopes:

1. Keep all writers stopped. Provision a compatible PostgreSQL server, a fresh
   database, runtime role, and required extensions as above.
2. Set the recovery installation's state/config paths and agent directories;
   supply its external connection secret separately, pointing at the recovery
   database. Preserve the matching `database.engine` and `database.families`
   selections, and use a compatible OpenClaw version and matching plugins.
   Recover the matching non-database files alongside the Git snapshots. A full
   archive restore already rehydrates its PostgreSQL stores; use Git restore
   when recovering selected database scopes instead.
3. Restore each Git scope from the **same recorded commit** to a nonexistent
   local target, outside the backup repository:

   ```bash
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --global --target ./recovered/openclaw.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --agent main --target ./recovered/main/openclaw-agent.sqlite
   openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --store workboard --target ./recovered/workboard.sqlite
   ```

   Each PostgreSQL restore loads a fresh namespace using the configured
   connection and publishes a matching local anchor only after verification.
   It does not overwrite an existing target or restore into a live namespace.

4. Put those verified anchors at the recovery installation's corresponding
   shared-state, agent, or plugin database paths, replacing only staged historical
   anchors while offline. Preserve the old installation and namespaces until
   recovery is confirmed. Restore every required store before starting the installation.
5. Run `openclaw doctor`, start through the service owner, then check
   `openclaw health`, `openclaw status`, representative sessions, search, and
   enabled plugins. Review pending approvals and channel relinking needs after
   rollback; a backup restores historical state.

## Updates and schema migrations

<a id="updates-and-target-compatibility" />

Use `openclaw update` for supported update admission. Updates preserve each
store's physical engine; they never silently port a store or fall back to SQLite.

Before stopping the previous Gateway or changing data, the installed updater
checks the target's declared engine and PostgreSQL family support against
selected families and retained physical stores, including disabled plugins.
Explicit family overrides also require successful candidate admission of the
complete selection; global PostgreSQL support alone is insufficient. A target
without that proof is refused: reverse-port to SQLite with the current compatible
binary, or stay on the current version. `openclaw update --dry-run` previews the
flow but does not stage a package or run candidate admission. If PostgreSQL family
lookup fails, preflight reports the database error and its remedy, such as the
administrator SQL for missing `unaccent`. See
[update admission](/cli/update#candidate-owned-admission).

Release packages declare supported engines in the optional
`openclaw.databaseEngines` array in `package.json`, next to
`openclaw.updateAdmissionProtocol`. An absent array means `["sqlite"]`.
PostgreSQL targets also declare `openclaw.postgresFamilies`: the supported family
IDs (`state`, `agent`, `workboard`, `logbook`, and `team-reports`).

Reverse-port before downgrading through a raw package manager such as npm, pnpm,
or Homebrew: those paths bypass `openclaw update` engine compatibility checks.

Gateway startup applies forward migrations **in place**, through the existing
store owners, with exclusive writer ownership. The configured PostgreSQL
namespaces and matching anchors remain the live stores. An older server schema
can reach the stopped-writer migration phase; a newer schema or mismatched anchor
identity refuses the update.

Before a migration that raises the store's derived minimum reader version
(`min_reader`), startup retains a preimage using the existing restore-manifest
format. A schema-version change that does not raise that floor does not require
a preimage. This protection is not a trial namespace, an anchor-only rollback,
or a substitute for a verified off-server backup. If preimage preparation fails,
the floor-raising migration does not proceed. Keep the recovery manifest and its
matching artifacts together. Recovery after a floor-raising migration requires
the preimage and a compatible binary; reinstalling an older package does not undo
an in-place migration.

`--no-restart` defers Gateway-start migrations until the next actual Gateway
start.

**In-place updates and standalone Doctor keep their existing migration owner.**
Update Doctor and `openclaw update repair` select the configured engines before
reading maintenance state, then apply forward migrations with writers stopped.
Doctor's registered state migrations take a full, exact state-family backup and
matching anchor before mutation; failed migrations roll back, and their
`.postgres.bak` exports remain available for recovery. For offline repair, stop
the Gateway and embedded writers, then run the target release's
`openclaw doctor --fix` before restarting.

The legacy updater captures exact PostgreSQL rows, sequence allocation state,
schema facts, and matching anchors alongside local SQLite state and config.
Its recovery restores into fresh namespaces, publishes matching anchors, and
preserves current update-run history. Independent writes, changed recovery
generations, or uncertain custody/commit outcomes prevent automatic restore and
retain captures. [Original state captures](/cli/update/repair-and-recovery#original-state-captures)
stay portable SQLite images either way.

Store owners run consecutive forward schema migrations under a writer transaction.
Admission verifies the generated destination schema before publication. Missing
migrations, newer schemas, and drift refuse admission; use a compatible binary,
reverse-port with that binary before a downgrade, or restore a matched backup.
Never edit version/fingerprint metadata. Historical migrations include:

- State 32 and agent 34 add nullability-aware PostgreSQL index ordering.
- State 33 and agent 35 extend that ordering to partial indexes whose predicates
  prove a key is non-null. Logbook 3 applies the same correction when its service
  opens the store.
- Agent 36 adds three memory keyword path indexes.
- Agent 47 folds letter case before keyword matching. See
  [search on PostgreSQL](#search-on-postgresql).

The ordering migrations rebuild only changed indexes; agent 36 creates only its
three new indexes. SQLite advances version metadata without changing its indexes
for these migrations. See the [ordering migration contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#postgresql-index-ordering-migrations)
and [agent schema 36](/reference/database-schemas/agent-schema-history#agent-schema-36).
Older binaries require the verified pre-upgrade backup and matching build.

An installation already stranded by an earlier unprotected migration needs a
known-good build compatible with the current schema, or a verified matched
pre-migration backup restored with its matching release while writers are stopped.
Verify which installation the managed service selects; replacing a global package
alone does not prove that selection changed. Do not lower version markers or drop
namespaces to force an older build to start.

After a PostgreSQL major-version upgrade, `REINDEX` the
`idx_memory_index_sources_exact_path`, `idx_memory_index_sources_basename`, and
`idx_memory_index_sources_stem` indexes because `normalize()` follows PostgreSQL's
Unicode tables.

For manual readiness checks of generated DDL, see
[applying the generated state DDL](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#shared-state-postgresql-schema-generation).

### Server recovery captures

By default, legacy in-place update rollback captures and standalone Doctor
pre-migration captures of a PostgreSQL store are portable: each `.postgres.bak`
or `.postgres` directory holds `anchor.sqlite`, a `database.sqlite` export image,
and `manifest.json`. You can copy that set to another host and restore it without
the original server.

Set `database.postgres.recoveryCaptures: "server"` to keep those rows on the
server instead:

- The capture copies the store into a frozen `restore_<uuid>` schema in the same
  database and writes only `anchor.sqlite` and `manifest.json` locally. The
  manifest records `carrier: "postgres-schema"` and the schema name.
- Rollback copies that schema into a fresh namespace, checks it against the
  manifest hashes, and publishes the anchor. The capture schema stays unchanged.
- The capture depends on the server. Copying the directory off-host keeps no
  rows, and losing the server loses the capture. For an off-server copy, run
  `openclaw backup create`, which always writes portable images.
- A verified update drops its capture schemas before it removes the snapshot
  directory. If the drop fails, the directory stays and the update reports that
  cleanup is pending. Rolled-back or refused updates keep their captures.
- Doctor keeps its server captures like other `.bak` directories. Before each new
  pre-migration capture of a store, Doctor drops that store's capture schemas
  whose directory was removed. This also runs after you switch back to
  `portable`.
- The update rollback capture of the shared `state` family and the candidate
  state copy stay portable, because client credential rollback and the update
  rehearsal read their SQLite images.
- [Original state captures](/cli/update/repair-and-recovery#original-state-captures)
  also stay portable.

The server capture uses space on the database server and the runtime role's
existing `CREATE` privilege. Existing portable captures stay readable and
restorable either way. Older releases reject the setting, so remove it before
downgrading below the release that added it.

### Timeouts and durability

First boot, ports, rebuilds, and migrations can take longer on slow disks or a
remote server. These bounds are fixed, not per-operation config options:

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

Runtime limits override role, database, and DSN startup settings. Lock waits stop
after 60 seconds even during maintenance. If a bridge deadline expires, the
process resets the PostgreSQL I/O service that owned the request, including its
other assigned connections, with an unknown outcome. A timeout is a failure to
investigate, not permission to delete recovery state. Inspect server load, locks,
network, and storage, and retry only after resolving the reported cause.

OpenClaw inherits the operator's `synchronous_commit` and other durability
settings. PostgreSQL's default `on` makes acknowledged commits durable across
PostgreSQL or operating-system crashes. For SQLite WAL
`synchronous=NORMAL`-like throughput, operators can opt in
with `ALTER ROLE <openclaw_role> SET synchronous_commit = off` or the equivalent
`ALTER DATABASE` setting. This can lose recently acknowledged commits on a server
or operating-system crash, without corruption. Ports and backups always commit
durably.

## Search on PostgreSQL

Memory body and path retrieval, agent transcript text search, and standing-intent
matching use native PostgreSQL search. Selecting PostgreSQL does not add search
support to an unported store.

| Search mode                                                     | PostgreSQL implementation                                           | Required extensions                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Memory body keywords, transcript text, standing-intent keywords | Full text with literal terms, phrases, and supported prefix queries | `unaccent`                                                                       |
| Memory trigram tokenizer                                        | Literal contains matching with native similarity ranking            | `unaccent`, `pg_trgm`                                                            |
| Memory semantic or hybrid retrieval                             | Binary prefilter followed by exact cosine reranking                 | `unaccent`, `vector` 0.7+; also `pg_trgm` when the trigram tokenizer is selected |

The engine checks extension availability and privileges once at store admission.
An unavailable capability refuses admission with its extension name and operator
SQL; it does not return empty results, silently change the tokenizer, or switch
storage engines. Run the reported SQL in the selected database and reopen the
store. Requesting semantic search without an admitted vector capability raises
`DATABASE_SEARCH_CAPABILITY_UNAVAILABLE`.

Without pgvector, explicitly select keyword-only memory before opening its store
(or set the agent-specific override):

```json5
{
  memory: {
    search: { provider: "none" },
  },
}
```

Memory status then reports `provider: "none"` and `searchMode: "fts-only"`.
Missing pgvector or an embedding-provider failure does not silently choose this
mode.

Changing a registered search definition, including its vector dimension, is
refused with `SearchExtensionDefinitionChangedError` until the owning component
rebuilds its derived index. For memory, run `openclaw memory index --force`.
Canonical embeddings remain unchanged, and a failed rebuild preserves the previous
projection. No manual rebuild is required before chatting after a port.

Behavior and limits:

- Full text uses PostgreSQL's `simple` plus `unaccent` configuration. Agent schema
  47 folds letter case before keyword matching, including on UTF8 databases
  created with `LC_CTYPE=C`. Results show the original text. User text is never
  interpreted as PostgreSQL query operators.
- Punctuation runs are replaced by spaces before indexing and querying, so words
  inside dates, paths, and file names match as on SQLite (`08` in `2026-08-18`,
  `server` in `server.py`). Unicode normalization still differs.
- Scores are engine-local. Expect different ordering from SQLite BM25. Memory
  full-text rank uses `ts_rank` and maps rank `r` to `r / (r + 0.0027)` before the
  hybrid merge, without corpus-wide inverse document frequency. Hybrid merging
  keeps the default weights of 0.7 vector and 0.3 text.
- Memory vector search is approximate: a stored binary sketch selects candidates
  by Hamming distance, then exact float32 cosine distance reranks them. Model,
  source and exclusion filters apply first; small candidate-ID scopes use exact
  search. This is on by default with no configuration option. SQLite memory vector
  search stays exact, so semantic neighbors need not match across engines.
  Vectors support up to 16,000 dimensions. No HNSW index is built.
- Memory queries accept at most 4,096 UTF-16 code units and 128 terms, return at
  most 200 hits, and bound snippets to 700 characters. Larger queries fail with a
  message naming the limit.
- Transcript queries must contain text and cannot exceed 4,096 UTF-16 code units.
  Each search returns at most 25 hits, with excerpts bounded to 500 characters.
  Session, agent, role, and active-branch filters apply before the result limit.
- Memory transcript recall keeps the same 200-candidate visibility postfilter as
  SQLite; complete recall beyond that window is not guaranteed.
- Standing-intent matching examines at most 256 eligible keyword candidates and
  injects at most three matching intents within a 1,200-character context budget.
- Search sees committed index changes immediately. Memory files must first pass
  through normal indexing.

Upgrading to agent schema 47 scans transcripts and keyword-search tables to index
their folded terms. Allow space for the new columns, indexes, and PostgreSQL
write-ahead log. A transcript too large for either search vector is still saved
in full; only the vector PostgreSQL cannot store is omitted. Startup waits for the
migration to commit; if the Gateway stops mid-build, PostgreSQL rolls it back and
the next startup retries it.

Plugin owners can register additional search definitions with
`admitStoreSearch(connection, definition, { extension: name })` on an admitted
worker connection.

## Monitoring and troubleshooting

Startup rejects invalid configuration before readiness and reports the fields that
need repair. With PostgreSQL selected, invalid Gateway configuration exits with
status 78 (`EX_CONFIG`) and a Doctor hint. An unreadable config file instead exits
with status 1. For retired settings such as `agents.defaults.heartbeat`, run
`openclaw doctor --fix` before starting the Gateway again.

During startup, existing-state readers can briefly retry, for at most one second,
while committed schema admission facts are still being published. Persistent
admission failures remain visible.

### Recover missing local client credentials

If PostgreSQL state survives but `client/credentials.sqlite` is missing, restore
its matching backup or run `openclaw doctor --fix`. Doctor asks before creating
replacement local identities. Use `openclaw doctor --fix --yes` to accept that
repair without prompting; `--non-interactive` alone leaves the identities unchanged.

Clients on this host must pair again after replacement. Remote devices that kept
their credentials retain their pairing records in PostgreSQL. Gateway startup
does not replace the missing identities itself. This repair does not overwrite
an existing mismatched, corrupt, or incomplete credential store.

### Read the Doctor and status store report

`openclaw doctor` enumerates physical stores: shared-state roots, every
discovered agent database, Workboard, Logbook, Team Reports, and retained Matrix
account/token roots. Quarantine, managed-update, package-activation, and local
credentials are labeled **local by design**.

Read `default`, `override`, and `effective` as configuration; `observed` comes
from the physical SQLite file or PostgreSQL anchor. A mismatch means changing
configuration did not migrate existing data. Keep the Gateway stopped and use
`openclaw database port --family <family> --to <engine>`, or restore the matching
configuration. Never delete an anchor to clear a mismatch.

`schema`, `expected`, and `pending` compare observed metadata with the installed
store owner's descriptor. A version match alone does not prove complete schema
integrity. Unreadable files and directories remain in the inventory with unknown
contents and a permission-repair step; missing store files remain listed with
initialization guidance. Installed server extensions and recorded admitted search
extensions are separate facts; `degraded` identifies recorded keyword-only
operation and missing vector support. Install a named missing extension as a
database administrator, grant `USAGE` on its schema to the runtime role, and
reopen the store through its owner.

A PostgreSQL anchor can remain readable while the server is down. In that case
`observed=postgres` and the namespace remain visible, but connectivity is
unreachable and server schema, extensions, and lease information stay unknown.
Check the PostgreSQL service and port, network/TLS settings, and
`database.postgres.connection` or its SecretRef. Raw connection strings and
connection errors are omitted from the report.

`custody` and `lease` distinguish a verified live owner, no owner, and unverifiable
ownership. These are observations, not permission to take over a store.
`backup=unknown` means no matching recorded outcome was observed; it does not
assert that no backup exists. `legacy=pending` names imports that must complete
with `openclaw doctor --fix` before porting. If a detector or store is unavailable,
`unknown` includes a next step instead of claiming success.

Doctor's JSON includes every inspected store in `databaseStores`, even when its
finding is below `--severity-min`. Visible store findings also include the same
fields in `details`. Status JSON includes `databaseEngines.stores` alongside the
configured `families`. Its `source=admitted` rows use existing admission facts
without opening stores or probing PostgreSQL, so connectivity, backup, or lease
state can remain unknown. Regular status reports the family map when `database`
is configured; `status --all` and JSON status also report the implicit defaults.
Status uses the selected Gateway's projection, including remote Gateways; if
that projection is unavailable, it directs you to run Doctor on the Gateway host.

For example, this excerpt catches an unported SQLite state store after
PostgreSQL was selected (paths shortened; other fields omitted):

```text
state (~/.openclaw/state/openclaw.sqlite); default=postgres, override=inherit, effective=postgres; observed=sqlite (mismatch); schema=26, expected=26, pending=0; connectivity=local
```

The same observation is machine-readable in the store finding's `details`:

```json
{
  "family": "state",
  "observed": "sqlite",
  "mismatch": true,
  "schema": {
    "versioning": "versioned",
    "version": 26,
    "expectedVersion": 26,
    "pending": 0
  },
  "connectivity": "local",
  "backup": null
}
```

The next step is `openclaw database port --family state --to postgres` with the
Gateway stopped, or restoring the matching engine configuration. A current
SQLite schema does not make the engine mismatch safe to ignore.

Use `openclaw health` and actual enabled feature operations alongside this report.
Monitor PostgreSQL availability, connections, locks, storage, and backup success
through your database operator's normal monitoring.

### Errors

The following are exact error strings or exact stable prefixes (variable details
follow a prefix):

| Error text                                                                                                                                             | Next step                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `PostgreSQL requires version 16 or newer and UTF8 server/client encoding; upgrade the server or port to a UTF8 database and set client_encoding=UTF8.` | Upgrade PostgreSQL or select a UTF8 database/client connection.                                                          |
| `PostgreSQL bootstrap cannot use a store-backed SecretRef; use env, file or exec.`                                                                     | Move the connection secret to an external bootstrap source.                                                              |
| `Cannot open PostgreSQL connection:`                                                                                                                   | Check the service's SecretRef environment, DSN/TLS, network, role, and server availability.                              |
| `PostgreSQL search capability unavailable: insufficient CREATE privilege.`                                                                             | Restore database/schema creation privileges and store ownership; see requirements.                                       |
| `DATABASE_SEARCH_CAPABILITY_UNAVAILABLE`                                                                                                               | Follow the named extension installation SQL, or explicitly choose keyword-only memory when only vectors are unavailable. |
| `Missing PostgreSQL anchor; restore the matching PostgreSQL schema and anchor.`                                                                        | Restore the complete matched set. Do not create a replacement anchor manually.                                           |
| `Invalid PostgreSQL anchor identity. Restore a matching backup.`                                                                                       | Restore the original matching anchor and server data.                                                                    |
| `PostgreSQL database identity mismatch:`                                                                                                               | Restore the matching pair; an anchor from another namespace is not interchangeable.                                      |
| `PostgreSQL schema drift detected.`                                                                                                                    | Use the compatible binary or restore matching data; do not edit metadata.                                                |
| `PostgreSQL connection lost; transaction rolled back`                                                                                                  | Restore connectivity and reopen the failed store through its owner before retrying.                                      |
| `PostgreSQL connection lost; outcome unknown`                                                                                                          | Reconcile whether the operation committed before repeating an external effect.                                           |

| Failure                                   | Next step                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Missing or unresolved connection secret   | Configure `database.postgres.connection` and verify the SecretRef provider is available to the Gateway. |
| Unreachable PostgreSQL server             | Check the DSN, network access, role permissions, and server availability.                               |
| Store UUID mismatch                       | Restore the matching anchor and PostgreSQL schema; do not pair an anchor with another store.            |
| Newer schema or missing forward migration | Use a compatible OpenClaw binary; reverse-port with that binary before a downgrade.                     |
| Gateway running during PostgreSQL restore | Stop through the service owner, then rerun the command; `backup create` runs while the Gateway is up.   |
| Update target lacks PostgreSQL support    | Stay on the current version or reverse-port with the current compatible binary before retrying.         |
| Text value containing a NUL character     | PostgreSQL text cannot store NUL; the write fails with an engine error. Fix the source value.           |

### Outcome unknown after a connection loss

Connection loss closes the failed connection. The engine distinguishes a known
rolled-back transaction from an uncertain outcome. It does not switch to SQLite
or replay the interrupted operation; a later operation can reopen the store once
PostgreSQL is available. An expired bridge deadline also has an unknown outcome.
Check the recorded result through the owning feature after connectivity
recovers; a lost reply does not prove that the write rolled back. Do not blindly
repeat an operation that could send a message, charge an account, or perform
another external effect. If another store remains unavailable, restart the
Gateway through its service owner.

### Slow first search after a bulk import

Stale PostgreSQL planner statistics can contribute to slow queries after loading
many rows. Database port and its post-port memory rebuild attempt `ANALYZE` after
committing verified data. If that refresh fails, the command warns that the data
is retained and autovacuum can refresh statistics later. Have the database
operator inspect statistics and autovacuum, or run `ANALYZE` on the affected
tables. This is not a required delay after every import.

### Observe database work

The engine publishes Node.js `diagnostics_channel` events on
`openclaw.database.statement`, `openclaw.database.slow_statement`, and
`openclaw.database.request`. Subscriptions are isolate-local: statement events are
emitted in the database worker, and request events on the host. Subscribe in each
process or worker you want to measure:

```js
import { channel } from "node:diagnostics_channel";

channel("openclaw.database.statement").subscribe((event) => {
  // Count by event.engine, or inspect event.durationMs and event.outcome.
});
```

Each connection execution call emits one statement event; compound SQL produces
one event. Each worker `scope.execute` request, connection open, and connection
close emits one host-side request event. Both include `engine` (`"sqlite"` or
`"postgres"`), `threadId`, `outcome` (`"ok"` or `"error"`), and `durationMs`.
Statement events also include normalized `sql` with literals redacted; neither
event includes bindings.

Any statement at or above 100 ms logs a `slow database statement` warning with
`engine`, a 16-character SHA-256 `id`, `operation`, `durationMs`, optional
`rows`/`changes`, `outcome`, `threadId`, and `isMainThread` (omitting SQL text and
bindings), and publishes the redacted SQL preview to
`openclaw.database.slow_statement` when subscribed.

Slow-transaction warnings for `session.lifecycle.delete`, SQLite
`BEGIN IMMEDIATE`, agent database reservations, session writes, and WebSocket
connect pairing-lock waits can include best-effort holder fields
(`holderAtWaitStart`, `holderAtEnqueue`, `pairingLockWait`) with the holder's
`operation`, `threadId`, and `heldMs`. These name the holder observed at entry,
not every intervening writer. No SQL, bindings, message content, or tool content
is added to these records.

## Roll back to SQLite

Use the current compatible binary, keep the PostgreSQL secret available, and
stop all writers. [Installation ownership](#gateway-ownership-in-postgresql)
requires every configurable family to use PostgreSQL. If you enabled it, set
`database.postgres.ownership` to `state-directory` or remove the setting before
porting any family to SQLite. If an earlier port is interrupted,
[roll it back](#recover-an-interrupted-port) before editing the config.

Run a **new reverse port**:

```bash
openclaw database port --to sqlite --dry-run
openclaw database port --to sqlite
```

For a mixed installation, port one family at a time instead:

```bash
openclaw database port --family workboard --to sqlite --dry-run
openclaw database port --family workboard --to sqlite
```

The new port carries writes accepted since the earlier migration. Restoring an
old SQLite capture would lose those writes. A reverse port copies PostgreSQL rows
without migrating them, and retained row and outbox order is preserved. After
success, start the Gateway and verify Doctor, health, and the affected features.
Former PostgreSQL namespaces are retained, not dropped automatically.
Reverse-port before a downgrade to a build that lacks PostgreSQL support.

## Qualification scope

Detailed run labels, versions, digests and measurements are kept in the
[PostgreSQL qualification evidence](https://github.com/openclaw/openclaw/blob/main/contributing/gateway/postgresql-qualification.md).

### Server-major qualification

Linux CI runs PostgreSQL 17 daily and PostgreSQL 16, 18 and 19 weekly; manual
qualification can run all four majors. Full conformance passed on Linux with
PostgreSQL 19.0 and on macOS arm64 with Homebrew PostgreSQL 16.15, 17.11 and
18.6, each with `unaccent` 1.1, `pg_trgm` 1.6 and `vector` 0.8.7. PostgreSQL 16
on Homebrew required building pgvector with that major's `pg_config`. A full
conformance run needed `max_locks_per_transaction=512`; production sizing
depends on actual concurrent store use.

### Native Windows qualification

Windows Server 2022 with Node 24.22.1, PostgreSQL 17.11 from the EDB installer,
and pgvector 0.8.7 built with MSVC is qualified with both OpenClaw and PostgreSQL
running natively over loopback TLS `verify-full`. Covered flows include
non-interactive onboarding through a file DSN SecretRef, Doctor/status/models,
Gateway readiness, turns, memory search, restart continuity, backup restore into
fresh staging, long and non-ASCII paths, and the Scheduled Task service lifecycle
(install, readiness, graceful stop, restart, reboot autostart, and uninstall that
retains PostgreSQL data, anchors and the SecretRef).

Limits:

- **Package update with PostgreSQL state still needs Windows qualification.**
  Manual package replacement can follow the
  [recovery procedure](/install/updating/rollback-and-recovery), but managed
  activation and rollback are not qualified.
- Native Windows does not yet support SQLite ↔ PostgreSQL database port, including
  dry-run, resume, and rollback. The command refuses before creating recovery
  artifacts and leaves existing data and engine selection unchanged. Start with
  fresh PostgreSQL state on Windows, or run the port on Linux/macOS.

### App and node qualification

Remote apps and nodes connect with the Gateway address and pairing credentials.
Only the Gateway host needs the PostgreSQL connection secret. For Android, iPhone
and iPad, generate a setup code with [`openclaw qr`](/cli/qr) using a Gateway URL
the device can reach. On a Mac, use [remote control](/platforms/mac/remote) to
connect to an existing Gateway.

Verified flows: headless node pairing, command invocation and reconnect after a
Gateway restart; browser pairing on the Control UI **Devices** page; Android,
iPhone and iPad setup-code pairing, `device.info`, approvals and reconnect; the
signed macOS app's **On this Mac** setup and **On another computer** remote mode;
and the signed macOS app update from 2026.11.13 to 2026.12.1. If a signed app
update shows **Gateway update needs help**, see
[manual recovery](/platforms/mac/bundled-gateway#manual-recovery).

### Published-stable upgrade qualification

[OpenClaw 2026.11.5](https://www.npmjs.com/package/openclaw/v/2026.11.5) ships
PostgreSQL support for shared state and agent stores. Linux CI installs that
release against PostgreSQL 17, writes a session and transcript, runs the installed
updater with `--no-restart`, and reads the same session and transcript from the
candidate Gateway.

[OpenClaw 2026.10.5](https://www.npmjs.com/package/openclaw/v/2026.10.5) has no
PostgreSQL configuration schema, so a native 2026.10.5-PostgreSQL → current
upgrade is **not applicable**. Users on that version update their SQLite
installation first, then run `openclaw database port --to postgres`. The
2026.10.5 SQLite → current → PostgreSQL 17 path passed with foreground Gateway,
Doctor/status, agent, session and memory continuity, and rollback to the matching
stable SQLite backup. Live model turns and managed service activation were not
part of that run.

Published **2026.11.1** supports PostgreSQL for Workboard only. Its database port
command writes `database.engine: "postgres"` while leaving shared state and agent
data on SQLite. Current config reads preserve that meaning when no
`database.families` overrides exist, shared state contains SQLite state objects,
and Workboard has a PostgreSQL anchor: they expose the equivalent
`database.engine: "sqlite"` with `database.families.workboard.engine: "postgres"`
and log a warning. No database is moved by a config read. Config writes and
scoped database ports record that explicit intent. Empty shared-state files,
PostgreSQL shared-state anchors, and explicit family overrides keep their
configured meaning.

### Performance

PostgreSQL turns run more SQL statements and round trips than the matched SQLite
workload, partly from transaction and advisory-lock work. The shared PostgreSQL
I/O pool reduces process memory but does not reduce server connections or promise
faster queries. Treat these as workload measurements, not a latency SLA; measure
network latency, concurrency and server load for your deployment.

See [Database schemas](/reference/database-schemas) for store ownership and schema
contracts, and [Configuration reference](/gateway/configuration-reference) for
the rest of the Gateway configuration.
