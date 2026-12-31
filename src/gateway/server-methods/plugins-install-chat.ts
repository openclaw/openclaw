import { isInstalledPluginEnabled } from "../../plugins/installed-plugin-index.js";
import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { continuePluginCardChat } from "./plugin-card-chat.js";
import { PROVIDER_SLOT_CHANGED } from "./plugin-install-provider-slots.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export async function setUpInstalledPlugins(
  invocation: GatewayRequestHandlerOptions,
  pluginIds: readonly string[],
  chatPlugin?: { id: string; loaded: boolean },
): Promise<{ notices: string[]; chatHints?: string[] }> {
  return await runOutsidePluginRuntimeGenerationScope(async () => {
    const target = invocation.sessionMutationAuthorization?.admittedTarget;
    const config = invocation.context.getRuntimeConfig();
    const metadata = resolveManagedPluginMetadata(config, process.env);
    let hints: string[] = [];
    let notices: string[] = [];
    let continueChat = Boolean(target && chatPlugin);
    const providers: string[] = [];
    for (const pluginId of pluginIds) {
      const forChat = continueChat && pluginId === chatPlugin?.id;
      const contracts = metadata.byPluginId.get(pluginId)?.contracts;
      const hasSlots = [
        contracts?.webSearchProviders,
        contracts?.webFetchProviders,
        contracts?.imageGenerationProviders,
        contracts?.videoGenerationProviders,
        contracts?.musicGenerationProviders,
        contracts?.speechProviders,
      ].some((ids) => ids?.length);
      if (
        !(hasSlots || forChat) ||
        (pluginId !== chatPlugin?.id && !isInstalledPluginEnabled(metadata.index, pluginId, config))
      ) {
        continue;
      }
      const accounts = await readPluginMcpAuthStatus({ config, pluginId, metadata });
      if (accounts?.some((account) => account.state !== "authorized")) {
        continueChat &&= !forChat;
      } else if (hasSlots) {
        providers.push(pluginId);
      }
    }
    if (providers.length) {
      try {
        const { setupInstalledProviderSlots } = await import("./plugin-install-provider-setup.js");
        ({ hints, notices } = await setupInstalledProviderSlots(
          invocation,
          target,
          providers,
          metadata,
        ));
      } catch (error) {
        hints = [
          "Could not confirm this plugin's provider setup. Tell the user the default is unconfirmed and where to check it in Settings.",
        ];
        notices = [
          error instanceof Error && error.message === PROVIDER_SLOT_CHANGED
            ? "The plugin is installed. Its tool defaults were not applied because a provider setting changed during the install, and that newer setting was kept. To use this plugin for a tool, choose it in Settings."
            : "The plugin is installed, but its tool defaults could not be confirmed. Check the provider chosen for each tool in Settings.",
        ];
      }
    }
    if (!continueChat) {
      return { notices };
    }
    if (!chatPlugin?.loaded) {
      if (!hints.length) {
        return { notices };
      }
      hints.push(
        "The plugin was not loaded when installation finished. Report its other tools as unavailable in this conversation until they appear in the tool list.",
      );
    }
    return { notices, chatHints: hints };
  });
}

export async function continueChatAfterPluginInstall(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  plugin: { name: string; id: string },
  providerHints: readonly string[],
): Promise<void> {
  await runOutsidePluginRuntimeGenerationScope(() =>
    continuePluginCardChat(invocation, target, {
      method: "plugins.install",
      attemptId: invocation.req.id,
      resource: plugin.id,
      outcome: `The plugin ${plugin.name} (${plugin.id}) was just installed from the card in this chat and is now enabled.`,
      providerHints,
    }),
  );
}
