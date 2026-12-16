import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { resolveExpiresAtMsFromDurationSeconds } from "openclaw/plugin-sdk/number-runtime";
import type {
  ProviderAuthContext,
  ProviderAuthMethod,
  ProviderAuthResult,
} from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-store-runtime";
import {
  buildOauthProviderAuthResult,
  generatePkceVerifierChallenge,
  ProviderAuthFailure,
  type OAuthCredential,
} from "openclaw/plugin-sdk/provider-auth";
import {
  startProviderOAuthLoopbackCallbackServer,
  waitForOAuthRedirect,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import {
  createOAuthRefreshError,
  createOAuthRefreshResponseError,
  generateOAuthState,
  parseOAuthAuthorizationInput,
  readOAuthRefreshErrorReason,
  withOAuthLoginAbort,
} from "openclaw/plugin-sdk/provider-oauth-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { waitForGooglePlanChatPaste } from "./plan-chat-paste.js";
import { readGooglePlanAuthError } from "./plan-errors.js";
import { GOOGLE_PLAN_DEFAULT_MODEL_ID } from "./plan-models.js";
import { relayGooglePlanCode } from "./plan-node-relay.js";

// OpenClaw's Google `Desktop app` client, allowlisted by Google for OpenClaw only; forks must
// register their own. An installed app's secret cannot stay secret (RFC 8252 section 8.5) and
// Google treats it as non-confidential; loopback redirects, PKCE and DPoP protect the grant.
const CLIENT_ID = "627614795142-8cahe9iqbo1i08bqtjap2dap8gtd1p2f.apps.googleusercontent.com";
const CLIENT_SECRET = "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";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const PLAN_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const LOOPBACK_PORT = 8787;
// Google: close the loopback listener after 10 minutes, which leaves time for a plan upgrade.
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 30_000;
const TOKEN_MAX_BYTES = 256 * 1024;

const GOOGLE_PLAN_CONNECTIONS_URL = "https://myaccount.google.com/connections";
const SIGN_IN_NOTE =
  'Sign in with the Google account that has your Google AI Ultra plan, and keep "Use your Google Account to access generative AI capabilities" checked.';
// Google shows this page, and never redirects, for an account the plan sign-in does not serve.
const ACCESS_BLOCKED_NOTE =
  'If Google shows an "Access blocked" page for this app, this Google account is not enabled for the Google AI Ultra plan sign-in yet: close that page and choose "Gemini API key" instead.';
const TIMED_OUT_NOTE =
  'Sign-in timed out. If Google showed an "Access blocked" page, this Google account is not enabled for the Google AI Ultra plan sign-in yet: choose "Gemini API key" instead.';
const PASTE_PROMPT =
  "Approve sign-in in your browser. If the browser then shows a page that can't load, paste that page's address here";
const UNPAID_SERVICES_NOTE =
  "Requests run under the Gemini API Unpaid Services Terms (https://aistudio.google.com/docs/terms#unpaid-services): Google may use prompts and responses to improve its products. For Paid Services data terms, use a Gemini API key.";

type DpopJwk = NonNullable<OAuthCredential["dpop"]>["jwk"];
type TokenGrant = {
  form: Record<string, string>;
  key: KeyObject;
  nonce?: string;
  signIn?: Pick<ProviderAuthContext, "env">;
};

// RFC 9449 proof for Google's token endpoint: ES256 as raw R||S, and only kty/crv/x/y in the header.
function dpopProof(key: KeyObject, jti: string, nonce: string | undefined, skewMs: number) {
  const { kty, crv, x, y } = createPublicKey(key).export({ format: "jwk" });
  const input = [
    { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } },
    {
      jti,
      htm: "POST",
      htu: TOKEN_URL,
      iat: Math.floor((Date.now() + skewMs) / 1000),
      ...(nonce ? { nonce } : {}),
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}

async function postToken(
  { form, key, signIn: signInContext }: TokenGrant,
  nonce: string | undefined,
  skewMs: number,
  signal?: AbortSignal,
) {
  const refreshing = form.grant_type === "refresh_token";
  // Exchange: jti is the code's hash and no nonce. Refresh: a fresh jti and Google's nonce.
  const jti = refreshing
    ? randomBytes(24).toString("base64url")
    : createHash("sha256")
        .update(form.code ?? "")
        .digest("base64url");
  let dispatched = false;
  const { response, release } = await fetchWithSsrFGuard({
    url: TOKEN_URL,
    beforeRequest: () => {
      dispatched = true;
    },
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        DPoP: dpopProof(key, jti, refreshing ? nonce : undefined, skewMs),
      },
      body: new URLSearchParams(form),
    },
    signal,
    timeoutMs: TOKEN_TIMEOUT_MS,
    requireHttps: true,
    auditContext: "google-plan-oauth-token",
  }).catch((cause: unknown) => {
    if (!refreshing || signInContext) {
      throw new ProviderAuthFailure("network", { cause });
    }
    // Google documents refresh grants as reusable, so a lost request never ends the sign-in.
    throw createOAuthRefreshError(
      "Google token refresh transport failed",
      dispatched
        ? {
            version: 1,
            phase: "token-response",
            outcome: "unchanged",
            recovery: { kind: "later", evidence: "documented-reusable-grant" },
          }
        : {
            version: 1,
            phase: "before-dispatch",
            outcome: "not-attempted",
            recovery: { kind: "later", evidence: "dispatch-not-started" },
          },
      { cause },
    );
  });
  try {
    const payload = await readProviderJsonObjectResponse(response, "Google token", {
      maxBytes: TOKEN_MAX_BYTES,
    }).catch(() => undefined);
    return { response, payload };
  } finally {
    await release();
  }
}

