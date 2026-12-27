import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderTextResponse } from "openclaw/plugin-sdk/provider-http";
import { ssrfPolicyFromPrivateNetworkOptIn } from "openclaw/plugin-sdk/ssrf-runtime";

export async function releaseNextcloudTalkGuardedResponse(params: {
  response: Response;
  release: () => Promise<void>;
}): Promise<void> {
  if (!params.response.bodyUsed) {
    await params.response.body?.cancel().catch(() => undefined);
  }
  await params.release();
}

export async function readNextcloudTalkErrorBody(
  response: Response,
  cfg: Pick<OpenClawConfig, "timeouts"> | undefined,
  ...credentials: string[]
): Promise<string> {
  try {
    let body = await readProviderTextResponse(response, "Nextcloud Talk error", {
      maxBytes: 8 * 1024,
      chunkTimeoutMs: resolveTimeoutMs("plugin.nextcloud-talk.error-body-idle", 10_000, cfg),
    });
    for (const credential of credentials) {
      body = body.replaceAll(credential, "***");
    }
    return redactToolPayloadText(body);
  } catch {
    return "";
  }
}

export function buildNextcloudTalkOcsOptions(
  auth: string,
  allowPrivateNetwork: boolean | undefined,
) {
  return {
    init: {
      method: "GET",
      headers: {
        Authorization: `Basic ${auth}`,
        "OCS-APIRequest": "true",
        Accept: "application/json",
      },
    },
    policy: ssrfPolicyFromPrivateNetworkOptIn(allowPrivateNetwork),
  };
}
