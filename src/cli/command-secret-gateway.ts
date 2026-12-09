import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { SecretsResolveResult } from "../../packages/gateway-protocol/src/schema/secrets.js";
import {
  cloneConfigWithResolutionFacts,
  copyConfigResolutionFactsExcept,
  resolveConfigSecretRef,
} from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSecretInputRef } from "../config/types.secrets.js";
import { gatewaySecretInputPathCanWin } from "../gateway/credentials-secret-inputs.js";
import {
  ALL_GATEWAY_SECRET_INPUT_PATHS,
  readGatewaySecretInputValue,
  type SupportedGatewaySecretInputPath,
} from "../gateway/secret-input-paths.js";
import { formatErrorMessage } from "../infra/errors.js";
import { collectRequestHeaderSecretValues } from "../infra/request-header-secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resolveManifestContractOwnerPluginId } from "../plugins/plugin-registry-contributions.js";
import {
  analyzeCommandSecretAssignmentsFromSnapshot,
  type UnresolvedCommandSecretAssignment,
} from "../secrets/command-config.js";
import { getPath, setPathExistingStrict } from "../secrets/path-utils.js";
import { resolveSecretRefValue } from "../secrets/resolve.js";
import { collectConfigAssignments } from "../secrets/runtime-config-collectors.js";
import { createResolverContext } from "../secrets/runtime-shared.js";
import { assertExpectedResolvedSecretValue } from "../secrets/secret-value.js";
import { discoverConfigSecretTargetsByIds } from "../secrets/target-registry.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";

type ResolveCommandSecretsResult = {
  resolvedConfig: OpenClawConfig;
  diagnostics: string[];
  targetStatesByPath: Record<string, CommandSecretTargetState>;
  hadUnresolvedTargets: boolean;
};

export type CommandSecretResolutionMode =
  | "enforce_resolved"
  | "read_only_status"
  | "read_only_operational";

type LegacyCommandSecretResolutionMode = "strict" | "summary" | "operational_readonly"; // pragma: allowlist secret

type CommandSecretResolutionModeInput =
  | CommandSecretResolutionMode
  | LegacyCommandSecretResolutionMode;

type CommandSecretTargetState =
  | "resolved_gateway"
  | "resolved_local"
  | "inactive_surface"
  | "unresolved";

type CommandSecretResolutionPolicy = {
  allowExecSecretRefs: boolean;
  scrubUnresolvedSecretRefs: boolean;
};

type CommandSecretScope = {
  config: OpenClawConfig;
  commandName: string;
  targetIds: Set<string>;
  agentId?: string;
  allowedPaths?: ReadonlySet<string>;
  forcedActivePaths?: ReadonlySet<string>;
  optionalActivePaths?: ReadonlySet<string>;
};

type CommandSecretResolution = CommandSecretScope & {
  enforceResolved: boolean;
  resolutionPolicy: CommandSecretResolutionPolicy;
};

function classifyRuntimeWebTarget(params: { config: OpenClawConfig; path: string }): {
  state: "active" | "inactive" | "unknown";
  detail?: string;
} {
  const match = /^plugins\.entries\.([^.]+)\.config\.(webSearch|webFetch)\.apiKey$/.exec(
    params.path,
  );
  if (!match) {
    return { state: "unknown" };
  }
  const kind = match[2] === "webFetch" ? "fetch" : "search";
  const web = params.config.tools?.web?.[kind];
  if (web?.enabled === false) {
    return { state: "inactive", detail: `tools.web.${kind} is disabled.` };
  }
  const provider = normalizeLowercaseStringOrEmpty(web?.provider);
  if (!provider) {
    return { state: "active" };
  }
  const pluginId = resolveManifestContractOwnerPluginId({
    contract: kind === "fetch" ? "webFetchProviders" : "webSearchProviders",
    value: provider,
    origin: "bundled",
    config: params.config,
  });
  if (!pluginId) {
    return { state: "unknown" };
  }
  return pluginId === match[1]
    ? { state: "active" }
    : { state: "inactive", detail: `tools.web.${kind}.provider is "${provider}".` };
}

