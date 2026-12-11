import { createHash } from "node:crypto";
import { createLocalJWKSet, decodeJwt, jwtVerify } from "jose";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { ProviderAuthContext, ProviderAuthResult } from "openclaw/plugin-sdk/plugin-entry";
import type { OAuthCredential } from "openclaw/plugin-sdk/provider-auth";
import { buildOauthProviderAuthResult } from "openclaw/plugin-sdk/provider-auth-result";
import {
  startProviderOAuthLoopbackCallbackServer,
  waitForOAuthRedirect,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  generateOAuthState,
  generatePKCE,
  oauthErrorHtml,
  oauthSuccessHtml,
  parseOAuthAuthorizationInput,
  resolveOAuthTokenExpiresAt,
  withOAuthLoginAbort,
} from "openclaw/plugin-sdk/provider-oauth-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import {
  asOptionalRecord,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENAI_DEFAULT_MODEL } from "./default-models.js";
import {
  createOpenAIAuthorizationCodeForm,
  withOpenAIOAuthResponse,
} from "./openai-oauth-http.runtime.js";
import {
  IDENTITY_AUTH_FLOW,
  isSIWCAuthFlow,
  TOKEN_SHARING_AUTH_FLOW,
  TOKEN_SHARING_CLIENT_ID,
  TOKEN_SHARING_ISSUER,
  TOKEN_SHARING_LEGACY_SCOPE,
  TOKEN_SHARING_REDIRECT_URI,
  TOKEN_SHARING_RESOURCE,
  TOKEN_SHARING_SCOPE,
} from "./token-sharing.js";

const TOKEN_ENDPOINT = `${TOKEN_SHARING_ISSUER}/api/accounts/oauth/token`;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
type LoginOwner = Pick<ProviderAuthContext, "signal" | "assertCurrent">;
type OAuthRequestStage = "token exchange" | "token refresh" | "signing key fetch";
const SAFE_DIAGNOSTIC_TOKEN_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const REQUEST_ID_HEADERS = ["x-request-id", "openai-request-id", "cf-ray"] as const;

function readBoundedRequestId(headers: Headers): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name)?.trim();
    if (value && SAFE_DIAGNOSTIC_TOKEN_RE.test(value)) {
      return `${name}=${value}`;
    }
  }
  return undefined;
}

function readBoundedOAuthErrorCode(json: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof json?.error === "string" ? json.error.trim() : "";
  return raw && SAFE_DIAGNOSTIC_TOKEN_RE.test(raw) ? raw : undefined;
}

