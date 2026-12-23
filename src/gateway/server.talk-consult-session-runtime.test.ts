import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as cliRunner from "../agents/cli-runner.js";
import { createSteeredCliMessageInjection } from "../agents/cli-runner/execute-plugin.steered-transcript.js";
import { attachCliReplyBackend } from "../agents/cli-runner/execution-target.js";
import { captureCliRunToolAuthority } from "../agents/cli-runner/tool-authority.js";
import { runWithCliTurn } from "../agents/cli-runner/turn-admission.js";
import {
  registerTestEmbeddedRun,
  clearTestEmbeddedRun,
  createEmbeddedRunHandle,
} from "../agents/embedded-agent-runner/runs.test-support.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import {
  finalizeRequesterFinalAttachment,
  promoteRequesterFinalAttachment,
} from "../agents/subagents/requester-final-attachment.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  captureSessionControllerSettlement,
  getCurrentSessionControllerOwner,
} from "../sessions/session-controller.lifecycle.js";
import { getRpcSourceForGateway } from "../sessions/session-controller.rpc-sources.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../talk/agent-consult-tool.js";
import { controlTalkAgentRun } from "../talk/agent-run-control.js";
import { createOrResumeClientVoiceSession } from "../talk/client-voice-session.js";
import { clientVoiceSessionTesting } from "../talk/client-voice-session.test-support.js";
import { observeGatewayRunExecution } from "./agent-command.test-helpers.js";
import {
  createDirectChatContext,
  createHistoryEventHandler,
  subscribeAgentEvents,
} from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
import { createTalkClientAgentConsultRunner } from "./talk/client-agent-consult.js";
import { retainTalkClientRunAuthority } from "./talk/client-run-authority.js";
import { resolveTalkAgentConsultAuthority } from "./talk/client-tool-authority.js";
import { prepareTalkSessionTarget } from "./talk/session-target.js";
import {
  createGatewaySuiteHarness,
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

// mock-isolation: Declare a Claude CLI backend without loading the bundled Anthropic plugin;

vi.mock("../plugins/cli-backends.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/cli-backends.runtime.js")>();
  const backend = {
    id: "claude-cli",
    modelProvider: "anthropic",
    pluginId: "anthropic",
    config: { command: "claude" },
  };
  return {
    ...actual,
    resolveRuntimeCliBackends: (mode?: "metadata") => {
      const existing = (actual.resolveRuntimeCliBackends as (mode?: "metadata") => unknown[])(mode);
      return mode === "metadata"
        ? [
            ...existing,
            { id: backend.id, modelProvider: backend.modelProvider, pluginId: "anthropic" },
          ]
        : [...existing, backend];
    },
  };
});

const MODEL_REF = "anthropic/claude-sonnet-5-5";
const runCliAgent = vi.spyOn(cliRunner, "runCliAgent");
const runEmbeddedAgent = vi.spyOn(embeddedAgent, "runEmbeddedAgent");
installGatewayTestHooks({ scope: "suite" });
const sessionKey = "agent:main:main";
const connectionId = "talk-session-runtime-ui";
let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
let context: GatewayRequestContext;
let client: GatewayClient;
let storePath: string;
let sessionId: string;
let voiceSessionId: string | undefined;
let requestExecution: Awaited<ReturnType<typeof observeGatewayRunExecution>>;

const answer = (text: string, provider: string) => ({
  payloads: [{ text }],
  meta: {
    durationMs: 0,
    terminalReply: { disposition: "visible" as const, text },
    agentMeta: { sessionId, provider, model: "claude-sonnet-5-5", usage: { input: 1, output: 1 } },
  },
});

beforeAll(async () => {
  harness = await createGatewaySuiteHarness();
});
afterAll(async () => {
  await harness.close();
});

