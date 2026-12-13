/**
 * Resolves and persists live-session model switch requests.
 */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionEntryBookkeepingReducer } from "../config/sessions/session-entry-patch-operation.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
  OPENCLAW_AGENT_RUNTIME_ID,
} from "./agent-runtime-id.js";
import { resolveSessionAgentId } from "./agent-scope.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import type { LiveSessionModelSelection } from "./live-model-switch-error.js";
import {
  normalizeStoredOverrideModel,
  resolveDefaultModelForAgent,
  resolvePersistedSelectedModelRef,
} from "./model-selection.js";
import { resolveSessionRuntimeOverrideForProvider } from "./session-runtime-compat.js";
export {
  LiveSessionModelSwitchError,
  type LiveSessionModelSelection,
} from "./live-model-switch-error.js";

/**
 * Entry-snapshot variant of the selection resolver, so atomic patch callbacks
 * can evaluate the persisted selection against the exact row they may rewrite.
 */
function resolveSelectionFromSessionEntry(params: {
  cfg: OpenClawConfig;
  entry: SessionEntry | undefined;
  agentId?: string;
  defaultProvider: string;
  defaultModel: string;
}): LiveSessionModelSelection {
  const { cfg, entry } = params;
  const agentId = normalizeOptionalString(params.agentId);
  // Without a configured model, the caller's run model is the session default.
  const defaultModelRef = (agentId && resolveDefaultModelForAgent({ cfg, agentId })) || {
    provider: params.defaultProvider,
    model: params.defaultModel,
  };
  const normalizedSelection = normalizeStoredOverrideModel({
    providerOverride: entry?.providerOverride,
    modelOverride: entry?.modelOverride,
  });
  const persisted = resolvePersistedSelectedModelRef({
    defaultProvider: defaultModelRef.provider,
    runtimeProvider: entry?.modelProvider,
    runtimeModel: entry?.model,
    overrideProvider: normalizedSelection.providerOverride,
    overrideModel: normalizedSelection.modelOverride,
  });
  const provider =
    persisted?.provider ??
    normalizedSelection.providerOverride ??
    entry?.providerOverride?.trim() ??
    defaultModelRef.provider;
  const model = persisted?.model ?? defaultModelRef.model;
  const agentRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
    provider,
    entry,
    cfg,
  });
  const authProfileId = normalizeOptionalString(entry?.authProfileOverride);
  return {
    provider,
    model,
    ...(agentRuntimeOverride ? { agentRuntimeOverride } : {}),
    authProfileId,
    authProfileIdSource: authProfileId ? resolveCollapsedSessionAuthPinSource(entry) : undefined,
  };
}

function isAlreadyAppliedOpenAICodexRuntimePromotion(
  current: { provider: string; model: string },
  next: LiveSessionModelSelection,
): boolean {
  // The embedded Codex runtime reports openai after applying a canonical
  // openai selection. Other runtime aliases remain real live-switch targets.
  return (
    normalizeProviderId(current.provider) === "openai" &&
    normalizeProviderId(next.provider) === "openai" &&
    current.model === next.model
  );
}

/** The completion actor consumes this exact selection, never a later /model request. */
export function prepareLiveModelSwitchAfterRun(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  providerUsed?: string;
  modelUsed?: string;
  entry: SessionEntry;
}): Extract<SessionEntryBookkeepingReducer, { kind: "live-model" }> | undefined {
  const provider = normalizeOptionalString(params.providerUsed);
  const model = normalizeOptionalString(params.modelUsed);
  const entry = params.entry;
  if (!entry.liveModelSwitchPending || !provider || !model) {
    return undefined;
  }
  const persisted = resolveSelectionFromSessionEntry({
    cfg: params.cfg,
    entry,
    agentId: resolveSessionAgentId({
      sessionKey: params.sessionKey,
      config: params.cfg,
      agentId: params.agentId,
    }),
    defaultProvider: provider,
    defaultModel: model,
  });
  if (
    !(provider === persisted.provider && model === persisted.model) &&
    !isAlreadyAppliedOpenAICodexRuntimePromotion({ provider, model }, persisted)
  ) {
    return undefined;
  }
  return {
    kind: "live-model",
    expected: {
      modelProvider: entry.modelProvider,
      model: entry.model,
      agentHarnessId: entry.agentHarnessId,
      providerOverride: entry.providerOverride,
      modelOverride: entry.modelOverride,
      agentRuntimeOverride: entry.agentRuntimeOverride,
      authProfileOverride: entry.authProfileOverride,
      authProfileOverrideSource: entry.authProfileOverrideSource,
      liveModelSwitchPending: entry.liveModelSwitchPending,
    },
    next: {
      modelProvider: entry.modelProvider,
      model: entry.model,
      agentHarnessId: entry.agentHarnessId,
    },
    clearPending: true,
  };
}

