import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import {
  replyMessageInjectionTargetOwner,
  type ReplyMessageInjectionAttempt,
} from "../sessions/session-controller.contracts.js";
import {
  beginReplyMessageInjectionTarget,
  captureCurrentReplyMessageInjectionTarget,
} from "../sessions/session-controller.message-injection.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { upsertAuthProfileAsync } from "./auth-profiles/profiles.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES } from "./embedded-agent-runner/run/superseded-runtime-recovery.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { refreshPreparedModelRuntimeSnapshots } from "./prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";

const attemptPreparation = vi.hoisted(() => ({
  beforeSkills: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("./embedded-agent-runner/skill-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./embedded-agent-runner/skill-runtime.js")>();
  return {
    ...actual,
    prepareEmbeddedSkills: async (
      ...args: Parameters<typeof actual.prepareEmbeddedSkills>
    ): ReturnType<typeof actual.prepareEmbeddedSkills> => {
      await attemptPreparation.beforeSkills?.();
      return await actual.prepareEmbeddedSkills(...args);
    },
  };
});

const model = "gpt-5.5";
const backupModel = "synthetic-backup";
const profileId = "openai:default";
const revisionInstruction = "Include the verification result in your answer.";
const steerText = "Include the totals in the report.";

function configWithModelName(base: OpenClawConfig, name: string): OpenClawConfig {
  const next = structuredClone(base);
  const openai = next.models?.providers?.openai;
  assert(openai);
  for (const entry of openai.models) {
    entry.name = name;
  }
  return next;
}

async function runWithPublicationDuringPreparation(params: {
  republishEveryPreparation: boolean;
  replaceHandoff?: boolean;
  attachment?: string;
  userProfileFallback?: boolean;
  modelOnlyPrompt?: string;
  publishDuringInPlaceRetry?:
    | "silent-error"
    | "settled-tool"
    | "revision"
    | "provider-error"
    | "account-limit"
    | "direct-limit"
    | "direct-limit-superseded"
    | "direct-limit-cooldown"
    | "direct-limit-overlap"
    | "steered-limit"
    | "both-limited"
    | "second-billing"
    | "intermediate-limit"
    | "fallback";
}) {
  return await withOpenClawTestState({ label: "superseded-preparation" }, async (state) => {
    await bindSessionMcpRuntimeTestScheduler();
    if (params.publishDuringInPlaceRetry === "provider-error") {
      await state.writeJson("agents/main/agent/settings.json", {
        retry: { provider: { maxRetries: 1 } },
      });
    }
    const sessionId = "superseded-preparation";
    const intermediate = params.publishDuringInPlaceRetry === "intermediate-limit";
    const fallback = intermediate || params.publishDuringInPlaceRetry === "fallback";
    const secondBilling = params.publishDuringInPlaceRetry === "second-billing";
    const bothLimited = secondBilling || params.publishDuringInPlaceRetry === "both-limited";
    const steered = params.publishDuringInPlaceRetry === "steered-limit";
    const overlap = params.publishDuringInPlaceRetry === "direct-limit-overlap";
    const cooldown = overlap || params.publishDuringInPlaceRetry === "direct-limit-cooldown";
    const supersedeDirect =
      cooldown || params.publishDuringInPlaceRetry === "direct-limit-superseded";
    const direct = supersedeDirect || params.publishDuringInPlaceRetry === "direct-limit";
    const usageLimit =
      fallback ||
      bothLimited ||
      direct ||
      steered ||
      params.publishDuringInPlaceRetry === "account-limit";
    const accounts = new Map<string, string>();
    const accountScope = randomUUID();
    const accountKey = (name: string) => `synthetic-${name}-${accountScope}`;
    if (overlap) {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:cooling": { type: "api_key", provider: "openai", key: accountKey("cooling") },
        },
        usageStats: {
          "openai:cooling": { cooldownUntil: Date.now() + 60_000, cooldownReason: "rate_limit" },
        },
      });
    }
    const addAccount = async (name: string) => {
      const key = accountKey(name);
      accounts.set(`Bearer ${key}`, name);
      if (direct && name === "second") {
        return;
      }
      await upsertAuthProfileAsync({
        profileId: name === "first" ? profileId : `openai:${name}`,
        credential: { type: "api_key", provider: "openai", key },
        agentDir: state.agentDir(),
      });
    };
    await addAccount("first");
    if (usageLimit) {
      await addAccount("second");
    }
    if ((bothLimited && !secondBilling) || intermediate) {
      await addAccount("third");
    }
    const toolResult = {
      content: [{ type: "text", text: "synthetic tool result" }],
      ...(params.attachment ? { details: { media: { mediaUrls: [params.attachment] } } } : {}),
    };
    writeTempPlugin({
      dir: state.path("plugins"),
      id: "preparation-proof",
      filename: "index.cjs",
      manifest: { activation: { onStartup: true }, contracts: { tools: ["preparation_probe"] } },
      body: `module.exports = { id: "preparation-proof", register(api) {
        ${
          params.publishDuringInPlaceRetry === "revision"
            ? `api.on("before_agent_finalize", () => { if (!globalThis.openclawPreparationRevisionRuns) { globalThis.openclawPreparationRevisionRuns = 1; return { action: "revise", reason: ${JSON.stringify(revisionInstruction)} }; } });`
            : ""
        }
        api.registerTool({ name: "preparation_probe", label: "Preparation probe", description: "Return a synthetic record.", parameters: { type: "object", properties: {} }, execute: async () => { globalThis.openclawPreparationProbeRuns = (globalThis.openclawPreparationProbeRuns ?? 0) + 1; return ${JSON.stringify(toolResult)}; } });
      }};`,
    });
    const config = cacheRunnerConfig({
      api: "openai-responses",
      provider: "openai",
      model,
      workspaceDir: state.workspaceDir,
      pluginId: "preparation-proof",
      pluginDir: state.path("plugins", "preparation-proof"),
      apiKey: "",
      input: ["text"],
      tools: ["preparation_probe"],
      modelSettings: { params: { transport: "sse" } },
      contextWindow: 131_072,
    });
    if (direct) {
      config.models!.providers!.openai!.apiKey = accountKey("second");
    } else {
      delete config.models!.providers!.openai!.apiKey;
    }
    const fallbackModels = intermediate ? [backupModel, "synthetic-last"] : [backupModel];
    if (intermediate) {
      config.auth = { order: { openai: ["openai:second", "openai:third", profileId] } };
    }
    if (usageLimit) {
      const models = config.models!.providers!.openai!.models;
      assert(models[0]);
      for (const id of fallbackModels) {
        models.push({ ...models[0], id, name: id });
        config.agents!.defaults!.models![`openai/${id}`] = { params: { transport: "sse" } };
      }
    }
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: state.workspaceDir,
      throwOnLoadError: true,
    });
    const target = {
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
    const host = getAiTransportHost();
    const requests: Array<Record<string, unknown>> = [];
    const requestAccounts: string[] = [];
    const probe = globalThis as {
      openclawPreparationProbeRuns?: number;
      openclawPreparationRevisionRuns?: number;
    };
    probe.openclawPreparationProbeRuns = 0;
    probe.openclawPreparationRevisionRuns = 0;
    const publish = async (label: string) => {
      const next = configWithModelName(config, `GPT publication ${label}`);
      setRuntimeConfigSnapshot(next);
      await refreshPreparedModelRuntimeSnapshots(next, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });
    };
    const runId = `${sessionId}-wake`;
    let injection: ReplyMessageInjectionAttempt | undefined;
    configureAiTransportHost({
      ...host,
      requiresManagedTransport: () => true,
      buildModelFetch: () => async (input, init) => {
        const request = new Request(input, init);
        if (usageLimit) {
          const authorization = request.headers.get("authorization") ?? "";
          requestAccounts.push(accounts.get(authorization) ?? "unexpected");
        }
        const payload: unknown = await request.json();
        assert(isRecord(payload));
        requests.push(payload);
        const turn = requests.length;
        if (steered && turn === 1) {
          const active = captureCurrentReplyMessageInjectionTarget(target.sessionKey);
          assert(active && active.runId === runId);
          const queueIdentity = `${runId}:steer`;
          injection = await beginReplyMessageInjectionTarget(active, steerText, {
            queueIdentity,
            steeringTiming: "after-tool",
            waitForTranscriptCommit: true,
            isInboundUserMessage: true,
            toolAuthorityFingerprint:
              active[replyMessageInjectionTargetOwner].toolAuthorityFingerprint,
            userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
              target: { ...target, sessionEntry: undefined },
              input: { text: steerText, timestamp: 2, idempotencyKey: queueIdentity },
            }),
          });
          assert(await injection.acceptance);
        }
        const retryScript = usageLimit || params.publishDuringInPlaceRetry === "settled-tool";
        if (secondBilling && turn === 3) {
          return Response.json({ error: { message: "Insufficient credits" } }, { status: 402 });
        }
        if ((usageLimit && turn === 2) || ((bothLimited || intermediate) && turn === 3)) {
          const message =
            fallback && turn === 2
              ? "Organization-wide usage limit reached"
              : "Monthly usage limit reached";
          return new Response(JSON.stringify({ error: { message, type: "usage_limit_reached" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              ...(bothLimited || fallback || cooldown
                ? { "retry-after": overlap ? "300" : "30" }
                : {}),
            },
          });
        }
        if ((retryScript && turn === 2) || params.publishDuringInPlaceRetry === "provider-error") {
          return new Response(
            JSON.stringify({ error: { message: "synthetic overload", type: "server_error" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (params.publishDuringInPlaceRetry === "silent-error" && turn === 1) {
          return new Response(
            `data: ${JSON.stringify({
              type: "response.failed",
              response: {
                id: "response_1",
                status: "failed",
                output: [],
                error: {},
                usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 },
              },
            })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        const needsTool = retryScript && !JSON.stringify(payload).includes("function_call_output");
        return providerResponse({
          api: "openai-responses",
          model: String(payload.model),
          id: `response_${turn}`,
          messageId: `msg_${turn}`,
          text: "Children reported.",
          calls: needsTool ? [{ id: `call_${turn}`, name: "preparation_probe" }] : [],
        }).response;
      },
    });
    let preparations = 0;
    let attemptBootstraps = 0;
    attemptPreparation.beforeSkills = async () => {
      attemptBootstraps += 1;
      const refreshAt = intermediate ? 3 : 2;
      if (
        params.publishDuringInPlaceRetry &&
        (attemptBootstraps === refreshAt ||
          (attemptBootstraps > refreshAt && params.republishEveryPreparation))
      ) {
        await publish(`during retry ${attemptBootstraps}`);
        if (params.replaceHandoff) {
          const context = getAgentRunContext(runId);
          assert(context?.transcriptContinuation);
          context.transcriptContinuation = { ...context.transcriptContinuation };
        }
        if (supersedeDirect || intermediate) {
          throw new PreparedModelRuntimePublicationSupersededError("Preparation retired");
        }
      }
    };
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "preparation-proof");
    if (usageLimit) {
      registerAgentRunContext(runId, {});
    }
    try {
      const input: Parameters<typeof runEmbeddedAgent>[0] = {
        ...(params.modelOnlyPrompt
          ? { suppressNextUserMessagePersistence: true }
          : {
              userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                target: { ...target, sessionEntry: undefined },
                input: {
                  text: "Children finished.",
                  timestamp: 1,
                  idempotencyKey: `${runId}:user`,
                },
              }),
            }),
        preparedRunAdmission: admission,
        agentId: "main",
        sessionId,
        sessionKey: target.sessionKey,
        sessionTarget: target,
        agentDir: state.agentDir(),
        workspaceDir: state.workspaceDir,
        config,
        provider: "openai",
        model,
        authProfileId: overlap ? "openai:cooling" : profileId,
        authProfileIdSource:
          usageLimit && params.userProfileFallback === undefined ? "auto" : "user",
        allowAuthProfileFallback: params.userProfileFallback,
        ...(usageLimit
          ? {
              modelFallbacksOverride: fallbackModels.map((id) => `openai/${id}`),
              isFinalFallbackAttempt: false,
            }
          : {}),
        agentHarnessRuntimeOverride: "openclaw",
        modelSelectionLocked: true,
        codeModeOverride: false,
        thinkLevel: "off",
        trigger: "user",
        runId,
        timeoutMs: 60_000,
        prompt: params.modelOnlyPrompt ?? "Children finished.",
        toolsAllow: ["preparation_probe"],
        onExecutionStarted: async () => {
          preparations += 1;
          if (
            !params.publishDuringInPlaceRetry &&
            (preparations === 1 || params.republishEveryPreparation)
          ) {
            await publish(String(preparations));
          }
        },
      };
      const run = (candidate: typeof input) =>
        runEmbeddedAgent(candidate).then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error }),
        );
      let outcome = await run(input);
      if (steered) {
        expect(await injection?.outcome).toEqual({ status: "accepted" });
      }
      if (fallback || bothLimited) {
        expect(outcome.error).toMatchObject({ reason: secondBilling ? "billing" : "rate_limit" });
        expect(getAgentRunContext(runId)?.transcriptContinuation).toEqual({ unsettledTail: false });
        if (secondBilling) {
          await addAccount("third");
        }
        outcome = await run({
          ...input,
          model: backupModel,
          authProfileId: bothLimited ? "openai:third" : "openai:second",
          isFinalFallbackAttempt: !intermediate,
          suppressNextUserMessagePersistence: true,
        });
      }
      return {
        ...outcome,
        requests,
        requestAccounts,
        preparations,
        attemptBootstraps,
        toolRuns: probe.openclawPreparationProbeRuns,
      };
    } finally {
      if (usageLimit) {
        clearAgentRunContext(runId);
      }
      attemptPreparation.beforeSkills = undefined;
      admission.close();
      configureAiTransportHost(host);
      cleanupSessionResources(sessionId);
      clearEmbeddedSessionPromptStates([sessionId]);
      await clearActivePluginRegistry();
      await resetPreparedModelRuntimeSnapshotsForTest();
    }
  });
}

function userTexts(request: Record<string, unknown> | undefined): string[] {
  const input = Array.isArray(request?.input) ? request.input : [];
  return input.flatMap((item) => {
    if (!isRecord(item) || item.role !== "user") {
      return [];
    }
    const content = Array.isArray(item.content) ? item.content : [item.content];
    return content.flatMap((part) =>
      typeof part === "string"
        ? [part]
        : isRecord(part) && typeof part.text === "string"
          ? [part.text]
          : [],
    );
  });
}

it("reprepares when a publication retires the account catalog before the first request", async () => {
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
  });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(result?.payloads).toContainEqual(expect.objectContaining({ text: "Children reported." }));
  expect(preparations).toBe(2);
  expect(requests).toHaveLength(1);
  expect(userTexts(requests[0]).filter((text) => text.includes("Children finished."))).toHaveLength(
    1,
  );
}, 120_000);

it("still fails visibly when every preparation is superseded", async () => {
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: true,
  });
  expect(requests).toHaveLength(0);
  expect(preparations).toBe(MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES + 1);
  expect(error ?? result?.meta.error).toBeDefined();
}, 120_000);

it("resends an unsent model-only prompt instead of continuing from the transcript", async () => {
  const prompt = "Check the saved plan before replying.";
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
    modelOnlyPrompt: prompt,
  });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(preparations).toBe(2);
  expect(requests).toHaveLength(1);
  expect(userTexts(requests[0]).filter((text) => text.includes(prompt))).toHaveLength(1);
}, 120_000);

it("reprepares a superseded silent-error retry and completes without duplicating the user turn", async () => {
  const { result, error, requests, preparations, attemptBootstraps, toolRuns } =
    await runWithPublicationDuringPreparation({
      republishEveryPreparation: false,
      publishDuringInPlaceRetry: "silent-error",
    });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(result?.payloads).toContainEqual(expect.objectContaining({ text: "Children reported." }));
  expect(attemptBootstraps).toBe(3);
  expect(toolRuns).toBe(0);
  expect(requests).toHaveLength(2);
  expect(preparations).toBe(2);
  expect(userTexts(requests[1]).filter((text) => text.includes("Children finished."))).toHaveLength(
    1,
  );
}, 120_000);

it("reprepares a superseded in-place retry without replaying its settled tool", async () => {
  const { result, error, requests, preparations, attemptBootstraps, toolRuns } =
    await runWithPublicationDuringPreparation({
      republishEveryPreparation: false,
      publishDuringInPlaceRetry: "settled-tool",
    });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(result?.payloads).toContainEqual(expect.objectContaining({ text: "Children reported." }));
  expect(attemptBootstraps).toBe(3);
  expect(toolRuns).toBe(1);
  expect(requests).toHaveLength(3);
  expect(preparations).toBe(2);
}, 120_000);

it.each([
  { scenario: "account-limit", models: [model, model, model] },
  { scenario: "direct-limit", models: [model, model, model] },
  { scenario: "direct-limit-superseded", models: [model, model, model] },
  { scenario: "direct-limit-cooldown", models: [model, model, model] },
  { scenario: "direct-limit-overlap", models: [model, model, model] },
  { scenario: "steered-limit", models: [model, model, model] },
  { scenario: "fallback", models: [model, model, backupModel] },
  { scenario: "both-limited", models: [model, model, model, backupModel] },
  { scenario: "intermediate-limit", models: [model, model, backupModel, backupModel] },
] as const)(
  "continues a settled tool across a catalog refresh during $scenario",
  async ({ scenario, models }) => {
    const { result, error, requests, requestAccounts, toolRuns, attemptBootstraps } =
      await runWithPublicationDuringPreparation({
        republishEveryPreparation: false,
        publishDuringInPlaceRetry: scenario,
      });
    expect(error).toBeUndefined();
    expect(result?.meta.error).toBeUndefined();
    expect(requestAccounts).toEqual(["first", "first", "second", "third"].slice(0, models.length));
    expect(attemptBootstraps).toBe(scenario === "direct-limit" ? 2 : models.length);
    expect(requests.map((request) => request.model)).toEqual(models);
    expect(toolRuns).toBe(1);
    const lastRequest = requests.at(-1);
    if (scenario === "steered-limit") {
      for (const request of requests.slice(1)) {
        expect(userTexts(request).filter((text) => text.includes(steerText))).toHaveLength(1);
        expect(JSON.stringify(request).split("synthetic tool result")).toHaveLength(2);
      }
    }
    expect(JSON.stringify(lastRequest)).toContain("synthetic tool result");
    expect(
      userTexts(lastRequest).filter((text) => text.includes("Children finished.")),
    ).toHaveLength(1);
    expect(result?.payloads).toEqual([expect.objectContaining({ text: "Children reported." })]);
  },
  120_000,
);

it.each([
  "direct-limit",
  "direct-limit-superseded",
  "fallback",
  "both-limited",
  "second-billing",
] as const)(
  "keeps a pending tool attachment once during %s",
  async (scenario) => {
    const attachment = "https://example.test/result.png";
    const { result, error, requestAccounts, toolRuns } = await runWithPublicationDuringPreparation({
      republishEveryPreparation: false,
      publishDuringInPlaceRetry: scenario,
      attachment,
    });
    expect(error).toBeUndefined();
    expect(requestAccounts).toEqual(
      scenario === "both-limited" || scenario === "second-billing"
        ? ["first", "first", "second", "third"]
        : ["first", "first", "second"],
    );
    expect(toolRuns).toBe(1);
    expect(result?.payloads?.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([attachment]);
    expect(result?.meta.agentMeta?.terminalReceipt?.successfulToolNames).toContain(
      "preparation_probe",
    );
  },
  120_000,
);

it.each([true, false])(
  "respects the user-selected account's fallback policy across refresh (%s)",
  async (userProfileFallback) => {
    const { result, error, requestAccounts, toolRuns } = await runWithPublicationDuringPreparation({
      republishEveryPreparation: false,
      publishDuringInPlaceRetry: "account-limit",
      userProfileFallback,
    });
    expect(toolRuns).toBe(1);
    if (userProfileFallback) {
      expect(requestAccounts).toEqual(["first", "first", "second"]);
      expect(result?.payloads).toEqual([expect.objectContaining({ text: "Children reported." })]);
    } else {
      expect(requestAccounts).toEqual(["first", "first"]);
      expect(error).toMatchObject({ reason: "rate_limit" });
    }
  },
  120_000,
);

it("stops an intermediate account retry if another continuation replaces its handoff", async () => {
  const { error, requestAccounts, toolRuns } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
    publishDuringInPlaceRetry: "intermediate-limit",
    replaceHandoff: true,
  });
  expect(error).toMatchObject({ code: "PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED" });
  expect(requestAccounts).toEqual(["first", "first", "second"]);
  expect(toolRuns).toBe(1);
}, 120_000);

it("bounds fallback preparation without replaying the settled work", async () => {
  const { error, requestAccounts, toolRuns, attemptBootstraps } =
    await runWithPublicationDuringPreparation({
      republishEveryPreparation: true,
      publishDuringInPlaceRetry: "fallback",
    });
  expect(error).toMatchObject({ code: "PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED" });
  expect(attemptBootstraps).toBe(MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES + 2);
  expect(requestAccounts).toEqual(["first", "first"]);
  expect(toolRuns).toBe(1);
}, 120_000);

it("preserves a pending finalize revision across a retry preparation supersede", async () => {
  const { result, error, requests, attemptBootstraps } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
    publishDuringInPlaceRetry: "revision",
  });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(JSON.stringify(requests[1])).toContain(revisionInstruction);
  expect(attemptBootstraps).toBe(3);
  expect(requests).toHaveLength(2);
  expect(userTexts(requests[1]).filter((text) => text.includes("Children finished."))).toHaveLength(
    1,
  );
}, 120_000);

it("keeps the one provider retry across a runtime refresh", async () => {
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
    publishDuringInPlaceRetry: "provider-error",
  });
  expect(preparations).toBe(2);
  expect(requests).toHaveLength(2);
  expect(error ?? result?.meta.error).toBeDefined();
}, 120_000);
