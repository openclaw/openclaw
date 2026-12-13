import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
// Persists short-lived gateway restart intent for supervisor SIGTERM handoff.
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGatewayStartupTiming } from "../commands/gateway-startup-timing.js";
import { gatewayServiceCommandMatchesRoot } from "../daemon/service-layout.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { readGatewayServiceUpdateOriginalRoot } from "../daemon/service-update-authority.js";
import { resolveSystemdServiceName } from "../daemon/systemd-service-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  getFileLockProcessStartTime,
  isPidAlive,
  isPidDefinitelyDead,
} from "../shared/pid-alive.js";
import { artifactPreservingReads } from "../state/artifact-preserving-state-reads.js";
import { runExistingOpenClawStateWriteTransaction } from "../state/openclaw-state-db-existing-write.js";
import { withExistingOpenClawStateDatabaseCurrentReadOnly } from "../state/openclaw-state-db-readonly.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import { prepareOpenClawStateReadSource } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import { sleep } from "../utils/sleep.js";
import { readLockPayloadSync, resolveGatewayLockPaths } from "./gateway-lock.js";
import { readGatewayOwnerLeaseAsync } from "./gateway-owner-lease.js";
import { readGatewayOwnerLeaseFromDatabase } from "./gateway-owner-lease.read.js";
import { tryAcquireGatewayStateOwner } from "./gateway-state-owner.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { resolveOpenClawPackageRoot } from "./openclaw-root.js";
import { resolveIdentityPathViaExistingAncestorSync } from "./path-existence.js";
import { GatewayRestartPreparationError } from "./restart-intent-error.js";
import {
  normalizeRestartIntentReason,
  decodeGatewayRestartIntent,
} from "./restart-intent-payload.js";
import type { GatewayRestartIntent } from "./restart-lifecycle.types.js";
import { spawnPsSync } from "./spawn-ps.js";
import type { EngineConnection } from "./sql-connection.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { extractSqliteTableSchema } from "./sqlite-schema-sql.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationAdmission,
} from "./sqlite-worker-operation-admission.js";

export { normalizeRestartIntentReason } from "./restart-intent-payload.js";
export type { GatewayRestartIntent } from "./restart-lifecycle.types.js";

const GATEWAY_RESTART_INTENT_KEY = "gateway-restart";
const schema = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "gateway_restart_intent", {
  errorMessage: "Gateway restart intent schema markers are missing",
});

const restartLog = createSubsystemLogger("restart");
type GatewayRestartIntentDatabase = Pick<OpenClawStateKyselyDatabase, "gateway_restart_intent">;

type GatewayRestartIntentWriteReceipt = Omit<
  OpenClawStateKyselyDatabase["gateway_restart_intent"],
  "intent_key"
>;

export function writeGatewayRestartIntentSync(opts: {
  env?: NodeJS.ProcessEnv;
  targetPid?: number;
  intent?: GatewayRestartIntent;
  reason?: string;
  onRecorded?: (clear: () => void) => void;
}): boolean {
  const targetPid = asPositiveSafeInteger(opts.targetPid) ?? null;
  if (targetPid === null) {
    return false;
  }
  return writeGatewayRestartIntentForTargetSync(opts, () => targetPid);
}

export type GatewayRestartIntentService = {
  kind: "systemd" | "launchd";
  name: string;
};

export type GatewayRestartIntentLegacyProcess = { pid: number; startTime: number };

