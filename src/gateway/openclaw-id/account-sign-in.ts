import { createHash, randomBytes } from "node:crypto";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawIdAccount } from "./claw-store.js";

export type OpenClawIdSignInRefusal = { ok: false; code: string; detail: string };

type IssuerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
};

type PendingDeviceSignIn = {
  issuer: string;
  tokenEndpoint: string;
  clientId: string;
  deviceCode: string;
  owner: string;
  intervalMs: number;
  nextPollAt: number;
  expiresAt: number;
};

type HeldSignIn = { owner: string; issuer: string; clientId: string; exp: number };

export type OpenClawIdDeviceSignIn = {
  state: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresAt: number;
  interval: number;
};

type PendingSignIn = {
  issuerUrl: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
  nonce: string;
  createdAt: number;
};

type IdTokenClaims = {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  exp?: unknown;
  nonce?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
};

const SIGN_IN_CALLBACK_PATH = "/openclaw-id/callback";

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 16;
const MAX_DEVICE_SIGN_INS = 256;
const MAX_HELD = 256;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_DEVICE_INTERVAL_S = 5;
const SLOW_DOWN_INCREMENT_MS = 5_000;

function refusal(code: string, detail: string): OpenClawIdSignInRefusal {
  return { ok: false, code, detail };
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isCallbackUrl(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      LOOPBACK_HOSTNAMES.has(url.hostname) &&
      url.pathname.endsWith(SIGN_IN_CALLBACK_PATH) &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function decodeClaims(idToken: string): IdTokenClaims | null {
  const payload = idToken.split(".")[1];
  if (!payload) {
    return null;
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    // SAFETY: checked to be a non-null object; every claim is validated before use.
    return claims && typeof claims === "object" ? (claims as IdTokenClaims) : null;
  } catch {
    return null;
  }
}

type JsonResponse = { status: number; httpOk: boolean; body: unknown };

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
  code: string,
): Promise<JsonResponse | OpenClawIdSignInRefusal> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    return refusal(code, `${new URL(url).host} is unreachable: ${String(error)}`);
  }
  try {
    const text = await response.text();
    return { status: response.status, httpOk: response.ok, body: text ? JSON.parse(text) : null };
  } catch {
    return refusal(
      code,
      `${new URL(url).host} returned an unreadable response (HTTP ${response.status})`,
    );
  }
}

function isRefusal(value: object): value is OpenClawIdSignInRefusal {
  return "ok" in value && value.ok === false;
}

