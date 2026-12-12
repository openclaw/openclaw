import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  cloneEnvWithPlatformSemantics,
  resetPublishedConfigRuntimeEnv,
} from "../../config/config-env-vars.js";
// Gateway config selection and guards that precede shared CLI state preparation.
import { ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV } from "../../config/future-version-guard.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../../config/gateway-env-selection.js";
import { CONFIG_AUDIT_STORE_LABEL } from "../../config/io.audit.js";
import { resolveStateDir } from "../../config/paths.js";
import { describeConfigSnapshotInputChange } from "../../config/snapshot-inputs.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import {
  clearFsSafeEnvFallback,
  fsSafeEnvInput,
  normalizeFsSafeNativeEnv,
} from "../../infra/fs-safe-env.js";
import { applyProcessEnvKeys } from "../../infra/process-env.js";
import { detectRespawnSupervisor } from "../../infra/supervisor-markers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ExitError, type RuntimeEnv } from "../../runtime.js";
import {
  withArtifactPreservingStateReads,
  withLiveStateReads,
} from "../../state/artifact-preserving-state-reads.js";
import { replayInterruptedStateUpgrade } from "../../state/state-upgrade-replay.js";
import { formatCliCommand } from "../command-format.js";
import { measureGatewayBootstrapStep, recordGatewayBootstrapStep } from "../startup-trace.js";
import type { GatewayRunPreBootstrapOptions } from "./future-config-guard.js";
import { enforceGatewayRunFutureConfigGuard } from "./future-config-guard.js";
import {
  findGatewayRunFlagError,
  type GatewayRunFlagOpts,
  refuseGatewayRunOption,
} from "./run-flag-checks.js";
import type { GatewayRunOpts } from "./run-options.js";
import { getGatewayRunRuntimeHooks } from "./runtime-hooks.js";

type GatewayRunGuardParams = {
  opts: GatewayRunPreBootstrapOptions &
    GatewayRunFlagOpts &
    Pick<GatewayRunOpts, "allowUnconfigured" | "dev">;
  runtime: RuntimeEnv;
};

type GatewayRunEnvironmentSelection = {
  after: Record<string, string | undefined>;
  before: Record<string, string | undefined>;
};

type PreparedGatewayRunReset = {
  selectionEnvironment: Record<string, string | undefined>;
  selectionSignature: string;
  snapshot: ConfigFileSnapshot;
};

let selectedGatewayRunEnvironment: GatewayRunEnvironmentSelection | undefined;
let appliedGatewayRunConfigEnvironment: GatewayRunEnvironmentSelection | undefined;
let preparedGatewayRunBootstrap:
  | (Pick<GatewayRunOpts, "allowUnconfigured" | "dev"> & {
      snapshot: ConfigFileSnapshot;
      pruneRecoveryImages?: import("../../state/state-upgrade-restore.js").StateUpgradeRecoveryCleanup;
    })
  | undefined;
let preparedGatewayRunReset: PreparedGatewayRunReset | undefined;
let gatewayRunTargetSelectedByConfig = false;

export function getGatewayStartGuardErrors(params: {
  allowUnconfigured?: boolean;
  configExists: boolean;
  mode: string | undefined;
}): string[] {
  if (
    (params.allowUnconfigured ?? preparedGatewayRunBootstrap?.allowUnconfigured) ||
    params.mode === "local" ||
    (!params.configExists && preparedGatewayRunBootstrap?.dev)
  ) {
    return [];
  }
  if (!params.configExists) {
    return [
      `Missing config. Run \`${formatCliCommand("openclaw setup")}\` or set gateway.mode=local (or pass --allow-unconfigured).`,
    ];
  }
  return [
    params.mode === undefined
      ? [
          "Gateway start blocked: existing config is missing gateway.mode.",
          "Treat this as suspicious or clobbered config.",
          `Re-run \`${formatCliCommand("openclaw onboard --mode local")}\` or \`${formatCliCommand("openclaw setup")}\`, set gateway.mode=local manually, or pass --allow-unconfigured.`,
        ].join(" ")
      : `Gateway start blocked: set gateway.mode=local (current: ${params.mode}) or pass --allow-unconfigured.`,
    `Config write audit: ${CONFIG_AUDIT_STORE_LABEL}`,
  ];
}

async function pinGatewayRunRuntimePaths(): Promise<void> {
  const [{ pinRuntimePaths }, { pinConfigDir }] = await Promise.all([
    import("../../config/paths.js"),
    import("../../utils.js"),
  ]);
  pinRuntimePaths(process.env);
  pinConfigDir(process.env);
}

