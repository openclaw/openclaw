import { formatRecoveryCommand } from "../../cli/command-format.js";
import { resolveConfigPath } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  callGateway,
  isGatewayClientRequestError,
  isImplicitLocalGatewayTarget,
} from "../../gateway/call.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import type { RuntimeEnv } from "../../runtime.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";

/** Tells the Gateway that uses the saved config that an account was deleted or added back. */
export async function reportChannelRemoval(
  method: "channels.stop" | "channels.start",
  account: { channel: string; accountId: string },
  config: OpenClawConfig,
  runtime: Pick<RuntimeEnv, "log">,
): Promise<void> {
  try {
    if (!(await isImplicitLocalGatewayTarget({ config }))) {
      return;
    }
    await callGateway({
      config,
      method,
      params: { ...account, removalConfigPath: resolveConfigPath(process.env) },
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      deviceIdentity: null,
    });
  } catch (error) {
    // No Gateway is running, or it does not know the field or the channel.
    if (
      (isGatewayTransportError(error) && error.socketCode === "ECONNREFUSED") ||
      (isGatewayClientRequestError(error) && error.gatewayCode === "INVALID_REQUEST")
    ) {
      return;
    }
    const status = formatRecoveryCommand(`openclaw channels status --channel ${account.channel}`);
    runtime.log(
      `The config is saved, but the Gateway did not confirm it. If ${account.channel} stays stopped after you add it back, restart the Gateway. Check ${status}.`,
    );
  }
}
