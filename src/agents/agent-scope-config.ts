import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  resolvePrimaryStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../cli/command-format.js";
import { hasExplicitModelPolicyAllow } from "../config/model-policy-allowlist-migration.js";
import { resolveStateDir } from "../config/paths.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../config/sessions/session-store-owner.js";
import type {
  AgentContextLimitsConfig,
  AgentDefaultsConfig,
} from "../config/types.agent-defaults.js";
import type { AgentConfig } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.js";
import {
  classifySessionKeyShape,
  LEGACY_IMPLICIT_AGENT_ID,
  normalizeAgentId,
  normalizeAgentIdSelectorStrict,
  normalizeAgentIdStrict,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { resolveUserPath } from "../utils.js";
import { registerResolvedAgentDir } from "./agent-dir-registry.js";
import {
  hasAgentRosterProperty,
  listAgentEntriesWithSource,
  listAgentIds,
  readAgentRosterProperty,
  readAgentRosterFacts,
  tryResolveLegacyDataOwner,
  tryResolveRawLegacyDefaultAgentId,
  tryResolveSoleAgentId,
} from "./agent-roster.js";
import { resolveDefaultAgentWorkspaceDir } from "./workspace-default.js";

export {
  hasAgentRosterProperty,
  listAgentEntries,
  listAgentEntriesWithSource,
  listAgentIds,
  readAgentRosterProperty,
  tryResolveDefaultAgentId,
  tryResolveSoleAgentId,
  withAgentRosterFactsBatch,
  type ListedAgentEntry,
} from "./agent-roster.js";

type AgentEntry = AgentConfig;
type AgentEntriesConfig = NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]>;
type MutableAgentEntry = AgentEntry | AgentEntriesConfig[string];
export type AgentSelectionContext = {
  surface: string;
  hint: string;
};

export class AgentSelectionRequiredError extends Error {
  readonly code = "AGENT_SELECTION_REQUIRED";
  readonly agentIds: string[];
  readonly hint: string;

  constructor(
    agentIds: string[],
    reason: AgentSelectionContext | string = {
      surface: "this operation",
      hint: "Select an agent explicitly; CLI callers can pass --agent <id>, channels can add a binding, and ambient services can set their agentId target.",
    },
  ) {
    const { surface, hint } =
      typeof reason === "string" ? { surface: undefined, hint: reason } : reason;
    super(
      surface === undefined
        ? hint
        : `Multiple agents are configured, but ${surface} has no explicit owner. ${hint}`,
    );
    this.name = "AgentSelectionRequiredError";
    this.agentIds = agentIds;
    this.hint = hint;
  }
}

export type ResolvedAgentConfig = {
  name?: string;
  description?: string;
  recommendedPrompts?: AgentEntry["recommendedPrompts"];
  workspace?: string;
  workspaceFileMode?: AgentEntry["workspaceFileMode"];
  agentDir?: string;
  model?: AgentEntry["model"];
  modelProfile?: AgentEntry["modelProfile"];
  models?: AgentEntry["models"];
  params?: AgentEntry["params"];
  runtime?: AgentEntry["runtime"];
  modelPolicy?: AgentEntry["modelPolicy"];
  utilityModel?: AgentEntry["utilityModel"];
  decisionModel?: AgentEntry["decisionModel"];
  thinkingDefault?: AgentEntry["thinkingDefault"];
  verboseDefault?: AgentDefaultsConfig["verboseDefault"];
  toolProgressDetail?: AgentDefaultsConfig["toolProgressDetail"];
  reasoningDefault?: AgentEntry["reasoningDefault"];
  fastModeDefault?: AgentEntry["fastModeDefault"];
  newSessionPermissionMode?: AgentEntry["newSessionPermissionMode"];
  contextInjection?: AgentEntry["contextInjection"];
  bootstrapMaxChars?: AgentEntry["bootstrapMaxChars"];
  bootstrapTotalMaxChars?: AgentEntry["bootstrapTotalMaxChars"];
  sharedAgentsDir?: AgentEntry["sharedAgentsDir"];
  sharedUserDir?: AgentEntry["sharedUserDir"];
  experimental?: AgentDefaultsConfig["experimental"];
  skills?: AgentEntry["skills"];
  memory?: AgentEntry["memory"];
  humanDelay?: AgentEntry["humanDelay"];
  typingMode?: AgentEntry["typingMode"];
  tts?: AgentEntry["tts"];
  contextLimits?: AgentContextLimitsConfig;
  heartbeat?: AgentEntry["heartbeat"];
  identity?: AgentEntry["identity"];
  groupChat?: AgentEntry["groupChat"];
  subagents?: AgentEntry["subagents"];
  embeddedAgent?: AgentEntry["embeddedAgent"];
  sandbox?: AgentEntry["sandbox"];
  tools?: AgentEntry["tools"];
};