function targetsRuntimeWebPath(path: string): boolean {
  return path.startsWith("plugins.entries.");
}

function inactiveSurfaceDiagnosticPath(diagnostic: string): string | undefined {
  const markerIndex = diagnostic.indexOf(": secret ref is configured on an inactive surface;");
  return markerIndex > 0 ? diagnostic.slice(0, markerIndex).trim() : undefined;
}

function collectActiveGatewayExecSecretRefCredentialPaths(
  config: OpenClawConfig,
): SupportedGatewaySecretInputPath[] {
  const defaults = config.secrets?.defaults;
  return ALL_GATEWAY_SECRET_INPUT_PATHS.filter((path) => {
    const { ref } = resolveSecretInputRef({
      value: readGatewaySecretInputValue(config, path),
      defaults,
    });
    return (
      ref?.source === "exec" &&
      gatewaySecretInputPathCanWin({
        config,
        path,
        env: process.env,
      })
    );
  });
}

async function resolveCommandSecretRefsLocally(
  params: CommandSecretResolution & { preflightDiagnostics: string[] },
): Promise<ResolveCommandSecretsResult> {
  const sourceConfig = params.config;
  const resolvedConfig = cloneConfigWithResolutionFacts(params.config);
  const context = createResolverContext({
    sourceConfig,
    env: process.env,
  });
  const localResolutionDiagnostics: string[] = [];
  const discoveredTargets = discoverConfigSecretTargetsByIds(sourceConfig, params.targetIds).filter(
    (target) => !params.allowedPaths || params.allowedPaths.has(target.path),
  );
  const runtimeWebTargets = discoveredTargets.filter((target) =>
    targetsRuntimeWebPath(target.path),
  );
  await collectConfigAssignments({
    config: cloneConfigWithResolutionFacts(params.config),
    context,
    agentId: params.agentId,
  });
  if (
    [...(params.allowedPaths ?? params.targetIds)].some(targetsRuntimeWebPath) &&
    !runtimeWebTargets.every((target) =>
      /^plugins\.entries\.[^.]+\.config\.(webSearch|webFetch)\.apiKey$/.test(target.path),
    )
  ) {
    // Model-only commands do not need web-provider discovery or its runtime helpers.
    const { resolveRuntimeWebTools } = await import("../secrets/runtime-web-tools.js");
    try {
      await resolveRuntimeWebTools({
        sourceConfig,
        resolvedConfig,
        context,
      });
    } catch (error) {
      if (params.enforceResolved) {
        throw error;
      }
      localResolutionDiagnostics.push(
        `${params.commandName}: failed to resolve web tool secrets locally (${formatErrorMessage(error)}).`,
      );
    }
  }
  const inactiveWarnings = context.warnings.filter(
    (warning) =>
      warning.code === "SECRETS_REF_IGNORED_INACTIVE_SURFACE" &&
      (!params.allowedPaths || params.allowedPaths.has(warning.path)) &&
      !params.forcedActivePaths?.has(warning.path) &&
      !params.optionalActivePaths?.has(warning.path),
  );
  const inactiveRefPaths = new Set(inactiveWarnings.map((warning) => warning.path));
  const runtimeWebActivePaths = new Set<string>();
  const runtimeWebInactiveDiagnostics: string[] = [];
  for (const target of runtimeWebTargets) {
    if (
      params.forcedActivePaths?.has(target.path) ||
      params.optionalActivePaths?.has(target.path)
    ) {
      runtimeWebActivePaths.add(target.path);
      continue;
    }
    const runtimeState = classifyRuntimeWebTarget({
      config: sourceConfig,
      path: target.path,
    });
    if (runtimeState.state === "inactive") {
      inactiveRefPaths.add(target.path);
      if (runtimeState.detail) {
        runtimeWebInactiveDiagnostics.push(`${target.path}: ${runtimeState.detail}`);
      }
      continue;
    }
    if (runtimeState.state === "active") {
      runtimeWebActivePaths.add(target.path);
    }
  }
  const activePaths = new Set(context.assignments.map((assignment) => assignment.path));
  for (const target of discoveredTargets) {
    const defaults = sourceConfig.secrets?.defaults;
    const { ref } = resolveSecretInputRef({
      value: resolveConfigSecretRef({
        config: sourceConfig,
        path: target.path,
        value: target.value,
        defaults,
      }),
      refValue: target.refValue,
      defaults,
    });
    if (
      !ref ||
      inactiveRefPaths.has(target.path) ||
      (!activePaths.has(target.path) &&
        !runtimeWebActivePaths.has(target.path) &&
        !params.forcedActivePaths?.has(target.path) &&
        !params.optionalActivePaths?.has(target.path))
    ) {
      continue;
    }
    if (ref.source === "exec" && !params.resolutionPolicy.allowExecSecretRefs) {
      if (!params.enforceResolved) {
        localResolutionDiagnostics.push(
          `${params.commandName}: skipped local exec SecretRef resolution for ${target.path}; rerun with --allow-exec to execute configured exec providers.`,
        );
      }
      continue;
    }

    try {
      const resolved = await resolveSecretRefValue(ref, {
        config: sourceConfig,
        env: context.env,
        cache: context.cache,
      });
      assertExpectedResolvedSecretValue({
        value: resolved,
        expected: target.entry.expectedResolvedValue,
        errorMessage:
          target.entry.expectedResolvedValue === "string"
            ? `${target.path} resolved to a non-string or empty value.`
            : `${target.path} resolved to an unsupported value type.`,
      });
      setPathExistingStrict(resolvedConfig, target.pathSegments, resolved);
      copyConfigResolutionFactsExcept(resolvedConfig, resolvedConfig, [target.path]);
    } catch (error) {
      if (!params.enforceResolved) {
        localResolutionDiagnostics.push(
          `${params.commandName}: failed to resolve ${target.path} locally (${formatErrorMessage(error)}).`,
        );
      }
    }
  }
  const analyzed = analyzeCommandSecretTargets({
    sourceConfig,
    resolvedConfig,
    targetIds: params.targetIds,
    inactiveRefPaths,
    allowedPaths: params.allowedPaths,
    optionalActivePaths: params.optionalActivePaths,
  });
  const targetStatesByPath = recordCommandSecretTargetStates({
    analyzed,
    resolvedState: "resolved_local",
  });
  const unresolvedDiagnostics = handleUnresolvedAssignments(
    params,
    resolvedConfig,
    analyzed.unresolved,
  );

  return {
    resolvedConfig,
    diagnostics: normalizeUniqueStringEntries([
      ...params.preflightDiagnostics,
      ...runtimeWebInactiveDiagnostics,
      ...inactiveWarnings.map((warning) => warning.message),
      ...filterInactiveSurfaceDiagnostics({
        diagnostics: analyzed.diagnostics,
        inactiveRefPaths,
      }),
      ...localResolutionDiagnostics,
      ...unresolvedDiagnostics,
    ]),
    targetStatesByPath,
    hadUnresolvedTargets: analyzed.unresolved.length > 0,
  };
}