const GATEWAY_RESET_SELECTION_ENV_KEYS = new Set([
  ...GATEWAY_CONFIG_SELECTION_ENV_KEYS,
  "OPENCLAW_PROFILE",
  "OPENCLAW_WORKSPACE_DIR",
]);

function resolveGatewayConfigSelectionSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([...GATEWAY_CONFIG_SELECTION_ENV_KEYS].map((key) => [key, env[key]]));
}

function snapshotGatewayConfigSelectionEnvironment(
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  return Object.fromEntries([...GATEWAY_CONFIG_SELECTION_ENV_KEYS].map((key) => [key, env[key]]));
}

function resolveInvocationDestructiveOverride(): string | undefined {
  if (process.env.OPENCLAW_SERVICE_MARKER?.trim()) {
    delete process.env[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV];
    return undefined;
  }
  return process.env[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV];
}

function applyInvocationDestructiveOverride(value: string | undefined): void {
  if (process.env.OPENCLAW_SERVICE_MARKER?.trim() || value === undefined) {
    delete process.env[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV];
  } else {
    process.env[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV] = value;
  }
}

function restoreGatewayEnvChanges(params: {
  before: Record<string, string | undefined>;
  after: Record<string, string | undefined>;
  preservedKeys?: ReadonlySet<string>;
}): void {
  clearFsSafeEnvFallback(process.env);
  const keys = new Set([...Object.keys(params.before), ...Object.keys(params.after)]);
  for (const key of keys) {
    const preservedKey = process.platform === "win32" ? key.toUpperCase() : key;
    if (params.preservedKeys?.has(preservedKey)) {
      continue;
    }
    if (params.before[key] === params.after[key] || process.env[key] !== params.after[key]) {
      continue;
    }
    const previous = params.before[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
  normalizeFsSafeNativeEnv(process.env);
}

function restoreSupersededGatewaySelectionEnv(params: {
  beforeCurrentPass: Record<string, string | undefined>;
  environmentSelection?: GatewayRunEnvironmentSelection;
}): void {
  restoreGatewayEnvChanges({
    before: params.beforeCurrentPass,
    after: { ...fsSafeEnvInput(process.env) },
    preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
  });
  if (params.environmentSelection) {
    // Remove only values introduced by the early selection phase. Later mutations such as
    // managed-proxy env differ from the recorded after-snapshot and remain intact.
    restoreGatewayEnvChanges({
      before: params.environmentSelection.before,
      after: params.environmentSelection.after,
      preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
    });
  }
}

function restoreAppliedGatewayRunConfigEnvironment(preserveSelection = true): void {
  const applied = appliedGatewayRunConfigEnvironment;
  appliedGatewayRunConfigEnvironment = undefined;
  if (!applied) {
    return;
  }
  restoreGatewayEnvChanges({
    before: applied.before,
    after: applied.after,
    ...(preserveSelection ? { preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS } : {}),
  });
}

async function readGuardedGatewayRunConfig(
  params: GatewayRunGuardParams,
): Promise<ConfigFileSnapshot | null> {
  const { createConfigIO } = await measureGatewayBootstrapStep(
    "cli.environment.config-import",
    () => import("../../config/io.factory.js"),
  );
  return await withLiveStateReads(() =>
    withArtifactPreservingStateReads(async () => {
      const current = await measureGatewayBootstrapStep("cli.environment.config-read", () =>
        createConfigIO({
          env: cloneEnvWithPlatformSemantics(process.env),
          observe: false,
          pluginValidation: "core-only",
          measure: (name, run) => measureGatewayBootstrapStep(`cli.environment.${name}`, run),
        }).readConfigFileSnapshot(),
      );
      const guard = (snapshot: ConfigFileSnapshot) =>
        enforceGatewayRunFutureConfigGuard({ ...params, snapshot });
      if (!(await guard(current))) {
        return null;
      }
      const recovery = await measureGatewayBootstrapStep("cli.environment.config-recovery", () =>
        createConfigIO({
          configPath: current.path,
          env: cloneEnvWithPlatformSemantics(process.env),
          observe: false,
          pluginValidation: "core-only",
          measure: (name, run) => measureGatewayBootstrapStep(`cli.environment.${name}`, run),
        }).prepareConfigRecovery(current),
      );
      return recovery ? ((await guard(recovery.snapshot)) ? recovery.snapshot : null) : current;
    }),
  );
}

function describeGatewayRunConfigChange(
  expected: ConfigFileSnapshot,
  current: ConfigFileSnapshot,
  {
    currentValidatesPlugins,
    ...options
  }: { allowPathChange?: boolean; currentValidatesPlugins?: boolean } = {},
): string | undefined {
  // Selection checks only the core schema. When `current` also checked plugin schemas, the same
  // authored config can fail them without changing; the config guard then names each issue.
  const failsPluginSchemas = currentValidatesPlugins === true && expected.valid && !current.valid;
  return current.valid !== expected.valid && !failsPluginSchemas
    ? "config validity changed"
    : describeConfigSnapshotInputChange(expected, current, {
        ...options,
        // Invalid reset admission pins the selected target and authored revision.
        compareResolvedConfig: current.valid,
      });
}

function resolveGatewayConfigSelectionDeclarationSignature(
  entries: Record<string, string>,
): string {
  const normalized = new Map(
    Object.entries(entries).map(([key, value]) => [key.toUpperCase(), value]),
  );
  return JSON.stringify(
    [...GATEWAY_CONFIG_SELECTION_ENV_KEYS].map((key) => [key, normalized.get(key)]),
  );
}

async function createGatewayRunConfigEnvApplier(reset = false) {
  const [{ applyConfigEnvVars }, { normalizeEnv }, { normalizeStateDirEnv }] = await Promise.all([
    import("../../config/config-env-vars.js"),
    import("../../infra/env.js"),
    import("../../config/paths.js"),
  ]);
  return (snapshot: ConfigFileSnapshot, invocationDestructiveOverride?: string) => {
    restoreAppliedGatewayRunConfigEnvironment(!reset);
    if (snapshot.valid && !reset) {
      const envBeforeApply = { ...fsSafeEnvInput(process.env) };
      applyConfigEnvVars(snapshot.sourceConfig, process.env);
      normalizeStateDirEnv(process.env);
      normalizeEnv();
      appliedGatewayRunConfigEnvironment = {
        before: envBeforeApply,
        after: { ...fsSafeEnvInput(process.env) },
      };
    }
    applyInvocationDestructiveOverride(invocationDestructiveOverride);
  };
}

async function collectManagedAuthEnvReferences(params: {
  snapshot: ConfigFileSnapshot;
  runtime: RuntimeEnv;
  managedKeys: ReadonlySet<string>;
  phase: "sqlite" | "postgres";
}): Promise<ReadonlySet<string> | undefined> {
  const { resolveDatabaseFamilyEngines } = await import("../../infra/database-engine/registry.js");
  const effectiveEngines = resolveDatabaseFamilyEngines(params.snapshot.config);
  const usesPostgres =
    effectiveEngines.state === "postgres" || effectiveEngines.agent === "postgres";
  if (usesPostgres !== (params.phase === "postgres")) {
    // PostgreSQL stores can require their owning migration before a current-schema read.
    return undefined;
  }
  if (usesPostgres) {
    const { hasAgentDatabaseAdmissions, listAgentDatabaseAdmissionRefusals } =
      await import("../../state/agent-database-admission.js");
    // An unavailable agent can still own references. Respect startup's decision to
    // defer or isolate it without reopening its store or pruning any inherited keys.
    if (
      !hasAgentDatabaseAdmissions({ source: "startup" }) ||
      listAgentDatabaseAdmissionRefusals().length > 0
    ) {
      return undefined;
    }
  }
  const [
    { collectAuthProfileEnvSecretRefIds },
    { collectCandidateAgentDirs },
    { AuthProfileStoreUnreadableError },
    { getDatabaseEngineSelection, withDatabaseEngineSelection },
    { withEngineStoreAdmission },
  ] = await Promise.all([
    import("../../agents/auth-profiles/env-secret-refs.js"),
    import("../../secrets/runtime-fast-path.js"),
    import("../../agents/auth-profiles/store-unreadable-error.js"),
    import("../../infra/database-engine/context.js"),
    import("../../infra/database-engine/admission-scope.js"),
  ]);
  const admitted = usesPostgres ? getDatabaseEngineSelection() : undefined;
  if (
    usesPostgres &&
    (!admitted?.postgres ||
      admitted.effectiveEngines.state !== effectiveEngines.state ||
      admitted.effectiveEngines.agent !== effectiveEngines.agent)
  ) {
    // Leave inherited values alone when this startup never admitted the auth stores.
    return undefined;
  }
  const selection = admitted?.postgres
    ? { ...admitted, postgres: { ...admitted.postgres, readOnly: true as const } }
    : { effectiveEngines };
  try {
    return withDatabaseEngineSelection(selection, () =>
      withEngineStoreAdmission(() =>
        collectAuthProfileEnvSecretRefIds({
          agentDirs: collectCandidateAgentDirs(params.snapshot.sourceConfig, process.env),
          env: process.env,
        }),
      ),
    );
  } catch (error) {
    if (!(error instanceof AuthProfileStoreUnreadableError)) {
      throw error;
    }
    // Unknown references cannot prove a managed value stale. Agent admission owns refusal.
    params.runtime.error(
      `Could not fully inspect saved auth-profile environment references; preserving inherited managed service values. Run ${formatCliCommand("openclaw doctor --fix")} to inspect unavailable stores.`,
    );
    return params.managedKeys;
  }
}

async function guardGatewayRunSelectedConfig(
  params: GatewayRunGuardParams & {
    environmentSelection?: GatewayRunEnvironmentSelection;
    finalizeManagedServiceEnv?: boolean;
  },
): Promise<ConfigFileSnapshot | null> {
  const managedSystemd = detectRespawnSupervisor(process.env) === "systemd";
  const [
    applyTrustedGatewayEnv,
    { collectEnvSecretRefIds },
    { clearMissingManagedServiceEnvKeys, readManagedSystemdServiceEnvKeysFromEnvironment },
    applySelectedConfigEnv,
  ] = await measureGatewayBootstrapStep("cli.environment.imports", () =>
    Promise.all([
      createTrustedGatewayEnvLoader(),
      import("../../config/resolution-facts.js"),
      import("../../daemon/service-managed-env.js"),
      createGatewayRunConfigEnvApplier(params.opts.reset === true),
    ]),
  );
  const invocationDestructiveOverride = resolveInvocationDestructiveOverride();
  if (params.environmentSelection) {
    restoreAppliedGatewayRunConfigEnvironment();
    restoreGatewayEnvChanges({
      before: params.environmentSelection.before,
      after: params.environmentSelection.after,
      preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
    });
  }
  for (;;) {
    const envBeforeTrustedApply = { ...fsSafeEnvInput(process.env) };
    const trustedSelectionSignature = resolveGatewayConfigSelectionSignature(process.env);
    const dotenvStartedAt = performance.now();
    const trustedEnvLoad = applyTrustedGatewayEnv(invocationDestructiveOverride);
    recordGatewayBootstrapStep("cli.environment.dotenv", dotenvStartedAt, performance.now());
    if (resolveGatewayConfigSelectionSignature(process.env) !== trustedSelectionSignature) {
      const stateEnvSelectedTarget = trustedEnvLoad.stateEnvAppliedKeys.some((key) =>
        GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key.toUpperCase()),
      );
      if (stateEnvSelectedTarget) {
        const fallbackSelectorKeys = new Set(
          trustedEnvLoad.gatewayEnvAppliedKeys
            .map((key) => key.toUpperCase())
            .filter((key) => GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key)),
        );
        restoreGatewayEnvChanges({
          before: envBeforeTrustedApply,
          after: { ...fsSafeEnvInput(process.env) },
          preservedKeys: new Set(
            [...GATEWAY_CONFIG_SELECTION_ENV_KEYS].filter((key) => !fallbackSelectorKeys.has(key)),
          ),
        });
      }
      // A trusted dotenv selected another state/config target. Keep only its selectors so
      // credentials from the superseded dotenv cannot win over the selected target's dotenv.
      restoreSupersededGatewaySelectionEnv({
        beforeCurrentPass: envBeforeTrustedApply,
        environmentSelection: params.environmentSelection,
      });
      continue;
    }
    const snapshot = await readGuardedGatewayRunConfig(params);
    if (!snapshot) {
      return null;
    }
    if (!snapshot.valid) {
      // Invalid authored config cannot choose runtime environment. The config guard
      // owns refusal and recovery; dev reset must not apply the config it will delete.
      return snapshot;
    }
    const selectionSignature = resolveGatewayConfigSelectionSignature(process.env);
    applySelectedConfigEnv(snapshot, invocationDestructiveOverride);
    // Only selection inputs survive a selection hop. Reload credentials once the final config and
    // state dotenv are stable so a superseded profile cannot contaminate the selected gateway.
    if (resolveGatewayConfigSelectionSignature(process.env) !== selectionSignature) {
      // Config-selected roots have only config-level trust. Their dotenv files must keep the same
      // blocked-key boundary instead of becoming operator-trusted sources on the next pass.
      gatewayRunTargetSelectedByConfig = true;
      restoreSupersededGatewaySelectionEnv({
        beforeCurrentPass: envBeforeTrustedApply,
        environmentSelection: params.environmentSelection,
      });
      continue;
    }
    // Early target selection precedes state-upgrade replay. Preserve inherited values
    // until the prepared pass can inspect the selected auth stores safely.
    if (managedSystemd && !params.finalizeManagedServiceEnv) {
      return snapshot;
    }
    // Only the final selected config and auth stores can identify stale service values.
    const preserveKeys = collectEnvSecretRefIds(snapshot.sourceConfig);
    const managedKeys = readManagedSystemdServiceEnvKeysFromEnvironment(process.env);
    if (managedSystemd && !params.opts.reset && managedKeys.size > 0) {
      const authReferences = await collectManagedAuthEnvReferences({
        snapshot,
        runtime: params.runtime,
        managedKeys,
        phase: "sqlite",
      });
      if (!authReferences) {
        return snapshot;
      }
      for (const id of authReferences) {
        preserveKeys.add(id);
      }
    }
    // Remove stale inherited values before the final config env layer supplies replacements.
    restoreAppliedGatewayRunConfigEnvironment();
    clearMissingManagedServiceEnvKeys({
      environment: process.env,
      managedKeys,
      presentKeys: trustedEnvLoad.dotenvPresentKeys,
      preserveKeys,
    });
    applySelectedConfigEnv(snapshot, invocationDestructiveOverride);
    // Readiness owns current-config recovery; selection cannot write health or restore backups.
    return snapshot;
  }
}

