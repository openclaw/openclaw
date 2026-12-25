import type { AgentsCreateParams } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsCreateResult } from "../../api/types.ts";

export type AgentCreationResult = Pick<AgentsCreateResult, "agentId" | "name"> & {
  onboarding: NonNullable<AgentsCreateResult["onboarding"]>;
};

export type AgentCreationIdentity = Pick<AgentsCreateParams, "name" | "accessPreset"> & {
  avatar: string | null;
};

export type AgentCreationAttempt = Pick<AgentsCreateParams, "name" | "avatar" | "accessPreset"> & {
  agentId: string;
  receipt?: AgentCreationResult;
  rejection?: unknown;
  responseReceived?: boolean;
};

export type AgentCreationRequest = {
  client: GatewayBrowserClient;
  attempt: AgentCreationAttempt;
  previous: boolean;
  attempts: Map<string, AgentCreationAttempt>;
};
