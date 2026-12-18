import {
  parseConcreteConfigPathTokens,
  type ConcreteConfigPathSegment,
} from "../shared/dot-path.js";
import { scanEnvTemplateTokens, type EnvSubstitutionWarning } from "./env-substitution.js";
import { copyConfiguredModelDefaults } from "./model-provider-rows.js";
import {
  parseSecretRef,
  DEFAULT_SECRET_PROVIDER_ALIAS,
  isValidEnvSecretRefId,
  type SecretRef,
} from "./types.secrets.js";

export type ConfigResolutionFacts = ReadonlySet<string> | null;

const configResolutionFacts = new WeakMap<object, ReadonlySet<string>>();
type ConfigEnvSecretRefFact = Readonly<{
  ref: SecretRef;
  state: "pending" | "resolved";
}>;

const envSecretRefsByFacts = new WeakMap<
  ReadonlySet<string>,
  ReadonlyMap<string, ConfigEnvSecretRefFact>
>();
const envTemplateRefsByFacts = new WeakMap<
  ReadonlySet<string>,
  ReadonlyMap<string, ReadonlySet<string>>
>();

export function createConfigResolutionFacts(
  warnings: readonly EnvSubstitutionWarning[],
  pendingEnvSecretRefs: ReadonlyMap<string, string> = new Map(),
  envProvider: string | undefined = DEFAULT_SECRET_PROVIDER_ALIAS,
  resolvedEnvSecretRefs: ReadonlyMap<string, string> = new Map(),
  envTemplateRefs: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ReadonlySet<string> {
  const facts = new Set(warnings.map(({ configPath }) => configPath));
  const provider = envProvider?.trim() || DEFAULT_SECRET_PROVIDER_ALIAS;
  if (pendingEnvSecretRefs.size > 0 || resolvedEnvSecretRefs.size > 0) {
    const envSecretRefs = new Map<string, ConfigEnvSecretRefFact>();
    for (const [state, refs] of [
      ["pending", pendingEnvSecretRefs],
      ["resolved", resolvedEnvSecretRefs],
    ] as const) {
      for (const [path, id] of refs) {
        envSecretRefs.set(path, { ref: { source: "env", provider, id }, state });
      }
    }
    envSecretRefsByFacts.set(facts, envSecretRefs);
  }
  if (envTemplateRefs.size > 0) {
    const copied = new Map<string, ReadonlySet<string>>();
    for (const [path, ids] of envTemplateRefs) {
      if (ids.size > 0) {
        copied.set(path, new Set(ids));
      }
    }
    if (copied.size > 0) {
      envTemplateRefsByFacts.set(facts, copied);
    }
  }
  return facts;
}

export function setConfigResolutionFacts(target: unknown, facts: ConfigResolutionFacts): void {
  if (!target || typeof target !== "object") {
    return;
  }
  if (facts === null) {
    configResolutionFacts.delete(target);
    return;
  }
  configResolutionFacts.set(target, facts);
}

export function getConfigResolutionFacts(target: unknown): ConfigResolutionFacts {
  return target && typeof target === "object" ? (configResolutionFacts.get(target) ?? null) : null;
}

export function copyConfigResolutionFacts(source: unknown, target: unknown): void {
  setConfigResolutionFacts(target, getConfigResolutionFacts(source));
}

export function cloneConfigWithResolutionFacts<T>(value: T): T {
  const cloned = structuredClone(value);
  copyConfigResolutionFacts(value, cloned);
  copyConfiguredModelDefaults(value, cloned);
  return cloned;
}

export function copyConfigResolutionFactsExcept(
  source: unknown,
  target: unknown,
  paths: readonly string[],
): void {
  applyConfigResolutionFactsExcept(getConfigResolutionFacts(source), target, paths);
}

function applyConfigResolutionFactsExcept(
  facts: ConfigResolutionFacts,
  target: unknown,
  paths: readonly string[],
): void {
  if (facts === null) {
    setConfigResolutionFacts(target, null);
    return;
  }
  const envSecretRefs = envSecretRefsByFacts.get(facts);
  const envTemplateRefs = envTemplateRefsByFacts.get(facts);
  if (
    !paths.some(
      (path) =>
        facts.has(path) || envSecretRefs?.has(path) === true || envTemplateRefs?.has(path) === true,
    )
  ) {
    setConfigResolutionFacts(target, facts);
    return;
  }
  const remaining = new Set(facts);
  paths.forEach((path) => remaining.delete(path));
  if (envSecretRefs) {
    const remainingEnvSecretRefs = new Map(envSecretRefs);
    paths.forEach((path) => remainingEnvSecretRefs.delete(path));
    if (remainingEnvSecretRefs.size > 0) {
      envSecretRefsByFacts.set(remaining, remainingEnvSecretRefs);
    }
  }
  if (envTemplateRefs) {
    const remainingEnvTemplateRefs = new Map(envTemplateRefs);
    paths.forEach((path) => remainingEnvTemplateRefs.delete(path));
    if (remainingEnvTemplateRefs.size > 0) {
      envTemplateRefsByFacts.set(remaining, remainingEnvTemplateRefs);
    }
  }
  setConfigResolutionFacts(target, remaining);
}

type SerializedConfigResolutionFacts = Readonly<{
  unresolvedPaths: readonly string[];
  envSecretRefs: readonly (readonly [string, ConfigEnvSecretRefFact])[];
  envTemplateRefs: readonly (readonly [string, readonly string[]])[];
}> | null;

export function serializeConfigResolutionFacts(
  target: unknown,
  includesPath?: (path: string) => boolean,
): SerializedConfigResolutionFacts {
  const facts = getConfigResolutionFacts(target);
  if (facts === null) {
    return null;
  }
  const unresolvedPaths = [...facts];
  const envSecretRefs = [...(envSecretRefsByFacts.get(facts) ?? [])];
  const envTemplateRefs = [...(envTemplateRefsByFacts.get(facts) ?? [])].map(
    ([path, ids]) => [path, [...ids].toSorted()] as const,
  );
  return {
    unresolvedPaths: (includesPath
      ? unresolvedPaths.filter(includesPath)
      : unresolvedPaths
    ).toSorted(),
    envSecretRefs: (includesPath
      ? envSecretRefs.filter(([path]) => includesPath(path))
      : envSecretRefs
    ).toSorted(([left], [right]) => left.localeCompare(right)),
    envTemplateRefs: (includesPath
      ? envTemplateRefs.filter(([path]) => includesPath(path))
      : envTemplateRefs
    ).toSorted(([left], [right]) => left.localeCompare(right)),
  };
}

export function restoreConfigResolutionFacts(
  target: unknown,
  data: SerializedConfigResolutionFacts,
): void {
  if (data === null) {
    setConfigResolutionFacts(target, null);
    return;
  }
  const facts = new Set(data.unresolvedPaths);
  if (data.envSecretRefs.length > 0) {
    envSecretRefsByFacts.set(facts, new Map(data.envSecretRefs));
  }
  if (data.envTemplateRefs.length > 0) {
    envTemplateRefsByFacts.set(
      facts,
      new Map(data.envTemplateRefs.map(([path, ids]) => [path, new Set(ids)])),
    );
  }
  setConfigResolutionFacts(target, facts);
}

export function hasUnresolvedConfigPath(target: unknown, path: string): boolean {
  return getConfigResolutionFacts(target)?.has(path) === true;
}

export function getAuthoredConfigSecretRef(target: unknown, path: string): SecretRef | null {
  const facts = getConfigResolutionFacts(target);
  const fact = facts ? envSecretRefsByFacts.get(facts)?.get(path) : undefined;
  return fact?.state === "pending" ? fact.ref : null;
}

export function getResolvedConfigEnvSecretRef(target: unknown, path: string): SecretRef | null {
  const facts = getConfigResolutionFacts(target);
  const fact = facts ? envSecretRefsByFacts.get(facts)?.get(path) : undefined;
  return fact?.state === "resolved" ? fact.ref : null;
}

function addEnvTemplateRefIds(value: string, ids: Set<string>): void {
  for (const token of scanEnvTemplateTokens(value)) {
    if (token.kind === "substitution") {
      ids.add(token.name);
    }
  }
}

export function collectEnvSecretRefIds(value: unknown): Set<string> {
  const facts = getConfigResolutionFacts(value);
  const ids = new Set<string>();
  for (const { ref } of (facts && envSecretRefsByFacts.get(facts))?.values() ?? []) {
    ids.add(ref.id);
  }
  for (const templateIds of (facts && envTemplateRefsByFacts.get(facts))?.values() ?? []) {
    for (const id of templateIds) {
      ids.add(id);
    }
  }
  const seen = new WeakSet<object>();
  const visit = (candidate: unknown): void => {
    const ref = typeof candidate === "string" && facts !== null ? null : parseSecretRef(candidate);
    if (ref?.source === "env" && isValidEnvSecretRefId(ref.id)) {
      ids.add(ref.id);
      return;
    }
    if (typeof candidate === "string") {
      if (facts === null) {
        addEnvTemplateRefIds(candidate, ids);
      }
      return;
    }
    if (typeof candidate !== "object" || candidate === null || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    for (const child of Array.isArray(candidate) ? candidate : Object.values(candidate)) {
      visit(child);
    }
  };
  visit(value);
  return ids;
}

function readConfigFactPathValue(
  root: unknown,
  tokens: readonly ConcreteConfigPathSegment[],
): { value: unknown } | undefined {
  let cursor: unknown = root;
  for (const token of tokens) {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      Array.isArray(cursor) !== (typeof token === "number") ||
      !Object.hasOwn(cursor, token)
    ) {
      return undefined;
    }
    cursor = Reflect.get(cursor, token);
  }
  return { value: cursor };
}

export function captureConfigResolutionFactsThroughRewrite(
  source: unknown,
): (target: unknown) => void {
  const facts = getConfigResolutionFacts(source);
  if (facts === null) {
    return (target) => setConfigResolutionFacts(target, null);
  }
  const recorded = new Set([
    ...facts,
    ...(envSecretRefsByFacts.get(facts)?.keys() ?? []),
    ...(envTemplateRefsByFacts.get(facts)?.keys() ?? []),
  ]);
  const observations = [...recorded].map((path) => {
    let tokens: ConcreteConfigPathSegment[];
    try {
      tokens = parseConcreteConfigPathTokens(path);
    } catch {
      return { path, tokens: undefined, before: undefined };
    }
    return { path, tokens, before: readConfigFactPathValue(source, tokens) };
  });
  return (target) =>
    applyConfigResolutionFactsExcept(
      facts,
      target,
      observations
        .filter(({ tokens, before }) => {
          const after = tokens && readConfigFactPathValue(target, tokens);
          return !before || !after || !Object.is(before.value, after.value);
        })
        .map(({ path }) => path),
    );
}

export function copyConfigResolutionFactsThroughRewrite(source: unknown, target: unknown): void {
  captureConfigResolutionFactsThroughRewrite(source)(target);
}

export function resolveConfigSecretRef(params: {
  config: unknown;
  path: string;
  value: unknown;
  defaults?: Parameters<typeof parseSecretRef>[1];
  includeResolved?: boolean;
}): SecretRef | null {
  return typeof params.value === "string" && getConfigResolutionFacts(params.config) !== null
    ? (getAuthoredConfigSecretRef(params.config, params.path) ??
        (params.includeResolved ? getResolvedConfigEnvSecretRef(params.config, params.path) : null))
    : parseSecretRef(params.value, params.defaults);
}

export function hasUnresolvedConfigPathInSubtree(target: unknown, path: string): boolean {
  const facts = getConfigResolutionFacts(target);
  if (facts === null) {
    return false;
  }
  for (const candidate of facts) {
    if (
      candidate === path ||
      candidate.startsWith(`${path}.`) ||
      candidate.startsWith(`${path}[`)
    ) {
      return true;
    }
  }
  return false;
}
