import { readAgentRosterProperty } from "../agents/agent-scope-config.js";
import { normalizedStdioLaunch, sameMcpStdioLaunch } from "../agents/mcp-stdio.js";
import { withMissingMemberRolePresets } from "../gateway/openclaw-id/member-role-presets.js";
import { isOpenClawIdEnabled } from "../shared/openclaw-id-policy.js";
import { createConfigRuntimeEnvBase } from "./config-env-vars.js";
import { getConfigValueAtPath } from "./config-paths.js";
import { resolveWriteEnvSnapshotForPath, restoreEnvVarRefsFromResolved } from "./env-preserve.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import {
  collectChangedConfigPaths,
  resolveIncludeWriteBoundary,
} from "./include-write-boundary.js";
import { coerceConfig, resolveConfigForRead } from "./io.read-helpers.js";
import type { ConfigWriteInputBasis, ConfigWriteOptions } from "./io.types.js";
import { setConfigResolutionFacts } from "./resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";

export type ConfigWriteSourceProjectionParams = {
  inputBasis?: ConfigWriteInputBasis;
  runtimeConfig: unknown;
  sourceConfig: unknown;
  nextConfig: unknown;
  unsetPaths?: readonly string[][];
  explicitSetPaths?: readonly (readonly string[])[];
  explicitSetValueSource?: unknown;
};

export function prepareProjectedConfigWriteValues(
  params: {
    snapshot: ConfigFileSnapshot;
    nextConfig: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    writeOptions?: Pick<ConfigWriteOptions, "expectedConfigPath" | "envSnapshotForRestore">;
    lowerPrecedenceEnv?: Readonly<Record<string, string>>;
    explicitSetPaths?: readonly (readonly string[])[];
    explicitSetValueSource?: OpenClawConfig;
  },
  projectAuthoredAgentRosterForWrite: (params: {
    rootAuthoredConfig: unknown;
    sourceConfigBeforeMigrations?: unknown;
  }) => unknown,
) {
  const { snapshot } = params;
  const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  const authored = snapshot.authoredConfig ?? snapshot.parsed;
  const inputEnv = resolveWriteEnvSnapshotForPath({
    actualConfigPath: snapshot.path,
    expectedConfigPath: params.writeOptions?.expectedConfigPath,
    envSnapshotForRestore: params.writeOptions?.envSnapshotForRestore,
  });
  const inputSource = inputEnv
    ? resolveConfigEnvVars(authored, inputEnv, { onMissing: () => {} })
    : source;
  const restore = (
    config: OpenClawConfig,
    explicitSetPaths?: readonly (readonly string[])[],
    comparisonSource: unknown = source,
  ) => {
    const canonicalRoster = readAgentRosterProperty(config)?.kind === "entries";
    const project = (value: unknown) =>
      canonicalRoster
        ? projectAuthoredAgentRosterForWrite({
            rootAuthoredConfig: value,
            sourceConfigBeforeMigrations: comparisonSource,
          })
        : value;
    return coerceConfig(
      restoreEnvVarRefsFromResolved(
        config,
        project(authored),
        project(comparisonSource),
        explicitSetPaths,
      ),
    );
  };
  const nextConfig =
    !isOpenClawIdEnabled(snapshot.sourceConfig.gateway?.openclawId) &&
    isOpenClawIdEnabled(params.nextConfig.gateway?.openclawId)
      ? withMissingMemberRolePresets(params.nextConfig)
      : params.nextConfig;
  const restored = restore(nextConfig, params.explicitSetPaths, inputSource);
  const resolution = resolveConfigForRead(
    restored,
    createConfigRuntimeEnvBase(source, params.env),
    params.lowerPrecedenceEnv,
  );
  const candidate = coerceConfig(resolution.resolvedConfigRaw);
  const authoredSourceConfig = restore(snapshot.sourceConfig);
  const previous = snapshot.sourceConfig.mcp;
  let writePath: readonly string[] | undefined;
  const canClearTarget = (name: string) => {
    if (!snapshot.includeProvenance?.length) {
      return true;
    }
    if (snapshot.includeProvenance.some((entry) => entry.shadowedMcpTraceTargets?.includes(name))) {
      return false;
    }
    writePath ??=
      resolveIncludeWriteBoundary({
        provenance: snapshot.includeProvenance,
        changed: collectChangedConfigPaths(authoredSourceConfig, restored),
      })?.boundaryPath ?? [];
    if (writePath.length > 0) {
      return writePath.length === 1 && writePath[0] === "mcp";
    }
    const root = coerceConfig(snapshot.parsed);
    if (typeof getConfigValueAtPath(root, ["mcp", "traceContextTargets", name]) !== "string") {
      return false;
    }
    if (
      !sameMcpStdioLaunch(authoredSourceConfig.mcp?.servers?.[name], restored.mcp?.servers?.[name])
    ) {
      return true;
    }
    const before = normalizedStdioLaunch(previous?.servers?.[name]);
    const after = normalizedStdioLaunch(candidate.mcp?.servers?.[name]);
    return collectChangedConfigPaths(before, after).paths.some((path) => {
      const authoredValue = getConfigValueAtPath(root, ["mcp", "servers", name, ...path]);
      if (!Array.isArray(authoredValue)) {
        return typeof authoredValue === "string";
      }
      return authoredValue.some((arg, index) => {
        const fromEnd = index - authoredValue.length;
        return typeof arg === "string" && before?.args.at(fromEnd) !== after?.args.at(fromEnd);
      });
    });
  };
  const revoked = Object.entries(previous?.traceContextTargets ?? {}).flatMap(([name, target]) => {
    if (
      typeof target !== "string" ||
      !target.startsWith("stdio:") ||
      candidate.mcp?.traceContextTargets?.[name] !== target ||
      !normalizedStdioLaunch(previous?.servers?.[name])
    ) {
      return [];
    }
    return sameMcpStdioLaunch(previous?.servers?.[name], candidate.mcp.servers?.[name]) ||
      !canClearTarget(name)
      ? []
      : [name];
  });
  const keepCurrentGrants = (config: OpenClawConfig) => {
    if (!revoked.length || !config.mcp?.traceContextTargets) {
      return config;
    }
    const targets = { ...config.mcp.traceContextTargets };
    for (const name of revoked) {
      delete targets[name];
    }
    const mcp = { ...config.mcp };
    if (
      Object.keys(targets).length ||
      snapshot.includeProvenance?.some(
        ({ path }) => path.length === 2 && path[0] === "mcp" && path[1] === "traceContextTargets",
      )
    ) {
      mcp.traceContextTargets = targets;
    } else {
      delete mcp.traceContextTargets;
    }
    return { ...config, mcp };
  };
  const authoredConfig = keepCurrentGrants(restored);
  const resolvedConfig = keepCurrentGrants(candidate);
  setConfigResolutionFacts(resolvedConfig, resolution.resolutionFacts);
  return {
    authoredConfig,
    resolutionEnv: resolution.envSnapshotForRestore,
    explicitSetValueSource: params.explicitSetValueSource
      ? keepCurrentGrants(
          restore(params.explicitSetValueSource, params.explicitSetPaths, inputSource),
        )
      : authoredConfig,
    resolvedConfig,
    authoredSourceConfig,
    authoredRuntimeConfig: restore(snapshot.runtimeConfig),
  };
}