/**
 * One token request. A refresh retries at most once: with Google's new `DPoP-Nonce`
 * (`use_dpop_nonce`, expected on the first refresh) or with its clock (`invalid_dpop_proof`).
 * The authorization code is single-use and never retried.
 */
async function requestToken(grant: TokenGrant, signal?: AbortSignal) {
  const refreshing = grant.form.grant_type === "refresh_token";
  let nonce = grant.nonce;
  let { response, payload } = await postToken(grant, nonce, 0, signal);
  if (refreshing && response.status === 400) {
    const retryNonce = response.headers.get("dpop-nonce") ?? undefined;
    const serverTime = Date.parse(response.headers.get("date") ?? "");
    if (payload?.error === "use_dpop_nonce" && retryNonce) {
      nonce = retryNonce;
      ({ response, payload } = await postToken(grant, nonce, 0, signal));
    } else if (payload?.error === "invalid_dpop_proof" && Number.isFinite(serverTime)) {
      ({ response, payload } = await postToken(grant, nonce, serverTime - Date.now(), signal));
    }
  }
  if (!response.ok || !payload || (refreshing && readOAuthRefreshErrorReason(payload))) {
    const error = readNonBlankString(payload?.error);
    const authError = readGooglePlanAuthError(
      payload ? JSON.stringify(payload) : "",
      response.status,
    );
    if (authError === "scope-missing") {
      await requestGooglePlanReconsent(grant.signIn?.env);
    }
    const detail =
      authError === "scope-missing"
        ? 'Google sign-in no longer grants the Gemini permission. Sign in again and keep "Use your Google Account to access generative AI capabilities" checked.'
        : authError === "client-disabled"
          ? "Google has disabled Gemini access for OpenClaw’s sign-in. Signing in again won’t help. Use a Gemini API key instead."
          : error === "invalid_dpop_proof"
            ? "Google couldn’t verify this device’s sign-in proof. Sync this device’s clock, then sign in again."
            : error === "invalid_grant"
              ? "Google rejected this sign-in grant. Check this device’s clock, then sign in again."
              : `Google rejected this sign-in (${error ?? `HTTP ${response.status}`}).`;
    if (refreshing && !grant.signIn) {
      if (authError) {
        throw createOAuthRefreshError(detail, {
          version: 1,
          phase: "token-response",
          outcome: "rejected",
          status: response.status,
          reason: authError === "scope-missing" ? "invalid_scope" : "unauthorized_client",
        });
      }
      throw createOAuthRefreshResponseError(
        error === "invalid_dpop_proof" ? detail : "Google token refresh",
        response.status,
        payload,
        "documented-reusable-grant",
      );
    }
    throw new ProviderAuthFailure(
      authError === "scope-missing"
        ? "scope_missing"
        : authError === "client-disabled"
          ? "client_misconfigured"
          : response.status >= 500 || response.status === 429
            ? "provider_unavailable"
            : "grant_rejected",
      { providerDetail: detail },
    );
  }
  const access = readNonBlankString(payload.access_token);
  const expires = resolveExpiresAtMsFromDurationSeconds(payload.expires_in, { nowMs: Date.now() });
  if (!access || expires === undefined) {
    const message = "Google token response had no usable access_token or expires_in.";
    throw refreshing && !grant.signIn
      ? createOAuthRefreshError(message, {
          version: 1,
          phase: "after-token-response",
          outcome: "unknown",
          status: response.status,
        })
      : new ProviderAuthFailure("provider_unavailable", { providerDetail: message });
  }
  return {
    access,
    expires,
    refresh: readNonBlankString(payload.refresh_token),
    refreshExpiresAt: resolveExpiresAtMsFromDurationSeconds(payload.refresh_token_expires_in, {
      nowMs: Date.now(),
    }),
    scope: readNonBlankString(payload.scope),
    idToken: readNonBlankString(payload.id_token),
    nonce: response.headers.get("dpop-nonce") ?? nonce,
  };
}

