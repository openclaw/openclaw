import { z } from "zod";
import { resolveConfigPathCandidate } from "../config/paths.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import type { DatabaseEngineId } from "../infra/database-engine/types.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolveNodeServiceIdentityEnvironment } from "./constants.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import {
  completeUnshippedDaemonRuntimePinMigration,
  daemonRuntimePinMigrationSourcesMatch,
  readDaemonRuntimePinValue,
  readDaemonRuntimePinMigrationReceipt,
  withDaemonRuntimePinStore,
  type DaemonRuntimePinDatabase,
} from "./runtime-pin-store.js";
import type { DaemonRuntimePinSnapshot, DaemonRuntimePinUpdate } from "./runtime-pin-types.js";
import { resolveTaskName } from "./schtasks-layout.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import {
  resolveManagedGatewayServiceCommand,
  type GatewayServiceCommandConfig,
} from "./service-types.js";
import { resolveSystemdServiceName } from "./systemd-service-files.js";

const pinSchema = z.object({
  runtime: z.enum(["node", "bun", "standalone"]),
  path: z.string().min(1),
});
const recordSchema = z.object({ version: z.literal(1), pin: pinSchema, definition: z.string() });

type PinScope = { kind: "gateway" | "node"; env: NodeJS.ProcessEnv };
function resolveKey({ kind, env }: PinScope) {
  const nativeEnv =
    kind === "node" ? { ...env, ...resolveNodeServiceIdentityEnvironment(env) } : env;
  const name =
    process.platform === "darwin"
      ? resolveLaunchAgentLabel(nativeEnv)
      : process.platform === "win32"
        ? resolveTaskName(nativeEnv).toLowerCase()
        : resolveSystemdServiceName(nativeEnv);
  return `daemon-runtime-pin:${sha256Hex(JSON.stringify([kind, process.platform, name, resolveConfigPathCandidate(env)]))}`;
}
const migrationPending = new Map<string, boolean>();
export function readDaemonRuntimePinMigrationPending(
  env: NodeJS.ProcessEnv,
  stateEngine?: DatabaseEngineId,
): boolean {
  if (completeUnshippedDaemonRuntimePinMigration(env, stateEngine)) {
    return false;
  }
  const source = resolveOpenClawStateSqlitePath(env);
  if (!migrationPending.has(source)) {
    const receipt = readDaemonRuntimePinMigrationReceipt(env);
    migrationPending.set(
      source,
      !receipt ||
        (receipt.source_state !== "none/unshipped" &&
          !daemonRuntimePinMigrationSourcesMatch(receipt.source_state, source)),
    );
  }
  return migrationPending.get(source) ?? false;
}

/**
 * Copy legacy pins under native service custody, without shared-state custody: a serving
 * Gateway may own that database. Local startup can supply the pin source engine before
 * resolving connection secrets.
 */
export function withDaemonRuntimePinMigration<T>(
  env: NodeJS.ProcessEnv,
  read: () => T,
  stateEngine?: DatabaseEngineId,
): Promise<T> {
  return withGatewayServiceOperationLock(env, async () => {
    if (readDaemonRuntimePinMigrationPending(env, stateEngine)) {
      const { copyDaemonRuntimePins } =
        await import("../infra/state-migrations.daemon-runtime-pins.js");
      copyDaemonRuntimePins(env);
      migrationPending.set(resolveOpenClawStateSqlitePath(env), false);
    }
    return read();
  });
}

function readPinValue(scope: PinScope): unknown {
  if (readDaemonRuntimePinMigrationPending(scope.env)) {
    throw new Error("Runtime pin migration pending; run openclaw doctor.");
  }
  const key = resolveKey(scope);
  return withDaemonRuntimePinStore(scope.env, false, (db) => readDaemonRuntimePinValue(db, key));
}

function revision(value: unknown): string {
  return sha256Hex(JSON.stringify(value ?? null));
}
function definition(
  command: GatewayServiceCommandConfig | null,
  restoreLauncher?: string,
): string | undefined {
  const managed = resolveManagedGatewayServiceCommand(command);
  if (!managed) {
    return undefined;
  }
  let args = managed.programArguments;
  if (restoreLauncher) {
    const { position: entry } = resolveRuntimeScriptPosition(args);
    if (typeof entry !== "number") {
      return undefined;
    }
    args = args.with(entry, restoreLauncher);
  }
  return sha256Hex(JSON.stringify([args, managed.workingDirectory ?? null]));
}

