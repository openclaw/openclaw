import { projectProviderError } from "@openclaw/ai/internal/shared";
import { Value } from "typebox/value";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ChatEventSchema } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { buildEmbeddedRunPayloads } from "../agents/embedded-agent-runner/run/payloads.js";
import { handleAgentEnd } from "../agents/embedded-agent-subscribe.handlers.lifecycle.js";
import { createContext } from "../agents/embedded-agent-subscribe.handlers.lifecycle.test-helpers.js";
import { FailoverError } from "../agents/failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { createAgentLifecycleTerminalBackstop } from "../auto-reply/reply/agent-lifecycle-terminal.js";
import {
  clearRuntimeConfigSnapshot as clearFixtureRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot as setFixtureRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  createAgentHarnessAttemptLifecycle,
  createAgentHarnessAssistantMessage,
} from "../plugin-sdk/agent-harness-attempt-runtime.js";
import { readProviderRunFailurePresentation } from "../shared/provider-run-failure-presentation.js";
import { readRunFailureNotice, requestedFailureRecoveries } from "../shared/run-failure-notice.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import {
  runId as fixtureRunId,
  seed,
  target,
} from "./session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";

afterEach(() => vi.useRealTimers());

it("publishes the sender notice instead of a private account diagnostic", async () => {
  const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
  onTestFinished(() => h.handler.dispose());
  const runId = "required-account";
  h.register(runId, "agent:main:main", runId);
  const errorNotice = "This model route requires an API key.";
  await h.emit(runId, "lifecycle", {
    phase: "error",
    executionSettled: true,
    error: 'Auth profile "openai:private" cannot serve this route.',
    errorObservation: {
      provider: "openai",
      providerErrorMessagePreview: 'Auth profile "openai:private" cannot serve this route.',
    },
    errorNotice,
    summaryAsTitle: true,
  });
  expect(h.chat().at(-1)?.[1]).toMatchObject({ state: "error", errorMessage: errorNotice });
  expect(h.agent().at(-1)?.[1]).toMatchObject({ data: { error: errorNotice } });
  expect(JSON.stringify([h.chat().at(-1)?.[1], h.agent().at(-1)?.[1]])).not.toContain(
    "openai:private",
  );
});

it.each([
  undefined,
  "Selected skill resources exceed the 8 MiB delivery limit. Select fewer skills, then try again.",
])(
  "hides raw errors but preserves authored recovery notices with direct details off: %s",
  async (errorNotice) => {
    const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
      await import("../config/runtime-snapshot.js");
    setRuntimeConfigSnapshot({ messages: { providerErrorDetails: { direct: false } } });
    onTestFinished(clearRuntimeConfigSnapshot);
    const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
    onTestFinished(() => h.handler.dispose());
    const runId = "raw-provider-opt-out";
    h.register(runId, "agent:main:main", runId);
    const data = {
      phase: "error",
      executionSettled: true,
      error: "Provider refused synthetic-private-reason",
      errorNotice,
      errorObservation: {
        provider: "fixture",
        httpStatus: 502,
        providerErrorMessagePreview: "synthetic-private-reason",
      },
    };
    await h.emit(runId, "lifecycle", data);
    expect(h.chat().at(-1)?.[1]).toMatchObject({
      state: "error",
      errorMessage: errorNotice ?? "Your request couldn't be completed.",
      errorDetail: { provider: "fixture", httpStatus: 502 },
    });
    expect(h.agent().at(-1)?.[1]).toMatchObject({
      data: {
        error: errorNotice ?? "Your request couldn't be completed.",
        errorObservation: { httpStatus: 502 },
      },
    });
    expect(JSON.stringify([h.chat(), h.agent()])).not.toContain("synthetic-private-reason");
    expect(data.error).toContain("synthetic-private-reason");
    expect(data.errorObservation.providerErrorMessagePreview).toBe("synthetic-private-reason");
  },
);

