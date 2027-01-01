import type { AsyncPluginHook } from "./hook-handler.types.js";

export type PluginHookRunStoppedEvent = {
  source: "channel" | "client";
  sessions: Array<{ agentId: string; sessionKey: string }>;
  runIds: string[];
};

type PluginHookRunStoppedContext = {
  agentId?: string;
  sessionKey?: string;
};

export type PluginHookRunStoppedHandler = AsyncPluginHook<
  PluginHookRunStoppedEvent,
  PluginHookRunStoppedContext
>;