/** Missing definitions have no live pin. An altered definition must be intentionally re-pinned. */
export function readDaemonRuntimePin(
  scope: PinScope,
  command: GatewayServiceCommandConfig | null,
): DaemonRuntimePinSnapshot {
  return readDaemonRuntimePinForInstall(scope, command, false);
}

export function readDaemonRuntimePinForInstall(
  scope: PinScope,
  command: GatewayServiceCommandConfig | null,
  explicit: boolean,
  restoreLauncher?: string,
): DaemonRuntimePinSnapshot {
  const value = readPinValue(scope);
  const snapshot: DaemonRuntimePinSnapshot = {
    revision: revision(value),
    stored: value !== undefined,
    definition: definition(command),
  };
  if (explicit || value === undefined || !command) {
    return snapshot;
  }
  const record = recordSchema.parse(value);
  if (record.definition !== snapshot.definition) {
    if (!restoreLauncher || record.definition !== definition(command, restoreLauncher)) {
      throw new Error(
        "Managed service changed since its runtime pin was saved. Reinstall with an explicit --runtime or --runtime-path to select runtime intent.",
      );
    }
    snapshot.recoveredDefinition = record.definition;
  }
  return { ...snapshot, pin: record.pin };
}

export function matchesRecoveredDaemonRuntimePin(
  expected: DaemonRuntimePinSnapshot,
  planned: GatewayServiceCommandConfig,
): boolean {
  return !expected.recoveredDefinition || expected.recoveredDefinition === definition(planned);
}

/** Called while holding the native service operation lock, before any service side effect. */
export function assertDaemonRuntimePinCurrent(
  scope: PinScope,
  expected: DaemonRuntimePinSnapshot,
): void {
  if (revision(readPinValue(scope)) !== expected.revision) {
    throw new Error("Runtime pin changed during service planning; rerun the install.");
  }
}

/** The native definition is verified by the caller; the synchronous transaction rejects stale writes. */
export function commitDaemonRuntimePin(
  scope: PinScope,
  update: DaemonRuntimePinUpdate,
  command: GatewayServiceCommandConfig | null,
): void {
  const key = resolveKey(scope);
  if (!update.pin && update.expected.revision === revision(undefined)) {
    assertDaemonRuntimePinCurrent(scope, update.expected);
    return;
  }
  const binding = definition(command);
  if (update.pin && !binding) {
    throw new Error("Cannot save a runtime pin without a managed service definition.");
  }
  withDaemonRuntimePinStore(scope.env, true, (db) => {
    if (revision(readDaemonRuntimePinValue(db, key)) !== update.expected.revision) {
      throw new Error(
        "Runtime pin changed before persistence; service may have changed, rerun install with an explicit runtime selection.",
      );
    }
    const store = getNodeSqliteKysely<DaemonRuntimePinDatabase>(db);
    const row = update.pin
      ? {
          state_key: key,
          value_json: JSON.stringify({
            version: 1,
            pin: pinSchema.parse(update.pin),
            definition: binding,
          }),
          updated_at_ms: Date.now(),
        }
      : undefined;
    executeSqliteQuerySync(
      db,
      row
        ? store
            .insertInto("daemon_runtime_pins")
            .values(row)
            .onConflict((conflict) => conflict.column("state_key").doUpdateSet(row))
        : store.deleteFrom("daemon_runtime_pins").where("state_key", "=", key),
    );
  });
}

export function assertDaemonRuntimePinDefinition(
  expected: GatewayServiceCommandConfig,
  actual: GatewayServiceCommandConfig | null,
): void {
  if (definition(expected) !== definition(actual)) {
    throw new Error(
      "Managed service readback differs from the runtime pin plan; pin metadata was not changed.",
    );
  }
}

/** Revalidate the inspected managed definition after acquiring native mutation custody. */
export function assertDaemonRuntimePinPlan(
  expected: DaemonRuntimePinSnapshot,
  command: GatewayServiceCommandConfig | null,
): void {
  if (expected.definition !== definition(command)) {
    throw new Error("Managed service changed during runtime pin planning; rerun the install.");
  }
}
