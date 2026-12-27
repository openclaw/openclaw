import { hostname } from "node:os";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { ProviderAuthContext, ProviderAuthMethod } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildApiKeyCredential,
  generatePkceVerifierChallenge,
  ProviderAuthFailure,
  providerAuthFailureFromOAuthError,
  type ProviderAuthResult,
} from "openclaw/plugin-sdk/provider-auth";
import {
  startProviderOAuthLoopbackCallbackServer,
  waitForOAuthRedirect,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  assertOkOrThrowProviderError,
  ProviderHttpError,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import {
  buildOAuthRequestSignal,
  generateOAuthState,
  parseOAuthAuthorizationInput,
} from "openclaw/plugin-sdk/provider-oauth-runtime";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { applyRequestyConfig, REQUESTY_DEFAULT_MODEL_REF } from "./onboard.js";
import { REQUESTY_PROVIDER_ID } from "./provider-models.js";

const REQUESTY_OAUTH_METHOD_ID = "oauth";
const REQUESTY_OAUTH_CHOICE_ID = "requesty-oauth";
const REQUESTY_OAUTH_CLIENT_ID = "requesty-openclaw";
const REQUESTY_OAUTH_SCOPE = "manage:group:r manage:apikey:w";
const REQUESTY_API_BASE_URL = "https://api-v2.requesty.ai";
const REQUESTY_OAUTH_AUTHORIZE_URL = `${REQUESTY_API_BASE_URL}/v1/oauth/authorize`;
const REQUESTY_OAUTH_RESOURCE = `${REQUESTY_API_BASE_URL}/v1/manage`;
const REQUESTY_OAUTH_LOOPBACK_REDIRECT = "http://127.0.0.1:0/callback";
const REQUESTY_OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
const REQUESTY_OAUTH_FETCH_TIMEOUT_MS = 30 * 1000;
const REQUESTY_OAUTH_PROFILE_ID = "requesty:default";
const REQUESTY_API_KEYS_URL = "https://app.requesty.ai/api-keys";
const REQUESTY_KEY_NAME_HOST_MAX = 40;

type RequestyGroup = { id: string; name: string };

function requestyKeyName(): string {
  const host = (hostname().split(".")[0] ?? "")
    .replace(/[^0-9A-Za-z_-]/g, "")
    .slice(0, REQUESTY_KEY_NAME_HOST_MAX);
  return host ? `OpenClaw (${host})` : "OpenClaw";
}

async function requestRequestyJson(
  ctx: ProviderAuthContext,
  params: { path: string; label: string; init: RequestInit },
): Promise<unknown> {
  ctx.signal?.throwIfAborted();
  ctx.assertCurrent?.();
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url: `${REQUESTY_API_BASE_URL}${params.path}`,
      init: {
        ...params.init,
        signal: buildOAuthRequestSignal({
          timeoutMs: resolveTimeoutMs(
            "plugin.requesty.oauth-request",
            REQUESTY_OAUTH_FETCH_TIMEOUT_MS,
            ctx.config,
          ),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
      },
      beforeRequest: () => ctx.assertCurrent?.(),
      mode: "trusted_env_proxy",
      auditContext: "requesty.oauth",
    });
    try {
      await assertOkOrThrowProviderError(response, `${params.label} failed`);
      return await readProviderJsonResponse(response, params.label);
    } finally {
      await release();
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    ctx.assertCurrent?.();
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new ProviderAuthFailure("timed_out");
    }
    if (isTransientNetworkError(error)) {
      throw new ProviderAuthFailure("network");
    }
    if (error instanceof Error && error.cause instanceof SyntaxError) {
      throw new ProviderAuthFailure("provider_unavailable", {
        providerDetail: `${params.label} returned malformed JSON.`,
      });
    }
    if (!(error instanceof ProviderHttpError)) {
      throw error;
    }
    const reason =
      error.status === 429
        ? "rate_limited"
        : error.status === 403
          ? "scope_missing"
          : error.status === 401 || (error.status === 400 && params.path === "/v1/oauth/token")
            ? "grant_rejected"
            : "provider_unavailable";
    throw new ProviderAuthFailure(reason, {
      providerDetail: `${params.label} failed (${error.status})`,
      retryAfterMs: error.retryAfterMs,
    });
  }
}

