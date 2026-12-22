import { pluginCatalogIdFromRouteSuffix } from "../../../../packages/plugin-package-contract/src/catalog-route.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../reactive/i18n.ts";
import {
  mergePluginDependencies,
  pluginDependencyRow,
  readPluginDependencies,
  type PluginDependency,
} from "./dependencies.ts";
import { loadPluginDiscoveryDetail } from "./index.ts";

export type PluginInstallationReference = {
  packageName: string;
  version: string;
  expectedPluginId?: string;
};

export async function readPluginDependencyRoots(
  client: GatewayBrowserClient,
  references: readonly PluginInstallationReference[],
  signal: AbortSignal,
): Promise<PluginDependency[]> {
  const rows: PluginDependency[] = [];
  for (const reference of references) {
    signal.throwIfAborted();
    const catalogId = pluginCatalogIdFromRouteSuffix(reference.packageName.replace(/^@/u, ""));
    if (!catalogId) {
      throw new Error(t("chat.clawhub.dependenciesUnavailable"));
    }
    const detail = await loadPluginDiscoveryDetail(
      client,
      catalogId,
      signal,
      reference.version,
      true,
    );
    const plan = detail.detail.dependencyPlan;
    if (
      !plan?.root ||
      plan.root.ref !== reference.packageName ||
      plan.root.version !== reference.version ||
      (reference.expectedPluginId && plan.root.id !== reference.expectedPluginId)
    ) {
      throw new Error(t("chat.clawhub.dependenciesUnavailable"));
    }
    rows.push(
      ...(await readPluginDependencies(
        client,
        catalogId,
        reference.version,
        detail.detail.skills,
        signal,
        plan,
        plan.root.installed ? (plan.root.installedPluginId ?? plan.root.id) : undefined,
      )),
    );
    rows.push(pluginDependencyRow({ ...plan.root, name: detail.plugin.catalog.name }));
  }
  return mergePluginDependencies(rows);
}
