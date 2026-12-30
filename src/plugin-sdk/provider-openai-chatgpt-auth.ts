import { safeParseJsonRecord } from "../../packages/normalization-core/src/json-coercion.js";
import { resolveExpiresAtMsFromEpochSeconds } from "../../packages/normalization-core/src/number-coercion.js";
import { asNonArrayRecord as readRecord } from "../../packages/normalization-core/src/record-coerce.js";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";

const OPENAI_CODEX_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_CODEX_PROFILE_CLAIM = "https://api.openai.com/profile";

export type OpenAICodexAuthIdentity = {
  accountId?: string;
  chatgptPlanType?: string;
  email?: string;
  profileName?: string;
};

export function decodeOpenAICodexJwtPayload(token: string): Record<string, unknown> | undefined {
  const payload = token.split(".")[1];
  if (!payload) {
    return undefined;
  }
  try {
    return safeParseJsonRecord(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

export function resolveOpenAICodexAuthIdentity(params: {
  access: string;
  accountId?: string;
  email?: string | null;
}): OpenAICodexAuthIdentity {
  const payload = decodeOpenAICodexJwtPayload(params.access);
  const auth = readRecord(payload?.[OPENAI_CODEX_AUTH_CLAIM]);
  const profile = readRecord(payload?.[OPENAI_CODEX_PROFILE_CLAIM]);
  const email = normalizeOptionalString(profile.email) ?? normalizeOptionalString(params.email);
  const accountId = params.accountId ?? normalizeOptionalString(auth.chatgpt_account_id);
  const chatgptPlanType = normalizeOptionalString(auth.chatgpt_plan_type);
  if (email) {
    return {
      ...(accountId ? { accountId } : {}),
      ...(chatgptPlanType ? { chatgptPlanType } : {}),
      email,
      profileName: email,
    };
  }

  const issuer = normalizeOptionalString(payload?.iss);
  const subject = normalizeOptionalString(payload?.sub);
  const stableSubject =
    normalizeOptionalString(auth.chatgpt_account_user_id) ??
    normalizeOptionalString(auth.chatgpt_user_id) ??
    normalizeOptionalString(auth.user_id) ??
    (issuer && subject ? `${issuer}|${subject}` : subject);
  return {
    ...(accountId ? { accountId } : {}),
    ...(chatgptPlanType ? { chatgptPlanType } : {}),
    ...(stableSubject
      ? { profileName: `id-${Buffer.from(stableSubject).toString("base64url")}` }
      : {}),
  };
}

export function resolveCodexChatgptUserId(accessToken: string) {
  const auth = readRecord(decodeOpenAICodexJwtPayload(accessToken)?.[OPENAI_CODEX_AUTH_CLAIM]);
  return normalizeOptionalString(auth.chatgpt_user_id ?? auth.user_id);
}

export function resolveCodexChatgptWorkspace(
  credential: AuthProfileCredential,
  accessToken: string,
) {
  const stored =
    "accountId" in credential ? normalizeOptionalString(credential.accountId) : undefined;
  const token = resolveOpenAICodexAuthIdentity({ access: accessToken }).accountId;
  return stored && token && stored !== token ? null : (stored ?? token);
}

export function resolveOpenAICodexRecordingIdentity(credential: AuthProfileCredential) {
  if (
    credential.type === "api_key" ||
    (credential.type === "oauth" &&
      (credential.authFlow === "chatgpt-token-sharing" ||
        credential.authFlow === "chatgpt-identity"))
  ) {
    return undefined;
  }
  const access = credential.type === "oauth" ? credential.access : credential.token;
  const user = access && resolveCodexChatgptUserId(access);
  const workspace = user && resolveCodexChatgptWorkspace(credential, access);
  return user && workspace ? ([user, workspace] as const) : undefined;
}

export function resolveOpenAICodexAccessTokenExpiry(access: string): number | undefined {
  const payload = decodeOpenAICodexJwtPayload(access);
  const exp = payload?.exp;
  return resolveExpiresAtMsFromEpochSeconds(exp);
}

export function buildOpenAICodexCredentialExtra(
  identity: OpenAICodexAuthIdentity & { idToken?: string },
): Record<string, unknown> | undefined {
  const extra = {
    ...(identity.accountId ? { accountId: identity.accountId } : {}),
    ...(identity.chatgptPlanType ? { chatgptPlanType: identity.chatgptPlanType } : {}),
    ...(identity.idToken ? { idToken: identity.idToken } : {}),
  };
  return Object.keys(extra).length > 0 ? extra : undefined;
}

export function resolveOpenAICodexImportProfileName(
  identity: Pick<OpenAICodexAuthIdentity, "accountId" | "profileName">,
  fallback: string,
): string {
  if (identity.accountId) {
    return `account-${identity.accountId.replaceAll(/[^A-Za-z0-9._-]+/gu, "-")}`;
  }
  if (identity.profileName?.startsWith("id-")) {
    return identity.profileName;
  }
  return fallback;
}