async function requestJson(
  url: string,
  owner: LoginOwner,
  body?: URLSearchParams,
  stage?: OAuthRequestStage,
) {
  owner.signal?.throwIfAborted();
  owner.assertCurrent?.();
  return await withOpenAIOAuthResponse(
    {
      url,
      policy: { hostnameAllowlist: ["auth.openai.com"] },
      mode: "trusted_env_proxy",
      requireHttps: true,
      maxRedirects: 0,
      capture: false,
      timeoutMs: 30_000,
      signal: owner.signal,
      beforeRequest: owner.assertCurrent,
      auditContext: "openai-token-sharing-oauth",
      ...(body
        ? {
            init: {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body,
            },
          }
        : {}),
    },
    async (response) => {
      const bytes = await readResponseWithLimit(response, MAX_RESPONSE_BYTES);
      owner.signal?.throwIfAborted();
      owner.assertCurrent?.();
      let json: Record<string, unknown> | undefined;
      try {
        json = asOptionalRecord(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
      } catch {
        // Provider bodies can contain credentials: report bounded status, never the body.
      }
      if (
        body?.get("grant_type") === "refresh_token" &&
        (!response.ok || json?.error !== undefined)
      ) {
        const failure = createOAuthRefreshResponseError(
          "ChatGPT token-sharing refresh",
          response.status,
          json,
        );
        const requestId = readBoundedRequestId(response.headers);
        if (json?.error === "invalid_grant") {
          failure.message =
            "ChatGPT connection expired or was revoked. Sign in again to reconnect.";
        } else if (requestId) {
          failure.message = `${failure.message} (${requestId})`;
        }
        if (requestId) {
          const outcome = failure.oauthRefreshOutcome;
          Object.assign(failure, {
            oauthRefreshFailure: {
              status: outcome.status ?? response.status,
              ...(outcome.reason ? { reason: outcome.reason } : {}),
              ...(outcome.reason === "invalid_grant" ? { errorType: "invalid_grant" } : {}),
              ...(stage ? { stage } : {}),
              requestId,
            },
          });
        }
        throw failure;
      }
      if (!response.ok) {
        const invalidGrant = json?.error === "invalid_grant";
        const errorCode = readBoundedOAuthErrorCode(json);
        const requestId = readBoundedRequestId(response.headers);
        const stageSuffix = stage ? ` during ${stage}` : "";
        const details = [
          `HTTP ${response.status}`,
          ...(errorCode ? [errorCode] : []),
          ...(requestId ? [requestId] : []),
        ].join(", ");
        throw Object.assign(
          new Error(
            invalidGrant
              ? "ChatGPT connection expired or was revoked. Sign in again to reconnect."
              : `ChatGPT authentication request failed${stageSuffix} (${details}). Retry sign-in later.`,
          ),
          {
            oauthRefreshFailure: {
              status: response.status,
              ...(stage ? { stage } : {}),
              ...(requestId ? { requestId } : {}),
              ...(invalidGrant ? { reason: "invalid_grant", errorType: "invalid_grant" } : {}),
            },
          },
        );
      }
      if (!json) {
        throw new Error("ChatGPT authentication returned an invalid response.");
      }
      return json;
    },
  );
}

async function verifyIdentity(
  idToken: string,
  clientId: string,
  owner: LoginOwner,
  nonce?: string,
) {
  const keys = await requestJson(
    `${TOKEN_SHARING_ISSUER}/.well-known/jwks.json`,
    owner,
    undefined,
    "signing key fetch",
  );
  if (!Array.isArray(keys.keys) || !keys.keys.every(isRecord)) {
    throw new Error("ChatGPT returned an invalid signing key set. Start sign-in again.");
  }
  const { payload } = await jwtVerify(idToken, createLocalJWKSet({ keys: keys.keys }), {
    issuer: TOKEN_SHARING_ISSUER,
    audience: clientId,
    algorithms: ["RS256"],
    requiredClaims: ["iss", "aud", "sub", "iat", "exp"],
  });
  if (
    !payload.sub ||
    (nonce !== undefined && payload.nonce !== nonce) ||
    (payload.azp !== undefined && payload.azp !== clientId) ||
    (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)
  ) {
    throw new Error("ChatGPT sign-in identity could not be verified. Start sign-in again.");
  }
  owner.assertCurrent?.();
  owner.signal?.throwIfAborted();
  return payload;
}

async function readCredential(params: {
  json: Record<string, unknown>;
  clientId: string;
  owner: LoginOwner;
  nonce?: string;
  previous?: OAuthCredential;
}): Promise<{ credential: OAuthCredential & { accountId: string }; subject: string }> {
  const { json, previous, clientId, owner } = params;
  const access = normalizeOptionalString(json.access_token);
  const refresh =
    json.refresh_token === undefined
      ? previous?.refresh
      : normalizeOptionalString(json.refresh_token);
  let expires = resolveOAuthTokenExpiresAt(json.expires_in);
  const idToken =
    json.id_token === undefined ? previous?.idToken : normalizeOptionalString(json.id_token);
  if (
    !access ||
    !refresh ||
    expires === undefined ||
    !idToken ||
    typeof json.token_type !== "string" ||
    json.token_type.toLowerCase() !== "bearer"
  ) {
    throw new Error("ChatGPT did not return a complete renewable credential. Start sign-in again.");
  }
  try {
    const exp = decodeJwt(access).exp;
    if (
      typeof exp === "number" &&
      Number.isSafeInteger(exp) &&
      exp > 0 &&
      Number.isSafeInteger(exp * 1000)
    ) {
      expires = Math.min(expires, exp * 1000);
    }
  } catch {
    // Opaque access tokens retain expires_in; JWT claims can only shorten their lifetime.
  }
  // Initial identity is signature-verified; refresh may omit its unchanged ID token.
  const identity =
    json.id_token !== undefined || !previous
      ? await verifyIdentity(idToken, clientId, owner, params.nonce)
      : decodeJwt(idToken);
  const subject = identity.sub;
  if (!subject || (previous?.idToken && decodeJwt(previous.idToken).sub !== subject)) {
    throw new Error("ChatGPT account changed during refresh. Sign in again to reconnect.");
  }
  // OAuth refresh may omit unchanged scope; never infer a grant from requested permissions.
  const scope =
    json.scope === undefined
      ? previous?.grantedScope
      : typeof json.scope === "string"
        ? json.scope.trim()
        : undefined;
  if ((json.scope !== undefined || !previous) && scope === undefined) {
    throw new Error("ChatGPT did not report the granted scopes. Start sign-in again.");
  }
  const grantedScopes = new Set(scope?.split(/\s+/u));
  const sharing =
    scope === undefined
      ? previous?.authFlow === TOKEN_SHARING_AUTH_FLOW
      : grantedScopes.has("resource.invoke") &&
        ["chatpass.enable.request.direct", "chatgpt.tokens.use.direct"].some((direct) =>
          grantedScopes.has(direct),
        );
  return {
    subject,
    credential: {
      ...previous,
      type: "oauth",
      provider: "openai",
      access,
      refresh,
      expires,
      idToken,
      email: normalizeOptionalString(identity.email),
      clientId,
      issuer: TOKEN_SHARING_ISSUER,
      // The canonical OAuth owner retains this opaque identity in secret-free
      // refresh fences; it is not a ChatGPT workspace ID or an inference header.
      accountId: createHash("sha256")
        .update(`${TOKEN_SHARING_ISSUER}\0${clientId}\0${subject}`)
        .digest("hex"),
      tokenEndpoint: TOKEN_ENDPOINT,
      grantedScope: scope,
      authFlow: sharing ? TOKEN_SHARING_AUTH_FLOW : IDENTITY_AUTH_FLOW,
      displayName: sharing ? "Sign in with ChatGPT" : "Sign in with ChatGPT (identity only)",
    },
  };
}

/** The auth-profile owner serializes refresh and atomically persists the returned rotation. */
export async function refreshTokenSharingCredential(
  credential: OAuthCredential,
): Promise<OAuthCredential> {
  if (
    !credential.accountId ||
    !credential.clientId ||
    credential.clientId === TOKEN_SHARING_CLIENT_ID ||
    credential.issuer !== TOKEN_SHARING_ISSUER ||
    credential.tokenEndpoint !== TOKEN_ENDPOINT
  ) {
    throw new Error("ChatGPT token-sharing registration is missing. Sign in again to reconnect.");
  }
  const json = await requestJson(
    TOKEN_ENDPOINT,
    {},
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: credential.clientId,
      refresh_token: credential.refresh,
      resource: TOKEN_SHARING_RESOURCE,
    }),
    "token refresh",
  );
  try {
    return (
      await readCredential({ json, clientId: credential.clientId, owner: {}, previous: credential })
    ).credential;
  } catch (cause) {
    // The token endpoint has already replied; a later JWKS/identity failure cannot replay it.
    throw createOAuthRefreshError(
      "ChatGPT refresh identity could not be verified. Sign in again.",
      { version: 1, phase: "after-token-response", outcome: "unknown" },
      { cause },
    );
  }
}