async function prepare(entry: Partial<SessionEntry>, runtime = "claude-cli") {
  requestExecution = await observeGatewayRunExecution();
  sessionId = randomUUID();
  storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: {
      main: { sessionId, updatedAt: Date.now(), status: "done", ...entry },
      ...(entry.parentSessionKey && {
        [entry.parentSessionKey]: {
          sessionId: randomUUID(),
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-5-5",
        },
      }),
    },
  });
  const previous = getRuntimeConfig();
  await prepareGatewayReplyRuntimeForTest({
    force: true,
    config: {
      ...previous,
      agents: {
        ...previous.agents,
        defaults: {
          ...previous.agents?.defaults,
          model: entry.parentSessionKey ? undefined : { primary: MODEL_REF },
          models: { [MODEL_REF]: { agentRuntime: { id: runtime } } },
        },
      },
    },
  });
  context = createDirectChatContext({ getRuntimeConfig });
  client = {
    connId: connectionId,
    connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
    authenticatedUserProfile: gatewayProfile(
      ensureProfileForEmail("talk-session-runtime@example.test").id,
    ),
  };
  gatewayReplyMock.mockImplementation(getReplyFromConfig);
  dispatchInboundMessageMock.mockReset();
  voiceSessionId = await createOrResumeClientVoiceSession({
    agentId: "main",
    sessionKey,
    origin: "client",
    transcriptCapable: true,
  });
}

beforeEach(() => {
  runCliAgent.mockReset();
  runEmbeddedAgent.mockReset();
});
afterEach(async () => {
  try {
    await captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey, sessionId],
    });
    if (voiceSessionId) {
      await rpc("talk.client.close", { sessionKey, voiceSessionId });
    }
    await requestExecution.waitForCompletion();
  } finally {
    await requestExecution.restore();
    voiceSessionId = undefined;
    clientVoiceSessionTesting.reset();
    testState.sessionStorePath = undefined;
    gatewayReplyMock.mockReset();
  }
});

async function rpc(method: string, params: Record<string, unknown>) {
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({
    req: { type: "req", id: randomUUID(), method, params },
    context,
    client,
    respond,
    isWebchatConnect: () => true,
  });
  expect(respond).toHaveBeenCalledOnce();
  const [ok, result, error] = expectDefined(respond.mock.calls[0], "Gateway RPC response");
  expect({ ok, error }).toEqual({ ok: true, error: undefined });
  return expectDefined(asOptionalRecord(result), "Gateway RPC result");
}

async function createRunner(
  getVoiceSessionId: () => string | undefined,
  runAuthority?: Awaited<ReturnType<typeof retainTalkClientRunAuthority>>,
) {
  return createTalkClientAgentConsultRunner({
    runAuthority,
    config: getRuntimeConfig(),
    context,
    sessionTarget: await prepareTalkSessionTarget(getRuntimeConfig(), sessionKey),
    ownerConnId: connectionId,
    authority: resolveTalkAgentConsultAuthority(client),
    getVoiceSessionId,
    initialItems: [],
    runIdPrefix: "talk-realtime-relay-consult",
  });
}

async function consult(
  question: string,
  adoptCompletionClaims = false,
  invalidate?: "abort" | "voice",
  expectedClaim = !invalidate,
  requesterFinal?: { append: (text: string) => boolean },
) {
  const callId = expectDefined(voiceSessionId, "voice session");
  let currentCallId: string | undefined = callId;
  const runner = await createRunner(() => currentCallId);
  try {
    if (adoptCompletionClaims) {
      runner.runPrompt.adoptCompletionClaims();
      const controller = new AbortController();
      const result = await runner.runPrompt({
        prompt: question,
        signal: controller.signal,
        requesterFinal,
      });
      if (invalidate === "abort") {
        controller.abort();
      } else if (invalidate === "voice") {
        currentCallId = randomUUID();
      }
      expect(
        runner.runPrompt.claimAppend(),
        "completed CLI consultation owns its spoken result",
      ).toBe(expectedClaim);
      expect(runner.runPrompt.claimAppend(), "completion is claimed once").toBe(false);
      return result;
    }
    return await runner.runArgs({ question });
  } finally {
    await captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey, sessionId],
    });
    await requestExecution.waitForCompletion();
  }
}

