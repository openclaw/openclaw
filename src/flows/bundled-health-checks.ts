import { asOptionalObjectRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { collectConfiguredAgentHarnessRuntimes } from "../agents/harness-runtimes.js";
import type {
  ExplainToolAvailabilityParams,
  ToolAvailabilityReport,
} from "../agents/tool-availability-explanation.js";
import { formatRecoveryHint } from "../cli/command-format.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  OpenKeyedStoreOptions,
  PluginStateEntry,
} from "../plugin-state/plugin-state-store.js";
import { normalizePluginId, normalizePluginsConfig } from "../plugins/config-state.js";
import { passesManifestOwnerBasePolicy } from "../plugins/manifest-owner-policy.js";
import { loadBundledPluginManifestRegistry } from "../plugins/manifest-registry-build.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.types.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import type { InspectEmbeddingProviderSetup } from "../plugins/provider-policy-surface.js";
import { resolveProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import {
  loadBundledPluginPublicArtifactModuleFromCandidatesSync,
  loadBundledPluginPublicArtifactModuleSync,
  loadPluginPublicArtifactModuleSync,
} from "../plugins/public-surface-loader.js";
import { describePluginAvailabilityFailure } from "../plugins/runtime-degraded-state.js";
import { collectConfiguredWorkerProviderIds } from "../plugins/worker-provider-config.js";
import { listBundledWorkerProviderOwners } from "../plugins/worker-provider-manifest.js";
import type { SetupSecretMigrationInspection } from "../secrets/setup-secret-migration.js";
import { getHealthCheck, registerHealthCheck } from "./health-check-registry.js";
import type { HealthCheck, HealthFinding } from "./health-checks.js";

type EmbeddingProviderSetupInspectionResult =
  | Awaited<ReturnType<InspectEmbeddingProviderSetup>>
  | undefined;

type CodexSandboxProbe = (params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  localAgentIds?: readonly string[];
  sessionAgentIds?: readonly string[];
  hasLocalSession?: (
    agentId: string,
    matches: (row: { sessionKey: string; entry: SessionEntry }) => boolean,
  ) => boolean | Promise<boolean>;
}) => Promise<
  | { status: "ok"; command: string }
  | { status: "skipped"; reason: string }
  | { status: "denied"; command: string; denial: string }
  | { status: "inconclusive"; command?: string; reason: string }
>;

type BundledHealthApi = {
  probeCodexWorkspaceWriteSandbox?: CodexSandboxProbe;
  probeLocalCodexWorkspaceWriteSandbox?: CodexSandboxProbe;
  registerCodexManagedAppServerDoctorChecks?: (host: {
    getHealthCheck: typeof getHealthCheck;
    registerHealthCheck: typeof registerHealthCheck;
  }) => void;
  pluginStateIsolatedDoctorCheckIds?: readonly string[];
  registerCuaDriverDoctorChecks?: (host: {
    registerHealthCheck: typeof registerHealthCheck;
  }) => void;
  registerMemoryCoreDoctorChecks?: (host: {
    getHealthCheck: typeof getHealthCheck;
    registerHealthCheck: typeof registerHealthCheck;
    inspectEmbeddingProviderSetup: (
      params: Parameters<InspectEmbeddingProviderSetup>[0],
    ) => EmbeddingProviderSetupInspectionResult | Promise<EmbeddingProviderSetupInspectionResult>;
    memoryCoreActive: boolean;
  }) => void;
  registerPolicyDoctorChecks?: (host: { registerHealthCheck: typeof registerHealthCheck }) => void;
  registerOpenAIDoctorChecks?: (host: {
    getHealthCheck: typeof getHealthCheck;
    registerHealthCheck: typeof registerHealthCheck;
  }) => void;
  registerSkillWorkshopDoctorChecks?: (host: {
    getHealthCheck: typeof getHealthCheck;
    registerHealthCheck: typeof registerHealthCheck;
    explainToolAvailability: (
      params: ExplainToolAvailabilityParams,
    ) => Promise<ToolAvailabilityReport>;
  }) => void;
};

