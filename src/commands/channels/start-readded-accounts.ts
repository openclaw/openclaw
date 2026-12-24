import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.js";
import { callGateway, isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import type { RuntimeEnv } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";

/** Asks the local Gateway to start saved accounts that `channels remove --delete` had stopped. */
export async function startReaddedAccounts(
  config: OpenClawConfig,
  accounts: readonly { channel: string; accountId: string }[],
  runtime: Pick<RuntimeEnv, "log">,
): Promise<void> {
  const signal = getAsyncWorkSignal();
  if (!(await isImplicitLocalGatewayTarget({ config }))) {
    return;
  }
  for (const { channel, accountId } of accounts) {
    try {
      await callGateway({
        config,
        method: "channels.start",
        params: { channel, accountId, afterRemoval: true },
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
        deviceIdentity: null,
        signal,
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (isGatewayTransportError(error) && error.socketCode !== "ECONNREFUSED") {
        const status = formatRecoveryCommand(`openclaw channels status --channel ${channel}`);
        runtime.log(`Saved ${channel}, but could not confirm that it started. Check ${status}.`);
        return;
      }
    }
  }
}
