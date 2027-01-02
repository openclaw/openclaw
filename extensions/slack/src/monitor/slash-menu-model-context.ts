import { resolveDefaultModelForAgent } from "openclaw/plugin-sdk/agent-runtime";
import {
  resolveEffectiveAgentRuntime,
  resolveStoredModelOverrideAsync,
} from "openclaw/plugin-sdk/command-auth-native";
import {
  canonicalizeMainSessionAlias,
  getSessionEntryAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { SlackMonitorContext } from "./context.js";

export async function resolveSlackCommandMenuModelContext(params: {
  cfg: SlackMonitorContext["cfg"];
  agentId: string;
  sessionKey: string;
}): Promise<{
  provider?: string;
  model?: string;
  agentRuntime?: string;
  sessionEntry?: Awaited<ReturnType<typeof getSessionEntryAsync>>;
}> {
  if (!params.sessionKey.trim()) {
    return {};
  }
  const sessionKey = canonicalizeMainSessionAlias(params);
  try {
    const defaultModel = resolveDefaultModelForAgent({
      cfg: params.cfg,
      agentId: params.agentId,
    });
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId: params.agentId });
    const entry = await getSessionEntryAsync({
      agentId: params.agentId,
      storePath,
      sessionKey,
    });
    let provider: string | undefined;
    let model: string | undefined;
    if (entry?.modelOverrideSource === "auto" && normalizeOptionalString(entry.modelOverride)) {
      provider = defaultModel?.provider;
      model = defaultModel?.model;
    } else {
      const override = await resolveStoredModelOverrideAsync({
        sessionEntry: entry,
        sessionKey,
        defaultProvider: defaultModel?.provider,
        loadSessionEntry: (key) =>
          getSessionEntryAsync({ agentId: params.agentId, storePath, sessionKey: key }),
      });
      provider = override?.model
        ? override.provider || defaultModel?.provider
        : (normalizeOptionalString(entry?.providerOverride) ??
          normalizeOptionalString(entry?.modelProvider));
      model = override?.model
        ? override.model
        : (normalizeOptionalString(entry?.modelOverride) ?? normalizeOptionalString(entry?.model));
    }
    const runtimeProvider = provider ?? defaultModel?.provider;
    const runtimeModel = model ?? defaultModel?.model;
    if (!runtimeProvider || !runtimeModel) {
      return {
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(entry ? { sessionEntry: entry } : {}),
      };
    }
    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(entry ? { sessionEntry: entry } : {}),
      agentRuntime: resolveEffectiveAgentRuntime({
        cfg: params.cfg,
        provider: runtimeProvider,
        modelId: runtimeModel,
        agentId: params.agentId,
        sessionKey,
        sessionEntry: entry,
      }),
    };
  } catch {
    return {};
  }
}
