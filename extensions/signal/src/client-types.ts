import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
export type SignalRpcOptions = {
  cfg?: OpenClawConfig;
  baseUrl: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  assertDirectAdapterHandoff?: () => void;
};

export type SignalSseEvent = {
  event?: string;
  data?: string;
  id?: string;
};
