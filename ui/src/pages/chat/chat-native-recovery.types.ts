import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionsListResult } from "../../api/types.ts";
import type { SessionScopeHostWithKey } from "../../lib/sessions/navigation.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";

export type ChatSelectedRowState = SessionScopeHostWithKey & {
  sessionsResult: SessionsListResult | null;
  sessionsResultAgentId: string | null;
};

export type ChatNativeRecoveryResume = {
  state: ChatSelectedRowState & {
    client: GatewayBrowserClient | null;
    lastError: string | null;
    sessions: Pick<SessionCapability, "captureReconcile" | "describe">;
  };
  client: GatewayBrowserClient;
  selectedKey: string;
  isCurrentAgent: () => boolean;
  target: { sessionKey: string; agentId: string; sessionId: string; runId: string };
};
