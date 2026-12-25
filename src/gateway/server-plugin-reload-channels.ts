import { isDeepStrictEqual } from "node:util";
import { listAgentIds } from "../agents/agent-scope.js";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listAmbientOnlyConfiguredChannelIds } from "../plugins/channel-presence-policy.js";
import { resolvePluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { iterateActivePluginRecords } from "../plugins/plugin-root-contributions.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { prepareSkillCommandsForAgents } from "../skills/discovery/chat-commands.js";
import type { prepareGatewayLifecycle } from "./server-lifecycle.js";
import type { GatewayReloadHandlerParams } from "./server-reload-contracts.js";

type ChannelManager = Awaited<ReturnType<typeof prepareGatewayLifecycle>>["channelManager"];

export function createPluginReloadChannels({
  channelManager,
  previousRegistry,
  previousMetadata,
  previousConfig,
  skipChannels,
  previousStopStarted,
  reloadParams,
  ambientEnvTriggers,
}: {
  channelManager: ChannelManager;
  previousRegistry: PluginRegistry;
  previousMetadata: PluginMetadataSnapshot | undefined;
  previousConfig: OpenClawConfig;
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
  const collectTargets = (nextRegistry: PluginRegistry, changedPluginIds: ReadonlySet<string>) => {
    if (
      previousRegistry.commands.some((entry) => !nextRegistry.commands.includes(entry)) ||
      nextRegistry.commands.some((entry) => !previousRegistry.commands.includes(entry))
    ) {
      for (const channel of previousRegistry.channels) {
        channelTargets.add(channel.plugin.id);
      }
    }
    for (const channel of [...previousRegistry.channels, ...nextRegistry.channels]) {
      if (changedPluginIds.has(channel.pluginId)) {
        channelTargets.add(channel.plugin.id);
      }
    }
  };
  const reserveStarts = (channelIds: Iterable<ChannelId>) => {
    const releaseAdditional = channelManager.pauseChannelStarts(channelIds);
    const releasePrevious = releaseChannelStarts;
    releaseChannelStarts = (outcome, selected) => {
      releasePrevious?.(outcome, selected);
      releaseAdditional(outcome, selected);
    };
    return releaseAdditional;
  };
  let previousSkillCommands = new Map<string, unknown[] | undefined>();
  const listSkillCommands = async (cfg: OpenClawConfig, metadata?: PluginMetadataSnapshot) =>
    new Map(
      await Promise.all(
        listAgentIds(cfg).map(async (id) => {
          const params = { cfg, agentIds: [id], pluginMetadataSnapshot: metadata };
          const menu = prepareSkillCommandsForAgents(params).then((commands) =>
            commands.map((spec) => [
              spec.name,
              spec.skillName,
              spec.description,
              spec.descriptionLocalizations,
            ]),
          );
          return [id, await menu.catch(() => previousSkillCommands.get(id))] as const;
        }),
      ),
    );
  const captureSkillCommands = async () => {
    if (previousRegistry.channels.some(({ plugin }) => plugin.capabilities?.nativeCommands)) {
      previousSkillCommands = await listSkillCommands(previousConfig, previousMetadata);
    }
  };
  const haveSkillCommandsChanged = async (nextMetadata: PluginMetadataSnapshot) => {
    const { pluginLifecycle, nextConfig } = reloadParams;
    for (const plugin of iterateActivePluginRecords({
      metadataSnapshot: nextMetadata,
      config: nextConfig,
      contributes: ({ agentSkillsDir, skills, bundleCapabilities }) =>
        Boolean(agentSkillsDir || skills?.length || bundleCapabilities?.includes("commands")),
      enabledByDefault: true,
    })) {
      const owner = resolvePluginManifestInstallOwner(plugin);
      const install = owner ? nextMetadata.index.installRecords[owner] : undefined;
      const previous = owner ? previousMetadata?.index.installRecords[owner] : undefined;
      if (
        install?.installedAt !== previous?.installedAt ||
        ((!install || install.source === "path") &&
          pluginLifecycle?.reason === "reload" &&
          pluginLifecycle.pluginIds.includes(plugin.id))
      ) {
        return true;
      }
    }
    const next = await listSkillCommands(nextConfig, nextMetadata);
    const previous = [...previousSkillCommands].map(([id, menu]) => [id, menu ?? next.get(id)]);
    return !isDeepStrictEqual(previous, [...next]);
  };
  const refreshSkillCommands = async (nextMetadata: PluginMetadataSnapshot, errors: unknown[]) => {
    const channelIds = previousRegistry.channels
      .filter(({ plugin }) => plugin.capabilities?.nativeCommands && !channelTargets.has(plugin.id))
      .map(({ plugin }) => plugin.id);
    if (skipChannels || !channelIds.length || !(await haveSkillCommandsChanged(nextMetadata))) {
      return;
    }
    const releaseReserved = reserveStarts(channelIds);
    for (const channelId of channelIds) {
      channelTargets.add(channelId);
      await attempt(errors, () => stopChannel(channelId));
    }
    releaseReserved("published");
  };
  const stopAdditional = async (
    nextRegistry: PluginRegistry,
    changedPluginIds: ReadonlySet<string>,
  ) => {
    const stopped = new Set(channelTargets);
    collectTargets(nextRegistry, changedPluginIds);
    const additionalChannels = [...channelTargets].filter((id) => !stopped.has(id));
    if (additionalChannels.length) {
      reserveStarts(additionalChannels);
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
    captureSkillCommands,
    refreshSkillCommands,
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