/** Prepare installation/native-process evidence; lock identity is resolved again at write admission. */
export async function prepareGatewayRestartIntentLegacyProcess(opts: {
  env: NodeJS.ProcessEnv;
  command: GatewayServiceCommandConfig;
  runtimePid?: number;
  readRuntime: () => Promise<GatewayServiceRuntime>;
  assertCurrent: () => void;
}): Promise<GatewayRestartIntentLegacyProcess | undefined> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  signal?.throwIfAborted();
  opts.assertCurrent();
  try {
    const owner = await readGatewayOwnerLeaseAsync({ env: opts.env, signal });
    opts.assertCurrent();
    if (owner && owner.state !== "dead") {
      return undefined;
    }
    const pid = asPositiveSafeInteger(opts.runtimePid);
    if (pid === undefined || !isPidAlive(pid)) {
      return undefined;
    }
    const startTime = getFileLockProcessStartTime(pid, opts.env);
    if (startTime === null) {
      return undefined;
    }
    const roots = [
      await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url }),
      readGatewayServiceUpdateOriginalRoot(),
    ].filter((root): root is string => Boolean(root));
    const ownership = await Promise.all(
      roots.map((root) => gatewayServiceCommandMatchesRoot(root, opts.command)),
    );
    opts.assertCurrent();
    if (!ownership.includes(true)) {
      return undefined;
    }
    const runtime = await opts.readRuntime();
    opts.assertCurrent();
    signal?.throwIfAborted();
    if (
      runtime.status !== "running" ||
      runtime.pid !== pid ||
      !isPidAlive(pid) ||
      getFileLockProcessStartTime(pid, opts.env) !== startTime
    ) {
      return undefined;
    }
    // Activation can precede publication, leaving no owner or a dead predecessor.
    // Wait for fresh evidence; an unpublished native PID never authorizes a signal.
    const deadline = Date.now() + resolveGatewayStartupTiming().deadlineMs;
    while (true) {
      const published = await readGatewayOwnerLeaseAsync({
        env: opts.env,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      signal?.throwIfAborted();
      opts.assertCurrent();
      if (published && published.state !== "dead") {
        break;
      }
      const legacy = readLegacyGatewayRestartLockSync(opts.env);
      if (
        legacy &&
        !isPidDefinitelyDead(legacy.pid) &&
        (!published || !isLegacyProcessInService(legacy.pid, pid))
      ) {
        break;
      }
      opts.assertCurrent();
      if (
        Date.now() >= deadline ||
        !isPidAlive(pid) ||
        getFileLockProcessStartTime(pid, opts.env) !== startTime
      ) {
        return undefined;
      }
      await sleep(200, signal);
    }
    return { pid, startTime };
  } catch {
    signal?.throwIfAborted();
    // Missing legacy evidence remains a typed serving-owner refusal at admission.
    return undefined;
  } finally {
    opts.assertCurrent();
  }
}

function isLegacyProcessInService(pid: number, mainPid: number): boolean {
  if (pid === mainPid) {
    return true;
  }
  const snapshot = spawnPsSync(["-e", "-o", "pid=", "-o", "ppid="], 1000);
  if (snapshot.error || snapshot.status !== 0) {
    return false;
  }
  const parents = new Map<number, number>();
  for (const line of snapshot.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) {
      parents.set(Number(match[1]), Number(match[2]));
    }
  }
  const seen = new Set<number>();
  let current: number | undefined = pid;
  while (current !== undefined && current > 0 && !seen.has(current)) {
    if (current === mainPid) {
      return true;
    }
    seen.add(current);
    current = parents.get(current);
  }
  return false;
}

// v2026.9.4 publishes gateway.state.lock without a SQLite owner lease. Remove this
// compatibility reader when 2026.9.4 leaves the supported upgrade window.
function readLegacyGatewayRestartLockSync(env: NodeJS.ProcessEnv) {
  const paths = resolveGatewayLockPaths(env);
  const payload = readLockPayloadSync(paths.stateLockPath, true);
  if (!payload) {
    return undefined;
  }
  const pid = asPositiveSafeInteger(payload.pid);
  if (
    pid === undefined ||
    !payload.ownerId ||
    !payload.port ||
    (payload.role !== undefined && payload.role !== "gateway") ||
    typeof payload.startTime !== "number" ||
    !Number.isSafeInteger(payload.startTime) ||
    payload.startTime < 0 ||
    !payload.stateDir ||
    resolveIdentityPathViaExistingAncestorSync(payload.stateDir) !== paths.stateDir ||
    resolveIdentityPathViaExistingAncestorSync(payload.configPath) !==
      resolveIdentityPathViaExistingAncestorSync(paths.configPath)
  ) {
    throw new GatewayRestartPreparationError("serving-owner");
  }
  return { payload, pid, startTime: payload.startTime, lockPath: paths.stateLockPath };
}