export function resolveAgentModelConfigForRuntime(
  agent: Pick<ResolvedAgentConfig, "model" | "runtime"> | undefined,
  runtime: "native" | "acp" = "native",
): ResolvedAgentConfig["model"] {
  const model = agent?.model;
  if (runtime === "acp" || agent?.runtime?.type !== "acp") {
    return model;
  }
  return model && typeof model === "object" && model.fallbacks
    ? { fallbacks: model.fallbacks }
    : undefined;
}

export function resolveAgentNativeModelPrimary(
  cfg: OpenClawConfig,
  agentId: string,
): string | undefined {
  return resolvePrimaryStringValue(
    resolveAgentModelConfigForRuntime(resolveAgentConfig(cfg, agentId)),
  );
}

export function resolveNativeModelPrimary(
  cfg: OpenClawConfig,
  agentId: string,
): string | undefined {
  return (
    resolveAgentNativeModelPrimary(cfg, agentId) ??
    resolvePrimaryStringValue(cfg.agents?.defaults?.model)
  );
}

function stripNullBytes(s: string): string {
  return s.replaceAll("\0", "");
}

export function toAgentEntriesRecord(entries: readonly AgentEntry[]): AgentEntriesConfig {
  return Object.fromEntries(
    entries.map((entry) => {
      const { id, ...config } = entry;
      return [id, config];
    }),
  );
}

