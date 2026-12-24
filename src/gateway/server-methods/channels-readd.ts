import { isDeepStrictEqual } from "node:util";
import { readConfigFileSnapshot } from "../../config/config.js";
import { getRuntimeConfigSourceSnapshot } from "../../config/runtime-snapshot.js";
import { isChannelStartupSuppressedByEnvironment } from "../server-sidecar-startup-mode.js";
import type { GatewayRequestContext } from "./types.js";

/** Lifts the stop left by `channels remove --delete` after setup saved the account again. */
export async function startReaddedChannelAccount(
  context: Pick<GatewayRequestContext, "releaseRemovalStop" | "startChannel">,
  channelId: string,
  accountId: string,
): Promise<void> {
  const { sourceConfig } = await readConfigFileSnapshot({ observe: false });
  const saved = sourceConfig.channels?.[channelId];
  // If the saved channel settings are not live yet, their reload starts the account.
  if (
    context.releaseRemovalStop(channelId, accountId) &&
    isDeepStrictEqual(saved, getRuntimeConfigSourceSnapshot()?.channels?.[channelId]) &&
    !isChannelStartupSuppressedByEnvironment()
  ) {
    await context.startChannel(channelId, accountId, { preserveManualStop: true });
  }
}