function onIssuerOrigin(endpoint: unknown, issuerUrl: string): endpoint is string {
  try {
    return typeof endpoint === "string" && new URL(endpoint).origin === new URL(issuerUrl).origin;
  } catch {
    return false;
  }
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function acceptedClaims(
  claims: IdTokenClaims | null,
  expected: { issuer: string; clientId: string; nonce: string | null; nowMs: number },
): claims is IdTokenClaims & { sub: string; exp: number } {
  if (!claims) {
    return false;
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return (
    typeof claims.iss === "string" &&
    trimSlash(claims.iss) === trimSlash(expected.issuer) &&
    audiences.includes(expected.clientId) &&
    claims.nonce === (expected.nonce ?? undefined) &&
    typeof claims.exp === "number" &&
    claims.exp * 1000 > expected.nowMs &&
    typeof claims.sub === "string" &&
    claims.sub.length > 0
  );
}

function tokenHash(idToken: string): string {
  return createHash("sha256").update(idToken).digest("base64url");
}

function accountFrom(claims: IdTokenClaims & { sub: string; exp: number }): OpenClawIdAccount {
  return {
    sub: claims.sub,
    email: optionalText(claims.email),
    name: optionalText(claims.name),
    exp: claims.exp,
    emailVerified: claims.email_verified === true,
  };
}

function httpUrl(value: unknown): value is string {
  try {
    const url = new URL(String(value));
    return typeof value === "string" && (url.protocol === "https:" || url.protocol === "http:");
  } catch {
    return false;
  }
}

export function createOpenClawIdSignIn(
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const pending = new Map<string, PendingSignIn>();
  const pendingDevices = new Map<string, PendingDeviceSignIn>();
  const held = new Map<string, HeldSignIn>();

  const prune = () => {
    for (const [state, entry] of pending) {
      if (now() - entry.createdAt > PENDING_TTL_MS || pending.size >= MAX_PENDING) {
        pending.delete(state);
      }
    }
    for (const [state, entry] of pendingDevices) {
      if (now() >= entry.expiresAt) {
        pendingDevices.delete(state);
      }
    }
    for (const [hash, entry] of held) {
      if (entry.exp * 1000 <= now()) {
        held.delete(hash);
      }
    }
  };

  const makeRoom = <T extends { owner: string }>(map: Map<string, T>, max: number) => {
    if (map.size < max) {
      return;
    }
    const counts = new Map<string, number>();
    for (const entry of map.values()) {
      counts.set(entry.owner, (counts.get(entry.owner) ?? 0) + 1);
    }
    const most = Math.max(...counts.values());
    for (const [key, entry] of map) {
      if (counts.get(entry.owner) === most) {
        map.delete(key);
        return;
      }
    }
  };

  const metadata = async (issuerUrl: string): Promise<IssuerMetadata | OpenClawIdSignInRefusal> => {
    const response = await fetchJson(
      fetchImpl,
      `${trimSlash(issuerUrl)}/.well-known/openid-configuration`,
      { headers: { accept: "application/json" } },
      "issuer_unavailable",
    );
    if (isRefusal(response)) {
      return response;
    }
    if (!response.httpOk) {
      return refusal("issuer_unavailable", `issuer discovery failed with HTTP ${response.status}`);
    }
    const meta = asRecord(response.body);
    if (
      typeof meta.issuer !== "string" ||
      trimSlash(meta.issuer) !== trimSlash(issuerUrl) ||
      typeof meta.authorization_endpoint !== "string" ||
      !onIssuerOrigin(meta.token_endpoint, issuerUrl)
    ) {
      return refusal("issuer_invalid", "issuer metadata does not match the configured issuer");
    }
    return {
      issuer: meta.issuer,
      authorization_endpoint: meta.authorization_endpoint,
      token_endpoint: meta.token_endpoint,
      ...(onIssuerOrigin(meta.device_authorization_endpoint, issuerUrl)
        ? { device_authorization_endpoint: meta.device_authorization_endpoint }
        : {}),
    };
  };

  return {
    async inviteToken(issuerUrl: string, email: string, expiresAt: number) {
      const url = new URL("/invite-token", issuerUrl);
      if (url.protocol !== "https:" && !LOOPBACK_HOSTNAMES.has(url.hostname)) {
        return null;
      }
      const response = await fetchJson(
        fetchImpl,
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, expiresAt }),
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
        "issuer_unavailable",
      );
      return !isRefusal(response) && response.httpOk
        ? optionalText(asRecord(response.body).token)
        : null;
    },

    async begin(params: {
      issuerUrl: string;
      clientId: string;
      redirectUri: unknown;
    }): Promise<{ authorizationUrl: string; state: string } | OpenClawIdSignInRefusal> {
      if (!isCallbackUrl(params.redirectUri)) {
        return refusal(
          "malformed",
          `redirectUri must be a loopback URL ending with ${SIGN_IN_CALLBACK_PATH}`,
        );
      }
      const meta = await metadata(params.issuerUrl);
      if (isRefusal(meta)) {
        return meta;
      }
      const verifier = base64url(randomBytes(32));
      const state = base64url(randomBytes(16));
      const nonce = base64url(randomBytes(16));
      prune();
      pending.set(state, {
        issuerUrl: params.issuerUrl,
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        verifier,
        nonce,
        createdAt: now(),
      });
      const url = new URL(meta.authorization_endpoint);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: params.clientId,
        redirect_uri: params.redirectUri,
        scope: "openid profile email",
        state,
        nonce,
        code_challenge: base64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
      }).toString();
      return { authorizationUrl: url.href, state };
    },

    async complete(params: {
      state: unknown;
      code: unknown;
      onVerifiedAccount?: (account: OpenClawIdAccount) => Promise<void>;
    }): Promise<{ account: OpenClawIdAccount; idToken: string } | OpenClawIdSignInRefusal> {
      const entry = typeof params.state === "string" ? pending.get(params.state) : undefined;
      if (typeof params.state === "string") {
        pending.delete(params.state);
      }
      if (
        !entry ||
        now() - entry.createdAt > PENDING_TTL_MS ||
        typeof params.code !== "string" ||
        !params.code
      ) {
        return refusal("state_mismatch", "sign-in expired or was already used; start again");
      }
      const meta = await metadata(entry.issuerUrl);
      if (isRefusal(meta)) {
        return meta;
      }
      const response = await fetchJson(
        fetchImpl,
        meta.token_endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: params.code,
            redirect_uri: entry.redirectUri,
            client_id: entry.clientId,
            code_verifier: entry.verifier,
          }),
        },
        "token_exchange_failed",
      );
      if (isRefusal(response)) {
        return response;
      }
      if (!response.httpOk) {
        return refusal(
          "token_exchange_failed",
          `token exchange failed with HTTP ${response.status}`,
        );
      }
      const tokens = asRecord(response.body);
      const idToken = typeof tokens.id_token === "string" ? tokens.id_token : "";
      const claims = decodeClaims(idToken);
      const expected = {
        issuer: meta.issuer,
        clientId: entry.clientId,
        nonce: entry.nonce,
        nowMs: now(),
      };
      if (!acceptedClaims(claims, expected)) {
        return refusal("id_token_invalid", "the issuer returned an unusable ID token");
      }
      const account = accountFrom(claims);
      await params.onVerifiedAccount?.(account);
      return { idToken, account };
    },

    async beginDevice(params: {
      issuerUrl: string;
      clientId: string;
      owner: string;
    }): Promise<OpenClawIdDeviceSignIn | OpenClawIdSignInRefusal> {
      const meta = await metadata(params.issuerUrl);
      if (isRefusal(meta)) {
        return meta;
      }
      if (!meta.device_authorization_endpoint) {
        return refusal("device_unsupported", "the OpenClaw ID issuer offers no device sign-in");
      }
      const response = await fetchJson(
        fetchImpl,
        meta.device_authorization_endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({ client_id: params.clientId, scope: "openid profile email" }),
        },
        "issuer_unavailable",
      );
      if (isRefusal(response)) {
        return response;
      }
      if (!response.httpOk) {
        return refusal("issuer_unavailable", `device sign-in failed with HTTP ${response.status}`);
      }
      const body = asRecord(response.body);
      const complete = httpUrl(body.verification_uri_complete)
        ? body.verification_uri_complete
        : null;
      if (
        typeof body.device_code !== "string" ||
        !body.device_code ||
        typeof body.user_code !== "string" ||
        !body.user_code ||
        !httpUrl(body.verification_uri) ||
        typeof body.expires_in !== "number" ||
        !(body.expires_in > 0)
      ) {
        return refusal("issuer_invalid", "the issuer returned an unusable device code");
      }
      const interval =
        typeof body.interval === "number" && body.interval > 0
          ? body.interval
          : DEFAULT_DEVICE_INTERVAL_S;
      const state = base64url(randomBytes(16));
      const expiresAt = now() + Math.min(body.expires_in * 1000, PENDING_TTL_MS);
      prune();
      makeRoom(pendingDevices, MAX_DEVICE_SIGN_INS);
      pendingDevices.set(state, {
        issuer: meta.issuer,
        tokenEndpoint: meta.token_endpoint,
        clientId: params.clientId,
        deviceCode: body.device_code,
        owner: params.owner,
        intervalMs: interval * 1000,
        nextPollAt: now() + interval * 1000,
        expiresAt,
      });
      return {
        state,
        userCode: body.user_code,
        verificationUri: body.verification_uri,
        verificationUriComplete: complete,
        expiresAt,
        interval,
      };
    },

    async pollDevice(params: {
      state: unknown;
      owner: string;
    }): Promise<
      | { pending: true; interval: number }
      | { account: OpenClawIdAccount; idToken: string }
      | OpenClawIdSignInRefusal
    > {
      const state = typeof params.state === "string" ? params.state : "";
      const entry = pendingDevices.get(state);
      if (!entry || entry.owner !== params.owner || now() >= entry.expiresAt) {
        if (entry?.owner === params.owner) {
          pendingDevices.delete(state);
        }
        return refusal("state_mismatch", "sign-in expired or was already used; start again");
      }
      if (now() < entry.nextPollAt) {
        return { pending: true, interval: Math.ceil(entry.intervalMs / 1000) };
      }
      entry.nextPollAt = now() + entry.intervalMs;
      const response = await fetchJson(
        fetchImpl,
        entry.tokenEndpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: DEVICE_GRANT,
            device_code: entry.deviceCode,
            client_id: entry.clientId,
          }),
        },
        "token_exchange_failed",
      );
      if (isRefusal(response)) {
        return { pending: true, interval: Math.ceil(entry.intervalMs / 1000) };
      }
      const body = asRecord(response.body);
      if (!response.httpOk) {
        if (body.error === "authorization_pending" || body.error === "slow_down") {
          if (body.error === "slow_down") {
            entry.intervalMs += SLOW_DOWN_INCREMENT_MS;
            entry.nextPollAt = now() + entry.intervalMs;
          }
          return { pending: true, interval: Math.ceil(entry.intervalMs / 1000) };
        }
        pendingDevices.delete(state);
        return body.error === "access_denied"
          ? refusal("access_denied", "the sign-in was cancelled in OpenClaw ID")
          : body.error === "expired_token"
            ? refusal("state_mismatch", "sign-in expired; start again")
            : refusal(
                "token_exchange_failed",
                `token exchange failed with HTTP ${response.status}`,
              );
      }
      pendingDevices.delete(state);
      const idToken = typeof body.id_token === "string" ? body.id_token : "";
      const claims = decodeClaims(idToken);
      const expected = {
        issuer: entry.issuer,
        clientId: entry.clientId,
        nonce: null,
        nowMs: now(),
      };
      if (!acceptedClaims(claims, expected)) {
        return refusal("id_token_invalid", "the issuer returned an unusable ID token");
      }
      prune();
      makeRoom(held, MAX_HELD);
      held.set(tokenHash(idToken), {
        owner: entry.owner,
        issuer: entry.issuer,
        clientId: entry.clientId,
        exp: claims.exp,
      });
      return { idToken, account: accountFrom(claims) };
    },

    verifyHeld(params: {
      idToken: unknown;
      owner: string;
      issuerUrl: string;
      clientId: string;
    }): { account: OpenClawIdAccount } | OpenClawIdSignInRefusal {
      const idToken = typeof params.idToken === "string" ? params.idToken : "";
      const entry = idToken ? held.get(tokenHash(idToken)) : undefined;
      if (
        !entry ||
        entry.owner !== params.owner ||
        trimSlash(entry.issuer) !== trimSlash(params.issuerUrl) ||
        entry.clientId !== params.clientId
      ) {
        return refusal("sign_in_not_held", "this sign-in is not one this claw can reuse");
      }
      const claims = decodeClaims(idToken);
      const expected = {
        issuer: entry.issuer,
        clientId: entry.clientId,
        nonce: null,
        nowMs: now(),
      };
      if (!acceptedClaims(claims, expected)) {
        held.delete(tokenHash(idToken));
        return refusal("sign_in_not_held", "this sign-in expired; sign in again");
      }
      return { account: accountFrom(claims) };
    },

    async enrollmentCode(params: {
      discoveryUrl: string;
      idToken: unknown;
    }): Promise<{ code: string; expiresAt: number } | OpenClawIdSignInRefusal> {
      if (typeof params.idToken !== "string" || !params.idToken) {
        return refusal("malformed", "idToken is required");
      }
      const response = await fetchJson(
        fetchImpl,
        new URL("/v1/enrollment-codes", params.discoveryUrl),
        {
          method: "POST",
          headers: { authorization: `Bearer ${params.idToken}`, accept: "application/json" },
        },
        "unavailable",
      );
      if (isRefusal(response)) {
        return response;
      }
      if (response.status === 401) {
        return refusal("signed_out", "your OpenClaw ID sign-in expired; sign in again");
      }
      if (!response.httpOk) {
        return refusal("unavailable", `Discovery refused a link code (HTTP ${response.status})`);
      }
      const body = asRecord(response.body);
      if (typeof body.code !== "string" || typeof body.expires_at !== "number") {
        return refusal("unavailable", "Discovery returned no link code");
      }
      return { code: body.code, expiresAt: body.expires_at };
    },
  };
}

export type OpenClawIdSignIn = ReturnType<typeof createOpenClawIdSignIn>;
