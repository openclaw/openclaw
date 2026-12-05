import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function continueChatAfterPluginInstall(
  invocation: GatewayRequestHandlerOptions,
  { agentId, sessionKey }: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  plugin: { name: string; id: string },
): Promise<void> {
  // The install receipt is final. Chat owns queueing, deduplication and the visible reply.
  const idempotencyKey =
    "plugins.install:" +
    sha256Hex(JSON.stringify([agentId, sessionKey, invocation.req.id, plugin.id]));
  const chat = bindGatewayRequestHandlerMutationAuthority(
    invocation,
    {
      ...invocation,
      req: { ...invocation.req, method: "chat.send" },
      params: {
        // The retained chat.send authorization owns the physical target through admission.
        sessionKey,
        agentId,
        idempotencyKey,
        queueMode: "followup",
        deliver: false,
        suppressCommandInterpretation: true,
        systemInputProvenance: { kind: "internal_system", sourceTool: "plugins.install" },
        message: `The plugin ${plugin.name} (${plugin.id}) was just installed from the card in this chat and is now enabled. Its tools and skills are available on this turn. Continue the user's most recent request with it. If the plugin offers a tool for what the user asked, call it now. Do not ask the user to repeat the request.`,
      },
      respond: (ok, _result, error) => {
        if (!ok) {
          invocation.context.logGateway.warn(
            `Could not start post-install chat: ${error?.message ?? "request refused"}`,
          );
        }
      },
    },
    undefined,
  );
  // The install RPC selected the old registry. Keep the Gateway caller, not that generation.
  await runOutsidePluginRuntimeGenerationScope(async () => {
    // Use the same stored sign-in state as the card, without fetching its catalog listing.
    const config = invocation.context.getRuntimeConfig();
    const accounts = await readPluginMcpAuthStatus({
      config,
      pluginId: plugin.id,
      metadata: resolveManagedPluginMetadata(config, process.env),
    });
    if (accounts?.some((account) => account.state !== "authorized")) {
      return;
    }
    await runOutsideAsyncWorkScope(() =>
      handleTrustedInternalChatSend(chat, undefined, { transcript: { display: false } }),
    );
  });
}