it("routes a child chat's voice consult through its parent's Claude CLI model without a default", async () => {
  await prepare({ parentSessionKey: "agent:main:parent" });
  runCliAgent.mockImplementation(async () => answer("CLI_ANSWER", "claude-cli"));
  runEmbeddedAgent.mockImplementation(async () => {
    throw new Error("No API key found for provider anthropic");
  });
  await expect(consult("CLI_QUESTION_771: what is on my calendar?")).resolves.toEqual({
    text: "CLI_ANSWER",
  });
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expect(runCliAgent).toHaveBeenCalledOnce();
  const run = expectDefined(runCliAgent.mock.calls[0]?.[0], "CLI dispatch");
  expect(run).toMatchObject({
    provider: "claude-cli",
    modelProvider: "anthropic",
    model: "claude-sonnet-5-5",
    agentId: "main",
    sessionKey,
    sessionId,
    senderIsOwner: true,
    trigger: "user",
  });
  expect(run.prompt).toContain("CLI_QUESTION_771");
  expect(run.runId).toMatch(/^talk-realtime-relay-consult-/);
  expect(run.toolsAllow).toBeUndefined();
});

it.each([
  { persisted: "low" as const, voice: undefined, expected: "high" },
  { persisted: undefined, voice: undefined, expected: "high" },
  { persisted: "low" as const, voice: "medium" as const, expected: "medium" },
])(
  "keeps main's voice thinking (Talk config, else high) through the command owner (%j)",
  async ({ persisted, voice, expected }) => {
    await prepare({ thinkingLevel: persisted });
    if (voice) {
      await prepareGatewayReplyRuntimeForTest({
        force: true,
        config: {
          ...getRuntimeConfig(),
          talk: { ...getRuntimeConfig().talk, consultThinkingLevel: voice },
        },
      });
    }
    runCliAgent.mockImplementation(async () => answer("THINKING_ANSWER", "claude-cli"));
    await expect(consult("THINKING_QUESTION")).resolves.toEqual({ text: "THINKING_ANSWER" });
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(runCliAgent.mock.calls[0]?.[0].thinkLevel).toBe(expected);
  },
);

it.each([false, true])(
  "retains completed CLI speech with correlation receipt present=%s",
  async (withReceipt) => {
    await prepare({});
    runCliAgent.mockImplementation(async ({ runId }) => {
      const result = answer("CLI_SPOKEN_ANSWER", "claude-cli");
      if (!withReceipt) {
        return result;
      }
      const requested = { provider: "anthropic", model: "claude-sonnet-5-5" };
      const terminalReceipt = {
        runId,
        sessionId,
        turnId: runId,
        requested,
        effective: { ...requested, responseModel: requested.model },
        successfulToolNames: [],
        rerouted: false,
      };
      return {
        ...result,
        meta: { ...result.meta, agentMeta: { ...result.meta.agentMeta, terminalReceipt } },
      };
    });
    await expect(consult("CLI_SPOKEN_QUESTION", true)).resolves.toEqual({
      text: "CLI_SPOKEN_ANSWER",
    });
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  },
);

it.each([undefined, "abort", "voice"] as const)(
  "retains yielded CLI acknowledgement and late-result ownership unless invalidated (%s)",
  async (invalidate) => {
    await prepare({});
    const append = vi.fn(() => true);
    const batch = {
      requesterAgentId: "main",
      requesterSessionKey: sessionKey,
      batchRunIds: ["yield-child"],
      rearmGeneration: 1,
    };
    runCliAgent.mockImplementation(async ({ runId }) => {
      expect(promoteRequesterFinalAttachment({ ...batch, requesterTurnRunId: runId })).toBe(true);
      const result = answer("CLI_YIELD_ACK", "claude-cli");
      return {
        ...result,
        meta: { ...result.meta, yielded: true, yieldAcknowledgment: "CLI_YIELD_ACK" },
      };
    });
    await expect(
      consult("CLI_YIELD_QUESTION", true, invalidate, !invalidate, { append }),
    ).resolves.toEqual({
      text: "CLI_YIELD_ACK",
      yielded: true,
    });
    finalizeRequesterFinalAttachment({
      ...batch,
      requesterSessionId: sessionId,
      requesterYieldBatch: true,
      pause: false,
      delivered: true,
      finalAssistantVisibleText: "CLI_LATE_RESULT",
    });
    expect(append.mock.calls).toEqual(invalidate ? [] : [["CLI_LATE_RESULT"]]);
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  },
);