type WorkerProviderHealthApi = {
  registerWorkerProviderDoctorChecks?: (host: {
    getHealthCheck: typeof getHealthCheck;
    registerHealthCheck: typeof registerHealthCheck;
    listPluginStateEntries: <T>(options: OpenKeyedStoreOptions) => Promise<PluginStateEntry<T>[]>;
    inspectSetupSecrets: (
      names: readonly string[],
      env?: NodeJS.ProcessEnv,
    ) => Promise<SetupSecretMigrationInspection[]>;
  }) => void;
};

type BundledHealthCheckSelection = {
  readonly skipIds?: readonly string[];
  readonly onlyIds?: readonly string[];
  readonly includeAllChecks?: boolean;
  readonly updateReadiness?: "post-plugin";
};

type BundledHealthCheckPluginStateMode = "direct" | "deferred" | "isolated";

type BundledHealthCheckParams = {
  cfg: OpenClawConfig;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runWithPluginStateSnapshot?: <T>(
    run: (pluginMetadataEnv: NodeJS.ProcessEnv) => Promise<T>,
  ) => Promise<T>;
};

const HEALTH_CHECK_REGISTRATIONS: readonly ((
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
) => HealthFinding[] | void)[] = [
  registerMemoryCoreHealthChecks,
  registerCodexHealthChecks,
  registerPolicyHealthChecks,
  registerOpenAIHealthChecks,
  registerCuaHealthChecks,
  registerSkillWorkshopHealthChecks,
  registerBundledWorkerProviderHealthChecks,
];

function loadMemoryCoreHealthApi(): BundledHealthApi {
  return loadBundledPluginPublicArtifactModuleSync<BundledHealthApi>({
    dirName: "memory-core",
    artifactBasename: "doctor-health-api.js",
  });
}

export function resolveBundledHealthCheckPluginStateMode(
  selection: BundledHealthCheckSelection,
): BundledHealthCheckPluginStateMode {
  if (selection.updateReadiness !== undefined) {
    return "isolated";
  }
  if (
    selection.includeAllChecks !== true &&
    (selection.onlyIds === undefined || selection.onlyIds.length === 0)
  ) {
    return "direct";
  }
  const isolatedIds = new Set(loadMemoryCoreHealthApi().pluginStateIsolatedDoctorCheckIds ?? []);
  const skippedIds = new Set(selection.skipIds ?? []);
  const selectedOnlyIds = [...new Set(selection.onlyIds ?? [])].filter((id) => !skippedIds.has(id));
  const selectedIsolatedIds =
    selectedOnlyIds.length > 0
      ? selectedOnlyIds.filter((id) => isolatedIds.has(id))
      : [...isolatedIds].filter((id) => !skippedIds.has(id));
  if (selectedIsolatedIds.length === 0) {
    return "direct";
  }
  if (selectedOnlyIds.length > 0 && selectedOnlyIds.every((id) => isolatedIds.has(id))) {
    return "deferred";
  }
  return "isolated";
}

export function registerBundledHealthChecks(
  params: BundledHealthCheckParams & { updateReadiness?: "post-plugin" },
): HealthFinding[] {
  if (params.updateReadiness !== undefined) {
    return [];
  }
  return HEALTH_CHECK_REGISTRATIONS.flatMap(
    (register) => register(params, registerHealthCheck) ?? [],
  );
}

function scopeEmbeddingSetupInspection(
  inspection: EmbeddingProviderSetupInspectionResult,
  env: NodeJS.ProcessEnv,
): EmbeddingProviderSetupInspectionResult {
  if (!inspection) {
    return inspection;
  }
  return {
    ...inspection,
    reason: formatRecoveryHint(inspection.reason, env),
    ...(inspection.fixHint === undefined
      ? {}
      : { fixHint: formatRecoveryHint(inspection.fixHint, env) }),
  };
}

