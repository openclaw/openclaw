import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveOpenClawCrablineChannelDriverSelection } from "@openclaw/crabline";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { z } from "zod";
import {
  createQaCrablineTransportAdapter,
  createQaGatewayChild,
} from "../../../../extensions/qa-lab/api.js";
import {
  startGooglePlanObserver,
  summarizeGooglePlanWireEvents,
} from "../../../../extensions/qa-lab/src/test-support/google-ultra/google-plan-observer.mjs";
import {
  GOOGLE_PLAN_QA_PROMPT,
  GOOGLE_PLAN_QA_REPLY,
} from "../../../../extensions/qa-lab/src/test-support/google-ultra/google-plan-wire.mjs";
import type { QaGoogleUltraProof } from "../../../../extensions/qa-lab/src/test-support/google-ultra/google-ultra-proof.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { createQaScriptEvidenceWriter } from "./script-evidence.js";
import { parseQaProducerOptions } from "./script-options.js";

const SCENARIO_ID = "google-ai-ultra-oauth";
const MODEL = "google/gemini-flash-lite-latest";
const PROFILE = "google:qa-plan";
async function runMockProof(repoRoot: string): Promise<
  QaGoogleUltraProof & {
    channelTransport: "crabline:telegram";
    refreshRequests: number;
    planTurns: number;
    unexpectedRequests: number;
  }
> {
  const { seedGooglePlanGrant, startGooglePlanFixture } =
    await import("../../../../extensions/qa-lab/src/test-support/google-ultra/google-plan-fixture.js");
  const expectedReply = GOOGLE_PLAN_QA_REPLY + "-" + randomUUID();
  const fixture = await startGooglePlanFixture(expectedReply);
  let observer: Awaited<ReturnType<typeof startGooglePlanObserver>> | undefined;
  let transportScratch: string | undefined;
  let transport: Awaited<ReturnType<typeof createQaCrablineTransportAdapter>> | undefined;
  const owner = createQaGatewayChild();
  return await runQaGatewayFixture(
    async () => {
      const credential = await seedGooglePlanGrant(fixture.manifest);
      observer = await startGooglePlanObserver({
        origin: fixture.manifest.baseUrl,
        refreshToken: credential.refresh,
      });
      const preload = path.join(
        repoRoot,
        "extensions/qa-lab/src/test-support/google-ultra/google-plan-preload.mjs",
      );
      // The channel adapter records synthetic channel traffic; keep it out of the QA receipt.
      transportScratch = await fs.mkdtemp(
        path.join(resolvePreferredOpenClawTmpDir(), "qa-google-plan-channel-"),
      );
      transport = await createQaCrablineTransportAdapter({
        outputDir: transportScratch,
        selection: resolveOpenClawCrablineChannelDriverSelection({ channel: "telegram" }),
      });
      const gateway = await owner.start({
        repoRoot,
        providerMode: "mock-openai",
        transport,
        transportBaseUrl: observer.origin,
        enabledPluginIds: ["google"],
        primaryModel: MODEL,
        alternateModel: MODEL,
        controlUiEnabled: false,
        mockAuthAgentIds: [],
        fixtureAuthProfiles: { [PROFILE]: credential },
        runtimePreloads: [preload],
        runtimeEnvPatch: {
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          OPENCLAW_LIVE_GEMINI_KEY: undefined,
          ...transport.createRuntimeEnvPatch?.(),
          OPENCLAW_SKIP_CHANNELS: undefined,
          OPENCLAW_SKIP_CRON: "1",
          OPENCLAW_SKIP_GMAIL_WATCHER: "1",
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
      await transport.waitReady({ gateway, timeoutMs: 60_000 });
      const conversation = { id: "100001", kind: "direct" } as const;
      await transport.sendInbound({
        accountId: transport.accountId,
        conversation,
        senderId: conversation.id,
        text: GOOGLE_PLAN_QA_PROMPT,
      });
      const reply = await transport.waitForOutbound({
        conversation,
        textIncludes: expectedReply,
        timeoutMs: 60_000,
      });
      if (reply.text !== expectedReply) {
        throw new Error("Google plan QA did not return the exact fixture reply over Crabline");
      }
      const wire = summarizeGooglePlanWireEvents(observer.readEvents());
      return {
        channelTransport: "crabline:telegram",
        refreshedSelectedOAuthProfile: true,
        sameProfileTextTurn: true,
        ...wire,
      };
    },
    () => stopQaGatewayFixture(owner),
    () => transport?.cleanupAfterGatewayStop(),
    () => transportScratch && fs.rm(transportScratch, { recursive: true, force: true }),
    async () => {
      try {
        await observer?.close();
      } finally {
        await fixture.close();
      }
    },
  );
}

const argv = process.argv.slice(2);
const option = (key: string) => {
  const index = argv.indexOf(key);
  return index < 0 ? undefined : argv[index + 1];
};
const { artifactBase, repoRoot } = parseQaProducerOptions(argv);
const providerMode = z.enum(["mock-openai", "live-frontier"]).parse(option("--provider-mode"));
const primaryModel = providerMode === "mock-openai" ? MODEL : (option("--primary-model") ?? "");
const writer = createQaScriptEvidenceWriter({
  artifactBase,
  repoRoot,
  providerMode,
  providerId: "google",
  primaryModel,
  logFileName: "google-plan.log",
  evidenceMode: "slim",
  target: {
    id: SCENARIO_ID,
    title: "Google AI Ultra OAuth refresh and text turn",
    sourcePath: "test/e2e/qa-lab/runtime/google-ai-ultra-oauth.ts",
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
  const proof = await (async () => {
    if (providerMode === "mock-openai") {
      return await runMockProof(repoRoot);
    }
    const { proveGoogleUltraOAuthTurn } =
      await import("../../../../extensions/qa-lab/src/test-support/google-ultra/google-ultra.js");
    return await proveGoogleUltraOAuthTurn(
      { providerMode, primaryModel, repoRoot, outputDir: artifactBase },
      AbortSignal.timeout(165_000),
    );
  })();
  const proofFile = "google-plan-proof.json";
  await fs.writeFile(
    path.join(artifactBase, proofFile),
    JSON.stringify({ scenarioId: SCENARIO_ID, providerMode, ...proof }),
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
