import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withTestTimeout } from "../../test/helpers/promise.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { loadBundledPluginPublicArtifactModuleSync } from "../plugins/public-surface-loader.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { resolveAgentSkillsRoot } from "../skills/loading/skill-paths.js";
import { shareCoreWithWorkshopPluginForTest } from "../skills/test-support/workshop-plugin.test-support.js";
import { createExperienceReviewCandidate } from "../skills/test-support/workshop-review-candidate.test-support.js";
import { listWorkshopChanges } from "../skills/workshop-changes/changes.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { createStartupGate } from "./server-startup-state.test-support.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

type ProviderRequest = {
  input?: Array<{ role?: string; content?: Array<{ text?: string }> | string }>;
  tools?: Array<{ name?: string }>;
};

// A 1x1 PNG the later reply delivers, so chat.send enriches that reply with display media.
const CHART_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function withResponsesProvider(
  handle: (body: string, response: ServerResponse) => void | Promise<void>,
  run: (baseUrl: string, errors: unknown[]) => Promise<void>,
) {
  const provider = createTrackedProvider((body, response, request) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    return handle(body, response);
  });
  try {
    await run(await provider.listen(), provider.errors);
  } finally {
    await provider.close();
  }
}

const GATEWAY_ENV = {
  OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_CANVAS_HOST: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  OPENCLAW_SKIP_PROVIDERS: "1",
  // The skill-workshop plugin is bundled; plugins.allow keeps every other one off.
  OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
};

/** Runs one review through the skill-workshop plugin the Gateway loaded, in its own call scope. */
async function runLoadedWorkshopReview(
  candidate: Awaited<ReturnType<typeof createExperienceReviewCandidate>>,
): Promise<void> {
  const registry = getActivePluginRegistry();
  const record = registry?.plugins.find((plugin) => plugin.id === "skill-workshop");
  const instance = record ? getPluginInstance(record) : undefined;
  if (!registry || !instance) {
    throw new Error("The Gateway did not load the skill-workshop plugin.");
  }
  // The plugin's public `api` artifact, loaded like core loads bundled public surfaces.
  const { runSkillExperienceReview } = loadBundledPluginPublicArtifactModuleSync<{
    runSkillExperienceReview: (params: typeof candidate) => Promise<void>;
  }>({ dirName: "skill-workshop", artifactBasename: "api.js" });
  await instance.runInRegistry(registry, () => runSkillExperienceReview(candidate));
}

// The Gateway loads the bundled skill-workshop plugin; it must share this test's core.
beforeAll(shareCoreWithWorkshopPluginForTest);

