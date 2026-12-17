import type { SessionsPatchParams } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/config.js";

// Session setup belongs to the candidate test. Docker overlays live-helpers with trusted command evidence.
// Codex 0.177.4 ships Luna with multi_agent_version=v1. Keep its ordinary
// session intact and exercise parent-controlled takeover on a fresh V2 thread.
export function resolveCodexHarnessNativeSession(modelKey: string, thinkingLevel: string) {
  if (modelKey !== "openai/gpt-5.6-luna") {
    return undefined;
  }
  return {
    key: "agent:dev:live-codex-harness-native-v2",
    model: "openai/gpt-5.6-sol",
    agentRuntime: "codex",
    thinkingLevel,
  } satisfies SessionsPatchParams;
}

export function buildCodexHarnessAgents(params: {
  workspace: string;
  modelKey: string;
  nativeModel?: string;
  fullContext: boolean;
  thinkingLevel: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["thinkingDefault"];
  timeoutSeconds: number;
  subagentCount: number;
}) {
  // Keep runtime policy on both model entries; the plugin owns catalog/auth.
  const codex = { agentRuntime: { id: "codex" } };
  const models = (entry: typeof codex & { params?: { fastMode: boolean } }) => ({
    [params.modelKey]: entry,
    ...(params.nativeModel ? { [params.nativeModel]: entry } : {}),
  });
  const dev = {
    workspace: params.workspace,
    thinkingDefault: params.thinkingLevel,
    model: { primary: params.modelKey },
    models: models(codex),
  };
  return {
    defaults: {
      ...dev,
      ...(params.fullContext ? { models: models({ ...codex, params: { fastMode: true } }) } : {}),
      skipBootstrap: true,
      timeoutSeconds: params.timeoutSeconds,
      maxConcurrent: Math.max(4, params.subagentCount + 1),
      subagents: { maxConcurrent: params.subagentCount, maxChildrenPerAgent: params.subagentCount },
      sandbox: { mode: "off" },
    },
    entries: { dev },
  } satisfies OpenClawConfig["agents"];
}
