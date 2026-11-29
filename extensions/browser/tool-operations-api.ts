/** Host-distributed implementation for the browser tool registration. */
import type {
  AnyAgentTool,
  OpenClawHostToolOperation,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { loadBrowserRegistrationRuntimeModule } from "./registration-runtime.js";
import { createBrowserToolDefinition } from "./src/browser-tool-description.js";
import { isConfirmedBrowserRead } from "./src/browser/read-evidence.js";

function deriveChatTypeFromSessionKey(
  sessionKey: string | undefined,
): "direct" | "group" | "channel" | undefined {
  const tokens = new Set(sessionKey?.toLowerCase().split(":") ?? []);
  const chatType = (["group", "channel", "direct"] as const).find((kind) => tokens.has(kind));
  return chatType ?? (tokens.has("dm") ? "direct" : undefined);
}

type BrowserToolOptions = NonNullable<
  Parameters<typeof import("./src/browser-tool.js").createBrowserTool>[0]
>;

function createLazyBrowserTool(
  opts?: BrowserToolOptions,
  config?: OpenClawPluginToolContext["runtimeConfig"],
): AnyAgentTool {
  const { binding, capabilities, metadata } = createBrowserToolDefinition(opts, () => config);
  return {
    ...metadata,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const { createBrowserTool } = await loadBrowserRegistrationRuntimeModule();
      const tool = createBrowserTool({
        ...opts,
        ...(binding ? { runToolBinding: binding } : {}),
        toolCapabilities: capabilities,
      });
      return await tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

function createBrowserToolOptions(ctx: OpenClawPluginToolContext): BrowserToolOptions {
  const mediaChannel = ctx.deliveryContext?.channel ?? ctx.messageChannel;
  const mediaChatType = deriveChatTypeFromSessionKey(ctx.sessionKey);
  return {
    ...(ctx.browser?.allowLocalLoopback ? { allowLocalLoopback: true } : {}),
    ...(ctx.browser?.assertLocalLoopbackCurrent
      ? { assertLocalLoopbackCurrent: ctx.browser.assertLocalLoopbackCurrent }
      : {}),
    ...(ctx.assertInvocationCurrent
      ? { assertInvocationCurrent: ctx.assertInvocationCurrent }
      : {}),
    ...(ctx.browser?.sandboxBridgeUrl ? { sandboxBridgeUrl: ctx.browser.sandboxBridgeUrl } : {}),
    ...(ctx.browser?.allowHostControl !== undefined
      ? { allowHostControl: ctx.browser.allowHostControl }
      : {}),
    ...(ctx.sessionKey ? { agentSessionKey: ctx.sessionKey } : {}),
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
    ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
    ...(ctx.activeModel?.provider || ctx.activeModel?.modelId
      ? {
          activeModel: {
            provider: ctx.activeModel.provider,
            model: ctx.activeModel.modelId,
          },
        }
      : {}),
    ...(ctx.sessionKey || mediaChannel
      ? {
          mediaScope: {
            ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
            ...(mediaChannel ? { channel: mediaChannel } : {}),
            ...(mediaChatType ? { chatType: mediaChatType } : {}),
          },
        }
      : {}),
    ...(ctx.toolBindings && Object.hasOwn(ctx.toolBindings, "browser")
      ? { runToolBinding: ctx.toolBindings.browser }
      : {}),
  };
}

export function getHostToolOperation(
  name: string,
  runtime: OpenClawPluginApi["runtime"],
): OpenClawHostToolOperation | undefined {
  if (name !== "browser") {
    return undefined;
  }
  return {
    create: (ctx) =>
      createLazyBrowserTool(
        { ...createBrowserToolOptions(ctx), decisions: runtime.decisions },
        ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config,
      ),
    prepareRead: (args) => {
      const action = asNullableRecord(args)?.action;
      return action === "snapshot" || action === "text" ? isConfirmedBrowserRead : undefined;
    },
  };
}
