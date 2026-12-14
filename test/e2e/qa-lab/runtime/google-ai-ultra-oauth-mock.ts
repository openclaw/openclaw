import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as crabline from "@openclaw/crabline";
import { z } from "zod";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { AuthProfileCredential } from "../../../../src/agents/auth-profiles/types.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { messageText, sendChat, waitForRun } from "./gateway-recovery.test-support.js";
import { startGooglePlanObserver } from "./google-ai-ultra-oauth-mock-observer.mjs";
import {
  GOOGLE_PLAN_QA_CLIENT,
  GOOGLE_PLAN_QA_PROMPT,
  GOOGLE_PLAN_QA_REPLY,
  GOOGLE_PLAN_TOKEN_URL,
} from "./google-ai-ultra-oauth-mock-preload.mjs";
import { createQaScriptEvidenceWriter } from "./script-evidence.js";
import { parseQaProducerOptions } from "./script-options.js";

const SCENARIO_ID = "google-ai-ultra-oauth-mock";
const MODEL = "google/gemini-flash-lite-latest";
const PROFILE = "google:qa-plan";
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

async function startFixture(responseText: string): Promise<PlanFixture> {
  const start = Reflect.get(crabline, "startGooglePlanServer");
  if (typeof start !== "function") {
    throw new Error("The pinned Crabline package does not yet export startGooglePlanServer");
  }
  return await start({ tokenAudience: "google", responseText });
}

async function seedFixtureGrant({
  authorizeUrl,
  baseUrl,
  tokenUrl,
  tokenAudience,
  interactionsUrl,
}: PlanFixture["manifest"]): Promise<AuthProfileCredential> {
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
    type: "oauth",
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

async function runProof(repoRoot: string) {
  const expectedReply = GOOGLE_PLAN_QA_REPLY + "-" + randomUUID();
  const fixture = await startFixture(expectedReply);
  let observer: Awaited<ReturnType<typeof startGooglePlanObserver>> | undefined;
  const owner = createQaGatewayChild();
  return await runQaGatewayFixture(
    async () => {
      const credential = await seedFixtureGrant(fixture.manifest);
      if (credential.type !== "oauth") {
        throw new Error("Expected a synthetic plan OAuth grant");
      }
      observer = await startGooglePlanObserver({
        origin: fixture.manifest.baseUrl,
        refreshToken: credential.refresh,
      });
      const preload = path.join(
        repoRoot,
        "test/e2e/qa-lab/runtime/google-ai-ultra-oauth-mock-preload.mjs",
      );
      const candidateRoot = process.env.OPENCLAW_QA_GOOGLE_PLAN_CANDIDATE_ROOT;
      const networkContainer = process.env.OPENCLAW_QA_GOOGLE_PLAN_NETWORK_CONTAINER;
      if (networkContainer && !candidateRoot)
        throw new Error("Isolated Google QA requires a candidate checkout");
      const command = candidateRoot
        ? {
            executablePath: networkContainer ? "/bin/bash" : process.execPath,
            argsPrefix: networkContainer
              ? [
                  path.join(repoRoot, "scripts/run-google-plan-candidate.sh"),
                  candidateRoot,
                  preload,
                  networkContainer,
                ]
              : [path.join(candidateRoot, "dist/index.js")],
            tempParentDir: process.env.OPENCLAW_QA_GOOGLE_PLAN_STATE_PARENT,
          }
        : undefined;
      const gateway = await owner.start({
        repoRoot,
        command,
        providerMode: "mock-openai",
        transportBaseUrl: fixture.manifest.baseUrl,
        enabledPluginIds: ["google"],
        primaryModel: MODEL,
        alternateModel: MODEL,
        controlUiEnabled: false,
        mockAuthAgentIds: [],
        fixtureAuthProfiles: { [PROFILE]: credential },
        runtimePreloads: networkContainer ? [] : [preload],
        runtimeEnvPatch: {
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          OPENCLAW_LIVE_GEMINI_KEY: undefined,
          OPENCLAW_SKIP_CHANNELS: "1",
          OPENCLAW_SKIP_CRON: "1",
          OPENCLAW_SKIP_GMAIL_WATCHER: "1",
          ...(candidateRoot
            ? {
                OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(candidateRoot, "dist/extensions"),
                OPENCLAW_DEV_SOURCE_ROOT: undefined,
                OPENCLAW_QA_STAGED_RUNTIME_ROOT: undefined,
              }
            : {}),
          OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_ORIGIN: observer.origin,
          OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_REFRESH: credential.refresh,
        },
        mutateConfig: (cfg) => ({
          ...cfg,
          models: { catalogRefresh: { enabled: false } },
          update: { checkOnStart: false },
          agents: {
            ...cfg.agents,
            defaults: { ...cfg.agents?.defaults, model: { primary: MODEL, fallbacks: [] } },
          },
          auth: {
            profiles: { [PROFILE]: { provider: "google", mode: "oauth" } },
            order: { google: [PROFILE] },
          },
        }),
      });
      const sessionKey = "agent:qa:qa-google-plan";
      const started = z
        .object({ runId: z.string(), status: z.literal("started") })
        .parse(await sendChat(gateway, sessionKey, GOOGLE_PLAN_QA_PROMPT));
      z.object({ status: z.literal("ok") }).parse(await waitForRun(gateway, started.runId));
      const history = z
        .object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) })
        .parse(await gateway.call("chat.history", { sessionKey, limit: 10 }));
      const replyVerified = history.messages.some(
        (message) => message.role === "assistant" && messageText(message) === expectedReply,
      );
      const events = observer.readEvents();
      const [challenge, refreshed, ...turns] = events;
      if (
        !replyVerified ||
        challenge !== "nonce-challenge" ||
        refreshed !== "refresh-ok" ||
        turns.length === 0 ||
        turns.some((event) => event !== "plan-turn-ok")
      ) {
        throw new Error(
          "Google plan QA expected a nonce challenge, refresh, authenticated turn and exact reply (reply verified: " +
            replyVerified +
            ")",
        );
      }
      return {
        scenarioId: SCENARIO_ID,
        replyVerified,
        refreshRequests: 2,
        planTurns: turns.length,
        unexpectedRequests: 0,
        executionBoundary: networkContainer
          ? "isolated-frozen-gateway"
          : candidateRoot
            ? "local-frozen-gateway"
            : "local-qa-gateway",
      };
    },
    () => stopQaGatewayFixture(owner),
    async () => {
      try {
        await observer?.close();
      } finally {
        await fixture.close();
      }
    },
  );
}

