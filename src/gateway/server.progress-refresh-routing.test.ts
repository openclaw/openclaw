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
import { resolveAgentDir } from "../agents/agent-scope.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store-runtime.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover-error.js";
import { AgentHarnessPreflightError } from "../agents/harness/errors.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../agents/harness/registry.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../agents/harness/transcript-visibility.js";
import * as runtimePlugins from "../agents/runtime-plugins.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import { createSessionGoal } from "../config/sessions/goals.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  patchSessionEntryCore,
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
  runEmbeddedAgent.mockReset();
  runEmbeddedAgent.mockImplementation(async (params) => {
    const { provider, model } = params;
    if (!provider || !model) {
      throw new Error("Expected a resolved Gateway route");
    }
    routes.push(`${provider}/${model}`);
    if (params.inputProvenance?.sourceTool === "progress_card_refresh") {
      if (rejectRefresh) {
        throw new FailoverError("Synthetic route unavailable", {
          reason: "model_not_found",
          provider,
          model,
        });
      }
      await params.userTurnTranscriptRecorder?.persistApproved();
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
async function completeFallback() {
  await rpc("chat.send", { sessionKey, message: "Do the work", idempotencyKey: randomUUID() });
  await drain();
  expect(routes).toEqual([primary, backup]);
  routes.length = 0;
  await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
}

describe("progress refresh routing through Gateway", () => {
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
  it("keeps an incompatible ACP route instead of calling its API backup", async () => {
    const native = "acp-opencode";
    registerAgentHarness({
      id: native,
      label: "OpenCode",
      executionEnvironment: "host-only",
      conversationToolPolicyNativeTools: ["browser"],
      supports: ({ provider }) =>
        provider === native ? { supported: true } : { supported: false, reason: "Other provider" },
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
    await rpc("progressCard.refresh", request);
    await drain();
    expect.soft(routes).toEqual([native + "/selected"]);
    expect(preflight).toBeInstanceOf(AgentHarnessPreflightError);
    expect(preflight).toMatchObject({ message: expect.stringContaining("cannot block `browser`") });
    expect(loadSessionEntry(scope())).toMatchObject(selection);
    expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
      revision: 1,
      markdown: "Waiting",
    });
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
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
      }
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: 2,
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
  it("refuses a visible orphan alert without an originating chat turn", async () => {
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Disk usage exceeded 90%" }],
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        stopReason: "stop",
        __openclaw: { runId: "orphan-alert" },
      },
    });
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
  it("does not replay a stale route across a silent ordinary turn", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: "Update quietly" },
    });
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "NO_REPLY" }],
        stopReason: "stop",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        __openclaw: { runId: "silent-work" },
      },
    });
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
  it("refuses a visible legacy heartbeat alert even across a page boundary", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: "[OpenClaw heartbeat poll]" },
    });
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Disk usage exceeded 90%" }],
        stopReason: "stop",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        __openclaw: { runId: "legacy-alert" },
      },
    });
    for (let i = 0; i < 31; i++) {
      await appendTranscriptMessage(scope(), {
        message: { role: "user", content: "Refresh", display: false },
      });
    }
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
  it("does not adopt a truncated heartbeat reply on the primary", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: "[OpenClaw heartbeat poll]" },
    });
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "no_r" }],
        stopReason: "length",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        __openclaw: { runId: "short-ack" },
      },
    });
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([]);
    expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
      details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
    });
  });
  it.each([
    { input: "status-answer", text: "HEARTBEAT_OK" },
    { input: "status-answer", text: "Task completed. HEARTBEAT_OK" },
    { input: "status-answer", text: "HEARTBEAT_OK", prompt: "[OpenClaw heartbeat poll]" },
    { input: "cancelled", text: "Disk usage exceeded 90%" },
    { input: "cancelled", text: "HEARTBEAT_OK" },
    { input: undefined, text: "HEARTBEAT_OK" },
    { input: undefined, text: "HEARTBEAT_OK", prompt: "[OpenClaw heartbeat poll]", external: true },
  ])(
    "verifies the originating chat turn before accepting $text (input: $input)",
    async ({ input, text, prompt, external }) => {
      await completeFallback();
      const runId = "status-answer";
      await appendTranscriptMessage(scope(), {
        message: {
          role: "user",
          content:
            prompt ??
            (input === runId ? "Reply with the status token" : "Cancelled before a reply"),
          idempotencyKey: input && buildRunUserTurnIdempotencyKey(input),
          ...(external ? { provenance: { kind: "external_user" } } : {}),
        },
      });
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          stopReason: "stop",
          __openclaw: { runId },
        },
      });
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      if (input === runId) {
        expect(routes).toEqual([primary]);
      } else {
        expect(routes).toEqual([]);
        expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
          details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        });
      }
    },
  );
  it("skips a paired heartbeat acknowledgement after an ordinary answer", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: "[OpenClaw heartbeat poll]" },
    });
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "HEARTBEAT_OK" }],
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        stopReason: "stop",
        __openclaw: { runId: "paired-ack" },
      },
    });
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
  });
  it("does not mistake a hidden heartbeat acknowledgement for a chat reply", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "HEARTBEAT_OK" }],
        stopReason: "stop",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        __openclaw: { runId: "heartbeat-check" },
      },
    });
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
  });
  it("ignores a later same-session scheduled reply on the primary", async () => {
    await completeFallback();
    const inputProvenance = { kind: "internal_system", sourceTool: "cron_execution" } as const;
    const message = projectAgentHarnessTranscriptMessageForDisplay({
      hidden: false,
      inputProvenance,
      message: makeAgentAssistantMessage({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Scheduled check completed" }],
      }),
    });
    expect(message).toMatchObject({ display: false });
    await appendTranscriptMessage(scope(), {
      message: { ...message, __openclaw: { runId: "scheduled-check" } },
    });
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
  });
  it("finds the serving route beyond a full page of hidden refreshes", async () => {
    await completeFallback();
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: "Cancelled before a reply" },
    });
    for (let i = 0; i < 32; i++) {
      await appendTranscriptMessage(scope(), {
        message: { role: "user", display: false, content: "Refresh progress" },
      });
    }
    await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
    await drain();
    expect(routes).toEqual([backup]);
  });
  it.each([{}, { provider: "anthropic", model: "   " }, { provider: "  ", model: "gpt-4o" }])(
    "does not replay an older route across an unidentifiable assistant reply %j",
    async (route) => {
      await completeFallback();
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "More recent work" }],
          stopReason: "stop",
          ...route,
          __openclaw: { runId: "unidentified-work" },
        },
      });
      const request = { sessionKey, idempotencyKey: randomUUID() };
      await rpc("progressCard.refresh", request);
      await drain();
      expect(routes).toEqual([]);
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
    },
  );
  it.each([
    "backup",
    "no backup",
    "fresh goal",
    "selected",
    "pending",
    "unanswered",
    "refused",
    "error",
    "aborted",
    "legacy auto",
    "heartbeat",
  ])("uses the configured route before the first answer (%s)", async (scenario) => {
    const selected = scenario === "selected" || scenario === "pending";
    if (scenario === "no backup") {
      testState.agentConfig = { model: { primary, fallbacks: [] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
    }
    if (scenario === "legacy auto") {
      await patchSessionEntryCore(scope(), () => ({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "auto",
      }));
    }
    if (scenario === "error" || scenario === "aborted" || scenario === "heartbeat") {
      const heartbeat = scenario === "heartbeat";
      if (!heartbeat) {
        await appendTranscriptMessage(scope(), {
          message: {
            role: "user",
            content: "First request",
            idempotencyKey: buildRunUserTurnIdempotencyKey("first-attempt"),
          },
        });
      }
      await appendTranscriptMessage(scope(), {
        message: {
          role: "assistant",
          content: heartbeat ? [{ type: "text", text: "HEARTBEAT_OK" }] : [],
          provider: "openai",
          model: "gpt-4o",
          stopReason: heartbeat ? "stop" : scenario,
          __openclaw: { runId: "first-attempt" },
        },
      });
    }
    if (scenario === "fresh goal") {
      await createSessionGoal({ ...scope(), objective: "Check the release" });
    }
    if (selected) {
      await patchSessionEntryCore(scope(), () => ({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "user",
        liveModelSwitchPending: scenario === "pending",
      }));
    }
    if (scenario === "unanswered") {
      await appendTranscriptMessage(scope(), {
        message: { role: "user", content: "Start work" },
      });
    }
    rejectRefresh = scenario === "refused";
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    const request = { sessionKey, idempotencyKey: randomUUID() };
    await rpc("progressCard.refresh", request);
    await drain();
    expect(routes).toEqual([selected ? backup : primary]);
    if (scenario === "pending") {
      expect(loadSessionEntry(scope())?.liveModelSwitchPending).toBe(true);
    }
    if (rejectRefresh) {
      expect((await rpc("progressCard.refresh", request)).mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
      expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
        revision: 1,
        markdown: "Waiting",
      });
      rejectRefresh = false;
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual([primary, primary]);
    }
    expect(await progressCardStore.get(sessionKey, "main")).toMatchObject({
      revision: 2,
      markdown: "Checked",
    });
  });
  it.each([false, true])(
    "preserves a fresh pending model validation on refresh (refused=%s)",
    async (refused) => {
      const marker = {
        source: "agent-patch",
        ts: Date.now(),
        prevProvider: "anthropic",
        prevModel: "claude-sonnet-4-6",
      } as const;
      await patchSessionEntryCore(scope(), () => ({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "user",
        modelFallback: marker,
      }));
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      rejectRefresh = refused;
      await rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() });
      await drain();
      expect(routes).toEqual([backup]);
      expect(loadSessionEntry(scope())).toMatchObject({
        modelOverride: "gpt-4o",
        modelFallback: marker,
      });
    },
  );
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