it("keeps sanitized provider details alongside a provider-authored error notice", async () => {
  const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
  onTestFinished(() => h.handler.dispose());
  const runId = "provider-notice";
  h.register(runId, "agent:main:main", runId);
  const errorObservation = {
    provider: "fixture",
    httpStatus: 401,
    providerErrorCode: "invalid_api_key",
    providerErrorMessagePreview: "Incorrect API key provided.",
  };
  const errorNotice = "This provider needs a new sign-in.";
  await h.emit(runId, "lifecycle", {
    phase: "error",
    executionSettled: true,
    error: "401 Incorrect API key provided.",
    providerAuthoredErrorNotice: true,
    errorNotice,
    errorObservation,
    summaryAsTitle: true,
  });
  expect(h.chat().at(-1)?.[1]).toMatchObject({
    errorMessage: errorNotice,
    errorDetail: errorObservation,
  });
  expect(h.agent().at(-1)?.[1]).toMatchObject({ data: { error: errorNotice, errorObservation } });
});

it("preserves the recognized usage-limit code and deadline through deferred chat publication", async () => {
  const code = "subscription_sharing_workplace_individual_usage_limit_exceeded";
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const assistant = makeAssistantMessageFixture({
    ...projectProviderError({ status: 429, code, message: "Usage limit reached" }),
    content: [],
    model: "test-model",
    retryAfterMs: 37_000,
  });
  const ctx = createContext(assistant);
  ctx.params.terminalLifecyclePhase = "finishing";
  const runId = ctx.params.runId;
  const sessionKey = "agent:main:main";
  const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
  onTestFinished(() => h.handler.dispose());
  h.register(runId, sessionKey, runId);
  const deliveries: Promise<void>[] = [];
  const terminal = createAgentLifecycleTerminalBackstop({
    runId,
    sessionKey,
    getLifecycleGeneration: () => "test-generation",
    resolveTerminationFields: () => ({}),
    onTerminalEvent: (event) => {
      deliveries.push(Promise.resolve(h.emit(runId, event.stream, event.data)));
    },
  });
  ctx.params.onAgentEvent = (event) => terminal.note(event);
  await handleAgentEnd(ctx);
  expect(h.chat()).toHaveLength(0);
  terminal.emit("error", terminal.getDeferredError());
  await Promise.all(deliveries);

  const terminals = h.chat().filter(([, event]) => event.state !== "delta");
  expect(terminals).toHaveLength(1);
  const payload = terminals[0]?.[1];
  expect(Value.Check(ChatEventSchema, payload)).toBe(true);
  expect(payload).toMatchObject({
    state: "error",
    errorDetail: {
      provider: "openai",
      model: "test-model",
      providerErrorCode: code,
      httpStatus: 429,
      failoverReason: "rate_limit",
      rateLimitResetAt: 1_800_000_037_000,
    },
  });
  expect(payload?.errorMessage).not.toContain(code);
});

it("preserves exhausted context-budget guidance in live chat, Details, history, and channel replies", async () => {
  vi.useFakeTimers();
  const assistant = makeAssistantMessageFixture({
    provider: "lmstudio",
    model: "local-model",
    content: [],
    errorCode: "context_length_exceeded",
    errorMessage:
      "Context window exceeded: estimated input 35137 leaves only 0 output tokens within the 32768-token context.",
  });
  const expected =
    "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.";
  const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
  onTestFinished(() => h.handler.dispose());
  const ctx = createContext(assistant);
  const runId = ctx.params.runId;
  const sessionKey = "agent:main:main";
  h.register(runId, sessionKey, runId);
  const deliveries: Promise<void>[] = [];
  ctx.params.onAgentEvent = (event) => {
    deliveries.push(Promise.resolve(h.emit(runId, event.stream, event.data)));
  };
  await handleAgentEnd(ctx);
  await Promise.all(deliveries);

  const terminals = h.chat().filter(([, event]) => event.state !== "delta");
  expect(terminals).toHaveLength(1);
  expect(terminals[0]?.[1]).toMatchObject({
    state: "error",
    errorMessage: expected,
    errorDetail: { failoverReason: "context_overflow" },
  });
  const history = projectChatDisplayMessages([assistant]);
  expect(history).toHaveLength(1);
  expect(history[0]?.content).toEqual([{ type: "text", text: expected }]);
  expect(history[0]).not.toHaveProperty("errorMessage");
  expect(
    buildEmbeddedRunPayloads({ assistantTexts: [], lastAssistant: assistant, sessionKey }),
  ).toMatchObject([{ text: expected, isError: true }]);
});