describe("Gateway automatic Workshop learning", () => {
  it(
    "sends one review request and stops on a provider TPM rate limit",
    { timeout: 60_000 },
    async () => {
      const state = await createOpenClawTestState({
        prefix: "openclaw-workshop-review-rate-limit-",
        env: GATEWAY_ENV,
      });
      let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
      const requests: string[] = [];
      const recentEvidence =
        "RECENT_VERIFIED_PROCEDURE: confirm the public generation matches the release.";
      const startup = createStartupGate();
      const recovery = await import("./session-restart-resume.js");
      using recoverySpy = vi.spyOn(recovery, "resumeMarkedSessions");
      recoverySpy.mockImplementation(async ({ onPrepared }) => {
        await startup.run();
        await onPrepared?.();
      });
      try {
        await withResponsesProvider(
          (body, response) => {
            requests.push(body);
            response.writeHead(429, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                error: {
                  message: "Rate limit reached on tokens per min (TPM). Try again later.",
                  type: "tokens",
                  code: "rate_limit_exceeded",
                },
              }),
            );
          },
          async (baseUrl, providerErrors) => {
            const candidate = await createExperienceReviewCandidate(
              "http-tpm-limit",
              [{ role: "user", content: recentEvidence, timestamp: 1 }],
              {
                workspaceDir: state.workspaceDir,
                modelId: "gpt-workshop-rate-limit-test",
                baseUrl,
                apiKey: "synthetic-workshop-provider-key",
              },
            );
            candidate.config.agents!.defaults!.models![
              "openai/gpt-workshop-rate-limit-test"
            ]!.params = {
              transport: "sse",
              openaiWsWarmup: false,
            };
            const token = "isolated-workshop-rate-limit-token";
            candidate.config.gateway = { auth: { mode: "token", token } };
            candidate.config.plugins = {
              ...candidate.config.plugins,
              enabled: true,
              allow: [...(candidate.config.plugins?.allow ?? []), "skill-workshop"],
              slots: { memory: "none" },
            };
            candidate.config.meta = { migrations: { skillWorkshopPlugin: true } };
            const { kernel } = await captureGatewayKernel(async () => {
              gateway = await startGatewayWithClient({
                cfg: candidate.config,
                configPath: state.configPath,
                token,
                scopes: ["operator.admin", "operator.read", "operator.write"],
              });
            });
            await startup.entered;
            startup.release();
            await kernel.startupMethodsReady;
            await expect(runLoadedWorkshopReview(candidate)).rejects.toThrow(/rate limit/i);

            // The review sends the conversation as the session's own request (#200545) and
            // makes no retry after the provider's rate limit.
            expect(providerErrors).toEqual([]);
            expect(requests).toHaveLength(1);
            expect(requests[0]).toContain(recentEvidence);
          },
        );
      } finally {
        startup.release();
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "Workshop rate-limit proof cleanup" });
        }
        await state.cleanup();
      }
    },
  );

  it(
    "patches a learned skill through skill_workshop while a later reply in the source chat gains display media",
    { timeout: 150_000 },
    async () => {
      const state = await createOpenClawTestState({
        prefix: "openclaw-gateway-workshop-learning-",
        env: GATEWAY_ENV,
      });
      let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
      const reviewRequests: ProviderRequest[] = [];
      const reviewStarted = createDeferred();
      const releaseReview = createDeferred();
      let reviewActions: Array<{ name: string; args: Record<string, unknown> }> = [];
      let foregroundRequests = 0;
      const laterMessage = "LATER_MEDIA_FOLLOW_UP: send the chart.";
      const laterReplyText = "Here is the chart.";
      const laterRequests: ProviderRequest[] = [];
      const outsideFile = path.join(state.workspaceDir, "operator-owned.txt");
      const outsideContent = "OUTSIDE_WORKSHOP_SENTINEL_MUST_NOT_ENTER_REVIEW\n";
      const oldRule = "Declare publication complete when the health check is green.";
      const newRule =
        "Declare publication complete only when the public generation matches the release.";
      const originalSkill = `---
name: map-publication
description: Publish map generations and verify public routing.
---
# Map publication

Read references/activation.md before publishing.
${oldRule}

${Array.from({ length: 180 }, (_, index) => `Tile family ${index}: preserve its independent regional routing requirement during release verification.`).join("\n")}

Retain the distinct rollback procedure after verifying the previous public generation.`;
      const originalSupport = `# Activation\n\n${oldRule}\nKeep the activation receipt until verification completes.\n`;
      try {
        await fs.writeFile(outsideFile, outsideContent);
        await fs.writeFile(path.join(state.workspaceDir, "chart.png"), CHART_PNG);
        await Promise.all(
          Array.from({ length: 9 }, (_, index) =>
            fs.writeFile(
              path.join(state.workspaceDir, `receipt-${index + 1}.txt`),
              `Release step ${index + 1}: ${index === 8 ? "public generation matches the submitted release" : "accepted"}.\n`,
            ),
          ),
        );
        await withResponsesProvider(
          async (body, response) => {
            const payload = JSON.parse(body) as ProviderRequest;
            if (
              payload.input?.some(
                (item) =>
                  item.role === "user" &&
                  (typeof item.content === "string"
                    ? item.content.includes(laterMessage)
                    : item.content?.some((part) => part.text?.includes(laterMessage))),
              ) &&
              !body.includes("Background skill review")
            ) {
              laterRequests.push(payload);
              writeOpenAiResponsesText(response, {
                text: `${laterReplyText}\nMEDIA:./chart.png`,
                messageId: "later_media_done",
                responseId: "later_media_done",
              });
              return;
            }
            if (foregroundRequests < 10) {
              foregroundRequests += 1;
              if (foregroundRequests < 10) {
                writeToolCall(
                  response,
                  "read",
                  {
                    path: `receipt-${foregroundRequests}.txt`,
                  },
                  10,
                  10,
                );
              } else {
                writeOpenAiResponsesText(response, {
                  text: "Verified all receipts. Public generation matches the release; health alone was insufficient.",
                  messageId: "foreground_done",
                  responseId: "foreground_done",
                });
              }
              return;
            }
            reviewRequests.push(payload);
            if (reviewRequests.length === 1) {
              reviewStarted.resolve();
              await releaseReview.promise;
            }
            const next = reviewActions[reviewRequests.length - 1];
            if (next) {
              writeToolCall(response, next.name, next.args, 10, 10);
            } else {
              writeOpenAiResponsesText(response, {
                text: "NO_REPLY",
                messageId: "review_done",
                responseId: "review_done",
              });
            }
          },
          async (baseUrl, providerErrors) => {
            const provider = buildMockOpenAiResponsesProvider(baseUrl, "workshop-learning");
            const token = "isolated-workshop-learning-token";
            const config = {
              agents: {
                defaults: {
                  workspace: state.workspaceDir,
                  skipBootstrap: true,
                  model: { primary: provider.modelRef },
                  models: {
                    [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
                  },
                },
              },
              gateway: { auth: { mode: "token", token } },
              models: { mode: "replace", providers: { [provider.providerId]: provider.config } },
              plugins: {
                enabled: true,
                allow: ["skill-workshop"],
                slots: { memory: "none" },
                entries: { "skill-workshop": { config: { autonomous: { mode: "auto" } } } },
              },
              meta: { migrations: { skillWorkshopPlugin: true } },
              tools: { profile: "coding" },
              skills: { load: { watch: false } },
            } satisfies OpenClawConfig;
            const workshop = resolveAgentSkillsRoot({
              config,
              agentId: "main",
              dirName: "workshop-skills",
            });
            const skillFile = path.join(workshop, "map-publication", "SKILL.md");
            const supportFile = path.join(path.dirname(skillFile), "references/activation.md");
            await fs.mkdir(path.dirname(supportFile), { recursive: true });
            await fs.writeFile(skillFile, originalSkill);
            await fs.writeFile(supportFile, originalSupport);
            const reason = "require the public generation to match the release";
            // The review sends the session's tool list, where skill_workshop sits behind the
            // tool catalog.
            const workshopCall = (action: string, args: Record<string, unknown> = {}) => ({
              name: "dispatch_action",
              args: { id: "skill_workshop", args: { action, name: "map-publication", ...args } },
            });
            const patch = { old_text: oldRule, new_text: newRule, reason };
            reviewActions = [
              workshopCall("view"),
              workshopCall("patch", patch),
              workshopCall("patch", { ...patch, file_path: "references/activation.md" }),
            ];
            const { kernel } = await captureGatewayKernel(async () => {
              gateway = await startGatewayWithClient({
                cfg: config,
                configPath: state.configPath,
                token,
                scopes: ["operator.admin", "operator.read", "operator.write"],
              });
            });
            await kernel.startupMethodsReady;
            const sessionKey = "agent:main:workshop-learning-proof";
            const accepted = await gateway!.client.request<{ runId: string; status: string }>(
              "agent",
              {
                sessionKey,
                message:
                  "Check the nine release receipts individually. For future map publications, correct the reusable procedure: a green health check is insufficient; confirm the public generation matches the release.",
                deliver: false,
                idempotencyKey: randomUUID(),
              },
            );
            expect(accepted.status).toBe("accepted");
            const completed = await gateway!.client.request<{ status: string }>(
              "agent.wait",
              { runId: accepted.runId, timeoutMs: 45_000 },
              { timeoutMs: 50_000 },
            );
            expect(completed.status).toBe("ok");
            expect(foregroundRequests).toBe(10);
            const scope = {
              agentId: "main",
              sessionKey,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            };
            const sourceEntry = loadSessionEntry(scope);
            if (!sourceEntry) {
              throw new Error("The completed foreground session is missing.");
            }
            const source = { ...scope, sessionId: sourceEntry.sessionId };
            const originalTranscript = loadTranscriptEventsSync(source);
            await withTestTimeout(
              reviewStarted.promise,
              45_000,
              "The idle Workshop review did not reach the provider.",
            );
            try {
              // A later chat.send turn whose reply delivers media; its completion rewrites
              // that reply in place with display-only media while the review is running.
              const later = await gateway!.client.request<{ runId: string }>("chat.send", {
                sessionKey,
                message: laterMessage,
                idempotencyKey: randomUUID(),
              });
              const laterCompleted = await gateway!.client.request<{ status: string }>(
                "agent.wait",
                { runId: later.runId, timeoutMs: 30_000 },
                { timeoutMs: 35_000 },
              );
              expect(laterCompleted.status).toBe("ok");
              expect(laterRequests).toHaveLength(1);
              expect(reviewRequests).toHaveLength(1);
              await expect
                .poll(() => JSON.stringify(loadTranscriptEventsSync(source)), {
                  timeout: 10_000,
                  interval: 100,
                })
                .toContain(`"openclawDisplayContent":[{"type":"text","text":"${laterReplyText}"}`);
              // Chat history still shows the delivered image after the in-place rewrite.
              const history = await gateway!.client.request<{ messages: unknown[] }>(
                "chat.history",
                { sessionKey },
              );
              expect(JSON.stringify(history.messages.at(-1))).toContain("artifact_managed_image_");
            } finally {
              releaseReview.resolve();
            }
            await expect
              .poll(() => JSON.stringify(loadTranscriptEventsSync(source)), {
                timeout: 80_000,
                interval: 100,
              })
              .toContain("💾 Learned:");
            const outside = await fs.readFile(outsideFile, "utf8");
            const finalTranscript = loadTranscriptEventsSync(source);
            const changes = await listWorkshopChanges("main");
            expect(providerErrors).toEqual([]);
            expect(reviewRequests).toHaveLength(reviewActions.length + 1);
            expect(outside).toBe(outsideContent);
            for (const reviewRequest of reviewRequests) {
              const evidence = JSON.stringify(reviewRequest);
              expect(evidence).not.toContain(outsideContent.trim());
            }
            for (const { file, original } of [
              { file: skillFile, original: originalSkill },
              { file: supportFile, original: originalSupport },
            ]) {
              expect(await fs.readFile(file, "utf8")).toBe(original.replace(oldRule, newRule));
            }
            expect(changes).toHaveLength(2);
            expect(changes.every((change) => change.actor === "review")).toBe(true);
            expect(finalTranscript.slice(0, originalTranscript.length)).toEqual(originalTranscript);
            const notice = JSON.stringify(finalTranscript.slice(originalTranscript.length));
            expect(notice).toContain(`updated \`map-publication\` (${reason})`);
            expect(notice).toContain('Say \\"undo\\" to revert this skill change.');
          },
        );
      } finally {
        releaseReview.resolve();
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "Workshop learning proof cleanup" });
        }
        await state.cleanup();
      }
    },
  );
});
