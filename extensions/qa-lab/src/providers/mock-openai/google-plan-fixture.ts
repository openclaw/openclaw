import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import * as crabline from "@openclaw/crabline";
import { z } from "zod";
import { GOOGLE_PLAN_QA_CLIENT, GOOGLE_PLAN_TOKEN_URL } from "./google-plan-preload.mjs";

const PLAN_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const jsonPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
type PlanFixture = {
  manifest: {
    baseUrl: string;
    authorizeUrl: string;
    tokenUrl: string;
    tokenAudience: string;
    interactionsUrl: string;
  };
  close(): Promise<void>;
};

export async function startGooglePlanFixture(responseText: string): Promise<PlanFixture> {
  const start = Reflect.get(crabline, "startGooglePlanServer");
  if (typeof start !== "function") {
    throw new Error("The pinned Crabline package does not yet export startGooglePlanServer");
  }
  return await start({ tokenAudience: "google", responseText });
}

export async function seedGooglePlanGrant({
  authorizeUrl,
  baseUrl,
  tokenUrl,
  tokenAudience,
  interactionsUrl,
}: PlanFixture["manifest"]) {
  const local = new URL(baseUrl);
  if (
    local.protocol !== "http:" ||
    local.hostname !== "127.0.0.1" ||
    local.origin !== baseUrl ||
    !local.port ||
    authorizeUrl !== local.origin + "/o/oauth2/v2/auth" ||
    tokenUrl !== local.origin + "/token" ||
    interactionsUrl !== local.origin + "/v1beta/interactions:createPerUserQuota" ||
    tokenAudience !== GOOGLE_PLAN_TOKEN_URL
  ) {
    throw new Error("Crabline did not provide the expected isolated Google OAuth fixture");
  }
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const redirectUri = local.origin + "/unused-callback";
  const verifier = hash(randomUUID());
  const state = randomUUID();
  const authorize = new URL(authorizeUrl);
  authorize.search = new URLSearchParams({
    client_id: GOOGLE_PLAN_QA_CLIENT,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: hash(verifier),
    code_challenge_method: "S256",
    scope: PLAN_SCOPE,
    state,
  }).toString();
  const authorized = await fetch(authorize, {
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  const location = authorized.headers.get("location");
  if (authorized.status !== 302 || !location) {
    throw new Error("Crabline did not issue an OAuth code");
  }
  const callback = new URL(location);
  const code = callback.searchParams.get("code");
  if (
    callback.origin + callback.pathname !== redirectUri ||
    callback.searchParams.get("state") !== state ||
    !code
  ) {
    throw new Error("Crabline did not return the matching local OAuth callback");
  }
  const jwt = [
    jsonPart({ typ: "dpop+jwt", alg: "ES256", jwk: publicKey.export({ format: "jwk" }) }),
    jsonPart({
      jti: hash(code),
      htm: "POST",
      htu: GOOGLE_PLAN_TOKEN_URL,
      iat: Math.floor(Date.now() / 1000),
    }),
  ].join(".");
  const dpop =
    jwt +
    "." +
    sign("sha256", Buffer.from(jwt), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
      "base64url",
    );
  const token = await fetch(tokenUrl, {
    method: "POST",
    headers: { dpop },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: GOOGLE_PLAN_QA_CLIENT,
    }),
  });
  if (!token.ok) {
    throw new Error("Crabline did not issue the synthetic OAuth profile");
  }
  const grant = z
    .object({ refresh_token: z.string().regex(/^mock-refresh-[A-Za-z0-9_-]+$/u) })
    .safeParse(await token.json());
  if (!grant.success) {
    throw new Error("Crabline grant did not match the synthetic credential contract");
  }
  return {
    type: "oauth" as const,
    provider: "google",
    subscriptionType: "google-ai-ultra",
    access: "expired-synthetic-access",
    refresh: grant.data.refresh_token,
    expires: 1,
    dpop: {
      jwk: z
        .object({
          kty: z.literal("EC"),
          crv: z.literal("P-256"),
          x: z.string(),
          y: z.string(),
          d: z.string(),
        })
        .parse(privateKey.export({ format: "jwk" })),
    },
  };
}