it.each([false, true])(
  "publishes native provider failures without treating them as cancellation (aborted=%s)",
  async (aborted) => {
    vi.useFakeTimers();
    const runId = "run-native-provider-error";
    const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
    onTestFinished(() => h.handler.dispose());
    h.register(runId, "session-native-provider-error", runId);
    let seq = 0;
    const deliveries: Promise<void>[] = [];
    const lifecycle = createAgentHarnessAttemptLifecycle({
      attempt: { provider: "openai", modelId: "gpt-5.6-luna" },
      backend: "codex-app-server",
      startedAtMs: Date.now(),
      state: { lifecycleStarted: false, lifecycleTerminalEmitted: false },
      emitEvent: (event) => {
        const delivery = Promise.resolve(h.emit(runId, event.stream, event.data, { seq: ++seq }));
        deliveries.push(delivery);
        return delivery;
      },
    });
    lifecycle.emitLifecycleStart({ provider: "openai", model: "gpt-5.6-luna" });
    lifecycle.emitLifecycleTerminal({
      phase: "error",
      error: "Selected model is at capacity. Please try a different model.",
      aborted,
      stopReason: aborted ? "stop" : "error",
      replayInvalid: true,
    });
    await Promise.all(deliveries);

    const terminals = h.chat().filter(([, event]) => event.state !== "delta");
    expect(terminals).toHaveLength(1);
    const wirePayload = JSON.stringify(terminals[0]?.[1]);
    const payload = JSON.parse(wirePayload);
    expect(Value.Check(ChatEventSchema, payload)).toBe(true);
    expect(payload).toMatchObject({ runId, state: aborted ? "aborted" : "error" });
    if (aborted) {
      expect(payload.errorKind).toBeUndefined();
      expect(payload.errorDetail).toBeUndefined();
    } else {
      expect(payload).toMatchObject({
        errorMessage: "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
        errorKind: "rate_limit",
        errorDetail: {
          provider: "openai",
          model: "gpt-5.6-luna",
          failoverReason: "overloaded",
        },
      });
    }
    expect(h.agent().at(-1)?.[1]).toMatchObject({
      stream: "lifecycle",
      data: { phase: "error", aborted, replayInvalid: true },
    });
  },
);