export function resolveConfiguredAgentId(cfg: OpenClawConfig, agentId: string): string {
  if (!listAgentIds(cfg).includes(agentId)) {
    throw new Error(
      `Unknown agent id "${agentId}". Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
  }
  return agentId;
}

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

export function resolveConfiguredAgentIdSelector(
  cfg: OpenClawConfig,
  selector: string,
): string | undefined {
  const normalized = normalizeAgentIdSelectorStrict(selector);
  if (normalized.ok) {
    return normalized.value;
  }
  const requestedKey = asciiLowercase(selector.trim());
  for (const { entry, source } of listAgentEntriesWithSource(cfg)) {
    const configuredKey = source.kind === "entries" ? source.key : entry?.id;
    if (
      typeof configuredKey === "string" &&
      asciiLowercase(configuredKey.trim()) === requestedKey
    ) {
      const canonical = normalizeAgentIdStrict(configuredKey);
      return canonical.ok ? canonical.value : undefined;
    }
  }
  return undefined;
}

export function resolveSoleAgentId(cfg: OpenClawConfig, context?: AgentSelectionContext): string {
  const sole = tryResolveSoleAgentId(cfg);
  if (sole) {
    return sole;
  }
  const agentIds = listAgentIds(cfg);
  if (agentIds.length === 0) {
    throw new Error("No agents configured. Run `openclaw onboard` or `openclaw agents add` first.");
  }
  throw new AgentSelectionRequiredError(agentIds, context);
}

export function tryResolveLegacyDataOwnerAgentId(cfg: OpenClawConfig): string | undefined {
  const facts = readAgentRosterFacts(cfg);
  if (facts?.legacyDataOwnerAgentId) {
    return facts.legacyDataOwnerAgentId.value;
  }
  const value = tryResolveLegacyDataOwner(cfg);
  if (facts) {
    facts.legacyDataOwnerAgentId = { value };
  }
  return value;
}

export function tryResolveLegacyCompatibilityAgentId(cfg: OpenClawConfig): string | undefined {
  const facts = readAgentRosterFacts(cfg);
  if (facts?.compatibilityAgentId) {
    return facts.compatibilityAgentId.value;
  }
  let value: string | undefined;
  if (cfg.agents?.ownership === "explicit") {
    const recorded = normalizeOptionalString(cfg.agents.defaults?.systemAgent?.agentId);
    const agentId = recorded ? normalizeAgentId(recorded) : undefined;
    value = agentId && listAgentIds(cfg).includes(agentId) ? agentId : undefined;
  } else {
    value = tryResolveLegacyDataOwnerAgentId(cfg);
  }
  if (facts) {
    facts.compatibilityAgentId = { value };
  }
  return value;
}

export function tryResolveAmbientOwnerAgentId(
  cfg: OpenClawConfig,
  requestedAgentId?: string,
): string | undefined {
  const explicitAgentId =
    normalizeOptionalString(requestedAgentId) ??
    normalizeOptionalString(cfg.agents?.defaults?.systemAgent?.agentId);
  return explicitAgentId
    ? normalizeAgentId(explicitAgentId)
    : (tryResolveLegacyCompatibilityAgentId(cfg) ?? tryResolveSoleAgentId(cfg));
}

export function resolveAmbientOwnerAgentId(
  cfg: OpenClawConfig,
  requestedAgentId?: string,
  context?: AgentSelectionContext,
): string {
  return tryResolveAmbientOwnerAgentId(cfg, requestedAgentId) ?? resolveSoleAgentId(cfg, context);
}

export function tryResolveAgentOperationAgentId(
  cfg: OpenClawConfig,
  requestedAgentId?: string,
): string | undefined {
  if (requestedAgentId !== undefined) {
    return tryResolveAmbientOwnerAgentId(cfg, requestedAgentId);
  }
  return tryResolveLegacyCompatibilityAgentId(cfg) ?? tryResolveSoleAgentId(cfg);
}

export function resolveAgentOperationAgentId(
  cfg: OpenClawConfig,
  requestedAgentId?: string,
  context?: AgentSelectionContext,
): string {
  return tryResolveAgentOperationAgentId(cfg, requestedAgentId) ?? resolveSoleAgentId(cfg, context);
}

/**
 * @deprecated Ambient system work uses resolveAmbientOwnerAgentId so the configured
 * system agent is honored; explicit-selection surfaces use resolveSoleAgentId. This
 * accepts raw shipped markers only for input compatibility.
 */
export function resolveDefaultAgentId(
  cfg: OpenClawConfig,
  context?: AgentSelectionContext,
): string {
  return tryResolveRawLegacyDefaultAgentId(cfg) ?? resolveSoleAgentId(cfg, context);
}

type SessionAgentResolutionParams = {
  sessionKey?: string;
  config?: OpenClawConfig;
  agentId?: string | undefined;
  fallbackAgentId?: string;
};

const SESSION_AGENT_SELECTION_CONTEXT = {
  surface: "session agent resolution",
  hint: "Pass an agentId, an agent-scoped session key, or a prepared fallbackAgentId.",
};

export function resolveSelectedSessionAgentId(
  params: SessionAgentResolutionParams,
): string | undefined {
  if (classifySessionKeyShape(params.sessionKey) === "malformed_agent") {
    throw new Error("Malformed agent session key; refusing default-agent resolution.");
  }
  const explicit = params.agentId === undefined ? null : normalizeAgentIdStrict(params.agentId);
  if (explicit && !explicit.ok) {
    throw new Error("Invalid explicit agent id; refusing default-agent resolution.");
  }
  const explicitAgentId = explicit?.value;
  const fallbackAgentIdRaw = normalizeLowercaseStringOrEmpty(params.fallbackAgentId);
  const fallbackAgentId = fallbackAgentIdRaw ? normalizeAgentId(fallbackAgentIdRaw) : null;
  const sessionKey = params.sessionKey?.trim();
  const parsed = parseAgentSessionKey(sessionKey);
  const sessionKeyAgentId = parsed?.agentId ? normalizeAgentId(parsed.agentId) : null;
  const cfg = params.config ?? {};
  const persistedStoreOwner = resolvePersistedSessionStoreOwnerForKey(cfg, sessionKey);
  if (sessionKeyAgentId && explicitAgentId && explicitAgentId !== sessionKeyAgentId) {
    throw new AgentSelectionRequiredError(
      listAgentIds(cfg),
      `The agent-scoped session key belongs to "${sessionKeyAgentId}", not "${explicitAgentId}".`,
    );
  }
  const requestedUnscopedAgentId = explicitAgentId ?? fallbackAgentId;
  if (!sessionKeyAgentId && persistedStoreOwner.kind === "retired") {
    throw new AgentSelectionRequiredError(
      listAgentIds(cfg),
      `The shared fixed-store row belongs to retired agent "${persistedStoreOwner.agentId}".`,
    );
  }
  if (
    !sessionKeyAgentId &&
    persistedStoreOwner.kind === "configured" &&
    requestedUnscopedAgentId &&
    requestedUnscopedAgentId !== persistedStoreOwner.agentId
  ) {
    throw new AgentSelectionRequiredError(
      listAgentIds(cfg),
      `The shared fixed-store row belongs to "${persistedStoreOwner.agentId}", not "${requestedUnscopedAgentId}".`,
    );
  }
  return (
    sessionKeyAgentId ??
    (persistedStoreOwner.kind === "configured" ? persistedStoreOwner.agentId : undefined) ??
    requestedUnscopedAgentId ??
    undefined
  );
}

export function resolveSessionAgentIdsStrict(params: SessionAgentResolutionParams): {
  defaultAgentId: string;
  sessionAgentId: string;
} {
  const selectedAgentId = resolveSelectedSessionAgentId(params);
  const cfg = params.config ?? {};
  const compatibilityAgentId = tryResolveLegacyDataOwnerAgentId(cfg);
  const sessionAgentId =
    selectedAgentId ??
    compatibilityAgentId ??
    resolveDefaultAgentId(cfg, SESSION_AGENT_SELECTION_CONTEXT);
  const defaultAgentId = compatibilityAgentId ?? sessionAgentId;
  return { defaultAgentId, sessionAgentId };
}

export const resolveSessionAgentIds = resolveSessionAgentIdsStrict;

export function resolveSessionAgentIdStrict(params: SessionAgentResolutionParams): string {
  const selectedAgentId = resolveSelectedSessionAgentId(params);
  const cfg = params.config ?? {};
  return (
    selectedAgentId ??
    tryResolveLegacyDataOwnerAgentId(cfg) ??
    resolveDefaultAgentId(cfg, SESSION_AGENT_SELECTION_CONTEXT)
  );
}

export const resolveSessionAgentId = resolveSessionAgentIdStrict;

export function resolveAgentEntry(cfg: OpenClawConfig, agentId: string): AgentEntry | undefined {
  const id = normalizeAgentId(agentId);
  const facts = readAgentRosterFacts(cfg);
  if (facts) {
    const byId = (facts.entryByNormalizedId ??= buildAgentEntryIndex(cfg));
    const found = byId.get(id);
    return found ? (found.clone ? { ...found.entry } : found.entry) : undefined;
  }
  const roster = readAgentRosterProperty(cfg);
  if (roster?.kind === "entries" && isRecord(roster.value)) {
    const entries = roster.value;
    for (const key in entries) {
      if (!Object.hasOwn(entries, key)) {
        continue;
      }
      const entry = entries[key];
      if (isRecord(entry) && normalizeAgentId(key) === id) {
        return { ...entry, id: key };
      }
    }
    return undefined;
  }
  if (roster?.kind === "list" && Array.isArray(roster.value)) {
    return (roster.value as AgentEntry[]).find(
      (entry) => entry !== null && typeof entry === "object" && normalizeAgentId(entry.id) === id,
    );
  }
  return undefined;
}

function buildAgentEntryIndex(
  cfg: OpenClawConfig,
): Map<string, { clone: boolean; entry: AgentEntry }> {
  const index = new Map<string, { clone: boolean; entry: AgentEntry }>();
  for (const { entry, source } of listAgentEntriesWithSource(cfg)) {
    const normalizedId = normalizeAgentId(entry?.id);
    if (!index.has(normalizedId)) {
      index.set(normalizedId, { clone: source.kind === "entries", entry });
    }
  }
  return index;
}

export function resolveMutableAgentEntry(
  cfg: OpenClawConfig,
  agentId: string,
): MutableAgentEntry | undefined {
  const id = normalizeAgentId(agentId);
  const roster = readAgentRosterProperty(cfg);
  if (roster?.kind === "entries" && roster.value && typeof roster.value === "object") {
    const entries = roster.value as AgentEntriesConfig;
    const key = Object.keys(entries).find((candidate) => normalizeAgentId(candidate) === id);
    return key ? entries[key] : undefined;
  }
  if (roster?.kind === "list" && Array.isArray(roster.value)) {
    return (roster.value as AgentEntry[]).find((entry) => normalizeAgentId(entry?.id) === id);
  }
  return undefined;
}

export function readAgentConfigEntry(
  cfg: OpenClawConfig,
  agentId: string,
): Readonly<AgentEntry> | undefined {
  const id = normalizeAgentId(agentId);
  const facts = readAgentRosterFacts(cfg);
  const entry = facts
    ? (facts.entryByNormalizedId ??= buildAgentEntryIndex(cfg)).get(id)?.entry
    : resolveAgentEntry(cfg, id);
  return (
    entry ?? (!hasAgentRosterProperty(cfg) && id === LEGACY_IMPLICIT_AGENT_ID ? { id } : undefined)
  );
}

export function resolveAgentConfig(
  cfg: OpenClawConfig,
  agentId: string,
): ResolvedAgentConfig | undefined {
  const entry = readAgentConfigEntry(cfg, agentId);
  if (!entry) {
    return undefined;
  }
  const agentDefaults = cfg.agents?.defaults;
  return {
    name: entry.name,
    description: entry.description,
    recommendedPrompts: entry.recommendedPrompts,
    workspace: entry.workspace,
    workspaceFileMode: entry.workspaceFileMode ?? agentDefaults?.workspaceFileMode,
    agentDir: entry.agentDir,
    model: entry.model,
    modelProfile: entry.modelProfile,
    ...(entry.models ? { models: entry.models } : {}),
    ...(entry.params ? { params: entry.params } : {}),
    ...(entry.runtime ? { runtime: entry.runtime } : {}),
    ...(hasExplicitModelPolicyAllow(entry.modelPolicy) ? { modelPolicy: entry.modelPolicy } : {}),
    utilityModel: entry.utilityModel,
    decisionModel: entry.decisionModel,
    thinkingDefault: entry.thinkingDefault,
    verboseDefault: entry.verboseDefault ?? agentDefaults?.verboseDefault,
    toolProgressDetail: entry.toolProgressDetail ?? agentDefaults?.toolProgressDetail,
    reasoningDefault: entry.reasoningDefault,
    fastModeDefault: entry.fastModeDefault ?? agentDefaults?.fastModeDefault,
    newSessionPermissionMode: entry.newSessionPermissionMode,
    contextInjection: entry.contextInjection,
    bootstrapMaxChars: entry.bootstrapMaxChars,
    bootstrapTotalMaxChars: entry.bootstrapTotalMaxChars,
    sharedAgentsDir: entry.sharedAgentsDir,
    sharedUserDir: entry.sharedUserDir,
    experimental: entry.experimental
      ? { ...agentDefaults?.experimental, ...entry.experimental }
      : agentDefaults?.experimental,
    skills: entry.skills,
    memory: entry.memory,
    humanDelay: entry.humanDelay,
    typingMode: entry.typingMode ?? agentDefaults?.typingMode,
    tts: entry.tts,
    contextLimits: entry.contextLimits
      ? { ...agentDefaults?.contextLimits, ...entry.contextLimits }
      : agentDefaults?.contextLimits,
    heartbeat: entry.heartbeat,
    identity: entry.identity,
    groupChat: entry.groupChat,
    subagents: entry.subagents,
    embeddedAgent: entry.embeddedAgent,
    sandbox: entry.sandbox,
    tools: entry.tools,
  };
}

export function resolveAgentVerboseDefault(cfg: OpenClawConfig, agentId: string) {
  return resolveAgentConfig(cfg, agentId)?.verboseDefault ?? cfg.agents?.defaults?.verboseDefault;
}

export function resolveAgentContextLimits(
  cfg: OpenClawConfig | undefined,
  agentId?: string | null,
): AgentContextLimitsConfig | undefined {
  const defaults = cfg?.agents?.defaults?.contextLimits;
  if (!cfg || !agentId) {
    return defaults;
  }
  return resolveAgentConfig(cfg, agentId)?.contextLimits ?? defaults;
}

export function resolveAgentWorkspaceDir(
  cfg: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const id = normalizeAgentId(agentId);
  const configured = readAgentConfigEntry(cfg, id)?.workspace?.trim();
  if (configured) {
    return stripNullBytes(resolveUserPath(configured, env));
  }
  const inheritedWorkspaceAgentId = tryResolveLegacyDataOwnerAgentId(cfg);
  const fallback = cfg.agents?.defaults?.workspace?.trim();
  if (inheritedWorkspaceAgentId && id === inheritedWorkspaceAgentId) {
    if (fallback) {
      return stripNullBytes(resolveUserPath(fallback, env));
    }
    return stripNullBytes(resolveDefaultAgentWorkspaceDir(env));
  }
  if (fallback) {
    return stripNullBytes(path.join(resolveUserPath(fallback, env), id));
  }
  const stateDir = resolveStateDir(env);
  return stripNullBytes(path.join(stateDir, `workspace-${id}`));
}

export function resolveAgentRunCwd(cfg: OpenClawConfig, agentId: string): string | undefined {
  const cwd =
    normalizeOptionalString(resolveAgentEntry(cfg, agentId)?.cwd) ??
    normalizeOptionalString(cfg.agents?.defaults?.cwd);
  return cwd ? stripNullBytes(resolveUserPath(cwd)) : undefined;
}

export type AgentWorkspaceProvisioning = "standard" | "runtime-managed-implicit";

export function resolveAgentWorkspaceProvisioning(
  cfg: OpenClawConfig,
  agentId: string,
  invocation?: {
    cwd?: string;
    workspaceDir?: string;
  },
): AgentWorkspaceProvisioning {
  const id = normalizeAgentId(agentId);
  const entry = readAgentConfigEntry(cfg, id);
  if (entry?.runtime?.type !== "acp") {
    return "standard";
  }
  if (entry.workspace?.trim()) {
    return "standard";
  }
  const implicitDir = resolveAgentWorkspaceDir(cfg, id);
  const workspaceDir = invocation?.workspaceDir?.trim()
    ? resolveUserPath(invocation.workspaceDir)
    : implicitDir;
  if (workspaceDir !== implicitDir) {
    return "standard";
  }
  const cwd = normalizeOptionalString(invocation?.cwd)?.trim() ?? entry.runtime.acp?.cwd?.trim();
  if (!cwd) {
    return "standard";
  }
  if (path.resolve(resolveUserPath(cwd)) === path.resolve(workspaceDir)) {
    return "standard";
  }
  return "runtime-managed-implicit";
}

export function isImplicitAcpWorkspaceCandidate(cfg: OpenClawConfig, agentId: string): boolean {
  const entry = readAgentConfigEntry(cfg, normalizeAgentId(agentId));
  return entry?.runtime?.type === "acp" && !entry.workspace?.trim();
}

export function tryResolveConfiguredAgentWorkspaceDir(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const inheritedWorkspaceAgentId = tryResolveLegacyDataOwnerAgentId(cfg);
  if (inheritedWorkspaceAgentId) {
    return resolveAgentWorkspaceDir(cfg, inheritedWorkspaceAgentId, env);
  }
  const configured = cfg.agents?.defaults?.workspace?.trim();
  return configured ? stripNullBytes(resolveUserPath(configured, env)) : undefined;
}

type AgentDirResolutionEnv = { env?: NodeJS.ProcessEnv; homedir?: () => string; stateDir?: string };

export function resolveEffectiveAgentDir(
  cfg: OpenClawConfig,
  agentId: string,
  deps?: AgentDirResolutionEnv,
): string {
  const id = normalizeAgentId(agentId);
  const configured = readAgentConfigEntry(cfg, id)?.agentDir?.trim();
  const env = deps?.env ?? process.env;
  return configured
    ? resolveUserPath(configured, env, deps?.homedir)
    : path.join(deps?.stateDir ?? resolveStateDir(env, deps?.homedir), "agents", id, "agent");
}

export function resolveAgentDir(
  cfg: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const agentDir = resolveEffectiveAgentDir(cfg, agentId, { env });
  registerResolvedAgentDir({ agentId, agentDir, env });
  return agentDir;
}

export function resolveDefaultAgentDir(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveAgentDir(cfg, resolveAmbientOwnerAgentId(cfg), env);
}
