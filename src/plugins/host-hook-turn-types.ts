import type { PluginJsonValue } from "./host-hook-json.js";

type PluginNextTurnInjectionPlacement = "prepend_context" | "append_context";

export type PluginNextTurnInjection = {
  sessionKey: string;
  agentId?: string;
  text: string;
  idempotencyKey?: string;
  placement?: PluginNextTurnInjectionPlacement;
  ttlMs?: number;
  metadata?: PluginJsonValue;
};

export type PluginNextTurnInjectionRecord = Omit<
  PluginNextTurnInjection,
  "sessionKey" | "agentId"
> & {
  id: string;
  pluginId: string;
  pluginName?: string;
  createdAt: number;
  placement: PluginNextTurnInjectionPlacement;
};

export type PluginNextTurnInjectionEnqueueResult = {
  enqueued: boolean;
  id: string;
  sessionKey: string;
};

export type PluginAgentTurnPrepareEvent = {
  prompt: string;
  /** @deprecated For stored history, use `ctx.history.readPage()` when `ctx.history?.available`. */
  messages: unknown[];
  queuedInjections: PluginNextTurnInjectionRecord[];
};

export type PluginAgentTurnPrepareResult = {
  prependContext?: string;
  appendContext?: string;
};

export type PluginHeartbeatPromptContributionEvent = {
  sessionKey?: string;
  agentId?: string;
  heartbeatName?: string;
};

export type PluginHeartbeatPromptContributionResult = PluginAgentTurnPrepareResult;
