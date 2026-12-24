import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayAccessDeniedError } from "../../lib/gateway-errors.ts";
import type {
  SessionCapability,
  SessionPatch,
  SessionPatchResult,
  SessionScopeHost,
} from "../../lib/sessions/index.ts";
import { resolveSessionKey } from "../../lib/sessions/navigation.ts";
import {
  areStoredUiSessionKeysEquivalent,
  DEFAULT_AGENT_ID,
  DEFAULT_MAIN_KEY,
  isUiGlobalSessionKey,
  normalizeAgentId,
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
  resolveUiSelectedGlobalAgentId,
} from "../../lib/sessions/session-key.ts";

type ChatPickerPatchHost = SessionScopeHost & { sessions: SessionCapability };
type ChatCommandSettingsContext = {
  sessions: SessionCapability;
  defaultAgentId?: string;
  agentId?: string;
};
type PendingChatPickerPatch = {
  accepted: Promise<boolean>;
  settled: boolean;
  receipt: ReturnType<typeof createChatPickerPatchReceipt>;
};
const pendingChatPickerPatches = new WeakMap<
  SessionCapability,
  Map<string, PendingChatPickerPatch>
>();
const pickerRejections = new WeakMap<SessionCapability, Set<(key: string) => void>>();

function createChatPickerPatchReceipt(sessions: SessionCapability) {
  const scope = sessions.captureConnectionScope();
  const isCurrent = () => Boolean(scope && sessions.isConnectionScopeCurrent(scope));
  let confirmed: SessionPatchResult | null = null;
  const listeners = createChangeListeners({ snapshot: true });
  return {
    isCurrent,
    read: () => (isCurrent() ? confirmed : null),
    subscribe: listeners.subscribe,
    confirm: (receipt: SessionPatchResult) => {
      if (!isCurrent()) {
        return;
      }
      confirmed = receipt;
      listeners.publish();
    },
  };
}

function resolveChatPickerPatchKey(
  host: ChatPickerPatchHost,
  sessionKey: string,
  agentId?: string,
): string {
  const normalizedKey = normalizeSessionKeyForUiComparison(sessionKey);
  const match = /^agent:([^:]+):(.*)$/u.exec(normalizedKey);
  const body = match?.[2] ?? normalizedKey;
  const isGlobal = isUiGlobalSessionKey(sessionKey);
  const isMainAlias = [DEFAULT_MAIN_KEY, resolveUiConfiguredMainKey(host)].includes(
    body.toLowerCase(),
  );
  const defaultAgentId = resolveUiDefaultAgentId(host);
  const parsedAgentId = match?.[1];
  const isLegacyDefaultMainAlias =
    isMainAlias &&
    normalizeAgentId(parsedAgentId ?? "") === DEFAULT_AGENT_ID &&
    defaultAgentId !== DEFAULT_AGENT_ID &&
    host.agentsList?.agents != null &&
    !host.agentsList.agents.some(
      (candidate) => normalizeAgentId(candidate.id) === DEFAULT_AGENT_ID,
    );
  const isGlobalMain = host.agentsList?.scope
    ? host.agentsList.scope === "global"
    : isUiGlobalSessionKey(resolveSessionKey(DEFAULT_MAIN_KEY, host.hello));
  const resolvedAgentId =
    (isLegacyDefaultMainAlias ? defaultAgentId : agentId?.trim() || parsedAgentId) ||
    (isGlobal ? resolveUiSelectedGlobalAgentId(host) : defaultAgentId);
  const settingsKey =
    isGlobal || (isMainAlias && isGlobalMain) ? "global" : isMainAlias ? DEFAULT_MAIN_KEY : body;
  return `agent:${normalizeAgentId(resolvedAgentId)}:${settingsKey}`;
}

export function getPendingChatPickerPatch(
  host: ChatPickerPatchHost,
  sessionKey: string,
  agentId?: string,
): Promise<boolean> | undefined {
  const patchKey = resolveChatPickerPatchKey(host, sessionKey, agentId);
  const patch = pendingChatPickerPatches.get(host.sessions)?.get(patchKey);
  return patch?.settled ? undefined : patch?.accepted;
}

// Stored outbox addresses retain their shipped folding; live picker writes stay distinct.
export function getPendingStoredChatPickerPatch(
  host: ChatPickerPatchHost,
  sessionKey: string,
  agentId?: string,
): Promise<boolean> | undefined {
  const patchKey = resolveChatPickerPatchKey(host, sessionKey, agentId);
  const pending = [...(pendingChatPickerPatches.get(host.sessions) ?? [])]
    .filter(([key, patch]) => !patch.settled && areStoredUiSessionKeysEquivalent(key, patchKey))
    .map(([, patch]) => patch.accepted);
  if (pending.length < 2) {
    return pending[0];
  }
  return Promise.all(pending).then((results) => results.every(Boolean));
}

