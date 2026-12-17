import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import { readProviderJsonResponse } from "../agents/provider-http-errors.js";
import { cancelUnreadResponseBody } from "./http-body.js";
import type { ProviderUsageSnapshot, UsageProviderId } from "./provider-usage.types.js";

export async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<Response> {
  const safeTimeoutMs = resolveTimerTimeoutMs(timeoutMs, 1);
  const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  return await fetchFn(url, { ...init, signal });
}

export {
  parseFiniteNumber,
  parseDateStringTimestampMs as parseUsageResetAt,
} from "@openclaw/normalization-core/number-coercion";

export function buildUsageErrorSnapshot(
  provider: UsageProviderId,
  error: string,
): ProviderUsageSnapshot {
  return {
    provider,
    displayName: resolveProviderDisplayName(provider),
    windows: [],
    error,
  };
}

export function buildUsageHttpErrorSnapshot(options: {
  provider: UsageProviderId;
  status: number;
  message?: string;
  tokenExpiredStatuses?: readonly number[];
}): ProviderUsageSnapshot {
  const tokenExpiredStatuses = options.tokenExpiredStatuses ?? [];
  if (tokenExpiredStatuses.includes(options.status)) {
    return buildUsageErrorSnapshot(options.provider, "Token expired");
  }
  const suffix = options.message?.trim() ? `: ${options.message.trim()}` : "";
  return buildUsageErrorSnapshot(options.provider, `HTTP ${options.status}${suffix}`);
}

export async function readUsageJson(
  provider: UsageProviderId,
  response: Response,
  malformedResponseError = "Malformed usage response",
): Promise<{ ok: true; data: unknown } | { ok: false; snapshot: ProviderUsageSnapshot }> {
  try {
    const data = await readProviderJsonResponse<unknown>(response, `${provider} usage`);
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      snapshot: buildUsageErrorSnapshot(provider, malformedResponseError),
    };
  }
}

export async function fetchUsageJson(options: {
  provider: UsageProviderId;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  fetchFn: typeof fetch;
  tokenExpiredStatuses?: readonly number[];
  malformedResponseError?: string;
}): ReturnType<typeof readUsageJson> {
  const response = await fetchJson(options.url, options.init, options.timeoutMs, options.fetchFn);
  if (!response.ok) {
    await cancelUnreadResponseBody(response);
    return {
      ok: false,
      snapshot: buildUsageHttpErrorSnapshot({
        provider: options.provider,
        status: response.status,
        tokenExpiredStatuses: options.tokenExpiredStatuses,
      }),
    };
  }
  return await readUsageJson(options.provider, response, options.malformedResponseError);
}