/** Called only for stopped native service state while physical cleanup exclusion is held. */
function assertLegacyGatewayStoppedSync(env: NodeJS.ProcessEnv) {
  // Doctor and embedded agents project this lock too. Killed, they leave it behind, and only a
  // Gateway can serve; refusing here strands the stopped service an interrupted update must restart.
  const { role, pid: ownerPid } =
    readLockPayloadSync(resolveGatewayLockPaths(env).stateLockPath, true) ?? {};
  const pid = asPositiveSafeInteger(ownerPid);
  if (role !== undefined && role !== "gateway" && pid !== undefined && isPidDefinitelyDead(pid)) {
    return;
  }
  const legacy = readLegacyGatewayRestartLockSync(env);
  if (!legacy) {
    return;
  }
  const knownDead = () => {
    if (isPidDefinitelyDead(legacy.pid)) {
      return true;
    }
    const startedAt = getFileLockProcessStartTime(legacy.pid, env);
    return startedAt !== null && startedAt !== legacy.startTime;
  };
  if (
    !knownDead() ||
    !isDeepStrictEqual(legacy.payload, readLockPayloadSync(legacy.lockPath, true)) ||
    !knownDead()
  ) {
    throw new GatewayRestartPreparationError("serving-owner");
  }
  // The successor owns stale-file reclamation; this check only proves absence of that owner.
}

function readLegacyGatewayRestartTargetSync(opts: {
  env?: NodeJS.ProcessEnv;
  legacyProcess?: GatewayRestartIntentLegacyProcess;
}): number | undefined {
  const env = opts.env ?? process.env;
  const legacy = readLegacyGatewayRestartLockSync(env);
  if (!legacy) {
    return undefined;
  }
  const native = opts.legacyProcess;
  if (!native) {
    throw new GatewayRestartPreparationError("serving-owner");
  }
  const { payload, pid, startTime, lockPath } = legacy;
  const stillCurrent = () =>
    isPidAlive(pid) &&
    getFileLockProcessStartTime(pid, env) === startTime &&
    isPidAlive(native.pid) &&
    getFileLockProcessStartTime(native.pid, env) === native.startTime;
  if (
    !stillCurrent() ||
    !isLegacyProcessInService(pid, native.pid) ||
    !isDeepStrictEqual(payload, readLockPayloadSync(lockPath, true)) ||
    !stillCurrent()
  ) {
    throw new GatewayRestartPreparationError("serving-owner");
  }
  return pid;
}

