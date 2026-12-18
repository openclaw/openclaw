import { randomBytes } from "node:crypto";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  positiveSecondsToSafeMilliseconds,
  resolveExpiresAtMsFromDurationMs,
  resolveTimerTimeoutMs,
} from "../../packages/normalization-core/src/number-coercion.js";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import {
  ProviderAuthFailure,
  providerAuthFailureFromOAuthError,
} from "../plugins/provider-auth-failure.js";
import { generatePkceVerifierChallenge } from "./oauth-utils.js";
export { oauthErrorHtml, oauthSuccessHtml } from "../shared/oauth-page.js";
export {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  isRecoverableOAuthRefreshFailure,
  readOAuthRefreshErrorReason,
  type OAuthRefreshOutcome,
  type OAuthRefreshErrorReason,
} from "../shared/oauth-refresh-outcome.js";

export { CODEX_CLI_PROFILE_ID } from "../agents/auth-profiles/profile-ids.js";
export { isFailedOAuthRefreshFence } from "../agents/auth-profiles/oauth-refresh-marker.js";
export {
  decodeOpenAICodexJwtPayload,
  resolveOpenAICodexAuthIdentity,
} from "./provider-openai-chatgpt-auth.js";
export {
  loginOpencodeConsole,
  refreshOpencodeConsoleCredential,
  signInWithOpencodeConsole,
  type OpencodeConsoleOAuthOptions,
  type OpencodeConsoleSignInOptions,
} from "./opencode-console-oauth.js";

export type {
  OAuthCredentials,
  OAuthProviderId,
  OAuthProvider,
  OAuthPrompt,
  OAuthAuthInfo,
  OAuthSelectOption,
  OAuthSelectPrompt,
  OAuthLoginCallbacks,
  OAuthProviderInterface,
  OAuthProviderInfo,
} from "../llm/utils/oauth/types.js";

export async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  return generatePkceVerifierChallenge();
}

export function generateOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * @deprecated Shipped public type (v2026.11.6); `parseOAuthAuthorizationInput` now always
 * returns a code. Kept for existing plugin imports.
 */
export type OAuthAuthorizationInput = {
  code?: string;
  state?: string;
};

export function parseOAuthAuthorizationInput(
  input: string,
  expected: { state?: string; signInUrl?: string },
): { code: string; state?: string };
/**
 * @deprecated Pass `expected` for validation. The shipped one-argument call (v2026.11.6) never
 * throws: input without a usable code returns `{}` so existing callers keep prompting.
 */
export function parseOAuthAuthorizationInput(input: string): OAuthAuthorizationInput;
export function parseOAuthAuthorizationInput(
  input: string,
  expected?: { state?: string; signInUrl?: string },
): OAuthAuthorizationInput {
  if (!expected) {
    try {
      return parseOAuthAuthorizationInput(input, {});
    } catch (error) {
      if (error instanceof ProviderAuthFailure) {
        return {};
      }
      throw error;
    }
  }
  const value = input
    .trim()
    .replace(/^(["'`“‘])([\s\S]*)["'`”’]$/u, "$2")
    .trim();
  const url = URL.parse(value);
  const signIn = expected.signInUrl ? URL.parse(expected.signInUrl) : null;
  if (url && signIn && url.origin === signIn.origin && url.pathname === signIn.pathname) {
    throw new ProviderAuthFailure("paste_sign_in_page");
  }
  let params = url?.searchParams;
  let code: string | undefined;
  let state: string | undefined;
  if (!url) {
    if (/(?:^|[?&])(?:code|state|error)=/.test(value)) {
      params = new URLSearchParams(value);
    } else {
      [code, state] = value.split("#", 2);
    }
  }
  code = (params ? params.get("code") : code)?.trim() || undefined;
  state = (params ? params.get("state") : state)?.trim() || undefined;
  if (state && expected.state && state !== expected.state) {
    throw new ProviderAuthFailure("paste_wrong_attempt");
  }
  const error = params?.get("error");
  if (error) {
    throw providerAuthFailureFromOAuthError(error);
  }
  if (!code) {
    throw new ProviderAuthFailure("paste_no_code");
  }
  return state ? { code, state } : { code };
}

export function resolveOAuthTokenLifetimeMs(value: unknown): number | undefined {
  return positiveSecondsToSafeMilliseconds(value);
}

export function resolveOAuthTokenExpiresAt(
  value: unknown,
  options: {
    nowMs?: number;
    refreshSkewMs?: number;
  } = {},
): number | undefined {
  const lifetimeMs = resolveOAuthTokenLifetimeMs(value);
  return lifetimeMs === undefined
    ? undefined
    : resolveExpiresAtMsFromDurationMs(lifetimeMs, {
        nowMs: options.nowMs,
        bufferMs: options.refreshSkewMs,
      });
}

export function createOAuthLoginCancelledError(): Error {
  return new Error("Login cancelled");
}

export function throwIfOAuthLoginAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createOAuthLoginCancelledError();
  }
}

export function withOAuthLoginAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) {
    return promise;
  }

  return racePromiseWithAbortSignal(promise, signal, () => {
    onAbort?.();
    return createOAuthLoginCancelledError();
  }).catch((error: unknown) => {
    throw toErrorObject(error, "Non-Error rejection");
  });
}

export function buildOAuthRequestSignal(options: {
  signal?: AbortSignal;
  timeoutMs: number;
}): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(resolveTimerTimeoutMs(options.timeoutMs, 0, 0));
  if (!options.signal) {
    return timeoutSignal;
  }
  return AbortSignal.any([options.signal, timeoutSignal]);
}