async function exchangeRequestyCode(
  ctx: ProviderAuthContext,
  params: { code: string; redirectUri: string; verifier: string },
): Promise<string> {
  const body = await requestRequestyJson(ctx, {
    path: "/v1/oauth/token",
    label: "Requesty OAuth token exchange",
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: params.redirectUri,
        client_id: REQUESTY_OAUTH_CLIENT_ID,
        code_verifier: params.verifier,
      }).toString(),
    },
  });
  const accessToken = isRecord(body) ? normalizeOptionalString(body.access_token) : undefined;
  if (
    !isRecord(body) ||
    !accessToken ||
    normalizeOptionalString(body.token_type)?.toLowerCase() !== "bearer"
  ) {
    throw new ProviderAuthFailure("provider_unavailable", {
      providerDetail: "Requesty OAuth token exchange returned no usable access token.",
    });
  }
  return accessToken;
}

async function listRequestyGroups(
  ctx: ProviderAuthContext,
  accessToken: string,
): Promise<RequestyGroup[]> {
  const body = await requestRequestyJson(ctx, {
    path: "/v1/manage/group",
    label: "Requesty group lookup",
    init: {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    },
  });
  if (!isRecord(body) || !Array.isArray(body.groups)) {
    throw new ProviderAuthFailure("provider_unavailable", {
      providerDetail: "Requesty group lookup returned an unexpected response.",
    });
  }
  return body.groups.flatMap((group: unknown) => {
    const id = isRecord(group) ? normalizeOptionalString(group.id) : undefined;
    if (!isRecord(group) || !id) {
      return [];
    }
    return [{ id, name: normalizeOptionalString(group.name) ?? id }];
  });
}

async function chooseRequestyGroup(
  ctx: ProviderAuthContext,
  groups: RequestyGroup[],
): Promise<RequestyGroup> {
  const [only] = groups;
  if (!only) {
    throw new ProviderAuthFailure("provider_unavailable", {
      providerDetail: `Requesty signed you in, but your account is not in a group that can own an API key yet. Sign in again in a moment, or create a key at ${REQUESTY_API_KEYS_URL} and choose Requesty API key.`,
    });
  }
  if (groups.length === 1) {
    return only;
  }
  const groupId = await ctx.prompter.select({
    message: "Choose the Requesty group for this API key",
    options: groups.map((group) => ({ value: group.id, label: group.name })),
  });
  const chosen = groups.find((group) => group.id === groupId);
  if (!chosen) {
    throw new ProviderAuthFailure("grant_rejected", {
      providerDetail:
        "Requesty sign-in stopped because the chosen group is not one of your Requesty groups. No API key was created. Sign in again and choose a listed group.",
    });
  }
  return chosen;
}

async function createRequestyApiKey(
  ctx: ProviderAuthContext,
  params: { accessToken: string; groupId: string },
): Promise<string> {
  const body = await requestRequestyJson(ctx, {
    path: "/v1/manage/apikey",
    label: "Requesty API key creation",
    init: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ name: requestyKeyName(), group_id: params.groupId }),
    },
  });
  const key = isRecord(body) ? normalizeOptionalString(body.api_key) : undefined;
  if (!key) {
    throw new ProviderAuthFailure("provider_unavailable", {
      providerDetail: "Requesty API key creation returned no API key.",
    });
  }
  return key;
}