type ScopedMemoryCoreRegistrar = {
  register: typeof registerHealthCheck;
  env: NodeJS.ProcessEnv;
  wrappedChecks: WeakMap<HealthCheck, HealthCheck>;
};

const scopedMemoryCoreRegistrars = new WeakMap<
  typeof registerHealthCheck,
  ScopedMemoryCoreRegistrar
>();

function getScopedMemoryCoreRegistrar(
  registerCheck: typeof registerHealthCheck,
  env: NodeJS.ProcessEnv,
): typeof registerHealthCheck {
  const existing = scopedMemoryCoreRegistrars.get(registerCheck);
  if (existing) {
    existing.env = env;
    return existing.register;
  }
  const state: ScopedMemoryCoreRegistrar = {
    env,
    register: registerCheck,
    wrappedChecks: new WeakMap(),
  };
  state.register = (check) => {
    let wrapped = state.wrappedChecks.get(check);
    if (!wrapped) {
      wrapped = {
        ...check,
        async detect(ctx, scope) {
          const findings = await check.detect(ctx, scope);
          const findingEnv = ctx.env ?? state.env;
          return findings.map((finding) => ({
            ...finding,
            message: formatRecoveryHint(finding.message, findingEnv),
            ...(finding.fixHint === undefined
              ? {}
              : { fixHint: formatRecoveryHint(finding.fixHint, findingEnv) }),
          }));
        },
      };
      state.wrappedChecks.set(check, wrapped);
    }
    if (getHealthCheck(wrapped.id) === wrapped) {
      return;
    }
    registerCheck(wrapped);
  };
  scopedMemoryCoreRegistrars.set(registerCheck, state);
  return state.register;
}

function registerMemoryCoreHealthChecks(
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  const env = params.env ?? process.env;
  loadMemoryCoreHealthApi().registerMemoryCoreDoctorChecks?.({
    getHealthCheck,
    registerHealthCheck: getScopedMemoryCoreRegistrar(registerCheck, env),
    async inspectEmbeddingProviderSetup(providerParams) {
      const inspect = async (pluginMetadataEnv: NodeJS.ProcessEnv) => {
        const manifestRegistry: PluginManifestRegistry =
          loadPluginManifestRegistryForPluginRegistry({
            config: params.cfg,
            workspaceDir: params.cwd,
            env: pluginMetadataEnv,
          });
        const inspector = resolveProviderPolicySurface(providerParams.provider, {
          manifestRegistry,
        })?.inspectEmbeddingProviderSetup;
        const inspection = inspector
          ? await inspector({ ...providerParams, env: pluginMetadataEnv })
          : undefined;
        return scopeEmbeddingSetupInspection(inspection, pluginMetadataEnv);
      };
      return params.runWithPluginStateSnapshot
        ? await params.runWithPluginStateSnapshot(inspect)
        : await inspect(env);
    },
    memoryCoreActive: isMemoryCoreActive(params.cfg),
  });
}

type CodexHealthApiSelection =
  | { status: "not-configured" }
  | { status: "unavailable"; reason: string; reportAvailability: boolean }
  | {
      status: "available";
      api: Pick<
        BundledHealthApi,
        | "registerCodexManagedAppServerDoctorChecks"
        | "probeCodexWorkspaceWriteSandbox"
        | "probeLocalCodexWorkspaceWriteSandbox"
      >;
    };

