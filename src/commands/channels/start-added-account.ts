import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChannelsStatusResult } from "../../../packages/gateway-protocol/src/index.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  callGateway,
  isGatewayClientRequestError,
  isImplicitLocalGatewayTarget,
} from "../../gateway/call.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import type { ChannelAccountStartOutcome } from "../../gateway/server-channel-runtime.types.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import { resolveChannelAccountEntry } from "../../routing/account-lookup.js";
import type { RuntimeEnv } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";

const APPLY_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 250;

type AddedAccount = { channel: string; accountId: string };
type GatewayConfigRevision = {
  config?: OpenClawConfig;
  configRevisionHash?: string | null;
  appliedConfigHash?: string | null;
};

function hasAccountEntry(config: OpenClawConfig, { channel, accountId }: AddedAccount): boolean {
  const section = asOptionalRecord(config.channels?.[channel]);
  const accounts = asOptionalRecord(section?.accounts);
  return resolveChannelAccountEntry(accounts, accountId, channel) !== undefined;
}

export async function prepareAddedChannelStart({
  previousConfig,
  targets,
  runtime,
}: {
  previousConfig: OpenClawConfig;
  targets: readonly AddedAccount[];
  runtime: Pick<RuntimeEnv, "log">;
}): Promise<(() => Promise<void>) | undefined> {
  const candidates = targets.filter((target) => !hasAccountEntry(previousConfig, target));
  const signal = getAsyncWorkSignal();
  if (candidates.length === 0 || previousConfig.gateway?.reload?.mode === "off") {
    return undefined;
  }
  const connection = {
    config: previousConfig,
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    deviceIdentity: null,
    signal,
  };

  const waitForAppliedConfig = async (
    matches: (config: OpenClawConfig, revision: string) => boolean,
  ): Promise<string | undefined> => {
    const deadline = Date.now() + APPLY_TIMEOUT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const current = await callGateway<GatewayConfigRevision>({
        ...connection,
        method: "config.get",
        params: {},
        // The read scope omits channels from the config response.
        scopes: [ADMIN_SCOPE],
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (
        current.config &&
        current.configRevisionHash &&
        current.configRevisionHash === current.appliedConfigHash &&
        matches(current.config, current.configRevisionHash)
      ) {
        return current.configRevisionHash;
      }
      if (Date.now() + POLL_INTERVAL_MS >= deadline) {
        return undefined;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, POLL_INTERVAL_MS);
      });
    }
  };

  const hint = ({ channel, accountId }: AddedAccount) => {
    const status = formatRecoveryCommand(`openclaw channels status --channel ${channel}`);
    runtime.log(
      `Saved ${channel}/${accountId}, but could not confirm that the Gateway started it. Check ${status}.`,
    );
  };

  const wasConfigured = async ({ channel, accountId }: AddedAccount) => {
    if (previousConfig.channels?.[channel] === undefined) {
      return false;
    }
    try {
      const { channelAccounts, partial } = await callGateway<
        Pick<ChannelsStatusResult, "channelAccounts" | "partial">
      >({ ...connection, method: "channels.status", params: { channel } });
      const account = channelAccounts[channel]?.find((entry) => entry.accountId === accountId);
      if (account) {
        return account.configured;
      }
      return partial ? undefined : false;
    } catch {
      return undefined;
    }
  };

  let previousRevision: string | undefined;
  try {
    if (!(await isImplicitLocalGatewayTarget({ config: previousConfig }))) {
      return undefined;
    }
    previousRevision = await waitForAppliedConfig((config) =>
      candidates.every(
        (target) =>
          (config.channels?.[target.channel] === undefined) ===
            (previousConfig.channels?.[target.channel] === undefined) &&
          !hasAccountEntry(config, target),
      ),
    );
  } catch (error) {
    const reachedGateway = isGatewayTransportError(error)
      ? error.socketCode !== "ECONNREFUSED"
      : isGatewayClientRequestError(error);
    if (signal?.aborted || !reachedGateway) {
      return undefined;
    }
  }
  const checks = previousRevision ? await Promise.all(candidates.map(wasConfigured)) : [];
  const added = candidates.filter((_, index) => checks[index] === false);
  const unknown = candidates.filter((_, index) => checks[index] === undefined);
  if (added.length + unknown.length === 0) {
    return undefined;
  }

  const startAccount = async (target: AddedAccount) => {
    const { started, outcome } = await callGateway<{
      started?: boolean;
      outcome?: ChannelAccountStartOutcome;
    }>({
      ...connection,
      method: "channels.start",
      params: { ...target, manual: false },
    });
    if (!outcome || outcome.status === "handed-off") {
      return;
    }
    if (outcome.reason === "autostart-suppressed") {
      const start = formatRecoveryCommand("openclaw gateway call channels.start");
      runtime.log(
        `Crash-loop protection blocked the automatic start of ${target.channel}/${target.accountId}. Start it with: ${start} --params '${JSON.stringify(target)}'`,
      );
      return;
    }
    if (
      !(outcome.reason === "task-owned" && started) &&
      !["unconfigured", "unlinked", "disabled", "unsupported"].includes(outcome.reason)
    ) {
      hint(target);
    }
  };

  return async () => {
    if (signal?.aborted) {
      return;
    }
    unknown.forEach(hint);
    if (added.length === 0) {
      return;
    }
    let applied: string | undefined;
    try {
      applied = await waitForAppliedConfig(
        (config, revision) =>
          revision !== previousRevision &&
          added.every(({ channel }) => config.channels?.[channel] !== undefined),
      );
    } catch {
      applied = undefined;
    }
    await Promise.all(
      added.map(async (target) => {
        try {
          if (applied) {
            await startAccount(target);
            return;
          }
        } catch (error) {
          if (
            isGatewayClientRequestError(error) &&
            error.message.endsWith("does not support start")
          ) {
            return;
          }
        }
        if (!signal?.aborted) {
          hint(target);
        }
      }),
    );
  };
}