async function guardGatewayRunReset(
  params: GatewayRunGuardParams,
): Promise<ConfigFileSnapshot | null> {
  gatewayRunTargetSelectedByConfig = false;
  const envBeforeGuard = { ...fsSafeEnvInput(process.env) };
  try {
    return await guardGatewayRunSelectedConfig({ ...params, finalizeManagedServiceEnv: true });
  } finally {
    // Config being deleted cannot authorize or retarget its own reset. Restore its env layer first,
    // then retain only invocation/trusted selectors through deletion and recreation.
    restoreAppliedGatewayRunConfigEnvironment(false);
    // Reset keeps only the selected config/state target. Credentials and other env from the
    // config being deleted must not survive into the replacement config or gateway runtime.
    restoreGatewayEnvChanges({
      before: envBeforeGuard,
      after: { ...fsSafeEnvInput(process.env) },
      preservedKeys: GATEWAY_RESET_SELECTION_ENV_KEYS,
    });
  }
}

export async function recheckGatewayRunReset(params: GatewayRunGuardParams): Promise<boolean> {
  const expected = preparedGatewayRunReset;
  preparedGatewayRunReset = undefined;
  const rejectDrift = async () => {
    if (expected) {
      applyProcessEnvKeys(GATEWAY_CONFIG_SELECTION_ENV_KEYS, expected.selectionEnvironment);
      await pinGatewayRunRuntimePaths();
    }
    params.runtime.error(
      "Refusing to reset the dev gateway state because the selected config or state target changed during startup. Retry the reset so the new target can be validated.",
    );
    params.runtime.exit(1);
    return false;
  };
  if (
    !expected ||
    resolveGatewayConfigSelectionSignature(process.env) !== expected.selectionSignature
  ) {
    return await rejectDrift();
  }
  const current = await guardGatewayRunReset(params);
  if (!current) {
    return false;
  }
  if (
    resolveGatewayConfigSelectionSignature(process.env) !== expected.selectionSignature ||
    describeGatewayRunConfigChange(expected.snapshot, current)
  ) {
    return await rejectDrift();
  }
  return true;
}

