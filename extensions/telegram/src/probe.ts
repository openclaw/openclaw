import type { BaseProbeResult } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig, TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { makeProxyFetch } from "openclaw/plugin-sdk/fetch-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { asBoolean } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchWithTimeout, runChannelProbe } from "openclaw/plugin-sdk/text-utility-runtime";
import { normalizeTelegramBotInfo, type TelegramBotInfo } from "./bot-info.js";
import {
  resolveTelegramApiBase,
  resolveTelegramTransport,
  type TelegramTransport,
} from "./fetch.js";

export type TelegramProbe = BaseProbeResult & {
  status?: number | null;
  elapsedMs: number;
  bot?: {
    id?: number | null;
    isBot?: boolean | null;
    firstName?: string | null;
    username?: string | null;
    canJoinGroups?: boolean | null;
    canReadAllGroupMessages?: boolean | null;
    canManageBots?: boolean | null;
    supportsInlineQueries?: boolean | null;
    canConnectToBusiness?: boolean | null;
    hasMainWebApp?: boolean | null;
    hasTopicsEnabled?: boolean | null;
    allowsUsersToCreateTopics?: boolean | null;
  };
  botInfo?: TelegramBotInfo;
  webhook?: { url?: string | null; hasCustomCert?: boolean | null };
};

export type TelegramProbeOptions = {
  cfg?: OpenClawConfig;
  proxyUrl?: string;
  network?: TelegramNetworkConfig;
  accountId?: string;
  apiRoot?: string;
  includeWebhookInfo?: boolean;
  abortSignal?: AbortSignal;
};

const probeTransportCache = new Map<string, TelegramTransport>();
const MAX_PROBE_TRANSPORT_CACHE_SIZE = 64;
const TELEGRAM_BOT_API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export function resolveProbeTransport(
  token: string,
  options?: TelegramProbeOptions,
): TelegramTransport {
  const cacheIdentity = options?.accountId?.trim() || token;
  const cacheIdentityKind = options?.accountId?.trim() ? "account" : "token";
  const proxyKey = options?.proxyUrl?.trim() ?? "";
  const autoSelectFamily = options?.network?.autoSelectFamily;
  const autoSelectFamilyKey =
    typeof autoSelectFamily === "boolean" ? String(autoSelectFamily) : "default";
  const dnsResultOrderKey = options?.network?.dnsResultOrder ?? "default";
  const apiRootKey = options?.apiRoot?.trim() ?? "";
  const cacheKey = `${cacheIdentityKind}:${cacheIdentity}::${proxyKey}::${autoSelectFamilyKey}::${dnsResultOrderKey}::${apiRootKey}::${JSON.stringify(options?.cfg?.timeouts ?? {})}`;
  const cached = probeTransportCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const proxyUrl = options?.proxyUrl?.trim();
  const proxyFetch = proxyUrl ? makeProxyFetch(proxyUrl) : undefined;
  const transport = resolveTelegramTransport(proxyFetch, {
    network: options?.network,
    cfg: options?.cfg,
  });

  probeTransportCache.set(cacheKey, transport);
  if (probeTransportCache.size > MAX_PROBE_TRANSPORT_CACHE_SIZE) {
    const oldestKey = probeTransportCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestTransport = probeTransportCache.get(oldestKey);
      probeTransportCache.delete(oldestKey);
      void oldestTransport?.close();
    }
  }
  return transport;
}

export function remainingTelegramDiagnosticMs(deadlineMs: number): number {
  const remainingMs = deadlineMs - performance.now();
  if (remainingMs <= 0) {
    throw new Error("Telegram diagnostic request timed out");
  }
  return remainingMs;
}