/** Native service control keeps its selected service; resolve its serving process at admission. */
export function writeGatewayServiceRestartIntentSync(opts: {
  env?: NodeJS.ProcessEnv;
  service: GatewayRestartIntentService;
  nativeStopped: boolean;
  nativePid?: number;
  legacyProcess?: GatewayRestartIntentLegacyProcess;
  intent?: GatewayRestartIntent;
  reason?: string;
  assertCurrent: (database?: EngineConnection) => void;
  onRecorded?: (clear: () => void) => void;
}): boolean {
  if (opts.nativeStopped) {
    try {
      // A stopped wrapper can still have a serving child or an unpublished startup owner.
      const exclusion = tryAcquireGatewayStateOwner(resolveOpenClawStateSqlitePath(opts.env));
      if (exclusion) {
        try {
          const inactive = exclusion.run(() => {
            // Exclusive stopped-service custody permits one native current read; never copy
            // the database merely to decide whether this admitted repair has work to write.
            const owner = artifactPreservingReads.run(false, () =>
              withExistingOpenClawStateDatabaseCurrentReadOnly(
                ({ db }) => readGatewayOwnerLeaseFromDatabase(db),
                { env: opts.env, allowNativeRead: true },
              ),
            );
            exclusion.assertCurrent();
            opts.assertCurrent();
            if (owner && owner.state !== "dead") {
              return false;
            }
            assertLegacyGatewayStoppedSync(opts.env ?? process.env);
            opts.assertCurrent();
            return true;
          });
          if (inactive) {
            return false;
          }
        } finally {
          // The successor acquires the same process owner during startup.
          exclusion.release();
        }
      }
    } catch {
      opts.assertCurrent();
      throw new GatewayRestartPreparationError("serving-owner");
    }
  }
  const written = writeGatewayRestartIntentForTargetSync(
    opts,
    (db) => {
      let owner: ReturnType<typeof readGatewayOwnerLeaseFromDatabase>;
      let matchesService = false;
      try {
        owner = readGatewayOwnerLeaseFromDatabase(db);
        if (owner === undefined) {
          const legacyPid = readLegacyGatewayRestartTargetSync(opts);
          if (legacyPid !== undefined) {
            return legacyPid;
          }
        }
        const supervisor = owner?.supervisor;
        matchesService =
          owner?.mode === "supervised" &&
          supervisor?.kind === opts.service.kind &&
          supervisor.name !== null &&
          (supervisor.kind === "systemd"
            ? resolveSystemdServiceName({ OPENCLAW_SYSTEMD_UNIT: supervisor.name }) ===
              resolveSystemdServiceName({ OPENCLAW_SYSTEMD_UNIT: opts.service.name })
            : supervisor.name === opts.service.name);
        if (
          owner?.state === "live" &&
          (opts.nativePid === undefined || isLegacyProcessInService(owner.pid, opts.nativePid)) &&
          matchesService
        ) {
          return owner.pid;
        }
      } catch {}
      throw new GatewayRestartPreparationError(
        matchesService &&
          owner?.state === "unknown" &&
          owner.processNamespace === undefined &&
          owner.host === hostname()
          ? "legacy-serving-owner"
          : "serving-owner",
        owner?.host,
      );
    },
    opts.assertCurrent,
  );
  if (!written) {
    throw new GatewayRestartPreparationError("intent-recording");
  }
  return written;
}

function writeGatewayRestartIntentForTargetSync(
  opts: Omit<Parameters<typeof writeGatewayRestartIntentSync>[0], "targetPid">,
  resolveTargetPid: (db: EngineConnection) => number | undefined,
  assertCurrent?: (database?: EngineConnection) => void,
): boolean {
  const env = opts.env ?? process.env;
  try {
    if (!existsSync(resolveOpenClawStateSqlitePath(env))) {
      restartLog.info("skipped gateway restart intent: no existing state database");
      return false;
    }
    const reason = normalizeRestartIntentReason(opts.reason ?? opts.intent?.reason);
    const waitMs =
      typeof opts.intent?.waitMs === "number" &&
      Number.isFinite(opts.intent.waitMs) &&
      opts.intent.waitMs >= 0
        ? Math.floor(opts.intent.waitMs)
        : null;
    // The old Gateway still owns the schema until the restart hands off.
    let owned: GatewayRestartIntentWriteReceipt | undefined;
    const written = runExistingOpenClawStateWriteTransaction(
      ({ db }) => {
        // Coordinator/BEGIN admission can block while the supervised owner changes.
        assertCurrent?.(db);
        const targetPid = asPositiveSafeInteger(resolveTargetPid(db)) ?? null;
        assertCurrent?.(db);
        if (targetPid === null) {
          return false;
        }
        const createdAt = Date.now();
        const stateDb = getNodeSqliteKysely<GatewayRestartIntentDatabase>(db);
        const previous = executeSqliteQueryTakeFirstSync(
          db,
          stateDb
            .selectFrom("gateway_restart_intent")
            .select("updated_at_ms")
            .where("intent_key", "=", GATEWAY_RESTART_INTENT_KEY),
        );
        // Two writes in the same millisecond must still have distinct cleanup ownership.
        const generation = Math.max(createdAt, (previous?.updated_at_ms ?? 0) + 1);
        const row = {
          kind: "gateway-restart",
          pid: targetPid,
          created_at: createdAt,
          reason: reason ?? null,
          force: opts.intent?.force ? 1 : null,
          wait_ms: waitMs,
          updated_at_ms: generation,
        };
        executeSqliteQuerySync(
          db,
          stateDb
            .insertInto("gateway_restart_intent")
            .values({ intent_key: GATEWAY_RESTART_INTENT_KEY, ...row })
            .onConflict((conflict) => conflict.column("intent_key").doUpdateSet(row)),
        );
        owned = row;
        return true;
      },
      { env },
      { schemaSql: schema, operationLabel: "gateway.restart-intent.write" },
    );
    if (written && owned) {
      const receipt = owned;
      opts.onRecorded?.(() => clearGatewayRestartIntentSync(env, receipt));
    }
    return written;
  } catch (err) {
    // Revoked native control authority must not become a best-effort storage warning.
    assertCurrent?.();
    if (err instanceof GatewayRestartPreparationError) {
      throw err;
    }
    restartLog.warn(`failed to write gateway restart intent: ${String(err)}`);
    return false;
  }
}