export async function applyFinalGatewayRunConfigEnv(params: {
  lowerPrecedenceEnv?: Readonly<Record<string, string>>;
  runtime: RuntimeEnv;
  snapshot: ConfigFileSnapshot;
  acceptRecoveryCleanup?: (
    cleanup: import("../../state/state-upgrade-restore.js").StateUpgradeRecoveryCleanup,
  ) => void;
}): Promise<boolean> {
  const prepared = preparedGatewayRunBootstrap;
  const preparedSnapshot = prepared?.snapshot;
  preparedGatewayRunBootstrap = undefined;
  if (!params.snapshot.valid) {
    restoreAppliedGatewayRunConfigEnvironment(false);
    if (preparedSnapshot) {
      params.runtime.error(
        "Refusing to start the gateway because the final config read became invalid. Retry startup after fixing the config.",
      );
      params.runtime.exit(1);
      return false;
    }
    await pinGatewayRunRuntimePaths();
    return true;
  }
  const invocationDestructiveOverride = resolveInvocationDestructiveOverride();
  const envBeforeApply = { ...fsSafeEnvInput(process.env) };
  const selectionSignature = resolveGatewayConfigSelectionSignature(process.env);
  const [
    {
      applyConfigEnvVars,
      collectConfigRuntimeEnvOwnership,
      collectConfigRuntimeEnvVars,
      initializePublishedConfigRuntimeEnv,
    },
    { normalizeEnv },
    { normalizeStateDirEnv },
    { clearShellEnvAppliedKeys },
  ] = await Promise.all([
    import("../../config/config-env-vars.js"),
    import("../../infra/env.js"),
    import("../../config/paths.js"),
    import("../../infra/shell-env.js"),
  ]);
  const finalConfigEnv = collectConfigRuntimeEnvVars(params.snapshot.sourceConfig);
  if (
    preparedSnapshot &&
    resolveGatewayConfigSelectionDeclarationSignature(
      collectConfigRuntimeEnvVars(preparedSnapshot.sourceConfig),
    ) !== resolveGatewayConfigSelectionDeclarationSignature(finalConfigEnv)
  ) {
    params.runtime.error(
      "Refusing to start the gateway because the final config read changed config or state selection. Retry startup so the selected target can be validated.",
    );
    params.runtime.exit(1);
    return false;
  }
  restoreAppliedGatewayRunConfigEnvironment();
  const envBeforeConfigApply = { ...fsSafeEnvInput(process.env) };
  const replacedLowerPrecedenceKeys: string[] = [];
  applyConfigEnvVars(params.snapshot.sourceConfig, process.env, {
    lowerPrecedenceEnv: params.lowerPrecedenceEnv,
    onLowerPrecedenceKeysReplaced: (keys) => {
      replacedLowerPrecedenceKeys.push(...keys);
      clearShellEnvAppliedKeys(keys);
    },
  });
  normalizeStateDirEnv(process.env);
  normalizeEnv();
  applyInvocationDestructiveOverride(invocationDestructiveOverride);
  appliedGatewayRunConfigEnvironment = {
    before: envBeforeApply,
    after: { ...fsSafeEnvInput(process.env) },
  };
  if (resolveGatewayConfigSelectionSignature(process.env) === selectionSignature) {
    initializePublishedConfigRuntimeEnv(params.snapshot.sourceConfig, {
      ownedEnv: collectConfigRuntimeEnvOwnership(
        params.snapshot.sourceConfig,
        envBeforeConfigApply,
        process.env,
        { replacedLowerPrecedenceKeys },
      ),
    });
    if (prepared?.pruneRecoveryImages) {
      params.acceptRecoveryCleanup?.(prepared.pruneRecoveryImages);
    }
    return true;
  }
  appliedGatewayRunConfigEnvironment = undefined;
  restoreGatewayEnvChanges({ before: envBeforeApply, after: { ...fsSafeEnvInput(process.env) } });
  params.runtime.error(
    "Refusing to start the gateway because the final config read changed config or state selection. Retry startup so the selected target can be validated.",
  );
  params.runtime.exit(1);
  return false;
}

