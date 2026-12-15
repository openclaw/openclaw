import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveConfiguredAcpAgentTarget } from "../../acp/configured-agent-target.js";
import {
  normalizeBindingConfig,
  toConfiguredAcpBindingRecord,
} from "../../acp/persistent-bindings.types.js";
import { listConfiguredBindings } from "../../config/bindings.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { pickFirstExistingAgentId } from "../../routing/resolve-route.js";
import type { CompiledConfiguredBinding } from "./binding-types.js";
import { getLoadedChannelPluginEntryById } from "./registry-loaded.js";
import type { ChannelId } from "./types.public.js";

export function resolveCompiledBindingRegistry(cfg: OpenClawConfig) {
  const rulesByChannel = new Map<ChannelId, CompiledConfiguredBinding[]>();

  for (const binding of listConfiguredBindings(cfg)) {
    if (binding.type !== "acp") {
      continue;
    }
    const bindingConversationId = normalizeOptionalString(binding.match?.peer?.id);
    if (!bindingConversationId) {
      continue;
    }

    const channel = normalizeOptionalLowercaseString(binding.match.channel);
    if (!channel) {
      continue;
    }
    const plugin = getLoadedChannelPluginEntryById(
      channel,
      getPluginRegistryForContext() ?? undefined,
    )?.plugin;
    const provider = plugin?.bindings;
    if (!plugin || !provider?.compileConfiguredBinding || !provider.matchInboundConversation) {
      continue;
    }
    const channelId = plugin.id;
    const target = provider.compileConfiguredBinding({
      binding,
      conversationId: bindingConversationId,
    });
    if (!target) {
      continue;
    }

    const agentId = pickFirstExistingAgentId(cfg, binding.agentId ?? "main");
    const bindingOverrides = normalizeBindingConfig(binding.acp);
    const acpTarget = resolveConfiguredAcpAgentTarget(cfg, agentId, bindingOverrides);
    const rule: CompiledConfiguredBinding = {
      channel: channelId,
      accountPattern: normalizeOptionalString(binding.match.accountId),
      binding,
      bindingConversationId,
      target,
      agentId,
      provider,
      targetFactory: {
        driverId: "acp",
        materialize: ({ accountId, conversation }) => {
          const record = toConfiguredAcpBindingRecord({
            ...acpTarget,
            channel: channelId,
            accountId,
            conversationId: conversation.conversationId,
            parentConversationId: conversation.parentConversationId,
            label: bindingOverrides.label,
          });
          return {
            record,
            statefulTarget: {
              kind: "stateful",
              driverId: "acp",
              sessionKey: record.targetSessionKey,
              agentId,
              ...(bindingOverrides.label ? { label: bindingOverrides.label } : {}),
            },
          };
        },
      },
    };
    const rules = rulesByChannel.get(rule.channel) ?? [];
    rules.push(rule);
    rulesByChannel.set(rule.channel, rules);
  }

  return rulesByChannel;
}