async function authorizeRequesty(
  ctx: ProviderAuthContext,
  params: { state: string; challenge: string; onLinkReady: () => void },
  progress: ReturnType<ProviderAuthContext["prompter"]["progress"]>,
): Promise<{ code: string; redirectUri: string }> {
  const server = await startProviderOAuthLoopbackCallbackServer({
    redirectUrl: REQUESTY_OAUTH_LOOPBACK_REDIRECT,
    expectedState: params.state,
    timeoutMs: resolveTimeoutMs(
      "plugin.requesty.oauth-callback",
      REQUESTY_OAUTH_TIMEOUT_MS,
      ctx.config,
    ),
    onRefusal: (error) => {
      const failure = providerAuthFailureFromOAuthError(error);
      progress.update(failure.message, failure.reason);
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  try {
    const redirectUri = server.redirectUrl;
    const authorizeUrl = new URL(REQUESTY_OAUTH_AUTHORIZE_URL);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: REQUESTY_OAUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: REQUESTY_OAUTH_SCOPE,
      resource: REQUESTY_OAUTH_RESOURCE,
      state: params.state,
      code_challenge: params.challenge,
      code_challenge_method: "S256",
    }).toString();
    const signInUrl = authorizeUrl.toString();
    ctx.runtime.log(`\nOpen this URL in your LOCAL browser:\n\n${signInUrl}\n`);
    const linkShown = createDeferred();
    const redirect = waitForOAuthRedirect({
      server,
      expectedState: params.state,
      signInUrl,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      paste: async (signal) => {
        await linkShown.promise;
        params.onLinkReady();
        return await ctx.prompter.text({
          message: "Paste the Requesty redirect URL",
          placeholder: `${redirectUri}?code=...&state=...`,
          signal,
          validate: (value) => {
            try {
              parseOAuthAuthorizationInput(value, { state: params.state, signInUrl });
              return undefined;
            } catch (error) {
              return formatErrorMessage(error);
            }
          },
        });
      },
    });
    void redirect.catch(() => undefined);
    await ctx.openUrl(signInUrl).catch(() => undefined);
    linkShown.resolve();
    const result = await redirect;
    if (result.type === "oauth_error") {
      throw providerAuthFailureFromOAuthError(result.error);
    }
    return { code: result.code, redirectUri };
  } finally {
    await server.close();
  }
}

async function loginRequestyOAuth(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  let progress = ctx.prompter.progress("Starting Requesty sign-in...");
  try {
    const pkce = generatePkceVerifierChallenge();
    const { code, redirectUri } = await authorizeRequesty(
      ctx,
      {
        state: generateOAuthState(),
        challenge: pkce.challenge,
        onLinkReady: () => progress.stop("Sign-in link ready"),
      },
      progress,
    );
    progress.stop();
    progress = ctx.prompter.progress("Creating your Requesty API key...");
    const accessToken = await exchangeRequestyCode(ctx, {
      code,
      redirectUri,
      verifier: pkce.verifier,
    });
    const groups = await listRequestyGroups(ctx, accessToken);
    if (groups.length > 1) {
      progress.stop();
    }
    const group = await chooseRequestyGroup(ctx, groups);
    const key = await createRequestyApiKey(ctx, { accessToken, groupId: group.id });
    progress.stop("Requesty API key created");

    return {
      profiles: [
        {
          profileId: REQUESTY_OAUTH_PROFILE_ID,
          credential: {
            ...buildApiKeyCredential(REQUESTY_PROVIDER_ID, key, { authFlow: "oauth-pkce" }),
            displayName: "Requesty OAuth",
          },
        },
      ],
      ...(ctx.credentialOnly ? {} : { configPatch: applyRequestyConfig(ctx.config) }),
      defaultModel: REQUESTY_DEFAULT_MODEL_REF,
      notes: [
        "Requesty sign-in created a new API key.",
        `Sign in again to create a new key. Earlier keys stay active until you delete them at ${REQUESTY_API_KEYS_URL}.`,
      ],
    };
  } catch (err) {
    progress.stop();
    throw err;
  }
}

export function createRequestyOAuthAuthMethod(): ProviderAuthMethod {
  return {
    id: REQUESTY_OAUTH_METHOD_ID,
    label: "Requesty OAuth",
    hint: "Browser sign-in",
    kind: "oauth",
    wizard: {
      choiceId: REQUESTY_OAUTH_CHOICE_ID,
      choiceLabel: "Requesty OAuth",
      choiceHint: "Browser sign-in",
      groupId: REQUESTY_PROVIDER_ID,
      groupLabel: "Requesty",
      groupHint: "Unified LLM Gateway (30+ providers)",
      methodId: REQUESTY_OAUTH_METHOD_ID,
    },
    run: loginRequestyOAuth,
  };
}
