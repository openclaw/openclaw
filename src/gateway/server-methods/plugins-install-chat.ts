import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { continuePluginCardChat } from "./plugin-card-chat.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function continueChatAfterPluginInstall(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  plugin: { name: string; id: string },
  loaded: boolean,
): Promise<void> {
  await runOutsidePluginRuntimeGenerationScope(async () => {
    const config = invocation.context.getRuntimeConfig();
    const metadata = resolveManagedPluginMetadata(config, process.env);
    const contracts = metadata.byPluginId.get(plugin.id)?.contracts;
    const hasSlots = [
      contracts?.webSearchProviders,
      contracts?.webFetchProviders,
      contracts?.imageGenerationProviders,
      contracts?.videoGenerationProviders,
      contracts?.musicGenerationProviders,
      contracts?.speechProviders,
    ].some((ids) => ids?.length);
    if (!loaded && !hasSlots) {
      return;
    }
    const accounts = await readPluginMcpAuthStatus({
      config,
      pluginId: plugin.id,
      metadata,
    });
    if (accounts?.some((account) => account.state !== "authorized")) {
      return;
    }
    let hints: string[] = [];
    if (hasSlots) {
      try {
        const { setupInstalledProviderSlots } = await import("./plugin-install-provider-setup.js");
        hints = await setupInstalledProviderSlots(invocation, target, plugin.id, metadata);
      } catch {
        hints = [
          "Could not confirm this plugin's provider setup. Tell the user to check Settings; do not claim a default changed.",
        ];
      }
    }
    if (!loaded) {
      if (!hints.length) {
        return;
      }
      hints.push(
        "The plugin was not loaded when installation finished. Do not claim its other tools are active in this conversation.",
      );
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
