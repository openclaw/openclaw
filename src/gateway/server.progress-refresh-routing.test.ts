import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store-runtime.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover-error.js";
import { AgentHarnessPreflightError } from "../agents/harness/errors.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../agents/harness/registry.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../agents/harness/transcript-visibility.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import * as runtimePlugins from "../agents/runtime-plugins.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
  trimSessionTranscriptForManualCompact,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { getCurrentSessionControllerOwner } from "../sessions/session-controller.context.js";
import { markOriginalSourceReplyDelivered } from "../sessions/session-controller.original-reply.js";
import { resetSessionControllerStateForTest } from "../sessions/session-lifecycle-admission.test-support.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { progressCardStore } from "./progress-card-store.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { goalAgentResult } from "./server.chat-goal.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import {
  bindSessionRowProjection,
  getSessionRowProjection,
} from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import {
  createGatewaySuiteHarness,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { getTestPluginRegistry } from "./test-helpers.plugin-registry.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";

const runEmbeddedAgent = vi.spyOn(embeddedAgent, "runEmbeddedAgent");
installGatewayTestHooks({ scope: "suite" });
const dirs = createTempDirTracker();
const sessionKey = "agent:main:main";
let sessionId: string;
const primary = "anthropic/claude-sonnet-4-6";
const backup = "openai/gpt-4o";
const client: GatewayClient = {
  connId: "refresh-routing-ui",
  connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
};
let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
let context: GatewayRequestContext;
let storePath: string;
const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath });
const routes: string[] = [];
let rejectRefresh = false;
let refreshTools = false;
let failureReason: "model_not_found" | "rate_limit" = "model_not_found";

