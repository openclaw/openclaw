import { isDeepStrictEqual } from "node:util";
import { findNormalizedProviderKey } from "@openclaw/model-catalog-core/provider-id";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { readAgentRosterProperty } from "../agents/agent-scope-config.js";
import { normalizedStdioLaunch, sameMcpStdioLaunch } from "../agents/mcp-stdio.js";
import { withMissingMemberRolePresets } from "../gateway/openclaw-id/member-role-presets.js";
import { isPlainObject } from "../infra/plain-object.js";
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

type AuthoredValue = { authored: unknown; source: unknown };

function selectAuthoredValue(value: unknown, rows: readonly AuthoredValue[]): AuthoredValue {
  const first = rows[0] ?? { authored: undefined, source: undefined };
  const origin = rows.find(
    (row) => isDeepStrictEqual(row.source, value) || isDeepStrictEqual(row.authored, value),
  );
  if (rows.length < 2 || origin) {
    return origin ?? first;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).flatMap(([key, item]) => {
      const children = rows.flatMap((row) => {
        const authored = asNonArrayRecord(row.authored);
        return Object.hasOwn(authored, key)
          ? [{ authored: authored[key], source: asNonArrayRecord(row.source)[key] }]
          : [];
      });
      return children.length > 0 ? [{ key, ...selectAuthoredValue(item, children) }] : [];
    });
    return {
      authored: Object.fromEntries(entries.map(({ key, authored }) => [key, authored])),
      source: Object.fromEntries(entries.map(({ key, source }) => [key, source])),
    };
  }
  const idOf = (item: unknown) => asNonArrayRecord(item).id;
  if (!Array.isArray(value) || value.some((item) => typeof idOf(item) !== "string")) {
    return first;
  }
  const itemsOf = ({ authored, source }: AuthoredValue) =>
    Array.isArray(authored) && Array.isArray(source)
      ? source.map((item, index) => ({ authored: authored[index], source: item }))
      : [];
  const ids = new Set(value.map(idOf));
  const items = [
    ...value.flatMap((item) => {
      const matches = rows
        .flatMap(itemsOf)
        .filter((candidate) => idOf(candidate.source) === idOf(item));
      return matches.length > 0 ? [selectAuthoredValue(item, matches)] : [];
    }),
    ...rows.flatMap(itemsOf).filter((item) => !ids.has(idOf(item.source))),
  ];
  return {
    authored: items.map((item) => item.authored),
    source: items.map((item) => item.source),
  };
}

function followRenamedProviders(config: unknown, authored: unknown, source: unknown) {
  const providersOf = (value: unknown) =>
    asNonArrayRecord(getConfigValueAtPath(asNonArrayRecord(value), ["models", "providers"]));
  const providers = providersOf(config);
  const before = { authored: providersOf(authored), source: providersOf(source) };
  const followed = { authored: { ...before.authored }, source: { ...before.source } };
  const keys = Object.keys(before.authored);
  const renamed = new Set(
    keys.flatMap((key) =>
      Object.hasOwn(providers, key) ? [] : (findNormalizedProviderKey(providers, key) ?? []),
    ),
  );
  if (renamed.size === 0) {
    return { authored, source };
  }
  for (const target of renamed) {
    const rows = keys
      .filter(
        (key) =>
          key === target ||
          (!Object.hasOwn(providers, key) &&
            findNormalizedProviderKey({ [key]: true }, target) !== undefined),
      )
      .toSorted((left, right) => Number(right === target) - Number(left === target))
      .map((key) => ({ authored: before.authored[key], source: before.source[key] }));
    const selected = selectAuthoredValue(providers[target], rows);
    followed.authored[target] = selected.authored;
    followed.source[target] = selected.source;
  }
  const withProviders = (value: unknown, next: Record<string, unknown>) => {
    const root = asNonArrayRecord(value);
    return { ...root, models: { ...asNonArrayRecord(root.models), providers: next } };
  };
  return {
    authored: withProviders(authored, followed.authored),
    source: withProviders(source, followed.source),
  };
}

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
    const followed = followRenamedProviders(config, authored, comparisonSource);
    return coerceConfig(
      restoreEnvVarRefsFromResolved(
        config,
        project(followed.authored),
        project(followed.source),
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
