import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { continuePluginCardChat } from "./plugin-card-chat.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function continueChatAfterPluginInstall(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  plugin: { name: string; id: string },
): Promise<void> {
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
    await continuePluginCardChat(invocation, target, {
      method: "plugins.install",
      attemptId: invocation.req.id,
      resource: plugin.id,
      message: `The plugin ${plugin.name} (${plugin.id}) was just installed from the card in this chat and is now enabled. Its tools and skills are available on this turn. Continue the user's most recent request with it. If the plugin offers a tool for what the user asked, call it now. Do not ask the user to repeat the request.`,
    });
  });
}