function hasDifferentLiveSessionModelRef(
  current: { provider: string; model: string },
  next: LiveSessionModelSelection,
): boolean {
  return (
    (current.provider !== next.provider || current.model !== next.model) &&
    !isAlreadyAppliedOpenAICodexRuntimePromotion(current, next)
  );
}

function hasDifferentPersistedLiveSessionModelSelection(
  current: LiveSessionModelSelection,
  next: LiveSessionModelSelection,
): boolean {
  return (
    hasDifferentLiveSessionModelRef(current, next) ||
    normalizeOptionalString(current.agentRuntimeOverride) !== next.agentRuntimeOverride ||
    normalizeOptionalString(current.authProfileId) !== next.authProfileId ||
    (normalizeOptionalString(current.authProfileId) ? current.authProfileIdSource : undefined) !==
      next.authProfileIdSource
  );
}

function normalizeLiveSessionRuntimeOverride(runtime: string | undefined): string | undefined {
  const normalized = normalizeOptionalAgentRuntimeId(runtime);
  return normalized && !isDefaultAgentRuntimeId(normalized) ? normalized : undefined;
}

function hasDifferentLiveSessionRuntime(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  currentRuntimeOverride?: string;
  currentAgentRuntime?: string;
  next: LiveSessionModelSelection;
}): boolean {
  const currentOverride = normalizeLiveSessionRuntimeOverride(params.currentRuntimeOverride);
  const nextOverride = normalizeLiveSessionRuntimeOverride(params.next.agentRuntimeOverride);
  if (currentOverride === nextOverride) {
    return false;
  }
  if (currentOverride && nextOverride) {
    return true;
  }
  const resolveDefaultRuntime = () => {
    const runtime = resolveAgentHarnessPolicy({
      config: params.cfg,
      provider: params.next.provider,
      modelId: params.next.model,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    }).runtime;
    return runtime === "auto" ? OPENCLAW_AGENT_RUNTIME_ID : runtime;
  };
  if (nextOverride) {
    const currentEffective =
      normalizeLiveSessionRuntimeOverride(params.currentAgentRuntime) ?? resolveDefaultRuntime();
    return currentEffective !== nextOverride;
  }
  return currentOverride !== resolveDefaultRuntime();
}

function hasDifferentLiveSessionAuthProfile(
  current: { authProfileId?: string; authProfileIdSource?: string },
  next: Pick<LiveSessionModelSelection, "authProfileId" | "authProfileIdSource">,
): boolean {
  const currentAuthProfileId = normalizeOptionalString(current.authProfileId);
  const nextAuthProfileId = normalizeOptionalString(next.authProfileId);
  if (currentAuthProfileId === nextAuthProfileId) {
    return false;
  }
  if (nextAuthProfileId && next.authProfileIdSource === "user") {
    return true;
  }
  const currentSource = normalizeOptionalString(current.authProfileIdSource);
  return Boolean(
    currentAuthProfileId && (currentSource === "user" || currentSource === "user-link"),
  );
}

function hasDifferentLiveSessionModelSelection(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  current: Omit<LiveSessionModelSelection, "authProfileIdSource"> & {
    agentRuntime?: string;
    authProfileIdSource?: string;
  };
  next: LiveSessionModelSelection;
}): boolean {
  const { current, next } = params;
  return (
    hasDifferentLiveSessionModelRef(current, next) ||
    hasDifferentLiveSessionRuntime({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      currentRuntimeOverride: current.agentRuntimeOverride,
      currentAgentRuntime: current.agentRuntime,
      next,
    }) ||
    hasDifferentLiveSessionAuthProfile(current, next)
  );
}