function analyzeCommandSecretTargets(
  params: Parameters<typeof analyzeCommandSecretAssignmentsFromSnapshot>[0] & {
    inactiveRefPaths: Set<string>;
    optionalActivePaths?: ReadonlySet<string>;
  },
) {
  const { optionalActivePaths, ...snapshot } = params;
  const analyzed = analyzeCommandSecretAssignmentsFromSnapshot(snapshot);
  const optionalUnresolvedPaths = analyzed.unresolved.filter((entry) =>
    optionalActivePaths?.has(entry.path),
  );
  if (optionalUnresolvedPaths.length === 0) {
    return analyzed;
  }
  for (const { path } of optionalUnresolvedPaths) {
    snapshot.inactiveRefPaths.add(path);
  }
  return analyzeCommandSecretAssignmentsFromSnapshot(snapshot);
}

function recordCommandSecretTargetStates(params: {
  analyzed: ReturnType<typeof analyzeCommandSecretAssignmentsFromSnapshot>;
  resolvedState: Extract<CommandSecretTargetState, "resolved_gateway" | "resolved_local">;
}): Record<string, CommandSecretTargetState> {
  const states: Record<string, CommandSecretTargetState> = {};
  for (const { path, pathSegments, value } of params.analyzed.assignments) {
    const header = pathSegments.at(-1);
    if (pathSegments.at(-2) === "headers" && header && typeof value === "string") {
      for (const secret of collectRequestHeaderSecretValues([[header, value]])) {
        registerSecretValueForRedaction(secret);
      }
    }
    states[path] = params.resolvedState;
  }
  for (const entry of params.analyzed.inactive) {
    states[entry.path] = "inactive_surface";
  }
  for (const entry of params.analyzed.unresolved) {
    states[entry.path] = "unresolved";
  }
  return states;
}