it("retains exactly one embedded yielded acknowledgement and late result through real command dispatch", async () => {
  await prepare({}, "openclaw");
  const append = vi.fn(() => true);
  const batch = {
    requesterAgentId: "main",
    requesterSessionKey: sessionKey,
    batchRunIds: ["embedded-yield-child"],
    rearmGeneration: 1,
  };
  runEmbeddedAgent.mockImplementation(async (params) => {
    const instance = expectDefined(
      params.preparedRunAdmission?.operationalRunInstance,
      "prepared run instance",
    );
    const handle = createEmbeddedRunHandle({ runId: params.runId });
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        operationalRunInstance: instance,
        embeddedRunToolAuthorityBinding: () => ({
          acceptsRequesterOrigin: () => false,
          source: "attempt",
          project: () => "authority",
          projectAsync: async () => "authority",
          assertRegistrationActive: () => {},
          assertActive: () => {},
        }),
      },
      () => {
        registerTestEmbeddedRun(
          sessionId,
          handle,
          sessionKey,
          undefined,
          "main",
          expectDefined(getCurrentSessionControllerOwner(), "session controller owner"),
        );
      },
    );
    try {
      expect(promoteRequesterFinalAttachment({ ...batch, requesterTurnRunId: params.runId })).toBe(
        true,
      );
      const result = answer("EMBEDDED_YIELD_ACK", "anthropic");
      return {
        ...result,
        meta: { ...result.meta, yielded: true, yieldAcknowledgment: "EMBEDDED_YIELD_ACK" },
      };
    } finally {
      clearTestEmbeddedRun(sessionId, handle, sessionKey);
    }
  });
  await expect(
    consult("EMBEDDED_YIELD_QUESTION", true, undefined, true, { append }),
  ).resolves.toEqual({ text: "EMBEDDED_YIELD_ACK", yielded: true });
  finalizeRequesterFinalAttachment({
    ...batch,
    requesterSessionId: sessionId,
    requesterYieldBatch: true,
    pause: false,
    delivered: true,
    finalAssistantVisibleText: "EMBEDDED_LATE_RESULT",
  });
  expect(append.mock.calls).toEqual([["EMBEDDED_LATE_RESULT"]]);
  expect(runEmbeddedAgent).toHaveBeenCalledOnce();
  expect(runCliAgent).not.toHaveBeenCalled();
});

it("does not claim a visible CLI snapshot after incomplete settlement", async () => {
  await prepare({});
  runCliAgent.mockImplementation(async () => {
    const result = answer("CLI_VISIBLE_SNAPSHOT", "claude-cli");
    return {
      ...result,
      meta: {
        ...result.meta,
        stopReason: "error",
        error: { kind: "incomplete_turn" as const, message: "CLI stopped" },
      },
    };
  });
  await consult("CLI_INCOMPLETE_QUESTION", true, undefined, false);
});

it.each(["abort", "voice"] as const)(
  "rejects completed CLI speech after %s invalidation",
  async (invalidate) => {
    await prepare({});
    runCliAgent.mockImplementation(async () => answer("CLI_STALE_ANSWER", "claude-cli"));
    await expect(consult("CLI_STALE_QUESTION", true, invalidate)).resolves.toEqual({
      text: "CLI_STALE_ANSWER",
    });
  },
);

it("routes a locked native Codex chat's consult to its pinned harness instead of refusing it", async () => {
  await prepare({
    modelSelectionLocked: true,
    agentHarnessId: "codex",
    modelProvider: "openai",
    model: "gpt-6.1-sol",
  });
  runEmbeddedAgent.mockImplementation(async () => answer("CODEX_ANSWER", "openai"));
  await expect(consult("CODEX_QUESTION_772: summarise the thread.")).rejects.toThrow(
    /Agent harness runtime "codex" is unavailable/,
  );
  expect(runCliAgent).not.toHaveBeenCalled();
});

