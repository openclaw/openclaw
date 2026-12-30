import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ReadConfigFileSnapshotWithPluginMetadataResult } from "../config/io.types.js";
import { prepareConfigWriteTopology } from "../config/io.write-topology.js";
import { applyMergePatch, createMergePatch } from "../config/merge-patch.js";
import {
  collectBaseArrayPaths,
  formatConfigPatchPath,
  normalizeConfigPatchReplacePaths,
} from "../config/patch-replace-paths.js";
import { resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveIdentityPathViaExistingAncestorSync as identity } from "../infra/path-existence.js";
import { isPlainObject } from "../infra/plain-object.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import { shortenHomePath } from "../utils.js";
import { getAtPath } from "./config-cli-path.js";
import type { OwnerRequest } from "./local-state-owner.js";

const MAX_REPLACE_PATHS = 256;
const CONFIG_APPLY_CONFIRM_TIMEOUT_MS = 2_000;
const CONFIG_APPLY_CONFIRM_INTERVAL_MS = 250;

async function confirmSavedConfig(requestOwner: OwnerRequest, error: unknown): Promise<boolean> {
  const { isGatewayClientRequestError } = await import("../gateway/call.js");
  const reply = error instanceof Error ? error.cause : undefined;
  if (
    !isGatewayClientRequestError(reply) ||
    reply.gatewayCode !== "UNAVAILABLE" ||
    !reply.message.startsWith(
      "config.patch persisted but was not applied to the active Gateway (failed);",
    ) ||
    !isPlainObject(reply.details) ||
    !isPlainObject(reply.details.persistedConfig)
  ) {
    return false;
  }
  const { hash } = reply.details.persistedConfig;
  if (typeof hash !== "string" || !hash) {
    return false;
  }
  const signal = AbortSignal.timeout(CONFIG_APPLY_CONFIRM_TIMEOUT_MS);
  try {
    while (!signal.aborted) {
      const revision = await requestOwner<{
        hash?: unknown;
        configRevisionHash?: unknown;
        appliedConfigHash?: unknown;
      }>("config.get", {}, { signal });
      if (
        !signal.aborted &&
        revision.hash === hash &&
        typeof revision.configRevisionHash === "string" &&
        revision.configRevisionHash &&
        revision.configRevisionHash === revision.appliedConfigHash
      ) {
        return true;
      }
      await delay(CONFIG_APPLY_CONFIRM_INTERVAL_MS, undefined, { signal });
    }
  } catch {}
  return false;
}

function collectReplacePaths(patch: unknown, bases: unknown[], parentPath?: string): string[] {
  if (!isPlainObject(patch)) {
    return [];
  }
  return Object.entries(patch).flatMap(([key, value]) => {
    const path = formatConfigPatchPath(parentPath, key);
    const baseValues = bases.map((base) => (isPlainObject(base) ? base[key] : undefined));
    if (isPlainObject(value)) {
      return collectReplacePaths(value, baseValues, path);
    }
    const removed = baseValues.flatMap((baseValue) => collectBaseArrayPaths(baseValue, path));
    return Array.from(new Set(Array.isArray(value) ? [path].concat(removed) : removed));
  });
}

function createOwnerMergePatch(previous: OpenClawConfig, next: OpenClawConfig, gateway?: unknown) {
  const patch = createMergePatch(previous, next);
  const replacePaths = collectReplacePaths(patch, [previous, gateway]);
  const apply = (base: OpenClawConfig): OpenClawConfig => {
    const merged = applyMergePatch(base, patch, {
      mergeObjectArraysById: true,
      replaceArrayPaths: new Set(replacePaths),
    });
    // SAFETY: a patch between validated configs over a validated config models the Gateway's merge; the Gateway validates the real result.
    return merged as OpenClawConfig;
  };
  return { patch, replacePaths, apply };
}

export async function prepareConfigOwnerChange(
  params: ReadConfigFileSnapshotWithPluginMetadataResult & {
    previous: OpenClawConfig;
    next: OpenClawConfig;
    explicitSetPaths: readonly (readonly string[])[];
    unsetPaths: readonly (readonly string[])[];
    env: NodeJS.ProcessEnv;
  },
) {
  const { previous, explicitSetPaths, unsetPaths, ...read } = params;
  const local = await prepareConfigWriteTopology({
    ...read,
    nextConfig: params.next,
    options: { explicitSetPaths },
    unsetPaths,
  });
  const refusal = (cause?: unknown) =>
    new Error(
      "The running Gateway would save a different result for this change: it cannot see which paths this command set, so it would recompute environment references or agent, auth or session-store ownership differently. Nothing was sent and no settings were saved. Split the change into separate commands (for example set an owner path after the roster or store change), or stop the Gateway through its service owner, wait for ownership to release, then rerun this exact command.",
      cause === undefined ? undefined : { cause },
    );
  const owner = await prepareConfigWriteTopology({
    ...read,
    nextConfig: createOwnerMergePatch(previous, local.authoredConfig).apply(
      params.snapshot.sourceConfig,
    ),
    options: {},
    unsetPaths: [],
  }).catch((error: unknown) => {
    throw refusal(error);
  });
  if (!isDeepStrictEqual(owner.authoredConfig, local.authoredConfig)) {
    throw refusal();
  }
  return {
    previous,
    next: local.authoredConfig,
    clearedSessionStoreOwner: local.clearedSessionStoreOwner,
  };
}

