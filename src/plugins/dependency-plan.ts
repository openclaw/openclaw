import type { PluginDependencyPlan } from "../../packages/gateway-protocol/src/schema/plugin-dependency-plan.js";
import type { PluginsListResult } from "../../packages/gateway-protocol/src/schema/plugins.js";
import {
  fetchClawHubPluginDetail,
  type ClawHubPluginDetail,
} from "../infra/clawhub-plugin-catalog.js";
import { fetchClawHubPluginDependencies } from "../infra/clawhub-plugin-dependencies.js";
import { resolvePluginDependencyGraph } from "./dependency-graph.js";

export async function buildPluginDependencyPlan(
  remote: ClawHubPluginDetail,
  local: PluginsListResult,
): Promise<PluginDependencyPlan> {
  const version = remote.selectedRelease?.version;
  if (!version) {
    return {
      plugins: [],
      blockers: [
        { path: [remote.packageName], message: "The plugin has no selected release to review." },
      ],
    };
  }
  const details = new Map<string, ClawHubPluginDetail>([[remote.packageName, remote]]);
  const root =
    remote.family === "code-plugin"
      ? await fetchClawHubPluginDependencies({ packageName: remote.packageName, version })
      : {
          id:
            remote.runtimeId ??
            local.plugins.find(
              (plugin) => plugin.installed && plugin.clawhubPackage === remote.packageName,
            )?.id ??
            "",
          ref: remote.packageName,
          version,
        };
  if (!root.id) {
    return {
      plugins: [],
      blockers: [
        {
          path: [remote.packageName],
          message:
            "The registry did not provide a verifiable runtime identity. Open plugin details for individual installation.",
        },
      ],
    };
  }
  const plan = await resolvePluginDependencyGraph({
    root,
    installed: local.plugins
      .filter((plugin) => plugin.installed)
      .map((plugin) => ({
        id: plugin.id,
        ref: plugin.clawhubPackage,
        version: plugin.version,
        enabled: plugin.enabled,
      })),
    load: async (ref, selectedVersion) => {
      const [detail, manifest] = await Promise.all([
        fetchClawHubPluginDetail({ packageName: ref, version: selectedVersion }),
        fetchClawHubPluginDependencies({ packageName: ref, version: selectedVersion }),
      ]);
      details.set(ref, detail);
      return manifest;
    },
  });
  const installedRoot = local.plugins.find(
    (plugin) => plugin.installed && (plugin.id === root.id || plugin.clawhubPackage === root.ref),
  );
  const blockers = [...plan.blockers];
  for (const detail of details.values()) {
    const alreadyInstalled = local.plugins.some(
      (plugin) =>
        plugin.installed &&
        plugin.clawhubPackage === detail.packageName &&
        plugin.version === detail.selectedRelease?.version,
    );
    if (!alreadyInstalled && detail.trust && detail.trust.disposition !== "clean") {
      blockers.push({
        path: [root.id, detail.packageName],
        message:
          "Review this plugin’s security warning in plugin details before installing its dependencies.",
      });
    }
  }
  if (
    installedRoot &&
    (installedRoot.id !== root.id ||
      installedRoot.version !== root.version ||
      installedRoot.clawhubPackage !== root.ref)
  ) {
    blockers.push({
      path: [root.ref],
      message:
        "An installed plugin has a conflicting package identity or version. Review it in Settings before installing dependencies.",
    });
  }
  if (installedRoot && !installedRoot.enabled) {
    blockers.push({
      path: [root.ref],
      message: "The required plugin is installed but disabled. Enable it explicitly in Settings.",
    });
  }
  return {
    root: {
      id: root.id,
      ref: root.ref,
      version: root.version,
      installed: Boolean(installedRoot),
      enabled: Boolean(installedRoot?.enabled),
    },
    blockers,
    plugins: plan.plugins.map((plugin) => ({
      id: plugin.id,
      ref: plugin.ref,
      version: plugin.version,
      installed: plugin.installed,
      enabled: plugin.enabled,
      path: plugin.path,
      name:
        (plugin.ref && details.get(plugin.ref)?.displayName) ||
        local.plugins.find((entry) => entry.id === plugin.id)?.name ||
        plugin.id,
      skills: (plugin.ref && details.get(plugin.ref)?.skills) || [],
    })),
  };
}