export function clearGatewayRunConfigEnvironment(): void {
  restoreAppliedGatewayRunConfigEnvironment();
  resetPublishedConfigRuntimeEnv();
}

async function createTrustedGatewayEnvLoader() {
  const [
    path,
    { isConfigRuntimeEnvVarAllowed },
    { loadGlobalRuntimeDotEnvFiles },
    { normalizeEnv },
    { normalizeStateDirEnv },
    { resolveConfigDir },
    { readManagedSystemdServiceEnvKeysFromEnvironment },
  ] = await Promise.all([
    import("node:path"),
    import("../../config/config-env-vars.js"),
    import("../../infra/dotenv-global.js"),
    import("../../infra/env.js"),
    import("../../config/paths.js"),
    import("../../utils.js"),
    import("../../daemon/service-managed-env.js"),
  ]);
  return (invocationDestructiveOverride: string | undefined) => {
    normalizeStateDirEnv(process.env);
    const stateEnvPath = path.join(resolveStateDir(process.env), ".env");
    const configEnvPath = path.join(resolveConfigDir(process.env), ".env");
    const loaded = loadGlobalRuntimeDotEnvFiles({
      ...(gatewayRunTargetSelectedByConfig ? { entryFilter: isConfigRuntimeEnvVarAllowed } : {}),
      overrideKeys: readManagedSystemdServiceEnvKeysFromEnvironment(process.env),
      stateEnvPath,
      ...(path.resolve(stateEnvPath) === path.resolve(configEnvPath)
        ? {}
        : { additionalEnvPaths: [configEnvPath] }),
    });
    normalizeStateDirEnv(process.env);
    normalizeEnv();
    applyInvocationDestructiveOverride(invocationDestructiveOverride);
    return loaded;
  };
}

