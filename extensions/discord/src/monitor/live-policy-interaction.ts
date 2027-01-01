import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

const INTERACTION_POLICY_WAIT_MS = 1_000;

export async function readWithinInteractionWait<T>(
  read: () => Promise<T>,
  cfg?: OpenClawConfig,
): Promise<T | null> {
  const timeout = new Error("Discord interaction access policy resolution timed out");
  try {
    return await withTimeout(
      read(),
      resolveTimeoutMs("plugin.discord.interaction-policy", INTERACTION_POLICY_WAIT_MS, cfg),
      {
        createError: () => timeout,
      },
    );
  } catch (error) {
    if (error !== timeout) {
      throw error;
    }
    return null;
  }
}
