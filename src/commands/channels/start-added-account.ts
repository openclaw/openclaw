import { formatCliCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  callGateway,
  isGatewayClientRequestError,
  isImplicitLocalGatewayTarget,
} from "../../gateway/call.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import type { ChannelAccountStartOutcome } from "../../gateway/server-channel-runtime.types.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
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

function isGatewayConnectionClosed(error: unknown): boolean {
  return isGatewayTransportError(error) && error.kind === "closed";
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
  const added = targets.filter(({ channel }) => previousConfig.channels?.[channel] === undefined);
  const signal = getAsyncWorkSignal();
  if (added.length === 0 || previousConfig.gateway?.reload?.mode === "off") {
    return undefined;
  }
  const connection = {
    config: previousConfig,
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    deviceIdentity: null,
    signal,
  };

  const waitForAppliedConfig = async (channelsPresent: boolean): Promise<boolean> => {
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
        current.configRevisionHash &&
        current.configRevisionHash === current.appliedConfigHash &&
        added.every(
          ({ channel }) => (current.config?.channels?.[channel] !== undefined) === channelsPresent,
        )
      ) {
        return true;
      }
      if (Date.now() + POLL_INTERVAL_MS >= deadline) {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, POLL_INTERVAL_MS);
      });
    }
  };

  const hint = ({ channel, accountId }: AddedAccount) => {
    const status = formatCliCommand(`openclaw channels status --channel ${channel}`);
    runtime.log(`Could not confirm Gateway startup for ${channel}/${accountId}. Check ${status}.`);
  };

  // Finish applying a removal first, so its old settings cannot pass for the new ones.
  let removalApplied = false;
  try {
    if (!(await isImplicitLocalGatewayTarget({ config: previousConfig }))) {
      return undefined;
    }
    removalApplied = await waitForAppliedConfig(false);
  } catch (error) {
    const reachedGateway =
      isGatewayClientRequestError(error) ||
      (isGatewayTransportError(error) && error.kind === "timeout");
    if (signal?.aborted || !reachedGateway) {
      return undefined;
    }
  }

  const startAccount = async (target: AddedAccount) => {
    const { outcome } = await callGateway<{ outcome?: ChannelAccountStartOutcome }>({
      ...connection,
      method: "channels.start",
      params: target,
    });
    if (
      outcome &&
      outcome.status !== "handed-off" &&
      !["task-owned", "unconfigured", "unlinked", "disabled", "unsupported"].includes(
        outcome.reason,
      )
    ) {
      hint(target);
    }
  };

  return async () => {
    if (signal?.aborted) {
      return;
    }
    try {
      if (!removalApplied || !(await waitForAppliedConfig(true))) {
        added.forEach(hint);
        return;
      }
    } catch (error) {
      if (!signal?.aborted && !isGatewayConnectionClosed(error)) {
        added.forEach(hint);
      }
      return;
    }
    await Promise.all(
      added.map(async (target) => {
        try {
          await startAccount(target);
        } catch (error) {
          const unsupported =
            isGatewayClientRequestError(error) && error.message.endsWith("does not support start");
          if (!signal?.aborted && !isGatewayConnectionClosed(error) && !unsupported) {
            hint(target);
          }
        }
      }),
    );
  };
}