export async function readTelegramDiagnosticJson(
  response: Response,
  deadlineMs: number,
  options?: { label?: string; request?: { signal: AbortSignal; chunkTimeoutMs: number } },
): Promise<unknown> {
  const { label = "Telegram diagnostic", request } = options ?? {};
  let remainingMs: number;
  try {
    remainingMs = remainingTelegramDiagnosticMs(deadlineMs);
    request?.signal.throwIfAborted();
  } catch (error) {
    void response.body?.cancel(error).catch(() => {});
    throw error;
  }
  const body = await readResponseWithLimit(response, TELEGRAM_BOT_API_MAX_RESPONSE_BYTES, {
    signal: request?.signal,
    timeoutMs: request ? undefined : remainingMs,
    chunkTimeoutMs: request?.chunkTimeoutMs ?? remainingMs / 2,
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`${label} response body stalled for ${chunkTimeoutMs}ms`),
    onTimeout: ({ timeoutMs: resolvedTimeoutMs }) =>
      new Error(`${label} response body timed out after ${resolvedTimeoutMs}ms`),
  });
  const reply: unknown = JSON.parse(body.toString("utf8"));
  remainingTelegramDiagnosticMs(deadlineMs);
  request?.signal.throwIfAborted();
  return reply;
}

export function createTelegramDiagnosticBudget(configuredMs: number, defaultPhaseMs: number) {
  const sharedDeadlineMs = configuredMs ? performance.now() + configuredMs : undefined;
  return {
    timeoutMs: configuredMs || defaultPhaseMs,
    sharedDeadlineMs,
    phaseTimeoutMs: () =>
      sharedDeadlineMs === undefined
        ? defaultPhaseMs
        : remainingTelegramDiagnosticMs(sharedDeadlineMs),
  };
}