beforeAll(async () => {
  harness = await createGatewaySuiteHarness();
});
afterAll(async () => {
  await harness.close();
});
beforeEach(async () => {
  sessionId = randomUUID();
  failureReason = "model_not_found";
  storePath = path.join(dirs.make("openclaw-refresh-routing-"), "sessions.json");
  testState.sessionStorePath = storePath;
  testState.agentConfig = { model: { primary, fallbacks: [backup] } };
  await writeSessionStore({
    entries: { main: { sessionId, updatedAt: Date.now(), status: "done" } },
  });
  await prepareGatewayReplyRuntimeForTest({ force: true });
  context = createDirectChatContext({ getRuntimeConfig });
  context.resolveGatewayContext = () => context;
  const projection = await createSessionRowProjection({
    cfg: getRuntimeConfig(),
    getConfig: getRuntimeConfig,
    context,
  });
  bindSessionRowProjection(context, () => projection);
  gatewayReplyMock.mockImplementation(getReplyFromConfig);
  routes.length = 0;
  rejectRefresh = false;
  refreshTools = false;
  runEmbeddedAgent.mockReset();
  runEmbeddedAgent.mockImplementation(async (params) => {
    const { provider, model } = params;
    if (!provider || !model) {
      throw new Error("Expected a resolved Gateway route");
    }
    routes.push(`${provider}/${model}`);
    if (params.inputProvenance?.sourceTool === "progress_card_refresh") {
      await params.userTurnTranscriptRecorder?.persistApproved();
      if (rejectRefresh) {
        throw new FailoverError("Synthetic route unavailable", {
          reason: "model_not_found",
          provider,
          model,
        });
      }
      if (refreshTools) {
        const messages: AgentMessage[] = [
          makeAgentAssistantMessage({
            provider,
            model,
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                id: "refresh-read",
                name: "read",
                arguments: { path: "STATUS.md" },
              },
            ],
          }),
          {
            role: "toolResult",
            toolCallId: "refresh-read",
            toolName: "read",
            timestamp: 0,
            content: [{ type: "text", text: "x".repeat(72 * 1024) }],
            isError: false,
          },
        ];
        for (const message of messages) {
          await appendTranscriptMessage(scope(), {
            message: projectAgentHarnessTranscriptMessageForDisplay({
              message,
              hidden: false,
              inputProvenance: params.inputProvenance,
              runId: params.runId,
            }),
          });
        }
      }
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: "NO_REPLY",
          display: false,
          provider,
          model,
          stopReason: "stop",
          __openclaw: { runId: params.runId },
        },
      });
      await progressCardStore.put(sessionKey, { markdown: "Checked" }, "main");
      const operation = getCurrentSessionControllerOwner();
      if (!operation || !markOriginalSourceReplyDelivered(operation)) {
        throw new Error("Missing progress delivery owner");
      }
    } else if (provider === "anthropic") {
      throw new FailoverError("Synthetic missing primary", {
        reason: failureReason,
        provider,
        model,
      });
    } else {
      await params.userTurnTranscriptRecorder?.persistApproved();
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Work completed" }],
          provider,
          model,
          stopReason: "stop",
          __openclaw: { runId: params.runId },
        },
      });
    }
    const reply = goalAgentResult(
      sessionId,
      params.inputProvenance?.sourceTool === "progress_card_refresh" ? "NO_REPLY" : "Done",
    );
    return {
      ...reply,
      meta: { ...reply.meta, agentMeta: { ...reply.meta.agentMeta, provider, model } },
    };
  });
});
afterEach(async () => {
  expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
  resetSessionControllerStateForTest();
  getSessionRowProjection(context)?.dispose();
  for (const dir of dirs.dirs) {
    await releaseGatewaySessionStoreFixture(dir);
  }
  dirs.cleanup();
  gatewayReplyMock.mockReset();
  runEmbeddedAgent.mockReset();
}, 31_000);
async function rpc(method: "chat.send" | "progressCard.refresh", params: Record<string, unknown>) {
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({
    req: { type: "req", id: "refresh-routing-rpc", method, params },
    context,
    client,
    respond,
    isWebchatConnect: () => true,
  });
  return respond;
}
async function drain() {
  expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
}
async function completeFallback(selected = primary) {
  const { createHistoryEventHandler, subscribeAgentEvents } =
    await import("./server-chat.agent-events.test-helpers.js");
  const events = subscribeAgentEvents(await createHistoryEventHandler(context));
  onTestFinished(async () => {
    await events();
  });
  await rpc("chat.send", { sessionKey, message: "Do the work", idempotencyKey: randomUUID() });
  await drain();
  expect(routes).toEqual([selected, backup]);
  const lastRunId = runEmbeddedAgent.mock.calls.at(-1)?.[0].runId;
  expect(lastRunId).toBeTruthy();
  await events.drain();
  await vi.waitFor(() => expect(loadSessionEntry(scope())?.status).toBe("done"), { timeout: 3000 });
  expect(loadSessionEntry(scope())).toMatchObject({
    status: "done",
    lastRunId,
    fallbackNotice: { selectedModel: selected, activeModel: backup },
  });
  routes.length = 0;
  await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
}

