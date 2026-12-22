import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { PluginDependency } from "../../lib/plugins/dependencies.ts";
import { runPluginConfigMutation } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { pluginInstallOperations } from "./install-progress.ts";

export async function installDependencyPlugin(
  context: Pick<ApplicationContext, "gateway" | "runtimeConfig">,
  client: GatewayBrowserClient,
  dependency: Extract<PluginDependency, { kind: "plugin" }>,
  origin: { sessionKey?: string; agentId?: string },
) {
  if (!dependency.request || !dependency.catalogId) {
    throw new Error(t("chat.clawhub.dependenciesUnavailable"));
  }
  const { request, catalogId } = dependency;
  const { value, refreshError } = await runPluginConfigMutation(
    context.runtimeConfig,
    client,
    (admitted) =>
      pluginInstallOperations(context.gateway).run(
        admitted,
        {
          ...request,
          ...(origin.sessionKey ? origin : {}),
        },
        "install:" + catalogId,
      ),
  );
  return { warnings: [...(value.warnings ?? []), ...(refreshError ? [refreshError] : [])] };
}
