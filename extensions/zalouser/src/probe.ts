import type { BaseProbeResult } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runChannelProbe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { ZcaUserInfo } from "./types.js";
import { getZaloUserInfo } from "./zalo-js.js";

export type ZalouserProbeResult = BaseProbeResult<string> & {
  user?: ZcaUserInfo;
  elapsedMs?: number;
};

export async function probeZalouser(
  profile: string,
  timeoutMs?: number,
  cfg?: OpenClawConfig,
): Promise<ZalouserProbeResult> {
  const probeMs = timeoutMs ? resolveTimerTimeoutMs(timeoutMs, 1000, 1000) : undefined;
  return await runChannelProbe(
    probeMs,
    async () => {
      const user = await getZaloUserInfo(profile, { cfg, timeoutMs: probeMs });
      return user ? { ok: true, user } : { ok: false, error: "Not authenticated" };
    },
    (error) => ({ ok: false, error: formatErrorMessage(error) }),
  );
}
