import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import type { TuiBackend } from "./tui-backend.js";
import { readTuiLastSessionKey, resolveRememberedTuiSessionKey } from "./tui-last-session.js";
import type { TuiStateAccess } from "./tui-types.js";

function isUnresolvedGlobalAlias(key: string | null | undefined): boolean {
  const trimmed = key?.trim().toLowerCase();
  return trimmed === "global" || parseAgentSessionKey(trimmed ?? "")?.rest === "global";
}

export function createTuiLastSessionRestore(params: {
  explicitSession: boolean;
  state: Pick<TuiStateAccess, "currentAgentId" | "currentSessionKey" | "sessionGeneration">;
  buildScopeKey: () => string;
  resolveSelection: (raw: string, agentId: string) => { key: string; agentId: string };
  describeSession: TuiBackend["describeSession"];
  ownsConnection: (generation: number) => boolean;
}) {
  const { state } = params;
  let applied = params.explicitSession;
  let superseded = false;
  let lookupFailed = false;
  let withheldReason: string | undefined;
  let restoredDifferentSession = false;
  let provisionalSessionKey: string | null = null;
  const rememberedByScope = new Map<string, string | null | undefined>();
  const pendingReads = new Map<string, Promise<string | null | undefined>>();
  const resolveRememberedSelection = (key: string | null | undefined, agentId: string) => {
    if (!key) {
      return null;
    }
    const selection = params.resolveSelection(key, agentId);
    return selection.key !== state.currentSessionKey &&
      normalizeAgentId(selection.agentId) === agentId
      ? selection.key
      : null;
  };
  const readRememberedKey = async (scopeKey: string): Promise<string | null | undefined> => {
    if (rememberedByScope.has(scopeKey)) {
      return rememberedByScope.get(scopeKey);
    }
    let promise = pendingReads.get(scopeKey);
    if (!promise) {
      promise = readTuiLastSessionKey({ scopeKey }).finally(() => {
        if (pendingReads.get(scopeKey) === promise) {
          pendingReads.delete(scopeKey);
        }
      });
      pendingReads.set(scopeKey, promise);
    }
    const key = await promise;
    if (superseded) {
      return null;
    }
    rememberedByScope.set(scopeKey, key);
    return key;
  };
  const resolveCandidate = async () => {
    const agentId = state.currentAgentId;
    const scopeKey = params.buildScopeKey();
    const key = await readRememberedKey(scopeKey);
    return key === undefined ? undefined : resolveRememberedSelection(key, agentId);
  };
  return {
    get pending() {
      return !applied;
    },
    get withheldReason() {
      return withheldReason;
    },
    get provisionalSessionKey() {
      return provisionalSessionKey;
    },
    get restoredDifferentSession() {
      return restoredDifferentSession;
    },
    get hasRememberedCandidate() {
      if (superseded) {
        return false;
      }
      if (provisionalSessionKey !== null) {
        return true;
      }
      const key = rememberedByScope.get(params.buildScopeKey());
      if (!key) {
        return false;
      }
      return (
        resolveRememberedSelection(key, state.currentAgentId) !== null ||
        isUnresolvedGlobalAlias(key)
      );
    },
    warm(): void {
      if (applied || superseded) {
        return;
      }
      const scopeKey = params.buildScopeKey();
      void readRememberedKey(scopeKey).catch(() => undefined);
    },
    async preview(): Promise<void> {
      if (applied) {
        return;
      }
      const { currentAgentId, currentSessionKey, sessionGeneration } = state;
      try {
        const candidate = await resolveCandidate();
        if (
          applied ||
          superseded ||
          currentAgentId !== state.currentAgentId ||
          currentSessionKey !== state.currentSessionKey ||
          sessionGeneration !== state.sessionGeneration
        ) {
          provisionalSessionKey = null;
          if (superseded) {
            rememberedByScope.clear();
          }
          return;
        }
        provisionalSessionKey = candidate ?? null;
      } catch {
        provisionalSessionKey = null;
      }
    },
    supersede(): void {
      applied = true;
      superseded = true;
      withheldReason = undefined;
      provisionalSessionKey = null;
      rememberedByScope.clear();
      pendingReads.clear();
    },
    async restore(
      connectionGeneration: number,
      applySessionSelection: (selection: { key: string; agentId: string }) => void,
    ): Promise<void> {
      if (applied) {
        return;
      }
      const { currentAgentId, currentSessionKey, sessionGeneration } = state;
      const isCurrent = () => {
        if (applied || !params.ownsConnection(connectionGeneration)) {
          return false;
        }
        if (
          currentAgentId !== state.currentAgentId ||
          currentSessionKey !== state.currentSessionKey ||
          sessionGeneration !== state.sessionGeneration
        ) {
          provisionalSessionKey = null;
          applied = true;
          return false;
        }
        return true;
      };
      const rememberedKey = await resolveCandidate().catch((error: unknown) => {
        if (isCurrent()) {
          throw error;
        }
        return null;
      });
      if (!isCurrent()) {
        return;
      }
      if (!rememberedKey) {
        if (rememberedKey === undefined) {
          withheldReason = "remembered chat could not be read";
        }
        provisionalSessionKey = null;
        applied = true;
        return;
      }
      const description = await params
        .describeSession({ sessionKey: rememberedKey, agentId: currentAgentId })
        .catch(() => null);
      if (!isCurrent()) {
        return;
      }
      const confirmingPreview = provisionalSessionKey === rememberedKey;
      provisionalSessionKey = null;
      if (!description) {
        lookupFailed = true;
        return;
      }
      applied = true;
      const restored = resolveRememberedTuiSessionKey({
        rememberedKey,
        currentAgentId,
        sessions:
          description.session && description.session.key !== "unknown" ? [description.session] : [],
      });
      if (restored) {
        restoredDifferentSession = true;
        if (confirmingPreview) {
          state.currentSessionKey = restored;
        } else {
          applySessionSelection({ key: restored, agentId: currentAgentId });
        }
      } else if (lookupFailed) {
        withheldReason = "remembered chat deleted";
      }
    },
  };
}
