import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { listAmbientOnlyConfiguredChannelIds } from "../plugins/channel-presence-policy.js";
import { artifactKey } from "../plugins/installs.js";
import { resolvePluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { prepareGatewayLifecycle } from "./server-lifecycle.js";
import type { GatewayReloadHandlerParams } from "./server-reload-contracts.js";

function skillSignatures(registry: PluginRegistry, metadata?: PluginMetadataSnapshot) {
  const out = new Map<string, { sig: string; local: boolean }>();
  for (const r of registry.plugins) {
    if (!r.enabled || r.status !== "loaded") {
      continue;
    }
    const m = metadata?.byPluginId.get(r.id);
    const dir = r.agentSkillsDir ?? m?.agentSkillsDir ?? "";
    const skills = m?.skills ?? [];
    if (!dir && !skills.length) {
      continue;
    }
    const owner = m ? resolvePluginManifestInstallOwner(m) : undefined;
    const install = owner ? metadata?.index.installRecords[owner] : undefined;
    const art = artifactKey(install) ?? "";
    out.set(r.id, {
      sig: JSON.stringify([
        m?.rootDir ?? r.rootDir ?? "",
        m?.origin ?? r.origin,
        m?.bundleFormat ?? r.bundleFormat ?? "",
        dir,
        skills,
        r.version ?? m?.version ?? "",
        art,
      ]),
      local: !art || install?.source === "path",
    });
  }
  return out;
}

type ChannelManager = Awaited<ReturnType<typeof prepareGatewayLifecycle>>["channelManager"];

export function createPluginReloadChannels({
  channelManager,
  previousRegistry,
  previousMetadata,
  skipChannels,
  previousStopStarted,
  reloadParams,
  ambientEnvTriggers,
}: {
  channelManager: ChannelManager;
  previousRegistry: PluginRegistry;
  previousMetadata?: PluginMetadataSnapshot;
  skipChannels: boolean;
  previousStopStarted: () => boolean;
  reloadParams: Pick<
    Parameters<GatewayReloadHandlerParams["reloadPlugins"]>[0],
    "nextConfig" | "sourceConfig" | "env" | "pluginLifecycle"
  >;
  ambientEnvTriggers: AmbientEnvTriggerPolicy;
}) {
  const channelTargets = new Set<ChannelId>();
  let releaseChannelStarts: ReturnType<ChannelManager["pauseChannelStarts"]> | undefined;
  const release = (outcome: "settled" | "rollback" | "failed") => {
    releaseChannelStarts?.(outcome);
    releaseChannelStarts = undefined;
  };
  const stopChannel = (channelId: ChannelId) =>
    channelManager.stopChannel(channelId, undefined, {
      manual: false,
      strict: true,
      routeHandoff: true,
    });
  const attempt = async (errors: unknown[], run: () => void | Promise<void>) => {
    try {
      await run();
    } catch (error) {
      errors.push(error);
    }
  };
  const startReplacedChannels = async (
    registry: PluginRegistry,
    errors: unknown[],
    targets: ReadonlySet<ChannelId> = channelTargets,
  ) => {
    if (skipChannels) {
      return;
    }
    const starts = registry.channels
      .filter(({ plugin }) => targets.has(plugin.id))
      .map(async ({ plugin }) => {
        try {
          const result = await channelManager.startChannel(plugin.id, undefined, {
            reason: "plugin-reload",
            manual: false,
            preserveManualStop: true,
            skipUnavailableAccounts: true,
          });
          const failures = [...result].filter(
            ([accountId, outcome]) =>
              outcome.status === "retry" &&
              (previousStopStarted() ||
                outcome.reason !== "task-owned" ||
                !channelManager.hasCurrentAccountTask(plugin.id, accountId)),
          );
          if (failures.length) {
            throw new Error(
              `Plugin channel ${plugin.id} could not start: ${failures.map(([id]) => id).join(", ")}`,
            );
          }
        } finally {
          releaseChannelStarts?.("settled", [plugin.id]);
        }
      });
    for (const result of await Promise.allSettled(starts)) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
  };
  const releaseChannelHandoffs = async (
    errors: unknown[],
    targets: ReadonlySet<ChannelId> = channelTargets,
  ) => {
    for (const channelId of targets) {
      await attempt(errors, () => channelManager.releaseChannelRouteHandoffs(channelId));
    }
  };
  const resolveTargets = (
    nextRegistry: PluginRegistry,
    changedPluginIds: ReadonlySet<string>,
    nextMetadata?: PluginMetadataSnapshot,
  ) => {
    const commandsChanged =
      previousRegistry.commands.some((entry) => !nextRegistry.commands.includes(entry)) ||
      nextRegistry.commands.some((entry) => !previousRegistry.commands.includes(entry));
    const prevSkills = skillSignatures(previousRegistry, previousMetadata);
    const nextSkills = skillSignatures(nextRegistry, nextMetadata);
    const skillsChanged =
      prevSkills.size !== nextSkills.size ||
      [...prevSkills].some(([id, entry]) => nextSkills.get(id)?.sig !== entry.sig) ||
      (reloadParams.pluginLifecycle?.reason === "reload" &&
        [...changedPluginIds].some((id) => prevSkills.get(id)?.local || nextSkills.get(id)?.local));
    return [...previousRegistry.channels, ...nextRegistry.channels]
      .filter(
        ({ plugin, pluginId }) =>
          commandsChanged ||
          changedPluginIds.has(pluginId) ||
          (skillsChanged && plugin.capabilities?.nativeCommands === true),
      )
      .map(({ plugin }) => plugin.id);
  };
  const collectTargets = (
    nextRegistry: PluginRegistry,
    changedPluginIds: ReadonlySet<string>,
    nextMetadata?: PluginMetadataSnapshot,
  ) => {
    for (const channelId of resolveTargets(nextRegistry, changedPluginIds, nextMetadata)) {
      channelTargets.add(channelId);
    }
  };
  const stopAdditional = async (
    nextRegistry: PluginRegistry,
    changedPluginIds: ReadonlySet<string>,
    nextMetadata?: PluginMetadataSnapshot,
  ) => {
    const additionalChannels = new Set<ChannelId>();
    for (const channelId of resolveTargets(nextRegistry, changedPluginIds, nextMetadata)) {
      if (!channelTargets.has(channelId)) {
        additionalChannels.add(channelId);
        channelTargets.add(channelId);
      }
    }
    if (additionalChannels.size) {
      const releaseAdditional = channelManager.pauseChannelStarts(additionalChannels);
      const releasePrevious = releaseChannelStarts;
      releaseChannelStarts = (outcome, selected) => {
        releasePrevious?.(outcome, selected);
        releaseAdditional(outcome, selected);
      };
      for (const channelId of additionalChannels) {
        await stopChannel(channelId);
      }
    }
  };
  const stopPrevious = async (
    resourceHandoffIds: ReadonlySet<string>,
    errors: unknown[],
    cleanup: (label: string, run: () => Promise<void>) => Promise<void>,
  ) => {
    for (const { plugin, pluginId } of previousRegistry.channels) {
      if (!channelTargets.has(plugin.id)) {
        continue;
      }
      const stop = () => stopChannel(plugin.id);
      if (resourceHandoffIds.has(pluginId)) {
        await attempt(errors, stop);
      } else {
        await cleanup(`Plugin channel ${plugin.id} cleanup failed`, stop);
      }
    }
  };
  return {
    channelTargets,
    stopPrevious,
    collectTargets,
    stopAdditional,
    startReplacedChannels,
    startPublishedChannels: async (
      registry: PluginRegistry,
      errors: unknown[],
      manifestRecords: Parameters<typeof listAmbientOnlyConfiguredChannelIds>[0]["manifestRecords"],
    ) => {
      try {
        channelManager.setAmbientAutostartSuppressedChannelIds(
          new Set(
            ambientEnvTriggers === "suppress"
              ? listAmbientOnlyConfiguredChannelIds({
                  config: reloadParams.nextConfig,
                  activationSourceConfig: reloadParams.sourceConfig,
                  env: reloadParams.env,
                  includePersistedAuthState: false,
                  manifestRecords,
                })
              : [],
          ),
        );
        await startReplacedChannels(registry, errors);
      } finally {
        release("settled");
        await releaseChannelHandoffs(errors);
      }
    },
    releaseChannelHandoffs,
    restoreUnchanged: async (changedPluginIds: ReadonlySet<string>, errors: unknown[]) => {
      if (!releaseChannelStarts) {
        return;
      }
      const callableIds = new Set(
        previousRegistry.plugins
          .filter(
            (record) =>
              !changedPluginIds.has(record.id) && getPluginInstance(record)?.acceptingCalls,
          )
          .map((record) => record.id),
      );
      const targets = new Set(
        previousRegistry.channels
          .filter(
            ({ plugin, pluginId }) => channelTargets.has(plugin.id) && callableIds.has(pluginId),
          )
          .map(({ plugin }) => plugin.id),
      );
      releaseChannelStarts("rollback", targets);
      try {
        await startReplacedChannels(previousRegistry, errors, targets);
      } finally {
        await releaseChannelHandoffs(errors, targets);
      }
    },
    pause: () => {
      releaseChannelStarts = channelManager.pauseChannelStarts(channelTargets);
    },
    publish: () => releaseChannelStarts?.("published"),
    release,
  };
}