function* listsReplacedByObjects(
  base: unknown,
  patch: unknown,
  path: string[] = [],
): Generator<string[]> {
  if (!isPlainObject(patch)) {
    return;
  }
  if (Array.isArray(base)) {
    yield path;
  } else if (isPlainObject(base)) {
    for (const [key, value] of Object.entries(patch)) {
      if (Object.hasOwn(base, key)) {
        yield* listsReplacedByObjects(base[key], value, [...path, key]);
      }
    }
  }
}

function formatArrayReplacePath(base: unknown, path: readonly string[]): string | undefined {
  let current: unknown = base;
  let formatted: string | undefined;
  let propertyPath: string | undefined;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = parseConfigPathArrayIndex(segment);
      if (index === undefined || index >= current.length) {
        return undefined;
      }
      current = current[index];
      formatted = `${formatted ?? ""}[]`;
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
    formatted = formatConfigPatchPath(formatted, segment);
    propertyPath = formatted;
  }
  if (!Array.isArray(current) || !propertyPath) {
    return undefined;
  }
  return propertyPath.endsWith("[]") ? `${propertyPath}[]` : propertyPath;
}

function buildConfigOwnerPatch(
  change: { previous: OpenClawConfig; next: OpenClawConfig },
  owner: { hash?: unknown; config?: unknown },
  replaceObjectPaths: string[][],
) {
  const { patch, replacePaths, apply } = createOwnerMergePatch(
    change.previous,
    change.next,
    owner.config,
  );
  const seenReplacePaths = new Set(replacePaths);
  for (const path of replaceObjectPaths) {
    if (!isPlainObject(getAtPath(change.next, path).value)) {
      continue;
    }
    for (const base of [change.previous, owner.config]) {
      const replacePath = formatArrayReplacePath(base, path);
      if (replacePath && !seenReplacePaths.has(replacePath)) {
        seenReplacePaths.add(replacePath);
        replacePaths.push(replacePath);
      }
    }
  }
  // Different lists can share one dotted path, so infer consent only when all of them were named.
  const inferred = new Map<string, boolean>();
  for (const base of [change.previous, owner.config]) {
    for (const path of listsReplacedByObjects(base, patch)) {
      const replacePath = path.reduce(formatConfigPatchPath, "");
      const named = replaceObjectPaths.some((root) => root.every((key, i) => key === path[i]));
      inferred.set(replacePath, named && inferred.get(replacePath) !== false);
    }
  }
  const confirmed = normalizeConfigPatchReplacePaths(replacePaths);
  for (const [replacePath, named] of inferred) {
    // Skip text the Gateway would rewrite, and "[]", its notation for entries of ID-keyed lists.
    if (
      named &&
      replacePaths.length < MAX_REPLACE_PATHS &&
      !replacePath.includes("[]") &&
      !confirmed.has(replacePath) &&
      normalizeConfigPatchReplacePaths([replacePath]).has(replacePath)
    ) {
      replacePaths.push(replacePath);
    }
  }
  if (
    replacePaths.length > MAX_REPLACE_PATHS ||
    !isDeepStrictEqual(apply(change.previous), change.next)
  ) {
    throw new Error(
      "This change cannot be expressed as a Gateway config patch, so it was not sent to the running Gateway. No settings were saved. To apply it, stop the Gateway through its service owner, wait for ownership to release, then rerun this exact command.",
    );
  }
  return {
    raw: JSON.stringify(patch),
    ...(typeof owner.hash === "string" ? { baseHash: owner.hash } : {}),
    ...(replacePaths.length > 0 ? { replacePaths } : {}),
  };
}

export async function bindConfigOwner(requestOwner: OwnerRequest, env: NodeJS.ProcessEnv) {
  const current = await requestOwner<{ hash?: unknown; path?: unknown; config?: unknown }>(
    "config.get",
    {},
  );
  const selected = resolveConfigPath(env);
  if (typeof current.path !== "string" || identity(current.path) !== identity(selected)) {
    throw new Error(
      `The running Gateway owns this state directory but uses config file ${typeof current.path === "string" ? shortenHomePath(current.path) : "<unknown>"}, not ${shortenHomePath(selected)}. Nothing was sent and no settings were saved. Rerun with the Gateway's config path, or stop the Gateway through its service owner and rerun this exact command.`,
    );
  }
  if (!getDatabaseEngineSelection()) {
    const { readConfigSnapshotForEngineSelection } =
      await import("../commands/config-preflight-snapshot.js");
    await readConfigSnapshotForEngineSelection();
  }
  return async (
    change: { previous: OpenClawConfig; next: OpenClawConfig },
    replaceObjectPaths: string[][] = [],
  ) => {
    const patch = buildConfigOwnerPatch(change, current, replaceObjectPaths);
    const result = await requestOwner<{
      restart?: unknown;
      restartPending?: unknown;
      billingRouteWarnings?: unknown;
    }>("config.patch", patch).catch(async (error: unknown) => {
      if (!(await confirmSavedConfig(requestOwner, error))) {
        throw error;
      }
      return null;
    });
    if (result === null) {
      return { hint: "The Gateway applied the change.", warnings: [] };
    }
    return {
      hint:
        result.restart || result.restartPending
          ? "The Gateway is restarting to apply it."
          : undefined,
      warnings: Array.isArray(result.billingRouteWarnings)
        ? result.billingRouteWarnings.filter((warning) => typeof warning === "string")
        : [],
    };
  };
}