function hasPlanScope(scope: string | undefined) {
  return scope?.split(/\s+/).includes(PLAN_SCOPE) ?? false;
}

// The ID token comes straight from Google's token endpoint over TLS, so its claims are
// checked (issuer, audience, expiry, nonce) without a signature check (OIDC Core 3.1.3.7).
function readIdentity(idToken: string | undefined, nonce: string) {
  let claims: Record<string, unknown> = {};
  try {
    claims = JSON.parse(Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    // Rejected below.
  }
  const sub = readNonBlankString(claims.sub);
  if (
    !sub ||
    !["https://accounts.google.com", "accounts.google.com"].includes(String(claims.iss)) ||
    claims.aud !== CLIENT_ID ||
    claims.nonce !== nonce ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 < Date.now() - 60_000
  ) {
    throw new ProviderAuthFailure("grant_rejected", {
      providerDetail: "Google returned an ID token that does not match this sign-in.",
    });
  }
  return { sub, email: readNonBlankString(claims.email) };
}

function connectedMessage(email: string | undefined) {
  return email ? `Google AI Ultra plan connected (${email})` : "Google AI Ultra plan connected";
}

async function exchangeCode(
  ctx: ProviderAuthContext,
  attempt: { code: string; verifier: string; redirectUri: string; nonce: string },
): Promise<ProviderAuthResult> {
  // A fresh device key per sign-in: Google binds the refresh token to it.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const token = await requestToken(
    {
      form: {
        grant_type: "authorization_code",
        code: attempt.code,
        code_verifier: attempt.verifier,
        redirect_uri: attempt.redirectUri,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
      },
      key: privateKey,
      signIn: ctx,
    },
    ctx.signal,
  );
  if (!hasPlanScope(token.scope) || !token.refresh) {
    // Google remembers a partial grant and can skip its consent screen next time, so the
    // next sign-in asks for consent again (Google: omit prompt unless the grant came back short).
    await requestGooglePlanReconsent(ctx.env);
    throw hasPlanScope(token.scope)
      ? new ProviderAuthFailure("grant_rejected", {
          providerDetail: "Google returned no refresh token for this sign-in.",
        })
      : new ProviderAuthFailure("scope_missing", {
          providerDetail:
            'Google sign-in finished without the Gemini permission. When you sign in again, keep "Use your Google Account to access generative AI capabilities" checked.',
        });
  }
  const { sub, email } = readIdentity(token.idToken, attempt.nonce);
  const refreshed = await requestToken(
    {
      form: {
        grant_type: "refresh_token",
        refresh_token: token.refresh,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
      },
      key: privateKey,
      signIn: ctx,
    },
    ctx.signal,
  );
  if (refreshed.scope !== undefined && !hasPlanScope(refreshed.scope)) {
    await requestGooglePlanReconsent(ctx.env);
    throw new ProviderAuthFailure("scope_missing", {
      providerDetail:
        'Google sign-in validation lost the Gemini permission. Sign in again and keep "Use your Google Account to access generative AI capabilities" checked.',
    });
  }
  await withReconsentStore(ctx, "clear", (store) => store.delete(RECONSENT_KEY));
  // Signing in again keeps the account's existing profile (multi-account by Google `sub`).
  const existing = ctx.existingProfiles?.find(
    ({ credential }) =>
      credential.type === "oauth" &&
      credential.provider === "google" &&
      (credential.accountId
        ? credential.accountId === sub
        : email !== undefined && credential.email === email),
  );
  const dpop = {
    // SAFETY: Node exports this generated P-256 private key as an EC JWK with x, y, and d.
    jwk: privateKey.export({ format: "jwk" }) as DpopJwk,
    ...(refreshed.nonce ? { nonce: refreshed.nonce } : {}),
  };
  return buildOauthProviderAuthResult({
    providerId: "google",
    defaultModel: `google/${GOOGLE_PLAN_DEFAULT_MODEL_ID}`,
    access: refreshed.access,
    refresh: refreshed.refresh ?? token.refresh,
    expires: refreshed.expires,
    email,
    profileName: existing ? existing.profileId.slice("google:".length) : sub,
    credentialExtra: {
      accountId: sub,
      subscriptionType: "google-ai-ultra",
      dpop,
      ...((refreshed.refreshExpiresAt ?? token.refreshExpiresAt)
        ? { refreshExpiresAt: refreshed.refreshExpiresAt ?? token.refreshExpiresAt }
        : {}),
    },
    notes: [
      `${connectedMessage(email)}.`,
      "Your Google AI Ultra plan has one monthly allowance shared across all plan models. When it runs out, wait for it to refresh or use a Gemini API key.",
      UNPAID_SERVICES_NOTE,
    ],
  });
}

