import { resolveChannelAccount } from "../channels/account-resolution.js";
import { getLoadedChannelPluginEntryById } from "../channels/plugins/registry-loaded.js";
import type { AnyChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  classifyChannelAccountReload,
  type ChannelAccountReload,
} from "./config-reload-channel-accounts.js";
import type { ChannelKind } from "./config-reload-plan.js";
import type { GatewayReloadHandlerParams } from "./server-reload-contracts.js";

type ChannelReloadInput = {
  previousConfig?: OpenClawConfig;
  nextConfig: OpenClawConfig;
  previousSource?: OpenClawConfig;
  nextSource?: OpenClawConfig;
  channelsToRestart: ReadonlySet<ChannelKind>;
  restartChannelAccounts: ReadonlyMap<ChannelKind, Set<string>>;
  activePluginChannelsAfterReload: ReadonlySet<ChannelKind> | null;
  shouldSkipChannelRestart: boolean;
};

export function prepareGatewayChannelReload(
  input: ChannelReloadInput,
  registry?: ReturnType<GatewayReloadHandlerParams["getPluginRegistry"]>,
) {
  const whole = new Set<ChannelKind>();
  const scoped = new Map<
    ChannelKind,
    { plugin: AnyChannelPlugin; targets: ChannelAccountReload }
  >();
  const failures = new Map<ChannelKind, unknown>();
  const drain = new Set<ChannelKind>();
  if (!input.shouldSkipChannelRestart) {
    for (const channel of input.channelsToRestart) {
      if (input.activePluginChannelsAfterReload?.has(channel) !== false) {
        whole.add(channel);
        drain.add(channel);
      }
    }
    for (const [channel, accountIds] of input.restartChannelAccounts) {
      if (whole.has(channel) || input.activePluginChannelsAfterReload?.has(channel) === false) {
        continue;
      }
      const plugin = registry && getLoadedChannelPluginEntryById(channel, registry)?.plugin;
      try {
        const targets =
          plugin?.reload?.accountScopedRestart && input.previousConfig
            ? classifyChannelAccountReload(plugin, { accountIds }, input)
            : undefined;
        if (plugin && targets?.size) {
          scoped.set(channel, { plugin, targets });
          if (![...targets.values()].includes("restart")) {
            continue;
          }
        } else {
          whole.add(channel);
        }
      } catch (error) {
        failures.set(channel, error);
      }
      drain.add(channel);
    }
  }
  return {
    whole,
    scoped,
    failures,
    drain,
    registry,
    config: input.nextConfig,
    requested: new Set([...input.channelsToRestart, ...input.restartChannelAccounts.keys()]),
    skip: input.shouldSkipChannelRestart,
  };
}

export async function restartGatewayChannels(options: {
  prepared: ReturnType<typeof prepareGatewayChannelReload>;
  params: Pick<
    GatewayReloadHandlerParams,
    "startChannel" | "stopChannel" | "logChannels" | "releaseChannelRouteHandoffs"
  >;
  isLifecycleReloadAborted: () => boolean;
  getChannelAutostartSuppression: () => unknown;
  scheduleRecoveryRestart: (surface: string, err?: unknown) => void;
}): Promise<void> {
  const {
    params,
    prepared,
    isLifecycleReloadAborted,
    getChannelAutostartSuppression,
    scheduleRecoveryRestart,
  } = options;
  if (!prepared.requested.size) {
    return;
  }
  if (prepared.skip) {
    params.logChannels.info(
      "skipping channel reload (OPENCLAW_SKIP_CHANNELS=1 or OPENCLAW_SKIP_PROVIDERS=1)",
    );
    return;
  }
  const whole = new Set(prepared.whole);
  const accountTargets: { channel: ChannelKind; accountId: string; removed: boolean }[] = [];
  for (const [channel, error] of prepared.failures) {
    scheduleRecoveryRestart(`channel account enumeration (${channel})`, error);
  }
  for (const [channel, { plugin, targets }] of prepared.scoped) {
    try {
      for (const [id, action] of targets) {
        if (action === "restart") {
          await resolveChannelAccount({ plugin, cfg: prepared.config, accountId: id });
        }
      }
    } catch (err) {
      params.logChannels.info(
        `promoting ${channel} account reload to whole-channel restart after account resolution failed: ${formatErrorMessage(err)}`,
      );
      whole.add(channel);
      continue;
    }
    for (const [accountId, action] of targets) {
      accountTargets.push({ channel, accountId, removed: action === "remove" });
    }
  }
  if (isLifecycleReloadAborted()) {
    return;
  }
  const suppressed = Boolean(getChannelAutostartSuppression());
  const operation = suppressed ? "stop" : "restart";
  const phase = suppressed ? "suppressed hot reload" : "hot reload";
  const targets = [
    ...accountTargets,
    ...[...whole].map((channel) => ({ channel, accountId: undefined, removed: false })),
  ];
  const failures: string[] = [];
  for (const { channel, accountId, removed } of targets) {
    const target =
      accountId === undefined ? `${channel} channel` : `${channel} account ${accountId}`;
    try {
      params.logChannels.info(
        removed
          ? `stopping ${target} after account removal`
          : suppressed
            ? `stopping ${target} before suppressed hot reload`
            : `restarting ${target}`,
      );
      const canRestart = () => !removed && !suppressed && !isLifecycleReloadAborted();
      await params.stopChannel(channel, accountId, {
        manual: false,
        ...(removed ? { strict: true } : {}),
        ...(canRestart() ? { routeHandoff: true } : {}),
      });
      if (canRestart()) {
        const outcomes = await params.startChannel(channel, accountId, {
          reason: "config-reload",
          preserveManualStop: true,
          skipUnavailableAccounts: true,
        });
        for (const [id, outcome] of outcomes) {
          if (outcome.status === "retry") {
            throw new Error(`${channel}[${id}] replacement not admitted: ${outcome.reason}`);
          }
        }
      } else {
        params.releaseChannelRouteHandoffs(channel, accountId);
      }
    } catch (err) {
      failures.push(accountId === undefined ? channel : `${channel}[${accountId}]`);
      params.logChannels.error(
        `failed to ${removed ? "stop" : operation} ${target} during ${phase}: ${formatErrorMessage(err)}`,
      );
    }
  }
  if (failures.length > 0) {
    scheduleRecoveryRestart(`channel ${operation} (${failures.join(", ")})`);
  }
  if (suppressed && getChannelAutostartSuppression()) {
    params.logChannels.info(
      `channel restart during hot reload suppressed by crash-loop breaker for channels: ${[...prepared.requested].join(", ")}`,
    );
  }
}
