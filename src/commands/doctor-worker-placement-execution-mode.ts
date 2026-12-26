import {
  expressionBuilder,
  sql,
  type Expression,
  type ExpressionBuilder,
  type RawBuilder,
  type SqlBool,
} from "kysely";
import { tryResolveConfiguredAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEVICE_WORKER_PROVIDER_ID } from "../gateway/worker-environments/device-provider-identity.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  jsonFirstStringValue,
  jsonNativeFieldsValid,
  jsonSetPath,
  jsonType,
} from "../infra/database-engine/json-values.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";

type MigrationDatabase = Pick<StateDatabase, "worker_session_placements" | "worker_environments">;
type PlacementBuilder = ExpressionBuilder<MigrationDatabase, "worker_session_placements">;
type EnvironmentBuilder = ExpressionBuilder<MigrationDatabase, "worker_environments">;
type EnvironmentPredicate = (eb: EnvironmentBuilder) => Expression<SqlBool>;
type MigrationConnection = Parameters<typeof jsonFirstStringValue>[0];

const LEGACY_EXECUTION_MODE = "worker-turn";
const UNSETTLED_ENVIRONMENT_STATES = ["requested", "provisioning"];
const SKIPPED_AT_START = ["local", "reclaimed", "failed"] as const;

type RemoteExecProviderResolver = (providerIds: readonly string[]) => Promise<ReadonlySet<string>>;

function pluginRemoteExecProviders(config: OpenClawConfig): RemoteExecProviderResolver {
  return async (providerIds) => {
    const [{ loadPluginManifestRegistryCore }, { loadPluginRegistryHandle }, manifest, registry] =
      await Promise.all([
        import("../plugins/manifest-registry.js"),
        import("../plugins/loader.js"),
        import("../plugins/worker-provider-manifest.js"),
        import("../plugins/worker-provider-registry.js"),
      ]);
    const workspaceDir = tryResolveConfiguredAgentWorkspaceDir(config);
    const manifestRegistry = loadPluginManifestRegistryCore({ config, workspaceDir });
    const wanted = new Set(providerIds);
    const onlyPluginIds = manifestRegistry.plugins
      .filter((plugin) => manifest.manifestOwnsWorkerProvider(plugin, wanted))
      .map((plugin) => plugin.id);
    if (onlyPluginIds.length === 0) {
      return new Set();
    }
    const loaded = loadPluginRegistryHandle({
      config,
      registrationConfigOrigin: config,
      manifestRegistry,
      workspaceDir,
      onlyPluginIds,
    });
    return new Set(
      providerIds.filter((id) =>
        registry
          .resolveWorkerProvider(loaded, id)
          ?.supportedExecutionModes?.includes("remote-exec"),
      ),
    );
  };
}

function environmentPinnedByClaim(environmentId: Expression<string | null>): Expression<SqlBool> {
  const eb = expressionBuilder<MigrationDatabase>();
  return eb.exists(
    eb
      .selectFrom("worker_session_placements as claimed")
      .select((inner) => inner.lit(1).as("one"))
      .where("claimed.environment_id", "=", environmentId)
      .where("claimed.turn_claim_owner", "is not", null)
      .where((inner) =>
        inner.or([
          inner("claimed.execution_mode", "=", LEGACY_EXECUTION_MODE),
          inner("claimed.execution_mode", "is", null),
        ]),
      ),
  );
}

function environmentHeld(
  environmentId: Expression<string | null>,
  hasEnvironments: boolean,
): Expression<SqlBool> {
  const pinned = environmentPinnedByClaim(environmentId);
  if (!hasEnvironments) {
    return pinned;
  }
  const eb = expressionBuilder<MigrationDatabase>();
  return eb.or([
    pinned,
    eb.exists(
      eb
        .selectFrom("worker_environments as pending")
        .select((inner) => inner.lit(1).as("one"))
        .where("pending.environment_id", "=", environmentId)
        .where("pending.state", "in", UNSETTLED_ENVIRONMENT_STATES),
    ),
  ]);
}

const legacyPlacement = (eb: PlacementBuilder) =>
  eb.or([eb("execution_mode", "=", LEGACY_EXECUTION_MODE), eb("execution_mode", "is", null)]);

const migratablePlacement =
  (hasEnvironments: boolean, refusedOnly: boolean, providers?: readonly string[]) =>
  (eb: PlacementBuilder) =>
    eb.and([
      ...(refusedOnly ? [eb("state", "not in", SKIPPED_AT_START)] : []),
      eb("turn_claim_owner", "is", null),
      legacyPlacement(eb),
      eb.or([
        eb("environment_id", "is", null),
        eb.and([
          eb.not(
            environmentHeld(eb.ref("worker_session_placements.environment_id"), hasEnvironments),
          ),
          ...(providers && hasEnvironments
            ? [
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("worker_environments as held")
                      .select((inner) => inner.lit(1).as("one"))
                      .where(
                        "held.environment_id",
                        "=",
                        eb.ref("worker_session_placements.environment_id"),
                      )
                      .where("held.provider_id", "not in", providers),
                  ),
                ),
              ]
            : []),
        ]),
      ]),
    ]);

