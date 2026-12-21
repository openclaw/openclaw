import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { continuePluginCardChat } from "./plugin-card-chat.js";
import { resolvePluginInstallProviderHints } from "./plugin-install-provider-hints.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function continueChatAfterPluginInstall(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  plugin: { name: string; id: string },
): Promise<void> {
  await runOutsidePluginRuntimeGenerationScope(async () => {
    const config = invocation.context.getRuntimeConfig();
    const metadata = resolveManagedPluginMetadata(config, process.env);
    const accounts = await readPluginMcpAuthStatus({
      config,
      pluginId: plugin.id,
      metadata,
    });
    if (accounts?.some((account) => account.state !== "authorized")) {
      return;
    }
    const hints = resolvePluginInstallProviderHints({ config, pluginId: plugin.id, metadata });
    if (metadata.byPluginId.get(plugin.id)?.contracts?.webSearchProviders?.length) {
      try {
        const { setupInstalledWebSearch } = await import("./plugin-install-web-search.js");
        const guidance = await setupInstalledWebSearch(invocation, target, plugin.id);
        if (guidance) {
          hints.unshift(guidance);
        }
      } catch {
        hints.unshift(
          "Could not confirm web search setup. Tell the user to check Settings → Search; do not claim the default changed.",
        );
      }
    }
    await continuePluginCardChat(invocation, target, {
      method: "plugins.install",
      attemptId: invocation.req.id,
      resource: plugin.id,
      outcome: `The plugin ${plugin.name} (${plugin.id}) was just installed from the card in this chat and is now enabled.`,
      providerHints: hints,
    });
  });
}