it.each([
  { mode: "pre-start", raw: "Synthetic scanner rejected this request", localDenial: true },
  {
    mode: "immediate",
    raw: "403: OAuth token refresh failed for openai: invalid_grant",
    localDenial: true,
  },
  {
    mode: "deferred",
    raw: "429 rate limit exceeded; Retry-After: 120 seconds",
    localDenial: true,
  },
  ...(["pre-start", "immediate", "deferred"] as const).map((mode) => ({
    mode,
    raw: "401 unauthorized",
    localDenial: false,
  })),
])(
  "preserves a deployment denial through $mode publication and reload (local=$localDenial)",
  async ({ mode, raw, localDenial }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setFixtureRuntimeConfigSnapshot({});
      onTestFinished(clearFixtureRuntimeConfigSnapshot);
      await seed();
      const expected =
        "The deployment rejected this model request. Ask the administrator to check the model access policy and request settings.";
      const error = localDenial
        ? new AgentHarnessModelRequestPolicyError(raw)
        : new FailoverError(raw, {
            provider: "openai",
            model: "fixture-model",
            reason: "auth",
            status: 401,
            code: "model_request_policy_denied",
            rawError: raw,
          });
      let persistence: Promise<void> | undefined;
      const h = createAgentEventTestHarness({
        lifecycleErrorRetryGraceMs: 0,
        persistGatewaySessionLifecycleEventForEvent: (params) =>
          persistGatewaySessionLifecycleEvent({ ...params, ...target }),
        trackTrackedRunTerminalPersistence: (params) => {
          persistence = params.persistence;
        },
      });
      onTestFinished(() => h.handler.dispose());
      h.register(fixtureRunId, target.sessionKey, fixtureRunId, { agentId: target.agentId });
      const deliveries: Promise<void>[] = [];
      let seq = 0;
      const terminal = createAgentLifecycleTerminalBackstop({
        runId: fixtureRunId,
        getLifecycleGeneration: () => "test-generation",
        resolveTerminationFields: () => ({}),
        onTerminalEvent: (event) => {
          deliveries.push(
            Promise.resolve(
              h.emit(fixtureRunId, event.stream, event.data, { ...target, seq: ++seq }),
            ),
          );
        },
      });
      const lifecycle = createAgentHarnessAttemptLifecycle({
        attempt: {
          provider: "openai",
          modelId: "fixture-model",
          deferTerminalLifecycle: mode === "deferred",
        },
        backend: "codex-app-server",
        startedAtMs: 1_000,
        state: { lifecycleStarted: false, lifecycleTerminalEmitted: false },
        emitEvent: (event) => {
          terminal.note(event);
          const delivery = Promise.resolve(
            h.emit(fixtureRunId, event.stream, event.data, { ...target, seq: ++seq }),
          );
          deliveries.push(delivery);
          return delivery;
        },
      });
      if (mode !== "pre-start") {
        lifecycle.emitLifecycleStart({ provider: "openai", model: "fixture-model" });
        lifecycle.emitLifecycleTerminal({ phase: "error", error });
      }
      if (mode !== "immediate") {
        terminal.capture("error", error);
        terminal.emit("error", error);
        terminal.emit("error", error);
      }
      await Promise.all(deliveries);
      expect(persistence).toBeDefined();
      await persistence;
      const errors = h.chat().filter(([, event]) => event.state === "error");
      expect(errors).toHaveLength(1);
      const payload = errors[0]?.[1];
      expect(Value.Check(ChatEventSchema, payload)).toBe(true);
      const history = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "model policy denial" }),
      );
      const notice = readRunFailureNotice(history.at(-1));
      expect(notice).toBeDefined();
      if (localDenial) {
        expect(payload).toMatchObject({
          errorMessage: expected,
          errorDetail: { providerErrorCode: "model_request_policy_denied", httpStatus: 403 },
        });
        expect(payload?.errorDetail?.failoverReason).toBeUndefined();
        if (mode !== "pre-start") {
          expect(payload?.errorDetail).toMatchObject({
            provider: "openai",
            model: "fixture-model",
          });
        }
        expect(notice).toMatchObject({
          runId: fixtureRunId,
          summary: expected,
          summaryAsTitle: true,
          presentation: { title: expected },
        });
        expect(requestedFailureRecoveries(notice?.presentation)).toEqual([]);
        expect(JSON.stringify([payload, history])).not.toContain(raw);
      } else {
        expect(notice?.summaryAsTitle).toBeUndefined();
        expect(notice?.cause).toMatchObject({ provider: "openai", failoverReason: "auth" });
        expect(
          readProviderRunFailurePresentation(notice?.cause, { openModelsAvailable: () => true }),
        ).toMatchObject({ title: "Sign-in failed", recoveries: ["open_models"] });
        expect(JSON.stringify([payload, history])).not.toContain(expected);
      }
      if (mode !== "immediate" || !localDenial) {
        return;
      }
      const assistant = createAgentHarnessAssistantMessage(
        { api: "openai-responses", provider: "openai", modelId: "fixture-model" },
        "Partial reply",
        { aborted: false, promptError: error },
      );
      expect(assistant).toMatchObject({
        errorCode: "model_request_policy_denied",
        errorMessage: expected,
      });
      const assistantHistory = projectChatDisplayMessages([assistant]);
      expect(JSON.stringify(assistantHistory)).toContain(expected);
      expect(JSON.stringify(assistantHistory)).not.toContain("sign in");
      expect(JSON.stringify(assistantHistory)).not.toContain(raw);
    });
  },
);
