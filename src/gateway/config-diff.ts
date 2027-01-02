import { isDeepStrictEqual } from "node:util";
import { resolveGatewayPort } from "../config/paths.js";
import * as talk from "../config/talk.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isPlainObject } from "../utils.js";

function collectConfigDiffPaths(
  prev: unknown,
  next: unknown,
  prefix: string,
  refinementPrefixes: readonly string[],
  paths: string[],
  emptyParents?: string[],
): void {
  if (prev === next) {
    return;
  }
  const prevIsPlainObject = isPlainObject(prev);
  const nextIsPlainObject = isPlainObject(next);
  if (
    (prevIsPlainObject && nextIsPlainObject) ||
    ((prevIsPlainObject || nextIsPlainObject) &&
      refinementPrefixes.some((entry) => (prefix ? entry.startsWith(`${prefix}.`) : true)))
  ) {
    const prevRecord = prevIsPlainObject ? prev : {};
    const nextRecord = nextIsPlainObject ? next : {};
    const previousKeys = Object.keys(prevRecord);
    const nextKeys = Object.keys(nextRecord);
    const keys = new Set([...previousKeys, ...nextKeys]);
    if (
      prefix === "models.providers" &&
      previousKeys.length === keys.size &&
      nextKeys.length === keys.size &&
      previousKeys.some((key, index) => key !== nextKeys[index])
    ) {
      paths.push(prefix);
    }
    if (keys.size === 0 && prevIsPlainObject !== nextIsPlainObject) {
      emptyParents?.push(prefix || "<root>");
    }
    for (const key of keys) {
      const prevValue = prevRecord[key];
      const nextValue = nextRecord[key];
      if (prevValue === undefined && nextValue === undefined) {
        continue;
      }
      const childPrefix = prefix ? `${prefix}.${key}` : key;
      collectConfigDiffPaths(
        prevValue,
        nextValue,
        childPrefix,
        refinementPrefixes,
        paths,
        emptyParents,
      );
    }
    return;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    if (isDeepStrictEqual(prev, next)) {
      return;
    }
  }
  paths.push(prefix || "<root>");
}

export function diffConfigPaths(
  prev: unknown,
  next: unknown,
  prefix = "",
  refinementPrefixes: readonly string[] = [],
): string[] {
  const paths: string[] = [];
  collectConfigDiffPaths(prev, next, prefix, refinementPrefixes, paths);
  return paths;
}

function projectGatewayReloadBoundaries(config: OpenClawConfig) {
  return {
    talk: {
      provider: talk.resolveConfiguredTalkSpeechProviderId(config),
      realtime: { provider: talk.resolveConfiguredTalkRealtimeProviderId(config) },
    },
  };
}

function keepsGatewayListener(
  path: string,
  prevConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): boolean {
  if (path === "gateway.port") {
    const env = { ...process.env, OPENCLAW_GATEWAY_PORT: undefined };
    return resolveGatewayPort(prevConfig, env) === resolveGatewayPort(nextConfig, env);
  }
  if (path === "gateway.tailscale" || path === "gateway.tailscale.mode") {
    return [prevConfig, nextConfig].every(
      (config) => (config.gateway?.tailscale?.mode ?? "off") === "off",
    );
  }
  return false;
}

export function diffGatewayReloadPaths(
  prevConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
  reloadPrefixes: Iterable<string>,
): string[] {
  return diffGatewayConfigPaths(prevConfig, nextConfig, reloadPrefixes).reloadPaths;
}

export function diffGatewayConfigPaths(
  prevConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
  reloadPrefixes: Iterable<string>,
) {
  const refinementPrefixes = new Set(reloadPrefixes);
  const refineChannelModels = [...refinementPrefixes].some((prefix) =>
    prefix.startsWith("channels.modelByChannel.*."),
  );
  for (const config of [prevConfig, nextConfig]) {
    if (refineChannelModels) {
      for (const channel of Object.keys(config.channels?.modelByChannel ?? {})) {
        refinementPrefixes.add(`channels.modelByChannel.${channel}.*`);
      }
    }
    for (const pluginId of Object.keys(config.plugins?.entries ?? {})) {
      refinementPrefixes.add(`plugins.entries.${pluginId}`);
    }
  }
  const rosterPaths: string[] = [];
  if ((prevConfig.agents?.entries === undefined) !== (nextConfig.agents?.entries === undefined)) {
    rosterPaths.push("agents.entries");
  }
  const refineDecisionModel = refinementPrefixes.delete("agents.entries.*.decisionModel");
  for (const [config, other] of [
    [prevConfig, nextConfig],
    [nextConfig, prevConfig],
  ] as const) {
    for (const [agentId, agent] of Object.entries(config.agents?.entries ?? {})) {
      if (!Object.hasOwn(other.agents?.entries ?? {}, agentId)) {
        rosterPaths.push(`agents.entries.${agentId}`);
      }
      if (refineDecisionModel && agent.decisionModel !== undefined) {
        refinementPrefixes.add(`agents.entries.${agentId}.decisionModel`);
      }
    }
  }
  const changedPaths: string[] = [];
  const emptyParents: string[] = [];
  collectConfigDiffPaths(
    prevConfig,
    nextConfig,
    "",
    [...refinementPrefixes],
    changedPaths,
    emptyParents,
  );
  const boundaryPaths = diffConfigPaths(
    projectGatewayReloadBoundaries(prevConfig),
    projectGatewayReloadBoundaries(nextConfig),
  );
  const allPaths = [
    ...changedPaths,
    ...[...rosterPaths, ...boundaryPaths].filter((path) => !changedPaths.includes(path)),
  ];
  const authChanged = allPaths.some((path) => /^gateway\.auth(\.|$)/.test(path));
  return {
    reloadPaths: authChanged
      ? allPaths
      : allPaths.filter((path) => !keepsGatewayListener(path, prevConfig, nextConfig)),
    changedPaths: emptyParents.length ? [...new Set([...allPaths, ...emptyParents])] : allPaths,
  };
}