/**
 * Return a pending user selection and eagerly clear switches already applied.
 * The runner consumes an unapplied switch only when canRestartForLiveSwitch
 * permits it; otherwise the flag survives tool execution and later user turns.
 */
export async function shouldSwitchToLiveModel(params: {
  cfg?: OpenClawConfig | undefined;
  sessionKey?: string;
  agentId?: string;
  sessionPersistence?: "durable" | "detached";
  defaultProvider: string;
  defaultModel: string;
  currentProvider: string;
  currentModel: string;
  currentAgentRuntimeOverride?: string;
  currentAgentRuntime?: string;
  currentAuthProfileId?: string;
  currentAuthProfileIdSource?: string;
}): Promise<LiveSessionModelSelection | undefined> {
  const sessionKey = params.sessionKey?.trim();
  const cfg = params.cfg;
  // A borrowed identity does not own the durable turn's pending switch.
  if (!cfg || !sessionKey || params.sessionPersistence === "detached") {
    return undefined;
  }
  const storePath = resolveSessionStorePathCore(cfg.session?.store, {
    agentId: params.agentId?.trim(),
  });
  const entry = await readSessionEntryReadOnlyInWorker({
    storePath,
    sessionKey,
    projection: "list",
    clone: false,
    readConsistency: "latest",
  });
  if (!entry?.liveModelSwitchPending) {
    return undefined;
  }
  const persisted = resolveSelectionFromSessionEntry({
    cfg,
    entry,
    agentId: params.agentId,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
  });
  if (
    !hasDifferentLiveSessionModelSelection({
      cfg,
      agentId: params.agentId,
      sessionKey,
      current: {
        provider: params.currentProvider,
        model: params.currentModel,
        agentRuntimeOverride: params.currentAgentRuntimeOverride,
        agentRuntime: params.currentAgentRuntime,
        authProfileId: params.currentAuthProfileId,
        authProfileIdSource: params.currentAuthProfileIdSource,
      },
      next: persisted,
    })
  ) {
    // Current model already matches the persisted selection — the switch has
    // effectively been applied.  Clear the stale flag so subsequent fallback
    // iterations don't re-evaluate it.
    clearLiveModelSwitchPending({
      cfg,
      sessionKey,
      agentId: params.agentId,
      defaultProvider: params.defaultProvider,
      defaultModel: params.defaultModel,
      expectedSelection: persisted,
    }).catch(() => {
      /* best-effort — fs/lock errors are non-fatal here */
    });
    return undefined;
  }
  return persisted;
}

/**
 * Consume only the observed selection; a newer request may commit while this clear queues.
 */
export async function clearLiveModelSwitchPending(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  defaultProvider: string;
  defaultModel: string;
  expectedSelection: LiveSessionModelSelection;
}): Promise<void> {
  const sessionKey = params.sessionKey?.trim();
  const cfg = params.cfg;
  if (!cfg || !sessionKey) {
    return;
  }
  const agentId = params.agentId?.trim();
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  await clearMatchingLiveModelSwitch(
    { ...params, cfg, sessionKey, storePath, agentId },
    (persisted) =>
      !hasDifferentPersistedLiveSessionModelSelection(params.expectedSelection, persisted),
  );
}

async function clearMatchingLiveModelSwitch(
  params: Omit<Parameters<typeof resolveSelectionFromSessionEntry>[0], "entry"> & {
    sessionKey: string;
    storePath: string;
  },
  matches: (selection: LiveSessionModelSelection) => boolean,
): Promise<void> {
  await patchSessionEntryCore(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    (entry) => {
      if (
        !entry.liveModelSwitchPending ||
        !matches(resolveSelectionFromSessionEntry({ ...params, entry }))
      ) {
        return null;
      }
      const next = { ...entry };
      delete next.liveModelSwitchPending;
      return next;
    },
    {
      replaceEntry: true,
      workerGuard: {},
      prepareIf: { kind: "live-model-switch-pending" },
    },
  );
}