it.each([
  { injectable: false, foreign: false },
  { injectable: true, foreign: false },
  { injectable: true, foreign: true },
])(
  "settles CLI steering without an embedded registration (%j)",
  async ({ injectable, foreign }) => {
    await prepare({});
    let nativeWrites = 0;
    let activeRunId: string | undefined;
    const started = createDeferredCore();
    const finish = createDeferredCore();
    runCliAgent.mockImplementation(async (input) =>
      runWithCliTurn(input, async (params) => {
        using policy = captureCliRunToolAuthority(params, {
          agentId: "main",
          workspaceDir: params.workspaceDir!,
          cwd: params.cwd ?? params.workspaceDir!,
          agentDir: params.agentDir ?? "/agent",
        });
        const { fingerprint } = await policy.bindQuestions(
          { provider: "anthropic", model: params.model! },
          () => undefined,
        );
        const detach = attachCliReplyBackend(
          { ...params, toolAuthorityFingerprint: fingerprint },
          () => {},
          injectable
            ? {
                supportsTranscriptCommitWait: true,
                messageInjectionV2: createSteeredCliMessageInjection({
                  signal: params.abortSignal ?? new AbortController().signal,
                  context: { params, backendResolved: { id: "claude-cli" } },
                  getInjection: () => ({
                    isAvailable: () => true,
                    queueMessage: async (_text, admitInput) => {
                      await admitInput(() => {
                        nativeWrites++;
                      });
                    },
                  }),
                }),
              }
            : undefined,
        );
        activeRunId = params.runId;
        started.resolve();
        try {
          await finish.promise;
          return answer("CLI_FIRST_ANSWER", "claude-cli");
        } finally {
          detach?.();
        }
      }),
    );
    const runAuthority = await retainTalkClientRunAuthority({ client, context });
    const runner = await createRunner(() => voiceSessionId, runAuthority);
    runner.runPrompt.adoptCompletionClaims();
    const first = runner.runPrompt({ prompt: "First spoken request" });
    await started.promise;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (foreign) {
        const result = await controlTalkAgentRun({
          sessionKey,
          text: "Foreign spoken request",
          mode: "steer",
          runTarget: {
            runId: expectDefined(activeRunId, "active CLI run ID"),
            signal: new AbortController().signal,
            isCurrent: () => true,
          },
        });
        expect(result.ok).toBe(false);
        expect(nativeWrites).toBe(0);
        return;
      }
      const steering = Promise.race([
        runner.runPrompt.steer!({ prompt: "Second spoken request" }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("STEERING_DEADLOCK")), 2000);
        }),
      ]);
      if (injectable) {
        await expect(steering).resolves.toEqual({ text: "" });
      } else {
        await expect(steering).rejects.not.toThrow("STEERING_DEADLOCK");
      }
      expect(nativeWrites).toBe(injectable ? 1 : 0);
    } finally {
      clearTimeout(timeout);
      finish.resolve();
      await first;
      expect(runner.runPrompt.claimAppend()).toBe(true);
      runAuthority.release();
    }
  },
);

async function startActiveTurn(finalText: string, origin: "voice" | "typed" = "voice") {
  let nativeWrites = 0;
  let activeRunId: string | undefined;
  const started = createDeferredCore();
  const finish = createDeferredCore();
  runCliAgent.mockImplementation(async (input) =>
    runWithCliTurn(input, async (params) => {
      using policy = captureCliRunToolAuthority(params, {
        agentId: "main",
        workspaceDir: params.workspaceDir!,
        cwd: params.cwd ?? params.workspaceDir!,
        agentDir: params.agentDir ?? "/agent",
      });
      const { fingerprint } = await policy.bindQuestions(
        { provider: "anthropic", model: params.model! },
        () => undefined,
      );
      const detach = attachCliReplyBackend(
        { ...params, toolAuthorityFingerprint: fingerprint },
        () => {},
        {
          supportsTranscriptCommitWait: true,
          messageInjectionV2: createSteeredCliMessageInjection({
            signal: params.abortSignal ?? new AbortController().signal,
            context: { params, backendResolved: { id: "claude-cli" } },
            getInjection: () => ({
              isAvailable: () => true,
              queueMessage: async (_text, admitInput) => {
                await admitInput(() => {
                  nativeWrites++;
                });
              },
            }),
          }),
        },
      );
      activeRunId = params.runId;
      started.resolve();
      try {
        await finish.promise;
        return answer(finalText, "claude-cli");
      } finally {
        detach?.();
      }
    }),
  );
  const runAuthority = await retainTalkClientRunAuthority({ client, context });
  const requester = client;
  client = {
    ...requester,
    internal: { ...requester.internal, operatorRunAuthority: runAuthority.operatorAuthority },
  };
  const consultRunId =
    origin === "voice" ? await toolCall("Start the long voice task") : await typedTurn();
  await started.promise;
  return {
    consultRunId,
    runId: expectDefined(activeRunId, "active CLI run ID"),
    writes: () => nativeWrites,
    finish: async () => {
      finish.resolve();
      try {
        await vi.waitFor(() =>
          expect(
            getRpcSourceForGateway(consultRunId, context.resolveGatewayContext),
          ).toBeUndefined(),
        );
      } finally {
        client = requester;
        runAuthority.release();
      }
    },
  };
}