export function observeChatPickerPatches(
  host: ChatPickerPatchHost,
  sessionKey: string,
  agentId: string | undefined,
  scope: "live" | "stored",
) {
  const key = resolveChatPickerPatchKey(host, sessionKey, agentId);
  const observers = pickerRejections.get(host.sessions) ?? new Set<(key: string) => void>();
  pickerRejections.set(host.sessions, observers);
  let rejected = false;
  const reject = (failedKey: string) => {
    rejected ||=
      scope === "stored" ? areStoredUiSessionKeysEquivalent(key, failedKey) : key === failedKey;
  };
  observers.add(reject);
  const readPending =
    scope === "stored" ? getPendingStoredChatPickerPatch : getPendingChatPickerPatch;
  return {
    pending: () => readPending(host, sessionKey, agentId),
    rejected: () => rejected,
    dispose: () => observers.delete(reject),
  };
}

export function formatChatSettingError(key: string, error: unknown): string {
  const message = formatUiError(error);
  return message && isGatewayAccessDeniedError(error) ? message : t(key, { error: message });
}

export function patchChatSessionSettings(
  host: ChatPickerPatchHost,
  sessionKey: string,
  patch: SessionPatch,
  options: {
    agentId?: string;
    expectedSessionId?: string;
    ownsModelOverride?: () => boolean;
    canDispatch?: (receipt: SessionPatchResult | null) => boolean;
    onAccepted?: () => void;
    onRejected?: (error: unknown, receipt: SessionPatchResult | null) => void;
  } = {},
): Promise<SessionPatchResult | null> {
  const sessions = host.sessions;
  const patchKey = resolveChatPickerPatchKey(host, sessionKey, options.agentId);
  const pendingBySession =
    pendingChatPickerPatches.get(sessions) ?? new Map<string, PendingChatPickerPatch>();
  pendingChatPickerPatches.set(sessions, pendingBySession);
  const previous = pendingBySession.get(patchKey);
  const waitFor = previous?.accepted;
  const receipt = previous?.receipt.isCurrent()
    ? previous.receipt
    : createChatPickerPatchReceipt(sessions);
  const canDispatch = options.canDispatch;
  const { promise: accepted, resolve } = Promise.withResolvers<boolean>();
  const pending: PendingChatPickerPatch = { accepted, settled: false, receipt };
  const settle = (ok: boolean) => {
    if (!ok && !pending.settled) {
      for (const reject of pickerRejections.get(sessions) ?? []) {
        reject(patchKey);
      }
    }
    pending.settled = true;
    resolve(ok);
  };
  const operation = sessions.patch(sessionKey, patch, {
    agentId: options.agentId,
    expectedSessionId: options.expectedSessionId,
    ownsModelOverride: options.ownsModelOverride,
    canDispatch: canDispatch ? () => canDispatch(receipt.read()) : undefined,
    onConfirmed: (result) => {
      receipt.confirm(result);
      if (result) {
        settle(true);
        options.onAccepted?.();
      }
    },
    onRejected: (error) => options.onRejected?.(error, receipt.read()),
    waitFor,
    ...(waitFor ? { predecessorReceipt: receipt } : {}),
  });
  pendingBySession.set(patchKey, pending);
  void operation
    .then(
      (result) => result !== null,
      () => false,
    )
    .then((ok) => {
      settle(ok);
      if (pendingBySession.get(patchKey) === pending) {
        pendingBySession.delete(patchKey);
      }
    });
  return operation.then((result) => (result && "queued" in result ? null : result));
}

export function selectedGlobalScope(
  sessionKey: string,
  context: Pick<ChatCommandSettingsContext, "agentId">,
): { agentId?: string } {
  const normalizedSessionKey = normalizeOptionalLowercaseString(sessionKey);
  const parsed = parseAgentSessionKey(normalizedSessionKey ?? "");
  const aliasAgentId =
    parsed &&
    parsed.agentId !== DEFAULT_AGENT_ID &&
    (parsed.rest === DEFAULT_MAIN_KEY || parsed.rest === "global")
      ? parsed.agentId
      : undefined;
  const agentId = aliasAgentId ?? normalizeOptionalLowercaseString(context.agentId);
  return (normalizedSessionKey === "global" || aliasAgentId) && agentId ? { agentId } : {};
}

export async function patchChatCommandSessionSettings(
  context: ChatCommandSettingsContext,
  sessionKey: string,
  patch: SessionPatch,
  options: {
    ownsModelOverride?: () => boolean;
  } = {},
): Promise<NonNullable<Awaited<ReturnType<SessionCapability["patch"]>>>> {
  const result = await patchChatSessionSettings(
    {
      sessions: context.sessions,
      assistantAgentId: context.agentId,
      agentsList: context.defaultAgentId ? { defaultId: context.defaultAgentId } : null,
      hello: null,
    },
    sessionKey,
    patch,
    { ...selectedGlobalScope(sessionKey, context), ...options },
  );
  if (!result) {
    throw new Error("Session capability is unavailable");
  }
  return result;
}
