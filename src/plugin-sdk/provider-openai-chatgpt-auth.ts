import { safeParseJsonRecord } from "../../packages/normalization-core/src/json-coercion.js";
import { resolveExpiresAtMsFromEpochSeconds } from "../../packages/normalization-core/src/number-coercion.js";
import { asNonArrayRecord as readRecord } from "../../packages/normalization-core/src/record-coerce.js";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";

const OPENAI_CODEX_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_CODEX_PROFILE_CLAIM = "https://api.openai.com/profile";

export type OpenAICodexAuthIdentity = {
  accountId?: string;
  userId?: string;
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
  const member = auth.chatgpt_user_id ?? auth.user_id;
  const userId =
    typeof member === "string" &&
    member.trim() === member &&
    (auth.user_id == null || auth.user_id === member)
      ? member
      : undefined;
  const identity = {
    ...(accountId ? { accountId } : {}),
    ...(userId ? { userId } : {}),
    ...(chatgptPlanType ? { chatgptPlanType } : {}),
  };
  if (email) {
    return { ...identity, email, profileName: email };
  }

  const issuer = normalizeOptionalString(payload?.iss);
  const subject = normalizeOptionalString(payload?.sub);
  const stableSubject =
    normalizeOptionalString(auth.chatgpt_account_user_id) ??
    normalizeOptionalString(auth.chatgpt_user_id) ??
    normalizeOptionalString(auth.user_id) ??
    (issuer && subject ? `${issuer}|${subject}` : subject);
  return {
    ...identity,
    ...(stableSubject
      ? { profileName: `id-${Buffer.from(stableSubject).toString("base64url")}` }
      : {}),
  };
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