async function typedTurn() {
  const runId = randomUUID();
  void handleGatewayRequest({
    req: {
      type: "req",
      id: randomUUID(),
      method: "chat.send",
      params: { sessionKey, message: "Start the long typed task", idempotencyKey: runId },
    },
    context,
    client,
    respond: vi.fn<RespondFn>(),
    isWebchatConnect: () => true,
  });
  return runId;
}

async function toolCall(question: string) {
  const result = await rpc("talk.client.toolCall", {
    sessionKey,
    voiceSessionId: expectDefined(voiceSessionId, "voice session"),
    callId: randomUUID(),
    name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
    args: { question },
  });
  return expectDefined(result.runId as string | undefined, "consult run ID");
}

async function steerVoiceConsult(question: string, writes: () => number) {
  const before = writes();
  const runId = await toolCall(question);
  await vi.waitFor(() => expect(writes()).toBe(before + 1));
  await vi.waitFor(() => {
    const source = getRpcSourceForGateway(runId, context.resolveGatewayContext);
    expect(source ? source.adapter.pendingReplyAfterAdoption : true).toBe(true);
  });
  return runId;
}

function chatFinals(runId: string) {
  return [
    ...vi.mocked(context.broadcast).mock.calls.map(([event, payload]) => ({
      event,
      payload: asOptionalRecord(payload),
      connIds: undefined as string[] | undefined,
    })),
    ...vi.mocked(context.broadcastToConnIds).mock.calls.map(([event, payload, connIds]) => ({
      event,
      payload: asOptionalRecord(payload),
      connIds: [...connIds],
    })),
  ]
    .filter(
      ({ event, payload }) =>
        event === "chat" && payload?.runId === runId && payload.state === "final",
    )
    .map(({ payload, connIds }) => {
      const message = asOptionalRecord(payload?.message);
      const text =
        message?.text ??
        (Array.isArray(message?.content)
          ? message.content
              .map((block) => asOptionalRecord(block)?.text)
              .filter((part) => typeof part === "string")
              .join("")
          : null);
      return connIds ? { text, connIds } : { text };
    });
}

function emitActive(runId: string, stream: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, stream, data });
}

function emitText(runId: string, itemId: string, text: string) {
  emitActive(runId, "assistant", { itemId, text, delta: text });
}

function voiceTexts(runId: string) {
  const finals = chatFinals(runId).filter(({ text }) => text !== null);
  const spoken = finals.filter((final) => final.connIds?.includes(connectionId));
  return (spoken.length > 0 ? spoken : finals).map(({ text }) => text);
}

it("speaks steered assistant text that the voice consult's final leaves out", async () => {
  await prepare({});
  const active = await startActiveTurn("CLI_FINAL_REPORT");
  try {
    const steered = await steerVoiceConsult("STEERED_QUESTION", active.writes);
    expect(chatFinals(steered)).toEqual([]);
    emitText(active.runId, "m2", "STEERED_INTERIM_REPLY");
    expect(chatFinals(steered)).toEqual([]);
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    await vi.waitFor(() => expect(voiceTexts(steered)).toEqual(["STEERED_INTERIM_REPLY"]));
  } finally {
    await active.finish();
  }
});

it("sends the voice consult's lifecycle final unchanged to every connection", async () => {
  await prepare({});
  context.addChatRun = (runId, entry) => context.chatRunState.registry.add(runId, entry);
  const unsubscribe = subscribeAgentEvents(await createHistoryEventHandler(context));
  const active = await startActiveTurn("CLI_FINAL_REPORT");
  const code = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
  try {
    const steered = await steerVoiceConsult("STEERED_QUESTION", active.writes);
    emitText(active.runId, "m2", "STEERED_INTERIM_REPLY");
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    await vi.waitFor(() => expect(voiceTexts(steered)).toEqual(["STEERED_INTERIM_REPLY"]));
    emitText(active.runId, "m3", code);
    emitActive(active.runId, "lifecycle", { phase: "end" });
    await vi.waitFor(() =>
      expect(chatFinals(active.consultRunId).filter(({ text }) => text !== null)).toEqual([
        { text: `STEERED_INTERIM_REPLY\n\n${code}` },
      ]),
    );
  } finally {
    await active.finish();
    await unsubscribe();
  }
});