// One machine-local fact: the last sign-in came back short, so the next one asks for consent.
// No account hint: an install can hold several Google accounts.
const RECONSENT_KEY = "next-sign-in";
const reconsentLog = createSubsystemLogger("google/plan-sign-in");
// Best effort: sign-in never fails on this flag; without it the next sign-in skips forced consent.
async function withReconsentStore<T>(
  ctx: Pick<ProviderAuthContext, "env">,
  action: string,
  use: (store: PluginStateKeyedStore<Record<string, never>>) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await use(
      createPluginStateKeyedStore<Record<string, never>>("google", {
        namespace: "plan-reconsent",
        maxEntries: 1,
        env: ctx.env,
      }),
    );
  } catch (error) {
    reconsentLog.warn(
      `Could not ${action} the Google plan re-consent flag: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export async function requestGooglePlanReconsent(env?: NodeJS.ProcessEnv): Promise<void> {
  await withReconsentStore({ env }, "save", (store) => store.register(RECONSENT_KEY, {}));
}

function buildAuthorizeUrl(params: {
  challenge: string;
  state: string;
  nonce: string;
  redirectUri: string;
  reconsent: boolean;
}) {
  return `${AUTH_URL}?${new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: `openid email profile ${PLAN_SCOPE}`,
    code_challenge: params.challenge,
    code_challenge_method: "S256",
    state: params.state,
    nonce: params.nonce,
    ...(params.reconsent ? { prompt: "consent" } : {}),
  })}`;
}

function isLoopbackRedirect(redirectUrl: string) {
  const url = URL.parse(redirectUrl);
  return url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

async function startLoopback(port: number, state: string, ctx: ProviderAuthContext) {
  return await startProviderOAuthLoopbackCallbackServer({
    redirectUrl: `http://127.0.0.1:${port}/oauth2callback`,
    expectedState: state,
    timeoutMs: SIGN_IN_TIMEOUT_MS,
    signal: ctx.signal,
  });
}