describe("progress refresh routing through Gateway", () => {
  it.each([
    { boundary: "user", count: 6, tools: false },
    { boundary: "hidden assistant", count: 6, tools: false },
    { boundary: "hidden assistant", count: 1, tools: false },
    { boundary: "user", count: 6, tools: true },
  ])(
    "retains fallback evidence for $count refreshes (tools=$tools) until a $boundary boundary",
    async ({ boundary, count, tools }) => {
      refreshTools = tools;
      await completeFallback();
      const before = loadSessionEntry(scope());
      for (let i = 0; i < count; i++) {
        await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
        await drain();
        expect(routes, "Refresh " + (i + 1)).toEqual(Array(i + 1).fill(backup));
      }
      expect(loadSessionEntry(scope())?.fallbackNotice).toEqual(before?.fallbackNotice);
      await appendTranscriptMessage(scope(), {
        message:
          boundary === "user"
            ? { role: "user", content: "Another question" }
            : {
                role: "assistant",
                content: "Hidden ordinary answer",
                display: false,
                provider: "openai",
                model: "gpt-4o",
                stopReason: "stop",
                __openclaw: { runId: before?.lastRunId },
              },
      });
      routes.length = 0;
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect(routes).toEqual([]);
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
    },
    60_000,
  );
  it.each([
    { type: "compaction", summary: "Earlier context" },
    { type: "custom_message" },
    { type: "custom", data: {} },
    { type: "custom", appendMode: "side", data: {} },
    { type: "custom_message", appendMode: "side" },
    { type: "label", appendMode: "side", label: "work" },
    { type: "session_info", appendMode: "side", name: "work" },
  ])(
    "retains a seventh Refresh after $type ($appendMode)",
    async (marker) => {
      await completeFallback();
      for (let index = 0; index < 7; index++) {
        if (index === 6) {
          expect(
            await appendTranscriptEvent(
              scope(),
              {
                ...marker,
                id: "marker",
                parentId: null,
                customType: "run-failed-before-reply",
                display: true,
                content: "Notice",
                details: { runId: "notice" },
              },
              { appendIntent: "active-branch" },
            ),
          ).toBe(true);
          await waitForSessionTranscriptProjection(scope());
        }
        await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
        await drain();
        expect(routes).toEqual(Array(index + 1).fill(backup));
      }
    },
    60000,
  );
  it.each(["unprofiled", "revoked", "valid"])(
    "uses only the active fallback account after a profiled primary (%s)",
    async (mode) => {
      const agentDir = resolveAgentDir(getRuntimeConfig(), "main");
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:p1": { type: "api_key", provider: "anthropic", key: "synthetic-primary" },
            "openai:available": { type: "api_key", provider: "openai", key: "synthetic-backup" },
          },
        },
        agentDir,
      );
      onTestFinished(() => saveAuthProfileStore({ version: 1, profiles: {} }, agentDir));
      testState.agentConfig = {
        model: { primary: primary + "@anthropic:p1", fallbacks: [backup] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await completeFallback();
      expect(runEmbeddedAgent.mock.calls[0]?.[0].authProfileId).toBe("anthropic:p1");
      if (mode !== "unprofiled") {
        testState.agentConfig = {
          model: {
            primary: primary + "@anthropic:p1",
            fallbacks: [backup + "@openai:" + (mode === "valid" ? "available" : "removed")],
          },
        };
        await prepareGatewayReplyRuntimeForTest({ force: true });
        await patchSessionEntryCore(scope(), () => ({
          authProfileOverride: "openai:available",
          authProfileOverrideSource: "user",
        }));
      }
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect(routes).toEqual(mode === "revoked" ? [] : [backup]);
      if (mode === "revoked") {
        expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
          details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        });
      } else {
        const run = runEmbeddedAgent.mock.calls.at(-1)?.[0];
        expect(run?.authProfileId).not.toBe("anthropic:p1");
        if (mode === "valid") {
          expect(run?.authProfileId).toBe("openai:available");
        }
        expect(run?.preparedModelProfile?.modelProfile.resolved.context).toMatchObject({
          providerId: "openai",
          canonicalModelId: "gpt-4o",
        });
      }
    },
  );
  it.each(["configured", "operator denied", "removed", "selection revoked"])(
    "uses current fallback policy for a completed backup (%s)",
    async (scenario) => {
      testState.agentConfig = {
        model: { primary, fallbacks: [backup] },
        modelPolicy: { allow: [primary] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await completeFallback();
      if (scenario === "operator denied") {
        const operatorAuthority = createTestOperatorAuthority({
          profileId: "primary-only",
          scopes: ["operator.read", "operator.write"],
          modelPolicy: prepareOperatorModelPolicy({
            cfg: getRuntimeConfig(),
            policy: { allow: [primary] },
          }),
        });
        gatewayReplyMock.mockImplementation((ctx, options, cfg) =>
          getReplyFromConfig(ctx, { ...options, operatorAuthority }, cfg),
        );
      } else if (scenario !== "configured") {
        testState.agentConfig = {
          model: { primary, fallbacks: scenario === "removed" ? [] : [backup] },
          modelPolicy: { allow: scenario === "removed" ? [primary, backup] : [backup] },
        };
        await prepareGatewayReplyRuntimeForTest({ force: true });
      }
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect(routes).toEqual(scenario === "configured" ? [backup] : []);
      const replay = await rpc("progressCard.refresh", request);
      if (scenario === "configured") {
        expect(replay.mock.calls[0]?.[0]).toBe(true);
      } else {
        expect(replay.mock.calls[0]?.[2]).toMatchObject({
          details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        });
      }
    },
  );
  it.each([true, false])(
    "preserves only retained fallback evidence after manual trim (retained=%s)",
    async (retained) => {
      await completeFallback();
      for (let i = 0; i < 6; i++) {
        await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
        await drain();
      }
      expect(routes).toEqual(Array(6).fill(backup));
      const before = await progressCardStore.get(sessionKey, "main");
      const history = await loadTranscriptEvents(scope());
      const { readSessionTranscriptTerminalModel } =
        await import("../sessions/transcript-terminal-model.js");
      const answer = history.findIndex(
        (event) => readSessionTranscriptTerminalModel(event)?.model === "gpt-4o",
      );
      expect(answer).toBeGreaterThan(1);
      expect(
        await trimSessionTranscriptForManualCompact(scope(), {
          maxLines: history.length - answer + (retained ? 1 : 0),
        }),
      ).toMatchObject({ compacted: true });
      const kept = await loadTranscriptEvents(scope());
      expect(
        kept.some((event) => readSessionTranscriptTerminalModel(event)?.model === "gpt-4o"),
      ).toBe(retained);
      routes.length = 0;
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual(retained ? [backup] : []);
      expect((await progressCardStore.get(sessionKey, "main"))?.revision).toBe(
        before!.revision + Number(retained),
      );
    },
    60000,
  );
  it.each([true, false])(
    "checks the recorded winner after changing the primary (eligible=%s)",
    async (eligible) => {
      await completeFallback();
      const pin = {
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "auto" as const,
        modelOverrideFallbackOriginProvider: "anthropic",
        modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      };
      await patchSessionEntryCore(scope(), () => pin);
      testState.agentConfig = {
        model: { primary: "anthropic/claude-opus-4-6", fallbacks: eligible ? [backup] : [] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual(eligible ? [backup] : []);
      expect(loadSessionEntry(scope())).toMatchObject({
        ...pin,
        fallbackNotice: { selectedModel: primary, activeModel: backup },
      });
      expect((await progressCardStore.get(sessionKey, "main"))?.revision).toBe(eligible ? 2 : 1);
    },
  );
  it("keeps the completed route when metadata precedes the first Refresh", async () => {
    await completeFallback();
    await appendTranscriptEvent(
      scope(),
      { type: "custom", customType: "metadata", id: "before-first", parentId: null, data: {} },
      { appendIntent: "active-branch" },
    );
    await waitForSessionTranscriptProjection(scope());
    for (let i = 0; i < 6; i++) {
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual(Array(i + 1).fill(backup));
    }
  }, 60000);
  it("revalidates the winning backup of a non-default chat pin", async () => {
    const pin = {
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-6",
      modelOverrideSource: "user" as const,
    };
    const chosen = pin.providerOverride + "/" + pin.modelOverride;
    await patchSessionEntryCore(scope(), () => pin);
    await completeFallback(chosen);
    for (let i = 0; i < 2; i++) {
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect.soft(routes).toEqual(Array(i + 1).fill(backup));
    }
    const before = await progressCardStore.get(sessionKey, "main");
    routes.length = 0;
    testState.agentConfig = { model: { primary, fallbacks: [] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([]);
    expect(await progressCardStore.get(sessionKey, "main")).toEqual(before);
    expect(loadSessionEntry(scope())).toMatchObject(pin);
    testState.agentConfig = { model: { primary, fallbacks: [backup] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    await rpc("chat.send", { sessionKey, message: "Continue", idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([chosen, backup]);
  }, 60000);
  it("replays a sticky winner without consuming its preference for ordinary chat", async () => {
    failureReason = "rate_limit";
    await completeFallback();
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([backup]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[0]).toBe(true);
    routes.length = 0;
    await rpc("chat.send", { sessionKey, message: "Continue", idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
  });
  it.each([false, true])(
    "keeps an incompatible ACP route instead of calling its API backup (declined steer=%s)",
    async (declined) => {
      const native = "acp-opencode";
      registerAgentHarness({
        id: native,
        label: "OpenCode",
        executionEnvironment: "host-only",
        conversationToolPolicyNativeTools: ["browser"],
        supports: ({ provider }) =>
          provider === native
            ? { supported: true }
            : { supported: false, reason: "Other provider" },
        runAttempt: async () => {
          throw new Error("Unexpected native provider call");
        },
      });
      testState.agentConfig = {
        model: { primary: native + "/selected", fallbacks: [backup] },
        models: { [native + "/selected"]: { agentRuntime: { id: native } }, [backup]: {} },
      };
      const registry = getTestPluginRegistry();
      registry.agentHarnesses.push({
        pluginId: "acpx",
        source: "fixture",
        harness: getRegisteredAgentHarness(native)!.harness,
      });
      const sync = vi
        .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandle")
        .mockReturnValue(registry);
      const asyncLoader = vi
        .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandleAsync")
        .mockResolvedValue(registry);
      onTestFinished(() => {
        sync.mockRestore();
        asyncLoader.mockRestore();
      });
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const selection = {
        providerOverride: native,
        modelOverride: "selected",
        modelOverrideSource: "user",
        agentRuntimeOverride: native,
        agentRuntimeOverrideSource: "user",
      } as const;
      await patchSessionEntryCore(scope(), () => selection);
      await appendTranscriptMessage(scope(), {
        message: {
          role: "user",
          content: "Check the task",
          idempotencyKey: buildRunUserTurnIdempotencyKey("completed-acp-work"),
        },
      });
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Work completed" }],
          provider: native,
          model: "selected",
          stopReason: "stop",
          __openclaw: { runId: "completed-acp-work" },
        },
      });
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      let preflight: unknown;
      runEmbeddedAgent.mockImplementation(async (params) => {
        routes.push(`${params.provider}/${params.model}`);
        if (params.provider === native) {
          try {
            return await (
              await import("../agents/embedded-agent-runner/run.js")
            ).runEmbeddedAgent(params);
          } catch (error) {
            preflight = error;
            throw error;
          }
        }
        return goalAgentResult(sessionId, "Unexpected backup");
      });
      const request = { sessionKey, idempotencyKey: randomUUID() };
      const queueMessage = vi.fn(async () => {
        throw new Error("Synthetic backend declined this steer");
      });
      if (declined) {
        const { createReplyOperation } = await import("../sessions/session-controller.js");
        const { captureSessionTarget } =
          await import("../sessions/session-controller.lifecycle.js");
        const { createQueueTestRun } = await import("../auto-reply/reply/queue.test-helpers.js");
        const { prepareReplyToolAuthority } =
          await import("../auto-reply/reply/reply-tool-authority.js");
        const { prepareGatewayOperatorRunAuthority } = await import("./operator-run-authority.js");
        const active = createReplyOperation({
          ...scope(),
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: sessionId,
            agentId: "main",
          }),
          resetTriggered: false,
        });
        try {
          const run = createQueueTestRun({ prompt: "Continue work" });
          run.operatorAuthority = (
            await prepareGatewayOperatorRunAuthority({ client, context })
          )?.authority;
          run.run = {
            ...run.run,
            config: getRuntimeConfig(),
            agentId: "main",
            sessionId,
            sessionKey,
            provider: native,
            model: "selected",
            messageProvider: "webchat",
            chatType: "direct",
            senderIsOwner: true,
          };
          await active.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(run));
          const fingerprint = await active.bindToolAuthorityRouteAsync(run.run);
          active.setPhase("running");
          active.attachBackend({
            kind: "embedded",
            supportsTranscriptCommitWait: true,
            runId: "active-work",
            toolAuthorityFingerprint: fingerprint,
            cancel: vi.fn(),
            messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
          });
          await rpc("progressCard.refresh", request);
          await vi.waitFor(
            () =>
              expect(gatewayReplyMock.mock.calls.at(-1)?.[1]?.messageInjectionDisposition).toBe(
                "rejected",
              ),
            { timeout: 3000 },
          );
        } finally {
          active.complete();
          await active.ownerSettlement;
        }
      } else {
        await rpc("progressCard.refresh", request);
      }
      await drain();
      expect.soft(routes).toEqual([native + "/selected"]);
      expect(preflight).toBeInstanceOf(AgentHarnessPreflightError);
      expect(preflight).toMatchObject({
        message: expect.stringContaining("cannot block `browser`"),
      });
      expect(loadSessionEntry(scope())).toMatchObject(selection);
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: 1,
        markdown: "Waiting",
      });
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
    },
  );
  it.each([false, true])(
    "replays the completed fallback without probing primary (refused=%s)",
    async (refused) => {
      await completeFallback();
      const before = loadSessionEntry(scope());
      rejectRefresh = refused;
      const request = { sessionKey, idempotencyKey: randomUUID() };
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[0]).toBe(true);
      await drain();
      expect.soft(routes).toEqual([backup]);
      expect.soft(loadSessionEntry(scope())?.providerOverride).toBe(before?.providerOverride);
      expect.soft(loadSessionEntry(scope())?.modelOverride).toBe(before?.modelOverride);
      const replay = await rpc("progressCard.refresh", request);
      await drain();
      if (refused) {
        expect(replay.mock.calls[0]?.[2]).toMatchObject({
          details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        });
        expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
          revision: 1,
          markdown: "Waiting",
        });
        rejectRefresh = false;
        await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
        await drain();
        expect(routes).toEqual([backup, backup]);
      } else {
        expect(replay.mock.calls[0]?.[0]).toBe(true);
        await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
        await drain();
        expect(routes).toEqual([backup, backup]);
      }
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: refused ? 2 : 3,
        markdown: "Checked",
      });
    },
  );
  it.each(["user", "auto"] as const)(
    "keeps the stored %s selection on the serving model",
    async (source) => {
      await completeFallback();
      const selection = {
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: source,
        ...(source === "auto"
          ? {
              modelOverrideFallbackOriginProvider: "anthropic",
              modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
            }
          : {}),
      };
      await patchSessionEntryCore(scope(), () => selection);
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual([backup]);
      expect(loadSessionEntry(scope())).toMatchObject(selection);
    },
  );
  it("leaves ordinary fallback enabled, even with a refresh-shaped run ID", async () => {
    await completeFallback();
    await rpc("chat.send", {
      sessionKey,
      message: "Continue work",
      idempotencyKey: `progress-card-refresh:${randomUUID()}`,
    });
    await drain();
    expect(routes).toEqual([primary, backup]);
  });
  it.each([false, true])(
    "preserves the ordinary account across provider boundaries (refused=%s)",
    async (refused) => {
      const pin = {
        authProfileOverride: "anthropic:chat",
        authProfileOverrideSource: "user",
      } as const;
      const agentDir = resolveAgentDir(getRuntimeConfig(), "main");
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:chat": { type: "api_key", provider: "anthropic", key: "synthetic-chat" },
            "openai:backup": { type: "api_key", provider: "openai", key: "synthetic-backup" },
          },
        },
        agentDir,
      );
      onTestFinished(() => saveAuthProfileStore({ version: 1, profiles: {} }, agentDir));
      await patchSessionEntryCore(scope(), () => pin);
      await completeFallback();
      expect(loadSessionEntry(scope())).toMatchObject(pin);
      rejectRefresh = refused;
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual([backup]);
      expect.soft(loadSessionEntry(scope())).toMatchObject(pin);
      expect
        .soft(runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId)
        .not.toBe(pin.authProfileOverride);
      await rpc("chat.send", {
        sessionKey,
        message: "Next ordinary message",
        idempotencyKey: randomUUID(),
      });
      await drain();
      expect(runEmbeddedAgent.mock.calls[3]?.[0]).toMatchObject({
        provider: "anthropic",
        authProfileId: pin.authProfileOverride,
        authProfileIdSource: "user",
      });
    },
  );
  it("uses a newly selected model instead of the prior assistant's route", async () => {
    await completeFallback();
    const selection = {
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      modelOverrideSource: "user",
    } as const;
    await patchSessionEntryCore(scope(), () => ({
      ...selection,
      fallbackNotice: undefined,
      model: undefined,
      modelProvider: undefined,
    }));
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([primary]);
    expect(loadSessionEntry(scope())).toMatchObject(selection);
  });
  it.each(["user", "auto", "legacy"] as const)(
    "refuses an ineligible stored model without resetting it (%s)",
    async (source) => {
      const selection = {
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: source === "user" ? ("user" as const) : ("auto" as const),
        ...(source === "auto"
          ? {
              modelOverrideFallbackOriginProvider: "anthropic",
              modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
            }
          : {}),
      };
      await patchSessionEntryCore(scope(), () => selection);
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      testState.agentConfig = {
        model: { primary, fallbacks: source === "user" ? [backup] : [] },
        modelPolicy: { allow: source === "user" ? [primary] : [primary, backup] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect.soft(routes).toEqual([]);
      expect(loadSessionEntry(scope())).toMatchObject(selection);
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: 1,
        markdown: "Waiting",
      });
    },
  );
  it("refreshes a fresh session on the operator's permitted default", async () => {
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "limited-operator",
      scopes: ["operator.read", "operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg: getRuntimeConfig(),
        policy: { allow: [backup] },
      }),
    });
    gatewayReplyMock.mockImplementation((ctx, options, cfg) =>
      getReplyFromConfig(ctx, { ...options, operatorAuthority }, cfg),
    );
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
    expect(loadSessionEntry(scope())?.modelOverride).toBeUndefined();
  });
  it("resolves a stored raw alias before locking progress refresh", async () => {
    testState.agentConfig = {
      model: { primary, fallbacks: [backup] },
      models: { [primary]: {}, [backup]: { alias: "quick" } },
    };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const pin = {
      providerOverride: "openai",
      modelOverride: "quick",
      modelOverrideSource: "user",
    } as const;
    await patchSessionEntryCore(scope(), () => pin);
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
    expect(loadSessionEntry(scope())).toMatchObject(pin);
    expect(loadSessionEntry(scope())?.modelOverrideRouteResolution).toBeUndefined();
  });
  it.each([true, false])(
    "checks canonical fallback evidence for a stored raw alias (confirmed=%s)",
    async (confirmed) => {
      testState.agentConfig = {
        model: { primary, fallbacks: [backup] },
        models: { [primary]: { alias: "quick" }, [backup]: {} },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await completeFallback();
      const pin = {
        providerOverride: "anthropic",
        modelOverride: "quick",
        modelOverrideSource: "user",
      } as const;
      await patchSessionEntryCore(scope(), () => ({
        ...pin,
        ...(!confirmed ? { lastRunId: "unconfirmed-run" } : {}),
      }));
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect(routes).toEqual(confirmed ? [backup] : []);
      const replay = await rpc("progressCard.refresh", request);
      if (confirmed) {
        expect(replay.mock.calls[0]?.[0]).toBe(true);
      } else {
        expect(replay.mock.calls[0]?.[2]).toMatchObject({
          details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        });
        expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
          revision: 1,
          markdown: "Waiting",
        });
      }
      const after = loadSessionEntry(scope());
      expect(after).toMatchObject(pin);
      expect(after?.modelOverrideRouteResolution).toBeUndefined();
    },
  );
  it.each(["removed primary", "removed legacy", "self origin", "legacy alias", "removed alias"])(
    "checks automatic route eligibility with %s",
    async (scenario) => {
      const alias = scenario.endsWith("alias");
      const self = scenario === "self origin";
      const pin = {
        providerOverride: "openai",
        modelOverride: alias ? "quick" : "gpt-4o",
        modelOverrideSource: "auto" as const,
        ...(self || scenario === "removed primary"
          ? {
              modelOverrideFallbackOriginProvider: self ? "openai" : "anthropic",
              modelOverrideFallbackOriginModel: self ? "gpt-4o" : "claude-sonnet-4-6",
            }
          : {}),
      };
      await patchSessionEntryCore(scope(), () => pin);
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      testState.agentConfig = {
        model: alias
          ? { primary, fallbacks: scenario === "legacy alias" ? [backup] : [] }
          : undefined,
        models: { [backup]: { alias: "quick" } },
        modelPolicy: { allow: [primary, backup] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      const permitted = self || scenario === "legacy alias";
      expect.soft(routes).toEqual(permitted ? [backup] : []);
      expect(loadSessionEntry(scope())).toMatchObject(pin);
      expect((await progressCardStore.get(sessionKey, "main"))?.revision).toBe(permitted ? 2 : 1);
    },
  );
  it.each(["fresh", "legacy auto", "auto origin"])(
    "uses the configured route without probing (%s)",
    async (scenario) => {
      const override = scenario !== "fresh";
      if (override) {
        await patchSessionEntryCore(scope(), () => ({
          providerOverride: "openai",
          modelOverride: "gpt-4o",
          modelOverrideSource: "auto",
          ...(scenario === "auto origin"
            ? {
                modelOverrideFallbackOriginProvider: "anthropic",
                modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
              }
            : {}),
        }));
      }
      await appendTranscriptMessage(scope(), { message: { role: "user", content: "Start work" } });
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual([override ? backup : primary]);
      if (override) {
        expect(loadSessionEntry(scope())).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-4o",
          modelOverrideSource: "auto",
        });
      }
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: 2,
        markdown: "Checked",
      });
    },
  );
  it.each([
    "live switch",
    "agent patch",
    "running",
    "missing terminal",
    "wrong run",
    "missing terminal automatic",
    "wrong run automatic",
  ])("refuses an unsettled route (%s)", async (scenario) => {
    const marker = {
      source: "agent-patch",
      ts: Date.now(),
      prevProvider: "anthropic",
      prevModel: "claude-sonnet-4-6",
    } as const;
    const notice = {
      kind: "active",
      selectedModel: primary,
      activeModel: backup,
      reason: "rate_limit",
    } as const;
    await patchSessionEntryCore(scope(), () =>
      scenario === "live switch"
        ? { liveModelSwitchPending: true }
        : scenario === "agent patch"
          ? { modelFallback: marker }
          : scenario === "running"
            ? {
                activeWriterRunId: "unfinished",
                lifecycleRunId: "unfinished",
                lastRunId: undefined,
                status: undefined,
              }
            : { fallbackNotice: notice, lastRunId: "expected-answer", status: "done" },
    );
    if (scenario.endsWith("automatic")) {
      await patchSessionEntryCore(scope(), () => ({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "anthropic",
        modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      }));
    }
    if (scenario.startsWith("wrong run")) {
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: "Done",
          provider: "openai",
          model: "gpt-4o",
          stopReason: "stop",
          __openclaw: { runId: "other-answer" },
        },
      });
    }
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
    expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
      revision: 1,
      markdown: "Waiting",
    });
    const after = loadSessionEntry(scope());
    if (scenario === "live switch") {
      expect(after?.liveModelSwitchPending).toBe(true);
    }
    if (scenario === "agent patch") {
      expect(after?.modelFallback).toMatchObject(marker);
    }
    if (scenario.includes("terminal") || scenario.startsWith("wrong run")) {
      expect(after?.fallbackNotice).toMatchObject(notice);
    }
  });
  it.each([false, true])(
    "leaves pending model validation for ordinary chat (refused=%s)",
    async (refused) => {
      await completeFallback();
      const marker = {
        source: "agent-patch",
        ts: Date.now(),
        prevProvider: "openai",
        prevModel: "gpt-4o",
        prevProviderOverride: "openai",
        prevModelOverride: "gpt-4o",
        prevModelOverrideSource: "user",
      } as const;
      await patchSessionEntryCore(scope(), () => ({
        modelFallback: marker,
        liveModelSwitchPending: undefined,
      }));
      rejectRefresh = refused;
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect.soft(loadSessionEntry(scope())?.modelFallback).toMatchObject(marker);
      expect(routes).toEqual([]);
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
    },
  );
  it("does not overwrite an explicit selection waiting for its first ordinary turn", async () => {
    await completeFallback();
    await patchSessionEntryCore(scope(), () => ({
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      modelOverrideSource: "user",
      liveModelSwitchPending: true,
    }));
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect.soft(routes).toEqual([]);
    expect
      .soft(loadSessionEntry(scope()))
      .toMatchObject({ providerOverride: "anthropic", liveModelSwitchPending: true });
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
});
