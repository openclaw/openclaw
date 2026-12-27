import { Routes } from "discord-api-types/v10";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { RequestClient } from "../internal/discord.js";

const DISCORD_TYPING_START_TIMEOUT_MS = 5_000;

export async function sendTyping(params: {
  rest: RequestClient;
  channelId: string;
  cfg?: OpenClawConfig;
}) {
  const timeoutMs = resolveTimeoutMs(
    "plugin.discord.typing-start",
    DISCORD_TYPING_START_TIMEOUT_MS,
    params.cfg,
  );
  const result = await raceWithTimeout(
    params.rest.post(Routes.channelTyping(params.channelId)).then(() => ({
      kind: "sent" as const,
    })),
    timeoutMs,
    () => ({ kind: "timeout" as const }),
    { ref: false },
  );
  if (result.kind === "timeout") {
    throw new Error(`discord typing start timed out after ${timeoutMs}ms`);
  }
}