function handleUnresolvedAssignments(
  params: CommandSecretResolution,
  config: OpenClawConfig,
  unresolved: UnresolvedCommandSecretAssignment[],
): string[] {
  if (unresolved.length > 0 && params.enforceResolved) {
    throw new Error(
      `${params.commandName}: ${unresolved[0]?.path ?? "target"} is unresolved in the active runtime snapshot.`,
    );
  }
  if (params.resolutionPolicy.scrubUnresolvedSecretRefs) {
    for (const entry of unresolved) {
      setPathExistingStrict(config, entry.pathSegments, undefined);
    }
  }
  return unresolved.map(
    (entry) =>
      `${params.commandName}: ${entry.path} is unavailable in this command path; continuing with degraded read-only config.`,
  );
}

function filterInactiveSurfaceDiagnostics(params: {
  diagnostics: readonly string[];
  inactiveRefPaths: ReadonlySet<string>;
}): string[] {
  return params.diagnostics.filter((entry) => {
    const path = inactiveSurfaceDiagnosticPath(entry);
    return path === undefined || !params.inactiveRefPaths.has(path);
  });
}

export async function resolveCommandSecretRefsViaGateway(
  params: CommandSecretScope & {
    mode?: CommandSecretResolutionModeInput;
    allowLocalExecSecretRefs?: boolean;
    scrubUnresolvedSecretRefs?: boolean;
    gatewaySecretResolveTimeoutMs?: number;
    /** Supplied only while the caller retains newly acquired offline state custody. */
    localGatewayAbsent?: true;
  },
): Promise<ResolveCommandSecretsResult> {
  const enforceResolved =
    !params.mode || params.mode === "enforce_resolved" || params.mode === "strict";
  const resolutionPolicy: CommandSecretResolutionPolicy = {
    allowExecSecretRefs: params.allowLocalExecSecretRefs !== false,
    scrubUnresolvedSecretRefs: params.scrubUnresolvedSecretRefs !== false,
  };
  const resolution = { ...params, enforceResolved, resolutionPolicy };
  const defaults = params.config.secrets?.defaults;
  const configuredTargetRefPaths = new Set<string>();
  for (const target of discoverConfigSecretTargetsByIds(params.config, params.targetIds)) {
    if (params.allowedPaths && !params.allowedPaths.has(target.path)) {
      continue;
    }
    const { ref } = resolveSecretInputRef({
      value: resolveConfigSecretRef({
        config: params.config,
        path: target.path,
        value: target.value,
        defaults,
      }),
      refValue: target.refValue,
      defaults,
    });
    if (ref) {
      configuredTargetRefPaths.add(target.path);
    }
  }
  let preflight: { needsResolution: boolean; diagnostics: string[] } = {
    needsResolution: false,
    diagnostics: [],
  };
  if (configuredTargetRefPaths.size > 0) {
    const preflightScope = { ...params, configuredTargetRefPaths };
    const context = createResolverContext({
      sourceConfig: preflightScope.config,
      env: process.env,
    });
    await collectConfigAssignments({
      config: cloneConfigWithResolutionFacts(preflightScope.config),
      context,
      agentId: preflightScope.agentId,
    });

    const activePaths = new Set(context.assignments.map((assignment) => assignment.path));
    const inactiveWarningsByPath = new Map<string, string>();
    for (const warning of context.warnings) {
      if (warning.code !== "SECRETS_REF_IGNORED_INACTIVE_SURFACE") {
        continue;
      }
      inactiveWarningsByPath.set(warning.path, warning.message);
    }

    const diagnostics = new Set<string>();
    let needsResolution = false;

    for (const path of preflightScope.configuredTargetRefPaths) {
      const inactiveWarning =
        !activePaths.has(path) &&
        !preflightScope.forcedActivePaths?.has(path) &&
        !preflightScope.optionalActivePaths?.has(path)
          ? inactiveWarningsByPath.get(path)
          : undefined;
      if (inactiveWarning) {
        diagnostics.add(inactiveWarning);
      } else {
        needsResolution = true;
      }
    }

    preflight = { needsResolution, diagnostics: [...diagnostics] };
  }
  if (!preflight.needsResolution) {
    return {
      resolvedConfig: params.config,
      diagnostics: preflight.diagnostics,
      targetStatesByPath: {},
      hadUnresolvedTargets: false,
    };
  }
  const resolveLocally = (
    allowedPaths = params.allowedPaths,
    preflightDiagnostics = preflight.diagnostics,
  ) =>
    resolveCommandSecretRefsLocally({
      ...resolution,
      preflightDiagnostics,
      allowedPaths,
    });
  // Offline custody excludes this state root's Gateway, not an explicitly delegated target.
  if (
    params.localGatewayAbsent &&
    params.config.gateway?.mode !== "remote" &&
    !process.env.OPENCLAW_GATEWAY_URL?.trim() &&
    !process.env.OPENCLAW_GATEWAY_PORT?.trim()
  ) {
    try {
      return await resolveLocally();
    } catch {
      throw new Error(
        `${params.commandName}: failed to resolve command secrets locally. Check the configured secret sources, then retry.`,
      );
    }
  }
  const gatewayExecSecretRefCredentialPaths = resolutionPolicy.allowExecSecretRefs
    ? []
    : collectActiveGatewayExecSecretRefCredentialPaths(params.config);
  if (gatewayExecSecretRefCredentialPaths.length > 0) {
    const fallback = await resolveLocally();
    return {
      ...fallback,
      diagnostics: normalizeUniqueStringEntries([
        ...fallback.diagnostics,
        `${params.commandName}: skipped gateway secrets.resolve because gateway credentials use exec SecretRefs at ${gatewayExecSecretRefCredentialPaths.join(", ")}; rerun with --allow-exec to execute configured exec providers.`,
      ]),
    };
  }

  const { callGatewaySecretsResolve, isAllowedPathsSecretsResolveCompatError } =
    await import("./command-secret-gateway-request.js");
  let payload: SecretsResolveResult;
  try {
    payload = await callGatewaySecretsResolve(params);
  } catch (err) {
    const forcedActiveCompatFailure =
      Boolean(params.forcedActivePaths?.size) && isAllowedPathsSecretsResolveCompatError(err);
    let localFailure = "Local resolution also failed.";
    try {
      const fallback = await resolveLocally();
      const recoveredLocally = Object.values(fallback.targetStatesByPath).some(
        (state) => state === "resolved_local",
      );
      if (!forcedActiveCompatFailure || (recoveredLocally && !fallback.hadUnresolvedTargets)) {
        const fallbackMessage =
          recoveredLocally && !fallback.hadUnresolvedTargets
            ? "resolved command secrets locally."
            : "attempted local command-secret resolution.";
        return {
          ...fallback,
          diagnostics: normalizeUniqueStringEntries([
            ...fallback.diagnostics,
            `${params.commandName}: gateway secrets.resolve unavailable (${formatErrorMessage(err)}); ${fallbackMessage}`,
          ]),
        };
      }
    } catch (error) {
      localFailure = `Local resolution also failed (${formatErrorMessage(error)}).`;
    }
    if (forcedActiveCompatFailure) {
      throw new Error(
        `${params.commandName}: active gateway does not support command-scoped secret resolution (${formatErrorMessage(err)}). Update the gateway or run this command where the configured SecretRefs can be resolved locally.`,
        { cause: err },
      );
    }
    const unsupportedMessage = normalizeLowercaseStringOrEmpty(formatErrorMessage(err));
    if (
      unsupportedMessage.includes("secrets.resolve") &&
      (unsupportedMessage.includes("does not support required method") ||
        unsupportedMessage.includes("unknown method") ||
        unsupportedMessage.includes("method not found") ||
        unsupportedMessage.includes("invalid request"))
    ) {
      throw new Error(
        `${params.commandName}: active gateway does not support secrets.resolve (${formatErrorMessage(err)}). Update the gateway or run without SecretRefs.`,
        { cause: err },
      );
    }
    throw new Error(
      `${params.commandName}: failed to resolve secrets from the active gateway snapshot (${formatErrorMessage(err)}). ${localFailure} Check the configured secret sources and gateway access, then retry.`,
      { cause: err },
    );
  }

  const { validateSecretsResolveResult } =
    await import("../../packages/gateway-protocol/src/index.js");
  if (!validateSecretsResolveResult(payload)) {
    throw new Error("gateway returned invalid secrets.resolve payload.");
  }
  const parsed = {
    assignments: payload.assignments ?? [],
    diagnostics: (payload.diagnostics ?? []).filter((entry) => entry.trim().length > 0),
    inactiveRefPaths: (payload.inactiveRefPaths ?? []).filter((entry) => entry.trim().length > 0),
  };
  const diagnosticScope = { ...params, diagnostics: parsed.diagnostics };
  const gatewayDiagnostics = diagnosticScope.diagnostics.filter((diagnostic) => {
    const markerIndex = diagnostic.indexOf(":");
    if (markerIndex <= 0) {
      return true;
    }
    const path = diagnostic.slice(0, markerIndex).trim();
    if (!path.includes(".")) {
      return true;
    }
    if (
      diagnosticScope.forcedActivePaths?.has(path) ||
      diagnosticScope.optionalActivePaths?.has(path)
    ) {
      return false;
    }
    return !diagnosticScope.allowedPaths || diagnosticScope.allowedPaths.has(path);
  });
  const gatewayInactiveRefPaths = params.allowedPaths
    ? parsed.inactiveRefPaths.filter((path) => params.allowedPaths?.has(path))
    : parsed.inactiveRefPaths;
  const resolvedConfig = cloneConfigWithResolutionFacts(params.config);
  const resolvedAssignmentPaths: string[] = [];
  for (const { pathSegments, value } of parsed.assignments) {
    if (pathSegments.length === 0) {
      continue;
    }
    const path = formatConcreteConfigPath(pathSegments, resolvedConfig);
    if (params.allowedPaths && !params.allowedPaths.has(path)) {
      continue;
    }
    try {
      setPathExistingStrict(resolvedConfig, pathSegments, value);
      resolvedAssignmentPaths.push(path);
    } catch (err) {
      throw new Error(
        `${params.commandName}: failed to apply resolved secret assignment at ${path} (${formatErrorMessage(err)}).`,
        { cause: err },
      );
    }
  }
  copyConfigResolutionFactsExcept(resolvedConfig, resolvedConfig, resolvedAssignmentPaths);
  const inactiveRefPaths = new Set(
    gatewayInactiveRefPaths.length > 0
      ? gatewayInactiveRefPaths
      : gatewayDiagnostics.flatMap((diagnostic) => {
          const path = inactiveSurfaceDiagnosticPath(diagnostic);
          return path ? [path] : [];
        }),
  );
  for (const path of params.forcedActivePaths ?? []) {
    inactiveRefPaths.delete(path);
  }
  for (const path of params.optionalActivePaths ?? []) {
    inactiveRefPaths.delete(path);
  }
  const analyzed = analyzeCommandSecretTargets({
    sourceConfig: params.config,
    resolvedConfig,
    targetIds: params.targetIds,
    inactiveRefPaths,
    allowedPaths: params.allowedPaths,
    optionalActivePaths: params.optionalActivePaths,
  });
  let diagnostics = normalizeUniqueStringEntries(gatewayDiagnostics);
  const targetStatesByPath = recordCommandSecretTargetStates({
    analyzed,
    resolvedState: "resolved_gateway",
  });
  const optionalMissing = analyzed.inactive.filter((entry) =>
    params.optionalActivePaths?.has(entry.path),
  );
  if (optionalMissing.length > 0) {
    try {
      const localFallback = await resolveLocally(
        new Set(optionalMissing.map((entry) => entry.path)),
        [],
      );
      const locallyResolvedPaths: string[] = [];
      for (const entry of optionalMissing) {
        if (localFallback.targetStatesByPath[entry.path] !== "resolved_local") {
          continue;
        }
        setPathExistingStrict(
          resolvedConfig,
          entry.pathSegments,
          getPath(localFallback.resolvedConfig, entry.pathSegments),
        );
        targetStatesByPath[entry.path] = "resolved_local";
        locallyResolvedPaths.push(entry.path);
      }
      copyConfigResolutionFactsExcept(resolvedConfig, resolvedConfig, locallyResolvedPaths);
      diagnostics = normalizeUniqueStringEntries([...diagnostics, ...localFallback.diagnostics]);
      if (locallyResolvedPaths.length > 0) {
        diagnostics = normalizeUniqueStringEntries([
          ...diagnostics,
          `${params.commandName}: resolved ${locallyResolvedPaths.length} optional secret ${
            locallyResolvedPaths.length === 1 ? "path" : "paths"
          } locally after the gateway snapshot omitted them.`,
        ]);
      }
    } catch (error) {
      diagnostics = normalizeUniqueStringEntries([
        ...diagnostics,
        `${params.commandName}: optional local resolution failed (${formatErrorMessage(error)}).`,
      ]);
    }
  }
  if (analyzed.unresolved.length > 0) {
    try {
      const localFallback = await resolveLocally(
        new Set(analyzed.unresolved.map((entry) => entry.path)),
        [],
      );
      const locallyResolvedPaths = new Set<string>();
      for (const unresolved of analyzed.unresolved) {
        const localState = localFallback.targetStatesByPath[unresolved.path];
        if (localState !== "resolved_local" && localState !== "inactive_surface") {
          continue;
        }
        // Inactive classification is terminal without materializing a value.
        if (localState === "resolved_local") {
          setPathExistingStrict(
            resolvedConfig,
            unresolved.pathSegments,
            getPath(localFallback.resolvedConfig, unresolved.pathSegments),
          );
          locallyResolvedPaths.add(unresolved.path);
        }
        targetStatesByPath[unresolved.path] = localState;
      }
      copyConfigResolutionFactsExcept(resolvedConfig, resolvedConfig, [...locallyResolvedPaths]);
      diagnostics = normalizeUniqueStringEntries([...diagnostics, ...localFallback.diagnostics]);
      const stillUnresolved = analyzed.unresolved.filter(
        (entry) => targetStatesByPath[entry.path] === "unresolved",
      );
      if (stillUnresolved.length > 0) {
        diagnostics = normalizeUniqueStringEntries([
          ...diagnostics,
          ...handleUnresolvedAssignments(resolution, resolvedConfig, stillUnresolved),
        ]);
      } else if (locallyResolvedPaths.size > 0) {
        diagnostics = normalizeUniqueStringEntries([
          ...diagnostics,
          `${params.commandName}: resolved ${locallyResolvedPaths.size} secret ${
            locallyResolvedPaths.size === 1 ? "path" : "paths"
          } locally after the gateway snapshot was incomplete.`,
        ]);
      }
    } catch (error) {
      if (enforceResolved) {
        throw error;
      }
      diagnostics = normalizeUniqueStringEntries([
        ...diagnostics,
        `${params.commandName}: local fallback after incomplete gateway snapshot failed (${formatErrorMessage(error)}).`,
        ...handleUnresolvedAssignments(resolution, resolvedConfig, analyzed.unresolved),
      ]);
    }
  }

  return {
    resolvedConfig,
    diagnostics,
    targetStatesByPath,
    hadUnresolvedTargets: Object.values(targetStatesByPath).includes("unresolved"),
  };
}
