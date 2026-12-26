import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import {
  modelFallbackOverrideFromAvailability,
  resolveDefaultModelForAgent,
  resolveSessionModelFallbackAvailability,
} from "../../agents/model-selection-config.js";
import { findNormalizedProviderValue } from "../../agents/model-selection-normalize.js";
import {
  resolveConfiguredModelPolicyAllow,
  resolveModelRefWithConfiguredAliases,
} from "../../agents/model-selection-shared.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { resolveSessionModelRef } from "../session-utils.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";

export function chatSendPreparationConfig(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: SessionEntry,
  request?: Pick<NormalizedChatSendRequest, "explicitOrigin">,
  sessionKey?: string,
) {
  const defaults = cfg.agents?.defaults;
  const agent = resolveAgentEntry(cfg, agentId);
  const selected = resolveSessionModelRef(cfg, entry, agentId);
  const { refs, repairConfigPath } = resolveConfiguredModelPolicyAllow({ cfg, agentId });
  const availability = resolveSessionModelFallbackAvailability(
    cfg,
    agentId,
    sessionKey,
    entry,
    selected,
    "chat",
  );
  const fallbacks = modelFallbackOverrideFromAvailability(availability);
  const modelRefs = selected ? [selected] : [];
  if (selected && cfg.models?.providers && availability.kind === "active") {
    const defaultProvider = entry?.modelOverride
      ? (resolveDefaultModelForAgent({ cfg, agentId, allowPluginNormalization: false })?.provider ??
        selected.provider)
      : selected.provider;
    for (const raw of availability.models) {
      const resolved = resolveModelRefWithConfiguredAliases({
        cfg,
        agentId,
        defaultProvider,
        raw,
        allowPluginNormalization: false,
      });
      if (resolved) {
        modelRefs.push(resolved.ref);
      }
    }
  }
  const providers = Object.fromEntries(
    [...new Set(modelRefs.map(({ provider }) => provider))].flatMap((id) => {
      const provider = findNormalizedProviderValue(cfg.models?.providers, id);
      return provider
        ? [
            [
              id,
              {
                ...provider,
                models: provider.models?.filter(({ id: model }) =>
                  modelRefs.some((ref) => ref.provider === id && ref.model === model),
                ),
              },
            ] as const,
          ]
        : [];
    }),
  );
  const channels = [
    ...new Set(
      [
        "webchat",
        request?.explicitOrigin?.originatingChannel,
        sessionDeliveryChannel(entry),
      ].filter((channel): channel is string => Boolean(channel)),
    ),
  ];
  return {
    defaultModel: defaults?.model,
    agentModel: agent?.model,
    fallbacks,
    defaultModels: defaults?.models,
    agentModels: agent?.models,
    modelPolicy: { refs, owner: refs.length > 0 ? repairConfigPath : null },
    runtime: agent?.runtime,
    models: { mode: cfg.models?.mode, providers },
    auth: cfg.auth,
    workspace: agent?.workspace ?? defaults?.workspace,
    agentDir: agent?.agentDir,
    timeoutSeconds: defaults?.timeoutSeconds,
    defaultSandbox: defaults?.sandbox,
    agentSandbox: agent?.sandbox,
    tools: cfg.tools,
    agentTools: agent?.tools,
    plugins: {
      enabled: cfg.plugins?.enabled,
      allow: cfg.plugins?.allow,
      deny: cfg.plugins?.deny,
      load: cfg.plugins?.load,
      slots: cfg.plugins?.slots,
      entries: Object.fromEntries(
        Object.entries(cfg.plugins?.entries ?? {})
          .filter(
            ([, { enabled, hooks, subagent, llm }]) =>
              enabled !== undefined ||
              hooks !== undefined ||
              subagent !== undefined ||
              llm !== undefined,
          )
          .map(([id, { enabled, hooks, subagent, llm }]) => [
            id,
            { enabled, hooks, subagent, llm },
          ]),
      ),
    },
    channels: {
      defaults: cfg.channels?.defaults,
      selected: Object.fromEntries(channels.map((channel) => [channel, cfg.channels?.[channel]])),
    },
    roles: cfg.gateway?.roles,
    nodeCommands: cfg.gateway?.nodes?.commands,
    commands: cfg.commands,
    sendPolicy: cfg.session?.sendPolicy,
    reset: cfg.session?.reset,
    resetByType: cfg.session?.resetByType,
    resetByChannel: cfg.session?.resetByChannel,
  };
}