it("stops a waiting steered voice consult by its exact run id without stopping the active run", async () => {
  await prepare({});
  const active = await startActiveTurn("CLI_FINAL_REPORT");
  try {
    const steered = await steerVoiceConsult("STEERED_QUESTION", active.writes);
    await expect(rpc("chat.abort", { sessionKey, runId: steered })).resolves.toMatchObject({
      aborted: true,
    });
    await vi.waitFor(() =>
      expect(getRpcSourceForGateway(steered, context.resolveGatewayContext)).toBeUndefined(),
    );
    emitText(active.runId, "m2", "LATE_REPLY_AFTER_STOP");
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(voiceTexts(steered)).toEqual([]);
    expect(context.dedupe.get(`chat:${steered}`)?.payload).toMatchObject({
      summary: "aborted",
      stopReason: "rpc",
    });
    await expect(rpc("agent.wait", { runId: steered, timeoutMs: 0 })).resolves.toMatchObject({
      status: "error",
      stopReason: "rpc",
    });
    expect(
      getRpcSourceForGateway(active.consultRunId, context.resolveGatewayContext),
    ).toBeDefined();
  } finally {
    await active.finish();
  }
  expect(context.dedupe.get(`chat:${active.consultRunId}`)?.payload).toMatchObject({
    status: "ok",
  });
});

it("settles a waiting steered voice consult when the whole session is stopped", async () => {
  await prepare({});
  const active = await startActiveTurn("CLI_FINAL_REPORT");
  try {
    const steered = await steerVoiceConsult("STEERED_QUESTION", active.writes);
    await expect(rpc("chat.abort", { sessionKey })).resolves.toMatchObject({ aborted: true });
    await vi.waitFor(() =>
      expect(getRpcSourceForGateway(steered, context.resolveGatewayContext)).toBeUndefined(),
    );
    emitText(active.runId, "m2", "LATE_REPLY_AFTER_STOP");
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(voiceTexts(steered)).toEqual([]);
  } finally {
    await active.finish();
  }
});

it("gives commentary after a tool call to the newest of several steered voice consults", async () => {
  await prepare({});
  const active = await startActiveTurn("CLI_FINAL_REPORT");
  try {
    const older = await steerVoiceConsult("FIRST_STEERED_QUESTION", active.writes);
    const newer = await steerVoiceConsult("SECOND_STEERED_QUESTION", active.writes);
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    emitActive(active.runId, "tool", { phase: "end", name: "read" });
    emitActive(active.runId, "item", {
      kind: "preamble",
      itemId: "commentary-1",
      phase: "end",
      progressText: "SHARED_COMMENTARY_REPLY",
    });
    await vi.waitFor(() => expect(voiceTexts(newer)).toEqual(["SHARED_COMMENTARY_REPLY"]));
    expect(chatFinals(older)).toEqual([{ text: null }]);
  } finally {
    await active.finish();
  }
});

it("leaves an answer that only ends with the voice consult to its own final", async () => {
  await prepare({});
  const active = await startActiveTurn("LAST_SEGMENT_ANSWER");
  try {
    const steered = await steerVoiceConsult("STEERED_QUESTION", active.writes);
    emitText(active.runId, "m2", "LAST_SEGMENT_ANSWER");
    emitActive(active.runId, "lifecycle", { phase: "end" });
    await vi.waitFor(() => expect(chatFinals(steered)).toEqual([{ text: null }]));
    await vi.waitFor(() =>
      expect(getRpcSourceForGateway(steered, context.resolveGatewayContext)).toBeUndefined(),
    );
  } finally {
    await active.finish();
  }
});

it("leaves a voice consult beside a typed turn to the follow-up queue", async () => {
  await prepare({});
  const active = await startActiveTurn("TYPED_FINAL", "typed");
  try {
    const steered = await toolCall("STEERED_QUESTION");
    emitText(active.runId, "m2", "TYPED_INTERIM_REPLY");
    emitActive(active.runId, "tool", { phase: "start", name: "read" });
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(active.writes()).toBe(0);
    expect(chatFinals(steered)).toEqual([]);
  } finally {
    await active.finish();
  }
});