export async function reloadTrustedGatewayRunEnvironment(params: {
  runtime: RuntimeEnv;
  systemdStoresPrepared?: boolean;
}): Promise<boolean> {
  const applyTrustedGatewayEnv = await createTrustedGatewayEnvLoader();
  const envBeforeReload = { ...fsSafeEnvInput(process.env) };
  const selectionSignature = resolveGatewayConfigSelectionSignature(process.env);
  const invocationDestructiveOverride = resolveInvocationDestructiveOverride();
  const trustedEnvLoad = applyTrustedGatewayEnv(invocationDestructiveOverride);
  if (
    params.systemdStoresPrepared &&
    resolveGatewayConfigSelectionSignature(process.env) === selectionSignature
  ) {
    const snapshot = preparedGatewayRunBootstrap?.snapshot;
    if (snapshot?.valid && detectRespawnSupervisor(process.env) === "systemd") {
      const { clearMissingManagedServiceEnvKeys, readManagedSystemdServiceEnvKeysFromEnvironment } =
        await import("../../daemon/service-managed-env.js");
      const managedKeys = readManagedSystemdServiceEnvKeysFromEnvironment(process.env);
      if (managedKeys.size > 0) {
        const authReferences = await collectManagedAuthEnvReferences({
          snapshot,
          runtime: params.runtime,
          managedKeys,
          phase: "postgres",
        });
        if (authReferences) {
          const [{ collectEnvSecretRefIds }, applySelectedConfigEnv] = await Promise.all([
            import("../../config/resolution-facts.js"),
            createGatewayRunConfigEnvApplier(),
          ]);
          // The final config application in run.ts still owns runtime env publication.
          restoreAppliedGatewayRunConfigEnvironment();
          clearMissingManagedServiceEnvKeys({
            environment: process.env,
            managedKeys,
            presentKeys: trustedEnvLoad.dotenvPresentKeys,
            preserveKeys: new Set([
              ...GATEWAY_CONFIG_SELECTION_ENV_KEYS,
              ...collectEnvSecretRefIds(snapshot.sourceConfig),
              ...authReferences,
            ]),
          });
          applySelectedConfigEnv(snapshot, invocationDestructiveOverride);
        }
      }
    }
  }
  if (resolveGatewayConfigSelectionSignature(process.env) !== selectionSignature) {
    // Runtime modules already derived process-stable paths before startup mutations. A replacement
    // dotenv cannot select another target without splitting the running gateway across state dirs.
    restoreGatewayEnvChanges({
      before: envBeforeReload,
      after: { ...fsSafeEnvInput(process.env) },
    });
    applyInvocationDestructiveOverride(invocationDestructiveOverride);
    await pinGatewayRunRuntimePaths();
    params.runtime.error(
      "Refusing to start the gateway because trusted dotenv reload after startup mutations changed config or state selection. Retry startup so the selected target can be validated.",
    );
    params.runtime.exit(1);
    return false;
  }
  await pinGatewayRunRuntimePaths();
  return true;
}

