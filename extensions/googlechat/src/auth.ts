import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import {
  getGoogleAuthTransport,
  loadGoogleAuthRuntime,
  resolveValidatedGoogleChatCredentials,
} from "./google-auth.runtime.js";

const CHAT_SCOPE = "https://www.googleapis.com/auth/chat.bot";
const CHAT_ISSUER = "chat@system.gserviceaccount.com";
const ADDON_ISSUER_PATTERN = /^service-\d+@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com$/;
const CHAT_CERTS_URL =
  "https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com";
type TimeoutConfig = ResolvedGoogleChatAccount["timeoutConfig"];

const MAX_AUTH_CACHE_SIZE = 32;
type GoogleAuthRuntime = Awaited<ReturnType<typeof loadGoogleAuthRuntime>>;
type GoogleAuthInstance = InstanceType<GoogleAuthRuntime["GoogleAuth"]>;
type OAuth2ClientInstance = InstanceType<GoogleAuthRuntime["OAuth2Client"]>;

const authCache = new Map<
  string,
  { key: string; timeoutMs: number; auth: Promise<GoogleAuthInstance> }
>();

let cachedCerts: { fetchedAt: number; certs: Record<string, string> } | null = null;
let verifyClientPromise: Promise<OAuth2ClientInstance> | null = null;

let verifyTimeoutMs: number | undefined;

async function getVerifyClient(timeoutMs: number): Promise<OAuth2ClientInstance> {
  if (verifyTimeoutMs !== timeoutMs) {
    verifyClientPromise = null;
    verifyTimeoutMs = timeoutMs;
  }
  verifyClientPromise ??= (async () => {
    const { OAuth2Client } = await loadGoogleAuthRuntime();
    const transporter = await getGoogleAuthTransport(timeoutMs);
    return new OAuth2Client({ transporter });
  })().catch((error: unknown) => {
    if (verifyTimeoutMs === timeoutMs) {
      verifyClientPromise = null;
    }
    throw error;
  });
  return await verifyClientPromise;
}

function buildAuthKey(account: ResolvedGoogleChatAccount): string {
  if (account.credentialsFile) {
    return `file:${account.credentialsFile}`;
  }
  if (account.credentials) {
    return `inline:${JSON.stringify(account.credentials)}`;
  }
  return "none";
}

async function createAuthInstance(account: ResolvedGoogleChatAccount, timeoutMs: number) {
  const [{ GoogleAuth }, transporter, credentials] = await Promise.all([
    loadGoogleAuthRuntime(),
    getGoogleAuthTransport(timeoutMs),
    resolveValidatedGoogleChatCredentials(account),
  ]);
  return new GoogleAuth({
    ...(credentials ? { credentials } : {}),
    clientOptions: { transporter },
    scopes: [CHAT_SCOPE],
  });
}

function getAuthInstance(account: ResolvedGoogleChatAccount): Promise<GoogleAuthInstance> {
  const { accountId } = account;
  const key = buildAuthKey(account);
  const timeoutMs = resolveTimeoutMs(
    "plugin.googlechat.auth-request",
    30_000,
    account.timeoutConfig,
  );
  const cached = authCache.get(accountId);
  if (cached?.key === key && cached.timeoutMs === timeoutMs) {
    return cached.auth;
  }
  const auth = createAuthInstance(account, timeoutMs).catch((error: unknown) => {
    if (authCache.get(accountId)?.auth === auth) {
      authCache.delete(accountId);
    }
    throw error;
  });
  authCache.set(accountId, { key, timeoutMs, auth });
  pruneMapToMaxSize(authCache, MAX_AUTH_CACHE_SIZE);
  return auth;
}

export async function getGoogleChatAccessToken(
  account: ResolvedGoogleChatAccount,
): Promise<string> {
  const auth = await getAuthInstance(account);
  const client = await auth.getClient();
  const access = await client.getAccessToken();
  const token = typeof access === "string" ? access : access?.token;
  if (!token) {
    throw new Error("Missing Google Chat access token");
  }
  return token;
}

async function fetchChatCerts(cfg: TimeoutConfig): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && now - cachedCerts.fetchedAt < 10 * 60 * 1000) {
    return cachedCerts.certs;
  }
  const timeoutMs = resolveTimeoutMs("plugin.googlechat.cert-fetch", 30_000, cfg);
  const { response, release } = await fetchWithSsrFGuard({
    url: CHAT_CERTS_URL,
    auditContext: "googlechat.auth.certs",
    timeoutMs,
  });
  try {
    if (!response.ok) {
      throw new Error(`Failed to fetch Chat certs (${response.status})`);
    }
    const certs = await readProviderJsonResponse<Record<string, string>>(
      response,
      "Google Chat cert fetch failed",
      { chunkTimeoutMs: timeoutMs },
    );
    cachedCerts = { fetchedAt: now, certs };
    return certs;
  } finally {
    await release();
  }
}

export type GoogleChatAudienceType = "app-url" | "project-number";

export async function verifyGoogleChatRequest(params: {
  cfg?: TimeoutConfig;
  bearer?: string | null;
  audienceType?: GoogleChatAudienceType | null;
  audience?: string | null;
  expectedAddOnPrincipal?: string | null;
}): Promise<{ ok: boolean; reason?: string }> {
  const bearer = params.bearer?.trim();
  if (!bearer) {
    return { ok: false, reason: "missing token" };
  }
  const audience = params.audience?.trim();
  if (!audience) {
    return { ok: false, reason: "missing audience" };
  }
  const audienceType = params.audienceType ?? null;

  if (audienceType !== "app-url" && audienceType !== "project-number") {
    return { ok: false, reason: "unsupported audience type" };
  }
  try {
    const verifyClient = await getVerifyClient(
      resolveTimeoutMs("plugin.googlechat.auth-request", 30_000, params.cfg),
    );
    if (audienceType === "app-url") {
      const ticket = await verifyClient.verifyIdToken({
        idToken: bearer,
        audience,
      });
      const payload = ticket.getPayload();
      const email = normalizeLowercaseStringOrEmpty(payload?.email ?? "");
      if (!payload?.email_verified) {
        return { ok: false, reason: "email not verified" };
      }
      if (email === CHAT_ISSUER) {
        return { ok: true };
      }
      if (!ADDON_ISSUER_PATTERN.test(email)) {
        return { ok: false, reason: `invalid issuer: ${email}` };
      }
      const expectedAddOnPrincipal = normalizeLowercaseStringOrEmpty(
        params.expectedAddOnPrincipal ?? "",
      );
      if (!expectedAddOnPrincipal) {
        return { ok: false, reason: "missing add-on principal binding" };
      }
      const tokenPrincipal = normalizeLowercaseStringOrEmpty(payload?.sub ?? "");
      if (!tokenPrincipal || tokenPrincipal !== expectedAddOnPrincipal) {
        return {
          ok: false,
          reason: `unexpected add-on principal: ${tokenPrincipal || "<missing>"}`,
        };
      }
      return { ok: true };
    }
    const certs = await fetchChatCerts(params.cfg);
    await verifyClient.verifySignedJwtWithCertsAsync(bearer, certs, audience, [CHAT_ISSUER]);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "invalid token" };
  }
}
