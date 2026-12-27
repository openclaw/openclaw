import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { isFutureDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { createProviderOperationDeadline } from "openclaw/plugin-sdk/provider-http";
import {
  normalizeStringEntries,
  type BaseProbeResult,
  type MSTeamsConfig,
} from "../runtime-api.js";
import { resolveMSTeamsSdkCloudOptions } from "./cloud.js";
import { loadMSTeamsDelegatedTokens } from "./delegated-state.js";
import { formatUnknownError } from "./errors.js";
import {
  withMSTeamsRequestDeadline,
  resolveMSTeamsRequestTimeoutMs,
  pickMSTeamsTimeoutSettings,
  type MSTeamsTimeoutSettings,
} from "./request-timeout.js";
import { createMSTeamsTokenProvider, loadMSTeamsSdkWithAuth } from "./sdk.js";
import { resolveMSTeamsCredentials } from "./token-config.js";

export type ProbeMSTeamsResult = BaseProbeResult<string> & {
  appId?: string;
  graph?: {
    ok: boolean;
    error?: string;
    roles?: string[];
    scopes?: string[];
  };
  delegatedAuth?: {
    ok: boolean;
    error?: string;
    scopes?: string[];
    userPrincipalName?: string;
  };
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) {
    return null;
  }
  try {
    const decoded = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out = normalizeStringEntries(value);
  return out.length > 0 ? out : undefined;
}

function readScopes(value: unknown): string[] | undefined {
  return typeof value === "string" ? readStringArray(value.split(/\s+/)) : undefined;
}

export async function probeMSTeams(
  cfg?: MSTeamsConfig,
  params?: MSTeamsTimeoutSettings & { accountId?: string | null; timeoutMs?: number },
): Promise<ProbeMSTeamsResult> {
  const accountId = normalizeAccountId(params?.accountId ?? DEFAULT_ACCOUNT_ID);
  const creds = resolveMSTeamsCredentials(cfg, {
    allowEnvFallback: accountId === DEFAULT_ACCOUNT_ID,
    pathPrefix:
      accountId === DEFAULT_ACCOUNT_ID
        ? "channels.msteams"
        : `channels.msteams.accounts.${accountId}`,
  });
  if (!creds) {
    return {
      ok: false,
      error: "missing credentials (appId, appPassword, tenantId)",
    };
  }

  try {
    const deadline =
      params?.timeoutMs && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? createProviderOperationDeadline({
            label: "MS Teams account probe",
            timeoutMs: params.timeoutMs,
          })
        : undefined;
    const { app } = await loadMSTeamsSdkWithAuth(creds, {
      ...(deadline ? { requestTimeoutMs: resolveMSTeamsRequestTimeoutMs(deadline) } : {}),
      ...resolveMSTeamsSdkCloudOptions(cfg),
      ...pickMSTeamsTimeoutSettings(params),
    });
    const tokenProvider = createMSTeamsTokenProvider(app);
    const botTokenValue = await withMSTeamsRequestDeadline({
      deadline,
      cfg: params?.timeouts ? params : undefined,
      label: "MS Teams Bot Framework token check",
      work: () => tokenProvider.getAccessToken("https://api.botframework.com"),
    });
    if (!botTokenValue) {
      throw new Error("Failed to acquire bot token");
    }

    let graph: ProbeMSTeamsResult["graph"];
    try {
      const accessToken = await withMSTeamsRequestDeadline({
        deadline,
        cfg: params?.timeouts ? params : undefined,
        label: "MS Teams Graph token check",
        work: () => tokenProvider.getAccessToken("https://graph.microsoft.com"),
      });
      const payload = accessToken ? decodeJwtPayload(accessToken) : null;
      graph = {
        ok: true,
        roles: readStringArray(payload?.roles),
        scopes: readScopes(payload?.scp),
      };
    } catch (err) {
      graph = { ok: false, error: formatUnknownError(err) };
    }
    let delegatedAuth: ProbeMSTeamsResult["delegatedAuth"];
    if (cfg?.delegatedAuth?.enabled) {
      try {
        const tokens = await loadMSTeamsDelegatedTokens(accountId);
        if (tokens) {
          const isExpired = !isFutureDateTimestampMs(tokens.expiresAt);
          delegatedAuth = {
            ok: !isExpired,
            scopes: tokens.scopes,
            userPrincipalName: tokens.userPrincipalName,
            ...(isExpired ? { error: "token expired (will auto-refresh on next use)" } : {}),
          };
        } else {
          delegatedAuth = { ok: false, error: "no delegated tokens found (run setup wizard)" };
        }
      } catch {
        delegatedAuth = { ok: false, error: "failed to load delegated tokens" };
      }
    }
    return {
      ok: true,
      appId: creds.appId,
      ...(graph ? { graph } : {}),
      ...(delegatedAuth ? { delegatedAuth } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      appId: creds.appId,
      error: formatUnknownError(err),
    };
  }
}