export async function selectGatewayRunEnvironment(params: GatewayRunGuardParams): Promise<boolean> {
  gatewayRunTargetSelectedByConfig = false;
  preparedGatewayRunBootstrap = undefined;
  preparedGatewayRunReset = undefined;
  restoreAppliedGatewayRunConfigEnvironment(params.opts.reset !== true);
  const envBeforeGuard = { ...fsSafeEnvInput(process.env) };
  selectedGatewayRunEnvironment = undefined;
  let selected: ConfigFileSnapshot | null;
  try {
    selected = await measureGatewayBootstrapStep("cli.environment.config-guard", () =>
      guardGatewayRunSelectedConfig(params),
    );
  } finally {
    if (params.opts.reset) {
      restoreAppliedGatewayRunConfigEnvironment(false);
      restoreGatewayEnvChanges({
        before: envBeforeGuard,
        after: { ...fsSafeEnvInput(process.env) },
        preservedKeys: GATEWAY_RESET_SELECTION_ENV_KEYS,
      });
    }
  }
  selectedGatewayRunEnvironment = {
    before: envBeforeGuard,
    after: { ...fsSafeEnvInput(process.env) },
  };
  await measureGatewayBootstrapStep("cli.environment.pin-runtime-paths", pinGatewayRunRuntimePaths);
  return selected !== null;
}

