import { normalizeAgentId } from "../routing/session-key.js";
import type { TuiBackend } from "./tui-backend.js";
import { readTuiLastSessionKey, resolveRememberedTuiSessionKey } from "./tui-last-session.js";
import type { TuiStateAccess } from "./tui-types.js";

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
  let missingAfterRetry = false;
  let restoredDifferentSession = false;
  let provisionalSessionKey: string | null = null;
  let remembered: { scopeKey: string; key: string | null } | undefined;
  const resolveCandidate = async () => {
    const agentId = state.currentAgentId;
    const scopeKey = params.buildScopeKey();
    if (remembered?.scopeKey !== scopeKey) {
      const key = await readTuiLastSessionKey({ scopeKey });
      if (superseded) {
        return null;
      }
      remembered = { scopeKey, key };
    }
    if (!remembered.key) {
      return null;
    }
    const selection = params.resolveSelection(remembered.key, agentId);
    return selection.key !== state.currentSessionKey &&
      normalizeAgentId(selection.agentId) === agentId
      ? selection.key
      : null;
  };
  return {
    get pending() {
      return !applied;
    },
    get missingAfterRetry() {
      return missingAfterRetry;
    },
    get provisionalSessionKey() {
      return provisionalSessionKey;
    },
    get restoredDifferentSession() {
      return restoredDifferentSession;
    },
    get hasRememberedCandidate() {
      return !superseded && (provisionalSessionKey !== null || Boolean(remembered?.key));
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
            remembered = undefined;
          }
          return;
        }
        provisionalSessionKey = candidate;
      } catch {
        provisionalSessionKey = null;
      }
    },
    supersede(): void {
      applied = true;
      superseded = true;
      provisionalSessionKey = null;
      remembered = undefined;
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
      } else {
        missingAfterRetry = lookupFailed;
      }
    },
  };
}
