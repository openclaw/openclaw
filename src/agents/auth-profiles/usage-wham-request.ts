import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { omitNullRequestHeaders } from "../../../packages/llm-core/src/utils/request-headers.js";
import { cancelUnreadResponseBody } from "../../infra/http-body.js";
import {
  decodeOpenAICodexJwtPayload,
  resolveOpenAICodexAuthIdentity,
} from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import { readProviderJsonResponse } from "../provider-http-errors.js";
import { resolveProviderRequestHeaders } from "../provider-request-config.js";
import type { AuthProfileCredential, OAuthCredential } from "./types.js";
import { type WhamUsage, whamUsageSchema } from "./usage-wham.js";

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WHAM_TIMEOUT_MS = 3_000;

export function isWhamOAuthProfile(
  profile: AuthProfileCredential | undefined,
): profile is OAuthCredential {
  return (
    profile?.type === "oauth" &&
    Boolean(profile.access) &&
    normalizeProviderId(profile.provider) === "openai" &&
    resolveProviderModelAuthPolicy({
      provider: profile.provider,
      mode: profile.type,
      authFlow: profile.authFlow,
    }).authRequirement === "subscription"
  );
}

type WhamUsageResponse =
  | { kind: "usage"; usage: WhamUsage; identityConfirmed: boolean }
  | { kind: "http-error"; status: number }
  | { kind: "failed" };

export async function requestWhamUsage(
  profile: OAuthCredential,
  { timeoutMs = WHAM_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WhamUsageResponse> {
  try {
    const version = process.env.OPENCLAW_VERSION?.trim();
    const defaultHeaders: Record<string, string> = {
      Authorization: `Bearer ${profile.access}`,
      Accept: "application/json",
      originator: "openclaw",
      ...(version ? { version } : {}),
      "User-Agent": `openclaw/${version || "dev"}`,
    };
    if (profile.accountId) {
      defaultHeaders["ChatGPT-Account-Id"] = profile.accountId;
    }
    const headers =
      resolveProviderRequestHeaders({
        provider: "openai",
        baseUrl: WHAM_USAGE_URL,
        capability: "other",
        transport: "http",
        defaultHeaders,
      }) ?? defaultHeaders;

    const res = await fetch(WHAM_USAGE_URL, {
      method: "GET",
      headers: omitNullRequestHeaders(headers),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await cancelUnreadResponseBody(res);
      return { kind: "http-error", status: res.status };
    }

    const parsed = whamUsageSchema.safeParse(
      await readProviderJsonResponse<unknown>(res, "WHAM usage check"),
    );
    if (!parsed.success) {
      return { kind: "failed" };
    }
    const usage = parsed.data;
    if (usage.account_id != null || usage.user_id != null) {
      const identity = asNonArrayRecord(
        decodeOpenAICodexJwtPayload(profile.idToken ?? profile.access)?.[
          "https://api.openai.com/auth"
        ],
      );
      const accountId = profile.accountId ?? resolveOpenAICodexAuthIdentity(profile).accountId;
      if (
        (usage.account_id != null && usage.account_id !== accountId) ||
        (usage.user_id != null && usage.user_id !== (identity.chatgpt_user_id ?? identity.user_id))
      ) {
        return { kind: "failed" };
      }
    }
    return { kind: "usage", usage, identityConfirmed: Boolean(usage.account_id && usage.user_id) };
  } catch {
    return { kind: "failed" };
  }
}