// The environment reader's own shape check (assertWorkerProfileSnapshot): a
// non-empty JSON object. Validity fences every native JSON access so a bad row
// can never raise and roll back the run on either engine.
function readableSnapshot(db: MigrationConnection, value: Expression<string>): RawBuilder<SqlBool> {
  const nonEmpty = isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: jsonb equality ignores whitespace and member order. */ sql`${value}::jsonb <> '{}'::jsonb`
    : /* kysely-allow-raw: json() minifies, so any empty object reads as {}. */ sql`json(${value}) <> '{}'`;
  return /* kysely-allow-raw: CASE fences native decoding behind the validity check. */ sql<SqlBool>`CASE WHEN ${jsonNativeFieldsValid(db, value)} THEN (${jsonType(db, value)} = 'object' AND ${nonEmpty}) ELSE ${sql.lit(false)} END`;
}

// A snapshot without executionMode reads as worker-turn, so it moves with the
// legacy placement this run migrates; other snapshots need the explicit mode.
const migratableEnvironment =
  (db: MigrationConnection, refusedOnly: boolean, providers?: readonly string[]) =>
  (eb: EnvironmentBuilder) => {
    const mode = jsonFirstStringValue(db, eb.ref("profile_snapshot_json"), ["executionMode"]);
    const attached = eb(
      "environment_id",
      "in",
      eb
        .selectFrom("worker_session_placements")
        .select("worker_session_placements.environment_id")
        .where(migratablePlacement(true, refusedOnly, providers)),
    );
    return eb.and([
      ...(providers ? [eb("provider_id", "in", providers)] : []),
      ...(refusedOnly ? [attached] : []),
      eb.or([
        eb(mode, "=", LEGACY_EXECUTION_MODE),
        eb.and([
          readableSnapshot(db, eb.ref("profile_snapshot_json")),
          eb(mode, "is", null),
          attached,
        ]),
      ]),
      eb("state", "not in", UNSETTLED_ENVIRONMENT_STATES),
      eb.not(environmentPinnedByClaim(eb.ref("worker_environments.environment_id"))),
    ]);
  };

const malformedEnvironment =
  (db: MigrationConnection): EnvironmentPredicate =>
  (eb) =>
    eb.not(readableSnapshot(db, eb.ref("profile_snapshot_json")));

type InspectedRows = { work: number; malformed: number; providers: string[]; held: string[] };
const NO_ROWS: InspectedRows = { work: 0, malformed: 0, providers: [], held: [] };

async function inspectRows(env: NodeJS.ProcessEnv, refusedOnly = false): Promise<InspectedRows> {
  const counts = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }): InspectedRows => {
      if (!tableExists(db, "worker_session_placements")) {
        return NO_ROWS;
      }
      const hasEnvironments = tableExists(db, "worker_environments");
      const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
      const refused = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("worker_session_placements")
          .select("session_key")
          .select((eb) => eb.not(migratablePlacement(hasEnvironments, refusedOnly)(eb)).as("held"))
          .where("state", "not in", refusedOnly ? SKIPPED_AT_START : ["local"])
          .where(legacyPlacement),
      ).rows;
      if (refusedOnly && refused.length === 0) {
        return NO_ROWS;
      }
      const placements = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("worker_session_placements")
          .select((eb) => eb.fn.countAll<number | bigint>().as("count"))
          .where(migratablePlacement(hasEnvironments, refusedOnly)),
      ).rows[0]!.count;
      const environmentCount = (predicate: EnvironmentPredicate) =>
        hasEnvironments
          ? (normalizeSqliteNumber(
              executeSqliteQuerySync(
                db,
                kysely
                  .selectFrom("worker_environments")
                  .select((eb) => eb.fn.countAll<number | bigint>().as("count"))
                  .where(predicate),
              ).rows[0]!.count,
            ) ?? 0)
          : 0;
      const providers = hasEnvironments
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("worker_environments")
              .select("provider_id")
              .distinct()
              .where((eb) =>
                eb.or([
                  eb(
                    "environment_id",
                    "in",
                    eb
                      .selectFrom("worker_session_placements")
                      .select("worker_session_placements.environment_id")
                      .where(migratablePlacement(hasEnvironments, refusedOnly)),
                  ),
                  migratableEnvironment(db, refusedOnly)(eb),
                ]),
              ),
          ).rows.map((entry) => entry.provider_id)
        : [];
      return {
        held: refused.filter((entry) => entry.held).map((entry) => entry.session_key),
        work:
          (normalizeSqliteNumber(placements) ?? 0) +
          environmentCount(migratableEnvironment(db, refusedOnly)),
        malformed: refusedOnly ? 0 : environmentCount(malformedEnvironment(db)),
        providers,
      };
    },
    { env },
  );
  return counts ?? NO_ROWS;
}