export function resolveCodexHealthApi(
  params: Pick<BundledHealthCheckParams, "cfg" | "cwd" | "env">,
): CodexHealthApiSelection {
  if (!shouldRegisterCodexManagedHealth(params.cfg)) {
    return { status: "not-configured" };
  }
  const unavailable = (reason: string, reportAvailability = true): CodexHealthApiSelection => ({
    status: "unavailable",
    reason,
    reportAvailability,
  });
  const env = params.env ?? process.env;
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config: params.cfg,
    workspaceDir: params.cwd,
    env,
    pluginIds: ["codex"],
  });
  const owner = registry.plugins.find((plugin) => plugin.id === "codex");
  if (!owner) {
    const requiredRuntimes = collectConfiguredAgentHarnessRuntimes(params.cfg, {
      includeImplicitRuntimePreferences: false,
    });
    if (!requiredRuntimes.includes("codex")) {
      return { status: "not-configured" };
    }
    return unavailable(
      "The configured Codex plugin was not found. Install it with openclaw plugins install @openclaw/codex.",
    );
  }
  if (owner.origin !== "bundled" && owner.trustedOfficialInstall !== true) {
    return unavailable(
      "The selected Codex plugin is not a bundled or verified official installation. Run openclaw plugins inspect codex --runtime --json to inspect its source; install the official plugin with openclaw plugins install @openclaw/codex.",
    );
  }
  if (owner.doctorHealthChecks !== true) {
    return unavailable("The selected Codex plugin does not advertise Doctor health checks.", false);
  }
  try {
    return {
      status: "available",
      api: loadPluginPublicArtifactModuleSync({
        pluginRoot: owner.rootDir,
        artifactBasename: "api.js",
        origin: owner.origin === "bundled" ? "bundled" : "global",
      }),
    };
  } catch {
    return unavailable(
      "The selected Codex plugin declares Doctor health checks but its health API could not be loaded. Run openclaw plugins inspect codex --runtime --json for details, or openclaw triage for repair help.",
    );
  }
}

function registerCodexHealthChecks(
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): HealthFinding[] {
  const unavailable = (detail: string): HealthFinding[] => [
    {
      checkId: "core/doctor/codex-session-routes",
      ...describePluginAvailabilityFailure("codex", detail),
    },
  ];
  const selected = resolveCodexHealthApi(params);
  if (selected.status === "not-configured") {
    return [];
  }
  if (selected.status === "unavailable") {
    return selected.reportAvailability ? unavailable(selected.reason) : [];
  }
  if (typeof selected.api.registerCodexManagedAppServerDoctorChecks !== "function") {
    return unavailable(
      "The selected Codex plugin's Doctor health checks are incomplete. Run openclaw plugins inspect codex --runtime --json for details, or openclaw triage for repair help.",
    );
  }
  selected.api.registerCodexManagedAppServerDoctorChecks({
    getHealthCheck,
    registerHealthCheck: registerCheck,
  });
  return [];
}

function registerPolicyHealthChecks(
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  if (shouldRegisterPolicyHealth(params.cfg)) {
    loadBundledPluginPublicArtifactModuleSync<BundledHealthApi>({
      dirName: "policy",
      artifactBasename: "api.js",
    }).registerPolicyDoctorChecks?.({ registerHealthCheck: registerCheck });
  }
}

function registerOpenAIHealthChecks(
  _params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  loadBundledPluginPublicArtifactModuleSync<BundledHealthApi>({
    dirName: "openai",
    artifactBasename: "doctor-health-api.js",
  }).registerOpenAIDoctorChecks?.({ getHealthCheck, registerHealthCheck: registerCheck });
}

function registerSkillWorkshopHealthChecks(
  _params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  loadBundledPluginPublicArtifactModuleFromCandidatesSync<BundledHealthApi>({
    dirName: "skill-workshop",
    artifactCandidates: ["doctor-health-api.js"],
  })?.registerSkillWorkshopDoctorChecks?.({
    getHealthCheck,
    registerHealthCheck: registerCheck,
    async explainToolAvailability(params) {
      const { explainToolAvailability } =
        await import("../agents/tool-availability-explanation.js");
      return await explainToolAvailability(params);
    },
  });
}