export function clearGatewayRestartIntentSync(
  env: NodeJS.ProcessEnv = process.env,
  owned?: GatewayRestartIntentWriteReceipt,
): void {
  try {
    runExistingOpenClawStateWriteTransaction(
      ({ db }) => {
        const stateDb = getNodeSqliteKysely<GatewayRestartIntentDatabase>(db);
        let removal = stateDb
          .deleteFrom("gateway_restart_intent")
          .where("intent_key", "=", GATEWAY_RESTART_INTENT_KEY);
        if (owned) {
          // Published writers do not increment same-millisecond timestamps. Compare
          // their complete payload too, so their successor request remains theirs.
          removal = removal
            .where("kind", "=", owned.kind)
            .where("pid", "=", owned.pid)
            .where("created_at", "=", owned.created_at)
            .where("reason", owned.reason === null ? "is" : "=", owned.reason)
            .where("force", owned.force === null ? "is" : "=", owned.force)
            .where("wait_ms", owned.wait_ms === null ? "is" : "=", owned.wait_ms)
            .where("updated_at_ms", "=", owned.updated_at_ms);
        }
        executeSqliteQuerySync(db, removal);
      },
      { env },
      { schemaSql: schema, operationLabel: "gateway.restart-intent.clear" },
    );
  } catch (err) {
    restartLog.warn(`failed to clear gateway restart intent: ${String(err)}`);
  }
}

/** Consume the exact row once, after the shared writer's earlier accepted work. */
export function prepareGatewayRestartIntentConsumption(
  env: NodeJS.ProcessEnv = process.env,
  now?: number,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): () => Promise<GatewayRestartIntent | null> {
  const source = prepareOpenClawStateReadSource({ path: resolveOpenClawStateSqlitePath(env), env });
  return async () => {
    const context = source.workerContext();
    const check = () => {
      signal?.throwIfAborted();
      context.admission.assertCurrent();
      assertCurrent?.();
    };
    let admission: SqliteWorkerOperationAdmission | undefined;
    let row: unknown;
    try {
      row = await runOpenClawStateWorkerOperation(
        context,
        (scope) => scope.execute({ type: "restartLifecycle.consumeIntent", input: undefined }),
        {
          existingOnly: true,
          signal,
          assertCurrent: check,
          createAdmission: () => {
            admission = createSqliteWorkerOperationAdmission((_request, grant) => {
              check();
              grant();
            });
            return { admission, nativeLocations: [context.admission.databasePath] };
          },
        },
      );
    } catch (error) {
      // Native COMMIT can precede a lost ordinary reply. Never replay the consume.
      const receipt = admission?.committed?.facts;
      if (!isRecord(receipt) || receipt.kind !== "restart-intent-consumed") {
        throw error;
      }
      row = receipt.row;
    }
    check();
    return decodeGatewayRestartIntent(row, process.pid, now ?? Date.now());
  };
}