export async function prepareGatewayRunBootstrap(params: GatewayRunGuardParams): Promise<boolean> {
  // Startup preflight refuses missing config; report bad flags first, as run.ts would.
  const flagError = findGatewayRunFlagError(params.opts);
  if (flagError) {
    refuseGatewayRunOption(params.runtime, flagError);
    return false;
  }
  preparedGatewayRunReset = undefined;
  // Stop the early proxy before selection can choose another config/state target. Its lifecycle
  // restores the underlying env snapshot so the selected target's trusted dotenv can replace it.
  await getGatewayRunRuntimeHooks().releaseManagedProxy?.();
  if (!params.opts.reset) {
    // Settle only historical durable intent before the first state reader.
    // New in-place maintenance follows admitted config and source guards.
    await replayInterruptedStateUpgrade(
      process.env,
      resolveStateDir(process.env),
      createSubsystemLogger("state/upgrade"),
    );
  }
  const environmentSelection = selectedGatewayRunEnvironment;
  selectedGatewayRunEnvironment = undefined;
  if (!environmentSelection) {
    gatewayRunTargetSelectedByConfig = false;
  }
  const snapshot = params.opts.reset
    ? await guardGatewayRunReset(params)
    : await guardGatewayRunSelectedConfig({
        ...params,
        environmentSelection,
        finalizeManagedServiceEnv: true,
      });
  await pinGatewayRunRuntimePaths();
  // Dev reset deletes the state directory before recreating config. Migrating first would
  // archive legacy state and then delete its imported SQLite rows.
  preparedGatewayRunBootstrap =
    snapshot && !params.opts.reset
      ? {
          snapshot,
          allowUnconfigured: params.opts.allowUnconfigured === true,
          dev:
            Boolean(params.opts.dev) ||
            normalizeOptionalLowercaseString(process.env.OPENCLAW_PROFILE) === "dev",
        }
      : undefined;
  if (snapshot && params.opts.reset) {
    preparedGatewayRunReset = {
      selectionEnvironment: snapshotGatewayConfigSelectionEnvironment(process.env),
      selectionSignature: resolveGatewayConfigSelectionSignature(process.env),
      snapshot,
    };
  }
  return preparedGatewayRunBootstrap !== undefined;
}

/** Startup's validated post-migration read is the guard's new authored revision. */
export function publishGatewayRunConfigMigration(snapshot: ConfigFileSnapshot): void {
  if (preparedGatewayRunBootstrap) {
    preparedGatewayRunBootstrap.snapshot = snapshot;
  }
}

export function deferGatewayRunRecoveryCleanup(
  cleanup: import("../../state/state-upgrade-restore.js").StateUpgradeRecoveryCleanup,
): boolean {
  if (!preparedGatewayRunBootstrap) {
    return false;
  }
  preparedGatewayRunBootstrap.pruneRecoveryImages = cleanup;
  return true;
}

export async function recheckGatewayRunBootstrap(
  params: GatewayRunGuardParams & {
    snapshot?: ConfigFileSnapshot;
  },
): Promise<boolean> {
  // This callback can run while startup preflight owns the shared preparation lease.
  // Throw a typed exit so its finally releases the lease before the CLI exits.
  const deferredExitRuntime: RuntimeEnv = {
    ...params.runtime,
    exit: (code) => {
      throw new ExitError(code);
    },
  };
  const prepared = preparedGatewayRunBootstrap;
  if (!prepared) {
    params.runtime.error(
      "Refusing to run gateway state preparation without a prepared config snapshot. Retry startup.",
    );
    throw new ExitError(1);
  }
  const current = params.snapshot
    ? (await enforceGatewayRunFutureConfigGuard({
        opts: params.opts,
        runtime: deferredExitRuntime,
        snapshot: params.snapshot,
      }))
      ? params.snapshot
      : null
    : await readGuardedGatewayRunConfig({ ...params, runtime: deferredExitRuntime });
  if (!current) {
    return false;
  }
  // Selection already admitted any current-config backup. Later authored drift
  // must be validated by a new startup attempt.
  // A projection changes the normalized view, not its authored, env-resolved inputs.
  // Even a core-valid selection can need plugin repair; compare its pre-migration inputs.
  const change = current.valid
    ? describeConfigSnapshotInputChange(
        {
          ...prepared.snapshot,
          sourceConfig:
            prepared.snapshot.sourceConfigBeforeMigrations ?? prepared.snapshot.sourceConfig,
        },
        {
          ...current,
          sourceConfig: current.sourceConfigBeforeMigrations ?? current.sourceConfig,
        },
        { allowPathChange: params.snapshot !== undefined },
      )
    : describeGatewayRunConfigChange(prepared.snapshot, current, {
        allowPathChange: params.snapshot !== undefined,
        // Startup preflight passes its plugin-validated read; rereads here stay core-only.
        currentValidatesPlugins: params.snapshot !== undefined,
      });
  if (!change) {
    // A projected repair retains the admitted authored revision until its owner writes it.
    prepared.snapshot = current;
    return true;
  }
  params.runtime.error(
    `Refusing to run gateway state preparation because the selected config changed during startup (${change}). Retry startup so the new config can be validated.`,
  );
  throw new ExitError(1);
}