/** Local authorization owns the listener, state, verifier, and callback lifetime together. */
export async function loginTokenSharing(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const owner = {
    ...ctx,
    signal: AbortSignal.any([
      AbortSignal.timeout(LOGIN_TIMEOUT_MS),
      ...(ctx.signal ? [ctx.signal] : []),
    ]),
  };
  owner.assertCurrent?.();
  // Only the host's authorized profiles participate. A personal sign-in must
  // never discover another person's registration from the shared auth store.
  const existingProfiles = (ctx.existingProfiles ?? []).filter(
    (profile): profile is typeof profile & { credential: OAuthCredential } =>
      profile.credential.type === "oauth" &&
      profile.credential.provider === "openai" &&
      isSIWCAuthFlow(profile.credential.authFlow) &&
      profile.credential.issuer === TOKEN_SHARING_ISSUER &&
      profile.credential.tokenEndpoint === TOKEN_ENDPOINT &&
      Boolean(profile.credential.clientId) &&
      profile.credential.clientId !== TOKEN_SHARING_CLIENT_ID,
  );
  const selectedProfileId = existingProfiles.length
    ? await ctx.prompter.select({
        message: "Reconnect a ChatGPT account or connect a different account/workspace?",
        initialValue: existingProfiles[0]!.profileId,
        options: [
          ...existingProfiles.map(({ profileId, credential }) => ({
            value: profileId,
            label: credential.displayName ?? credential.email ?? profileId,
            hint: `Reconnect ${profileId} using its existing registration`,
          })),
          {
            value: TOKEN_SHARING_CLIENT_ID,
            label: "Connect a different ChatGPT account or workspace",
          },
        ],
      })
    : TOKEN_SHARING_CLIENT_ID;
  const existingProfile = existingProfiles.find(
    (profile) => profile.profileId === selectedProfileId,
  );
  const clientId = existingProfile?.credential.clientId ?? TOKEN_SHARING_CLIENT_ID;
  const registering = clientId === TOKEN_SHARING_CLIENT_ID;
  // Reconnect preserves the registration's requested permissions, replacing only
  // the obsolete preview spelling. Older static clients keep their narrower scope.
  const authorizationScope = (
    existingProfile?.credential.authorizationScope ??
    (existingProfile ? TOKEN_SHARING_LEGACY_SCOPE : TOKEN_SHARING_SCOPE)
  )
    .split(/\s+/u)
    .map((scope) =>
      scope === "chatpass.enable.request.direct" ? "chatgpt.tokens.use.direct" : scope,
    )
    .join(" ");
  owner.assertCurrent?.();
  owner.signal.throwIfAborted();
  const { verifier, challenge } = await generatePKCE();
  const state = generateOAuthState();
  const nonce = generateOAuthState();
  const callback = await startProviderOAuthLoopbackCallbackServer({
    redirectUrl: TOKEN_SHARING_REDIRECT_URI,
    expectedState: state,
    signal: owner.signal,
    // SSH forwards target IPv4 loopback; the redirect still names localhost.
    bindOnlyHostname: "127.0.0.1",
    deferResponse: true,
  });
  try {
    // A free port per attempt, so an app on any fixed port cannot block sign-in. Loopback
    // redirects may vary their port (RFC 8252 section 7.3); exchange must repeat the exact URI.
    const redirectUri = callback.redirectUrl;
    const { port } = new URL(redirectUri);
    const url = new URL(`${TOKEN_SHARING_ISSUER}/api/accounts/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: TOKEN_SHARING_RESOURCE,
      scope: authorizationScope,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      nonce,
      ...(registering ? { agent_name_hint: "OpenClaw" } : {}),
    }).toString();
    owner.assertCurrent?.();
    // Gateway wizards attach the browser URL to the next note they publish.
    await withOAuthLoginAbort(ctx.openUrl(url.toString()), owner.signal);
    owner.assertCurrent?.();
    owner.signal.throwIfAborted();
    // Remote notes await acknowledgement; the OAuth deadline still owns listener cleanup.
    await withOAuthLoginAbort(
      ctx.prompter.note(
        [
          "Choose whether OpenClaw can use your ChatGPT plan for eligible Responses API requests. Token sharing does not grant access to conversations, Codex history, or connected apps.",
          ...(registering
            ? []
            : [
                "Reconnect with the same ChatGPT user and workspace. To switch either, cancel and choose Connect a different ChatGPT account or workspace.",
              ]),
          ...(ctx.isRemote
            ? [
                `Open the sign-in link in your browser. Its localhost:${port} callback must reach this OpenClaw process, and the port changes on every sign-in. For an SSH host, forward it before opening the link: ssh -N -L ${port}:127.0.0.1:${port} user@gateway-host`,
              ]
            : []),
          ...(ctx.prompter.openUrl ? [] : [`Sign-in URL: ${url.toString()}`]),
        ].join("\n\n"),
        "Sign in with ChatGPT",
      ),
      owner.signal,
    );
    owner.assertCurrent?.();
    owner.signal.throwIfAborted();
    // The browser returning to the listener or a pasted address: the first answer wins. A
    // pasted address keeps its parameters, so a registration's returned client ID still counts.
    const authorization = await withOAuthLoginAbort(
      waitForOAuthRedirect({
        server: callback,
        paste: (signal) =>
          ctx.prompter.text({
            message:
              "If the browser does not return to OpenClaw, paste the address it ended on here",
            placeholder: `${redirectUri}?code=...&state=...`,
            signal,
            validate: (value) => {
              try {
                parseOAuthAuthorizationInput(value, { state, signInUrl: url.toString() });
                return undefined;
              } catch (error) {
                return formatErrorMessage(error);
              }
            },
          }),
        expectedState: state,
        signInUrl: url.toString(),
        signal: owner.signal,
      }),
      owner.signal,
    );
    owner.assertCurrent?.();
    owner.signal.throwIfAborted();
    if (authorization.type === "oauth_error") {
      throw new Error(
        authorization.error === "access_denied"
          ? "ChatGPT authorization was declined. Start sign-in again when ready."
          : "ChatGPT authorization failed. Start sign-in again.",
      );
    }
    const returnedIds = authorization.parameters.getAll("client_id");
    const returnedId = returnedIds[0];
    // Registration changes the client ID mid-flow. Reauthorization cannot replace it.
    if (
      returnedIds.length > 1 ||
      (registering
        ? !returnedId || !/^oaiapp_[A-Za-z0-9_-]+$/u.test(returnedId)
        : returnedId !== undefined && returnedId !== clientId)
    ) {
      throw new Error("ChatGPT returned an invalid OAuth client ID. Start sign-in again.");
    }
    const authorizedClientId = returnedId ?? clientId;
    const json = await requestJson(
      TOKEN_ENDPOINT,
      owner,
      createOpenAIAuthorizationCodeForm({
        clientId: authorizedClientId,
        code: authorization.code,
        verifier,
        redirectUri,
        resource: TOKEN_SHARING_RESOURCE,
      }),
      "token exchange",
    );
    const { credential, subject } = await readCredential({
      json,
      clientId: authorizedClientId,
      nonce,
      owner,
    });
    credential.authorizationScope = authorizationScope;
    if (existingProfile) {
      const previous = existingProfile.credential;
      // Refresh fences retain the bound identity but discard ID tokens. Older
      // preview logins may reconnect using their previously verified subject.
      const sameIdentity =
        previous.accountId !== undefined
          ? previous.accountId === credential.accountId
          : Boolean(previous.idToken && decodeJwt(previous.idToken).sub === subject);
      if (!sameIdentity) {
        throw new Error(
          "ChatGPT account changed. Reconnect with the original account, or choose Connect a different ChatGPT account or workspace.",
        );
      }
    }
    const profileName = credential.accountId.slice(0, 24);
    const sharing = credential.authFlow === TOKEN_SHARING_AUTH_FLOW;
    await callback.complete({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: oauthSuccessHtml(
        sharing
          ? "ChatGPT token sharing is connected. You can close this tab and return to OpenClaw."
          : "ChatGPT sign-in succeeded. Token sharing is disabled; return to OpenClaw to choose inference access.",
      ),
    });
    owner.signal.throwIfAborted();
    owner.assertCurrent?.();
    const result = buildOauthProviderAuthResult({
      providerId: "openai",
      profilePrefix: "openai:token-sharing",
      profileName,
      defaultModel: OPENAI_DEFAULT_MODEL,
      access: credential.access,
      refresh: credential.refresh,
      expires: credential.expires,
      credentialExtra: credential,
      ...(sharing ? {} : { configPatch: {} }),
      notes: [
        sharing
          ? "Account connected. Eligible Responses API requests with this account use your ChatGPT plan."
          : "ChatGPT sign-in succeeded, but token sharing is disabled. Sign in again and enable sharing, or explicitly choose another inference credential.",
      ],
    });
    if (existingProfile) {
      // CLI callers can give profiles custom names. Reconnect replaces the
      // selected, identity-matched profile so existing session pins still work.
      result.profiles[0]!.profileId = existingProfile.profileId;
    }
    if (!sharing) {
      // Identity-only login must not change the model or silently choose another funding source.
      return { profiles: result.profiles, notes: result.notes };
    }
    return result;
  } catch (error) {
    await callback.complete({
      status: 400,
      contentType: "text/html; charset=utf-8",
      body: oauthErrorHtml("Return to OpenClaw for details and retry."),
    });
    throw error;
  } finally {
    await callback.close();
  }
}