async function signIn(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const { verifier, challenge } = generatePkceVerifierChallenge();
  const state = generateOAuthState();
  const nonce = generateOAuthState();
  const reconsent =
    (await withReconsentStore(ctx, "read", (store) => store.lookup(RECONSENT_KEY))) !== undefined;
  const authorizeUrl = (redirectUri: string) =>
    buildAuthorizeUrl({ challenge, state, nonce, redirectUri, reconsent });
  const chatLogin =
    ctx.isRemote && ctx.oauth.authorize !== undefined && ctx.prompter.openUrl === undefined;

  // Control UI on a loopback address: Google returns to the Gateway's own callback. Google
  // accepts only loopback redirects for this client, so other origins decline before core
  // registers the attempt, and sign-in continues with the local listener below.
  if (ctx.oauth.authorize && !chatLogin) {
    const declined = new Error("Gateway callback is not a loopback address");
    let redirectUri = "";
    try {
      const callback = await ctx.oauth.authorize({
        state,
        timeoutMs: SIGN_IN_TIMEOUT_MS,
        buildAuthorizationUrl: (redirectUrl) => {
          if (!isLoopbackRedirect(redirectUrl)) {
            throw declined;
          }
          redirectUri = redirectUrl;
          return authorizeUrl(redirectUrl);
        },
      });
      return await exchangeCode(ctx, { code: callback.code, verifier, redirectUri, nonce });
    } catch (error) {
      if (error !== declined) {
        throw error;
      }
    }
  }

  // Google needs a loopback redirect. Locally a busy 8787 falls back to a free port; a remote
  // host keeps 8787 so the SSH hint stays stable. The paste step covers a port that stays busy.
  let server: Awaited<ReturnType<typeof startLoopback>> | undefined;
  try {
    server = await startLoopback(LOOPBACK_PORT, state, ctx);
  } catch {
    ctx.signal?.throwIfAborted();
    server = ctx.isRemote ? undefined : await startLoopback(0, state, ctx).catch(() => undefined);
  }
  const redirectUri = server?.redirectUrl ?? `http://127.0.0.1:${LOOPBACK_PORT}/oauth2callback`;
  const port = new URL(redirectUri).port;
  await ctx.prompter.note(
    chatLogin
      ? [
          'Keep "Use your Google Account to access generative AI capabilities" checked. After you allow access, the browser shows a page that can\'t load. That is expected.',
          "Send that page's full address (it starts with http://127.0.0.1:8787) here.",
        ].join("\n")
      : SIGN_IN_NOTE,
    "Sign in with Google (AI Ultra)",
  );
  // A terminal on another host: the browser's computer can forward the callback instead.
  const pastePrompt =
    ctx.isRemote && !ctx.prompter.openUrl
      ? `${PASTE_PROMPT}\nOr, before you approve, run ssh -L ${port}:127.0.0.1:${port} <this host> on the browser's computer.`
      : PASTE_PROMPT;
  let progress = ctx.prompter.progress("Starting Google sign-in…");
  const pasteAbort = new AbortController();
  const url = authorizeUrl(redirectUri);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, pasteAbort.signal]) : pasteAbort.signal;
  const chatPaste = chatLogin
    ? waitForGooglePlanChatPaste({
        state,
        signInUrl: url,
        allowMainSessionWrite: ctx.config.session?.groupScope !== "main",
        signal,
        timeoutMs: SIGN_IN_TIMEOUT_MS,
      })
    : undefined;
  // Attach immediately: opening the browser can fail before the race starts.
  void chatPaste?.catch(() => {});
  const handlers = ctx.oauth.createVpsAwareHandlers({
    isRemote: ctx.isRemote,
    prompter: ctx.prompter,
    runtime: ctx.runtime,
    spin: progress,
    openUrl: ctx.openUrl,
    localBrowserMessage: "Complete sign-in in your browser…",
    manualPromptSignal: signal,
  });
  try {
    const relay =
      ctx.isRemote && ctx.nodes
        ? relayGooglePlanCode({
            nodes: ctx.nodes,
            state,
            port: Number(port),
            timeoutMs: SIGN_IN_TIMEOUT_MS,
            signal,
            progress: (message) => progress.update(message),
          }).then((code) => {
            if (!code) {
              throw new Error("No paired computer completed Google sign-in");
            }
            return code;
          })
        : undefined;
    void relay?.catch(() => {});
    if (chatLogin) {
      await withOAuthLoginAbort(ctx.openUrl(url), signal);
    } else {
      await withOAuthLoginAbort(handlers.onAuth({ url }), signal);
    }
    // A browser on this host, an SSH tunnel, a paste or a paired computer: the first answer
    // wins. The person's cancel at the prompt ends every wait; a failed relay leaves the others.
    const redirect = waitForOAuthRedirect({
      server,
      paste: chatPaste
        ? () => chatPaste
        : async (pasteSignal) => {
            // Google's "Access blocked" page never redirects. Its address has no code, so the
            // prompt accepts it here and the sign-in ends with the API-key step instead.
            const accessBlocked = (value: string) => {
              const page = URL.parse(value.trim().replace(/^["'`]|["'`]$/g, ""));
              return (
                page?.hostname === "accounts.google.com" &&
                page.pathname.startsWith("/signin/oauth/error")
              );
            };
            const input = await ctx.prompter.text({
              message: pastePrompt,
              placeholder: `${redirectUri}?code=...&state=...`,
              signal: pasteSignal,
              validate: (value) => {
                if (accessBlocked(value)) {
                  return undefined;
                }
                try {
                  parseOAuthAuthorizationInput(value, { state, signInUrl: url });
                  return undefined;
                } catch (error) {
                  return error instanceof Error ? error.message : String(error);
                }
              },
            });
            if (accessBlocked(input)) {
              // Restart recovery. The CLI's start-again command offers "Gemini API key"; in the
              // Models dialog, restart reruns this sign-in and Close leads back to that choice.
              throw new ProviderAuthFailure("grant_rejected", {
                providerDetail: ACCESS_BLOCKED_NOTE,
              });
            }
            return input;
          },
      expectedState: state,
      signInUrl: url,
      signal,
    }).then((callback) =>
      callback.type === "oauth_error"
        ? parseOAuthAuthorizationInput(`?error=${encodeURIComponent(callback.error)}`, { state })
            .code
        : callback.code,
    );
    const code = await withOAuthLoginAbort(
      relay ? Promise.race([redirect, relay.catch(() => new Promise<never>(() => {}))]) : redirect,
      signal,
    );
    pasteAbort.abort();
    await server?.close();
    // The link step ended the first progress line before the paste prompt opened.
    progress.stop();
    progress = ctx.prompter.progress("Connecting your Google AI Ultra plan…");
    const result = await exchangeCode(ctx, { code, verifier, redirectUri, nonce });
    const email = result.profiles[0]?.credential.email;
    progress.stop(connectedMessage(email));
    return result;
  } catch (error) {
    progress.stop();
    throw error;
  } finally {
    pasteAbort.abort();
    await server?.close();
  }
}

/** Refreshes inside core's per-profile refresh claim; persists the rotated DPoP nonce. */
export async function refreshGooglePlanCredential(
  credential: OAuthCredential,
): Promise<OAuthCredential> {
  if (!credential.dpop) {
    throw createOAuthRefreshError(
      "This Google sign-in is not bound to this device. Sign in with Google again.",
      { version: 1, phase: "before-dispatch", outcome: "rejected", reason: "invalid_grant" },
    );
  }
  const key = createPrivateKey({ key: credential.dpop.jwk, format: "jwk" });
  const token = await requestToken({
    form: {
      grant_type: "refresh_token",
      refresh_token: credential.refresh,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    },
    key,
    nonce: credential.dpop.nonce,
  });
  if (token.scope !== undefined && !hasPlanScope(token.scope)) {
    await requestGooglePlanReconsent();
    throw createOAuthRefreshError(
      'Google sign-in no longer grants the Gemini permission. When you sign in again, keep "Use your Google Account to access generative AI capabilities" checked.',
      {
        version: 1,
        phase: "after-token-response",
        outcome: "rejected",
        status: 200,
        reason: "invalid_scope",
      },
    );
  }
  return {
    ...credential,
    access: token.access,
    refresh: token.refresh ?? credential.refresh,
    expires: token.expires,
    ...(token.refreshExpiresAt ? { refreshExpiresAt: token.refreshExpiresAt } : {}),
    dpop: { jwk: credential.dpop.jwk, ...(token.nonce ? { nonce: token.nonce } : {}) },
  };
}

/** Disconnect Google Account: revokes OpenClaw's grant at Google (no DPoP header). */
async function revoke({
  credential,
  signal,
}: {
  credential: OAuthCredential;
  signal: AbortSignal;
}) {
  let status: number | undefined;
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url: REVOKE_URL,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: credential.refresh }),
      },
      signal,
      timeoutMs: TOKEN_TIMEOUT_MS,
      requireHttps: true,
      auditContext: "google-plan-oauth-revoke",
    });
    try {
      status = response.status;
      // invalid_token: the grant is already gone at Google.
      const body =
        status === 400
          ? await readProviderJsonObjectResponse(response, "Google revoke", {
              maxBytes: TOKEN_MAX_BYTES,
            }).catch(() => undefined)
          : undefined;
      if (status === 200 || body?.error === "invalid_token") {
        return;
      }
    } finally {
      await release();
    }
  } catch {
    // Transport errors can echo the token; report only the status below.
  }
  throw new Error(
    `Google could not revoke access right now${status === undefined ? "" : ` (HTTP ${status})`}. Try again, or remove OpenClaw at Google Account Connections.`,
  );
}

export const googlePlanAuthMethod: ProviderAuthMethod = {
  id: "oauth",
  label: "Sign in with Google (AI Ultra)",
  hint: "Use your Google AI Ultra plan",
  kind: "oauth",
  // Google's "Access blocked" page never returns to OpenClaw, so that sign-in can only time out.
  run: async (ctx) =>
    await signIn(ctx).catch((error: unknown) => {
      throw error instanceof ProviderAuthFailure && error.reason === "timed_out"
        ? new ProviderAuthFailure("timed_out", { providerDetail: TIMED_OUT_NOTE, cause: error })
        : error;
    }),
  // A sign-in to the same Google account (`sub`) keeps the account's saved name.
  matchesSharedAccount: (credential, existing) =>
    credential.type === "oauth" &&
    existing.type === "oauth" &&
    credential.provider === "google" &&
    existing.provider === "google" &&
    Boolean(credential.accountId?.trim() && credential.accountId === existing.accountId),
  revoke,
  disconnectLabel: "Disconnect Google Account",
  accountManagementUrl: GOOGLE_PLAN_CONNECTIONS_URL,
  accountManagementLabel: "Google Account Connections",
};
