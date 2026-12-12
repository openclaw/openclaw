import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createTestRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { imessageSetupPlugin } from "../channel.setup.js";
import {
  matchIMessageAcpConversation,
  normalizeIMessageAcpConversationId,
} from "../conversation-id.js";

export function installIMessageConfiguredBindingRegistryForTest(): void {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "imessage",
        source: "test",
        plugin: {
          ...imessageSetupPlugin,
          bindings: {
            compileConfiguredBinding: ({ conversationId }) =>
              normalizeIMessageAcpConversationId(conversationId),
            matchInboundConversation: ({ compiledBinding, conversationId }) =>
              matchIMessageAcpConversation({
                bindingConversationId: compiledBinding.conversationId,
                conversationId,
              }),
          } satisfies NonNullable<ChannelPlugin["bindings"]>,
        },
      },
    ]),
  );
}