function withWarnings(
  changes: string[],
  { malformed, held }: InspectedRows,
  unsupported: readonly string[] = [],
  blocked: readonly string[] = [],
): MigrationMessages {
  const warnings = [
    ...(held.length > 0
      ? [
          `Left chat(s) ${held.join(", ")} unchanged: a reply or machine setup from before the update is not finished. Leave the Gateway running so it can settle or cancel that work; if the chat's machine is offline, connect it. Then restart the Gateway.`,
        ]
      : []),
    ...(malformed > 0
      ? [
          `Left ${malformed} worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.`,
        ]
      : []),
    ...(unsupported.length > 0
      ? [
          `Left worker placements on provider(s) ${unsupported.join(", ")} at execution_mode worker-turn: the provider is not installed or does not support remote-exec, which OpenClaw sessions now require. Update or enable the provider plugin and run openclaw doctor --fix again, or move those sessions to the Gateway or another device.${blocked.length > 0 ? ` Affected chat(s): ${blocked.join(", ")}.` : ""}`,
        ]
      : []),
  ];
  return warnings.length > 0
    ? { changes, warnings, warningDisposition: "recoverable" }
    : { changes, warnings: [] };
}

export async function hasWorkerPlacementExecutionModeWork(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return (await inspectRows(env)).work > 0;
}

export async function migrateWorkerPlacementExecutionMode(
  env: NodeJS.ProcessEnv,
  options: {
    config: OpenClawConfig;
    refusedOnly?: boolean;
    resolveRemoteExecProviders?: RemoteExecProviderResolver;
  },
): Promise<MigrationMessages> {
  const { refusedOnly = false } = options;
  const inspected = await inspectRows(env, refusedOnly);
  if (inspected.work === 0) {
    return withWarnings([], inspected);
  }
  const pluginProviders = inspected.providers.filter((id) => id !== DEVICE_WORKER_PROVIDER_ID);
  let confirmed: ReadonlySet<string> = new Set();
  if (pluginProviders.length > 0) {
    try {
      confirmed = await (
        options.resolveRemoteExecProviders ?? pluginRemoteExecProviders(options.config)
      )(pluginProviders);
    } catch {
      confirmed = new Set();
    }
  }
  const providers = [
    DEVICE_WORKER_PROVIDER_ID,
    ...pluginProviders.filter((id) => confirmed.has(id)),
  ];
  const unsupported = pluginProviders.filter((id) => !confirmed.has(id)).toSorted();
  const rewritten = withEngineStoreAdmission(() =>
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
        const hasEnvironments = tableExists(db, "worker_environments");
        // Snapshots first: a mode-less snapshot matches only while its placement is still legacy.
        const environments = hasEnvironments
          ? executeSqliteQuerySync(
              db,
              kysely
                .updateTable("worker_environments")
                .set((eb) => ({
                  profile_snapshot_json: jsonSetPath(
                    db,
                    eb.ref("profile_snapshot_json"),
                    eb.val("$.executionMode"),
                    eb.val("remote-exec"),
                  ),
                }))
                .where(migratableEnvironment(db, refusedOnly, providers)),
            ).numAffectedRows
          : 0;
        const update = () =>
          kysely
            .updateTable("worker_session_placements")
            .set({ execution_mode: "remote-exec" })
            .where(migratablePlacement(hasEnvironments, refusedOnly, providers));
        const workerTurn = executeSqliteQuerySync(
          db,
          update().where("execution_mode", "=", "worker-turn"),
        ).numAffectedRows;
        const unset = executeSqliteQuerySync(
          db,
          update().where("execution_mode", "is", null),
        ).numAffectedRows;
        return {
          workerTurn: Number(workerTurn),
          unset: Number(unset),
          environments: Number(environments),
          blocked: executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("worker_session_placements")
              .select("session_key")
              .where(migratablePlacement(hasEnvironments, refusedOnly)),
          ).rows.map((entry) => entry.session_key),
        };
      },
      { env },
      { operationLabel: "doctor.worker-placement-execution-mode" },
    ),
  );
  return withWarnings(
    [
      ...(rewritten.workerTurn > 0
        ? [
            `Moved ${rewritten.workerTurn} unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.`,
          ]
        : []),
      ...(rewritten.unset > 0
        ? [
            `Moved ${rewritten.unset} unclaimed worker session placement(s) without an execution_mode to remote-exec.`,
          ]
        : []),
      ...(rewritten.environments > 0
        ? [
            `Moved ${rewritten.environments} worker environment profile snapshot(s) to execution mode remote-exec.`,
          ]
        : []),
    ],
    inspected,
    unsupported,
    rewritten.blocked,
  );
}
