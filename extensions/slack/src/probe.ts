import type { BaseProbeResult } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runChannelProbe } from "openclaw/plugin-sdk/text-utility-runtime";
import { createSlackProbeDispatcher } from "./client-options.js";
import { createSlackReadClient } from "./client.js";
import { formatSlackError } from "./errors.js";
import { formatSlackBotTokenIdentityWarning } from "./token.js";

export type SlackProbe = BaseProbeResult & {
  status?: number | null;
  elapsedMs?: number | null;
  bot?: { id?: string; name?: string };
  user?: { id?: string; name?: string };
  team?: { id?: string; name?: string };
  warning?: string;
};

export async function probeSlack(
  token: string,
  requestedTimeoutMs?: number,
  opts?: { cfg?: OpenClawConfig; accountId?: string | null; identity?: "bot" | "user" },
): Promise<SlackProbe> {
  const timeoutMs = requestedTimeoutMs ?? resolveTimeoutMs("plugin.slack.probe", 2500, opts?.cfg);
  const dispatcher = createSlackProbeDispatcher(timeoutMs);
  const client = createSlackReadClient(
    token,
    {
      rejectRateLimitedCalls: true,
      retryConfig: { retries: 0 },
      timeout: timeoutMs,
    },
    dispatcher,
  );
  const probeResult = runChannelProbe(
    timeoutMs,
    async () => {
      const result = await client.auth.test();
      if (!result.ok) {
        return {
          ok: false,
          status: 200,
          error: result.error ?? "unknown",
        };
      }
      const userIdentity = opts?.identity === "user";
      let userId = result.user_id;
      if (userIdentity) {
        if (result.bot_id?.trim()) {
          return {
            ok: false,
            status: 200,
            error:
              "Slack auth.test identified a bot token; user identity requires a user OAuth token",
          };
        }
        userId = result.user_id?.trim();
        if (!userId) {
          return {
            ok: false,
            status: 200,
            error: "Slack auth.test returned no human user_id for user identity",
          };
        }
      }
      const warning = userIdentity
        ? undefined
        : formatSlackBotTokenIdentityWarning({ auth: result, accountId: opts?.accountId });
      const authIdentity = { id: userId, name: result.user };
      return {
        ok: true,
        status: 200,
        ...(userIdentity ? { user: authIdentity } : { bot: authIdentity }),
        team: { id: result.team_id, name: result.team },
        ...(warning ? { warning } : {}),
      };
    },
    (error) => ({
      ok: false,
      status:
        typeof (error as { statusCode?: number }).statusCode === "number"
          ? (error as { statusCode?: number }).statusCode
          : null,
      error: formatSlackError(error),
    }),
  );
  try {
    return await probeResult;
  } finally {
    await dispatcher.destroy().catch(() => undefined);
  }
}
