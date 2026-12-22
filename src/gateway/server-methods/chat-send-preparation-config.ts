import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import {
  resolveDefaultModelForAgent,
  resolveSessionModelFallbackAvailability,
} from "../../agents/model-selection-config.js";
import { findNormalizedProviderValue } from "../../agents/model-selection-normalize.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelPolicyAllow,
  resolveModelRefFromString,
} from "../../agents/model-selection-shared.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { resolveSessionModelRef } from "../session-utils.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";

// These inputs prepare model/runtime selection, native restrictions, command/retry
// semantics, and creator defaults. Sharing authorization rechecks live policy;
// unrelated logging and UI publications do not invalidate a prepared send.
// Plugin-owned settings belong to the admitted runtime generation; core plugin
// admission policy still affects preparation and must remain current.
export function chatSendPreparationConfig(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: SessionEntry,
  request?: Pick<NormalizedChatSendRequest, "explicitOrigin">,
  sessionKey?: string,
  inheritedModel?: ReturnType<typeof resolveSessionModelRef>,
) {
  const defaults = cfg.agents?.defaults;
  const agent = resolveAgentEntry(cfg, agentId);
  const selected = inheritedModel ?? resolveSessionModelRef(cfg, entry, agentId);
  const { refs, repairConfigPath } = resolveConfiguredModelPolicyAllow({ cfg, agentId });
  const availability = resolveSessionModelFallbackAvailability(
    cfg,
    agentId,
    sessionKey,
    entry,
    selected,
    "chat",
  );
  const modelRefs = [selected];
  if (cfg.models?.providers && availability.kind === "active") {
    const context = {
      cfg,
      agentId,
      defaultProvider: resolveDefaultModelForAgent({
        cfg,
        agentId,
        allowPluginNormalization: false,
      }).provider,
      allowPluginNormalization: false,
    };
    const aliasIndex = buildModelAliasIndex(context);
    for (const raw of availability.models) {
      const resolved = resolveModelRefFromString({ ...context, raw, aliasIndex });
      if (resolved) {
        modelRefs.push(resolved.ref);
      }
    }
  }
  const providers = Object.fromEntries(
    [...new Set(modelRefs.map(({ provider }) => provider))].map((id) => {
      const provider = findNormalizedProviderValue(cfg.models?.providers, id);
      return [
        id,
        provider
          ? {
              ...provider,
              models: provider.models?.filter(({ id: model }) =>
                modelRefs.some((ref) => ref.provider === id && ref.model === model),
              ),
            }
          : undefined,
      ];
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
    defaultModels: defaults?.models,
    agentModels: agent?.models,
    // Canonical alias owner survives migration; empty allowlists remain unrestricted.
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
        Object.entries(cfg.plugins?.entries ?? {}).map(
          ([id, { enabled, hooks, subagent, llm }]) => [id, { enabled, hooks, subagent, llm }],
        ),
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
