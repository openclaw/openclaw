import type { UsageSummary } from "../../../src/infra/provider-usage.types.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";

type ProviderUsageRequestResult = { ok: true; value: UsageSummary } | { ok: false };

export async function requestProviderUsage(
  client: GatewayBrowserClient,
  opts?: { agentId?: string; signal?: AbortSignal },
): Promise<ProviderUsageRequestResult> {
  try {
    const summary = await client.request<UsageSummary>(
      "usage.status",
      opts?.agentId ? { agentId: opts.agentId } : undefined,
      opts && { signal: opts.signal },
    );
    return { ok: true, value: summary };
  } catch (error) {
    if (opts?.signal?.aborted) {
      throw error;
    }
    return { ok: false };
  }
}