function registerCuaHealthChecks(
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  if (shouldRegisterPluginHealth(params.cfg, "cua-computer")) {
    loadBundledPluginPublicArtifactModuleSync<BundledHealthApi>({
      dirName: "cua-computer",
      artifactBasename: "api.js",
    }).registerCuaDriverDoctorChecks?.({ registerHealthCheck: registerCheck });
  }
}

function registerBundledWorkerProviderHealthChecks(
  params: BundledHealthCheckParams,
  registerCheck: typeof registerHealthCheck,
): void {
  const env = params.env ?? process.env;
  const providerIds = collectConfiguredWorkerProviderIds(params.cfg);
  if (providerIds.length === 0) {
    return;
  }
  const manifestRegistry = loadBundledPluginManifestRegistry({ env });
  const pluginIds = new Set(
    listBundledWorkerProviderOwners(manifestRegistry, providerIds).map((owner) => owner.pluginId),
  );
  for (const pluginId of pluginIds) {
    loadBundledPluginPublicArtifactModuleFromCandidatesSync<WorkerProviderHealthApi>({
      dirName: pluginId,
      artifactCandidates: ["doctor-health-api.js"],
    })?.registerWorkerProviderDoctorChecks?.({
      getHealthCheck,
      registerHealthCheck: registerCheck,
      async inspectSetupSecrets(names, inspectionEnv) {
        const { inspectSetupSecretMigration } =
          await import("../secrets/setup-secret-migration.js");
        return inspectSetupSecretMigration({ names, env: inspectionEnv ?? env });
      },
      async listPluginStateEntries<T>(options: OpenKeyedStoreOptions) {
        const { createPluginStateKeyedStore } =
          await import("../plugin-state/plugin-state-store.js");
        return createPluginStateKeyedStore<T>(pluginId, options).entries();
      },
    });
  }
}

function shouldRegisterCodexManagedHealth(cfg: OpenClawConfig): boolean {
  if (
    cfg.plugins?.entries?.codex?.enabled !== true &&
    !collectConfiguredAgentHarnessRuntimes(cfg).includes("codex")
  ) {
    return false;
  }
  return passesManifestOwnerBasePolicy({
    plugin: { id: "codex" },
    normalizedConfig: normalizePluginsConfig(cfg.plugins),
  });
}

function isMemoryCoreActive(cfg: OpenClawConfig): boolean {
  const plugins = normalizePluginsConfig(cfg.plugins);
  const selectedMemoryPluginId =
    typeof plugins.slots.memory === "string"
      ? normalizePluginId(plugins.slots.memory)
      : plugins.slots.memory;
  const configuredMemorySlot = cfg.plugins?.slots?.memory;
  const explicitlySelected =
    typeof configuredMemorySlot === "string" &&
    normalizePluginId(configuredMemorySlot) === "memory-core";
  return (
    selectedMemoryPluginId === "memory-core" &&
    passesManifestOwnerBasePolicy({
      plugin: { id: "memory-core" },
      normalizedConfig: plugins,
      allowRestrictiveAllowlistBypass: explicitlySelected,
    })
  );
}

function shouldRegisterPluginHealth(cfg: OpenClawConfig, pluginId: string): boolean {
  const entry = cfg.plugins?.entries?.[pluginId];
  if (entry?.enabled !== true) {
    return false;
  }
  return passesManifestOwnerBasePolicy({
    plugin: { id: pluginId },
    normalizedConfig: normalizePluginsConfig(cfg.plugins),
  });
}

function shouldRegisterPolicyHealth(cfg: OpenClawConfig): boolean {
  const entry = cfg.plugins?.entries?.policy;
  const config = readRecord(entry?.config) ?? {};
  if (entry === undefined || entry.enabled === false || config.enabled === false) {
    return false;
  }
  if (
    !passesManifestOwnerBasePolicy({
      plugin: { id: "policy" },
      normalizedConfig: normalizePluginsConfig(cfg.plugins),
    })
  ) {
    return false;
  }
  return entry.enabled === true || config.enabled === true;
}
