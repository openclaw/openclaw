import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

type AcpActiveTurnState = {
  activeTurnKeys: Map<string, symbol>;
};

const ACP_ACTIVE_TURN_STATE_KEY = Symbol.for("openclaw.acp.activeTurns");

export function resetAcpActiveTurnsForTests(): void {
  resolveGlobalSingleton<AcpActiveTurnState>(ACP_ACTIVE_TURN_STATE_KEY, () => ({
    activeTurnKeys: new Map<string, symbol>(),
  })).activeTurnKeys.clear();
}
