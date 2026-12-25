import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionContextBudgetStatus, SessionEntry } from "./types.js";

type SessionContextTokenOwner = Pick<
  SessionEntry,
  | "agentHarnessId"
  | "contextTokens"
  | "contextTokensSource"
  | "model"
  | "modelProvider"
  | "modelSelectionLocked"
>;

type SessionContextSelection = {
  entry: SessionContextTokenOwner | undefined;
  provider: string | null | undefined;
  model: string | null | undefined;
  agentHarnessId: string | null | undefined;
};

function isExactProducerSelection(params: SessionContextSelection): boolean {
  const entryProvider = normalizeLowercaseStringOrEmpty(params.entry?.modelProvider);
  const entryModel = normalizeLowercaseStringOrEmpty(params.entry?.model);
  const entryHarness = normalizeLowercaseStringOrEmpty(params.entry?.agentHarnessId);
  const currentProvider = normalizeLowercaseStringOrEmpty(params.provider);
  const currentModel = normalizeLowercaseStringOrEmpty(params.model);
  const currentHarness = normalizeLowercaseStringOrEmpty(params.agentHarnessId);
  return Boolean(
    entryProvider &&
    entryModel &&
    entryHarness &&
    entryProvider === currentProvider &&
    entryModel === currentModel &&
    entryHarness === currentHarness,
  );
}

function resolveMatchingPersistedResolution(params: SessionContextSelection): number | undefined {
  if (params.entry?.contextTokensSource !== "resolved-v1") {
    return undefined;
  }
  return isExactProducerSelection(params)
    ? asPositiveFiniteNumber(params.entry?.contextTokens)
    : undefined;
}

export function resolveTrustedSessionContextTokens(
  params: SessionContextSelection,
): number | undefined {
  const contextTokens = asPositiveFiniteNumber(params.entry?.contextTokens);
  if (contextTokens === undefined) {
    return undefined;
  }
  if (params.entry?.modelSelectionLocked === true) {
    const entryProvider = normalizeLowercaseStringOrEmpty(params.entry?.modelProvider);
    const entryModel = normalizeLowercaseStringOrEmpty(params.entry?.model);
    const currentProvider = normalizeLowercaseStringOrEmpty(params.provider);
    const currentModel = normalizeLowercaseStringOrEmpty(params.model);
    if (
      (entryProvider && currentProvider && entryProvider !== currentProvider) ||
      (entryModel && currentModel && entryModel !== currentModel)
    ) {
      return undefined;
    }
    return contextTokens;
  }
  if (params.entry?.contextTokensSource !== "runtime") {
    return undefined;
  }
  return isExactProducerSelection(params) ? contextTokens : undefined;
}

export function resolveProjectedSessionContextTokens(
  params: SessionContextSelection & {
    resolvedContextTokens: number | null | undefined;
    authoredContextTokens?: number | null | undefined;
  },
): number | undefined {
  const resolvedContextTokens = asPositiveFiniteNumber(params.resolvedContextTokens);
  const authoredContextTokens = asPositiveFiniteNumber(params.authoredContextTokens);
  const trustedContextTokens = resolveTrustedSessionContextTokens(params);
  const persistedResolution =
    resolvedContextTokens === undefined && authoredContextTokens === undefined
      ? resolveMatchingPersistedResolution(params)
      : undefined;
  const currentContextTokens =
    authoredContextTokens !== undefined
      ? resolvedContextTokens === undefined
        ? authoredContextTokens
        : Math.min(authoredContextTokens, resolvedContextTokens)
      : trustedContextTokens !== undefined && resolvedContextTokens !== undefined
        ? Math.min(trustedContextTokens, resolvedContextTokens)
        : (trustedContextTokens ?? resolvedContextTokens ?? persistedResolution);
  return params.entry?.modelSelectionLocked === true
    ? (trustedContextTokens ?? currentContextTokens)
    : currentContextTokens;
}

export function resolveProjectedSessionContextBudgetStatus(params: {
  entry:
    | Pick<SessionEntry, "sessionId" | "contextBudgetStatus" | "liveModelSwitchPending">
    | undefined;
  provider: string | null | undefined;
  model: string | null | undefined;
  contextTokens: number | undefined;
}): SessionContextBudgetStatus | undefined {
  const status = params.entry?.contextBudgetStatus;
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  const model = normalizeLowercaseStringOrEmpty(params.model);
  if (
    !status ||
    !provider ||
    !model ||
    asPositiveFiniteNumber(params.contextTokens) === undefined ||
    params.entry?.liveModelSwitchPending ||
    normalizeLowercaseStringOrEmpty(status.provider) !== provider ||
    normalizeLowercaseStringOrEmpty(status.model) !== model ||
    !status.sessionId?.trim() ||
    status.sessionId !== params.entry?.sessionId ||
    status.contextTokenBudget !== params.contextTokens
  ) {
    return undefined;
  }
  return status;
}