export async function fetchTelegramDiagnosticJson(
  url: string,
  init: RequestInit,
  budget: ReturnType<typeof createTelegramDiagnosticBudget>,
  fetcher: typeof fetch,
): Promise<{ response: Response; reply: unknown }> {
  const timeoutMs = budget.phaseTimeoutMs();
  let deadlineMs = budget.sharedDeadlineMs ?? performance.now() + timeoutMs;
  const controller = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  const timeout = setTimeout(
    () => controller.abort(new Error("Telegram diagnostic request timed out")),
    Math.ceil(timeoutMs),
  );
  timeout.unref();
  try {
    signal.throwIfAborted();
    const response = await fetcher(url, { ...init, signal });
    const headersAt = performance.now();
    if (budget.sharedDeadlineMs === undefined && headersAt < deadlineMs) {
      deadlineMs = headersAt + timeoutMs;
      timeout.refresh();
    }
    const reply = await readTelegramDiagnosticJson(response, deadlineMs, {
      request: { signal, chunkTimeoutMs: timeoutMs / 2 },
    });
    return { response, reply };
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function probeTelegram(
  token: string,
  timeoutMs: number,
  proxyOrOptions?: string | TelegramProbeOptions,
): Promise<TelegramProbe> {
  return await runChannelProbe(
    undefined,
    async () => {
      const timeoutBudgetMs = Math.max(1, Math.floor(timeoutMs));
      const deadlineMs = performance.now() + timeoutBudgetMs;
      const options =
        typeof proxyOrOptions === "string"
          ? proxyOrOptions
            ? { proxyUrl: proxyOrOptions }
            : undefined
          : proxyOrOptions;
      const abortSignal = options?.abortSignal;
      const includeWebhookInfo = options?.includeWebhookInfo !== false;
      const apiBase = resolveTelegramApiBase(options?.apiRoot);
      const transport = resolveProbeTransport(token, options);
      const fetcher = transport.fetch;
      const base = `${apiBase}/bot${token}`;
      const fetchMethod = (method: "getMe" | "getWebhookInfo", remainingBudgetMs: number) =>
        fetchWithTimeout(
          `${base}/${method}`,
          { signal: abortSignal },
          Math.max(1, Math.min(timeoutBudgetMs, remainingBudgetMs)),
          fetcher,
        );
      const retryDelayMs = Math.max(50, Math.min(1000, Math.floor(timeoutBudgetMs / 5)));
      const resolveRemainingBudgetMs = () => Math.max(0, deadlineMs - performance.now());
      const result: Omit<TelegramProbe, "elapsedMs"> = {
        ok: false,
        status: null,
        error: null,
      };
      let meRes: Response | null = null;
      let fetchError: unknown = null;

      for (let i = 0; i < 3; i++) {
        const remainingBudgetMs = resolveRemainingBudgetMs();
        if (remainingBudgetMs <= 0 || abortSignal?.aborted) {
          break;
        }
        try {
          meRes = await fetchMethod("getMe", remainingBudgetMs);
          break;
        } catch (err) {
          fetchError = err;
          if (abortSignal?.aborted) {
            throw err;
          }
          transport.forceFallback?.("check timeout/network error", err);
          if (i < 2) {
            const remainingAfterAttemptMs = resolveRemainingBudgetMs();
            if (remainingAfterAttemptMs <= 0) {
              break;
            }
            const delayMs = Math.min(retryDelayMs, remainingAfterAttemptMs);
            if (delayMs > 0) {
              await sleepWithAbort(delayMs, abortSignal);
            }
          }
        }
      }

      if (!meRes) {
        throw toErrorObject(
          fetchError ?? new Error(`check timed out after ${timeoutBudgetMs}ms`),
          "Non-Error thrown",
        );
      }

      const meJson = (await readTelegramDiagnosticJson(meRes, deadlineMs)) as {
        ok?: boolean;
        description?: string;
        result?: unknown;
      };
      if (!meRes.ok || !meJson?.ok) {
        result.status = meRes.status;
        result.error = meJson?.description ?? `getMe failed (${meRes.status})`;
        return result;
      }

      const botInfo = normalizeTelegramBotInfo(meJson.result);
      const rawBot = meJson.result && typeof meJson.result === "object" ? meJson.result : {};
      const bot = rawBot as Record<string, unknown>;
      if (botInfo) {
        result.botInfo = botInfo;
      }
      result.bot = {
        id: typeof bot.id === "number" ? bot.id : null,
        isBot: asBoolean(bot.is_bot) ?? null,
        firstName: typeof bot.first_name === "string" ? bot.first_name : null,
        username: typeof bot.username === "string" ? bot.username : null,
        canJoinGroups: asBoolean(bot.can_join_groups) ?? null,
        canReadAllGroupMessages: asBoolean(bot.can_read_all_group_messages) ?? null,
        canManageBots: asBoolean(bot.can_manage_bots) ?? null,
        supportsInlineQueries: asBoolean(bot.supports_inline_queries) ?? null,
        canConnectToBusiness: asBoolean(bot.can_connect_to_business) ?? null,
        hasMainWebApp: asBoolean(bot.has_main_web_app) ?? null,
        hasTopicsEnabled: asBoolean(bot.has_topics_enabled) ?? null,
        allowsUsersToCreateTopics: asBoolean(bot.allows_users_to_create_topics) ?? null,
      };

      if (includeWebhookInfo) {
        try {
          const webhookRemainingBudgetMs = resolveRemainingBudgetMs();
          if (webhookRemainingBudgetMs > 0) {
            const webhookRes = await fetchMethod("getWebhookInfo", webhookRemainingBudgetMs);
            const webhookJson = (await readTelegramDiagnosticJson(webhookRes, deadlineMs)) as {
              ok?: boolean;
              result?: { url?: string; has_custom_certificate?: boolean };
            };
            if (webhookRes.ok && webhookJson?.ok) {
              result.webhook = {
                url: webhookJson.result?.url ?? null,
                hasCustomCert: webhookJson.result?.has_custom_certificate ?? null,
              };
            }
          }
        } catch (err) {
          if (abortSignal?.aborted) {
            throw err;
          }
        }
      }

      result.ok = true;
      result.status = null;
      result.error = null;
      return result;
    },
    (error) => ({
      ok: false,
      status: error instanceof Response ? error.status : null,
      error: formatErrorMessage(error),
    }),
  );
}