const { artifactBase, repoRoot } = parseQaProducerOptions(process.argv.slice(2));
const writer = createQaScriptEvidenceWriter({
  artifactBase,
  repoRoot,
  providerMode: "mock-openai",
  providerId: "google",
  primaryModel: MODEL,
  logFileName: "google-plan.log",
  evidenceMode: "slim",
  target: {
    id: SCENARIO_ID,
    title: "Google AI Ultra OAuth mock",
    sourcePath: "test/e2e/qa-lab/runtime/google-ai-ultra-oauth-mock.ts",
  },
});
function describeFailure(error: unknown): string {
  if (error instanceof AggregateError) {
    return error.errors.map(describeFailure).join("; ");
  }
  const firstLine =
    error instanceof Error ? error.message.split(String.fromCharCode(10), 1)[0] : undefined;
  return firstLine ?? "Unknown Google plan QA failure";
}

const start = Date.now();
try {
  const proof = await runProof(repoRoot);
  const candidateSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: process.env.OPENCLAW_QA_GOOGLE_PLAN_CANDIDATE_ROOT ?? repoRoot,
    encoding: "utf8",
  }).trim();
  const proofFile = "google-plan-proof.json";
  await fs.writeFile(
    path.join(artifactBase, proofFile),
    JSON.stringify({ ...proof, candidateSha }),
  );
  await writer.write({
    status: "pass",
    durationMs: Date.now() - start,
    artifacts: [{ kind: "google-plan-proof", filePath: proofFile }],
  });
} catch (error) {
  const details = describeFailure(error);
  await writer.write({ status: "fail", durationMs: Date.now() - start, details });
  process.exitCode = 1;
}
