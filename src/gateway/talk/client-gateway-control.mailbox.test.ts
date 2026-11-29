import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { resetSessionControllerStateForTest } from "../../sessions/session-lifecycle-admission.test-support.js";
import { createChatRunState } from "../server-chat-state.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createControlFixture } from "./client-control-fixture.test-support.js";

const appendInjectedAssistantMessageToTranscript = vi.hoisted(() =>
  vi.fn(async (_params: unknown) => ({ ok: true })),
);

// mock-isolation: Mailbox ordering observes the receipt without opening a real transcript.
vi.mock("../server-methods/chat-transcript-inject.js", () => ({
  appendInjectedAssistantMessageToTranscript,
}));

const { config, coreParams, mocks } = await vi.hoisted(
  () => import("./client-gateway-control.agent-consult.test-support.js"),
);

// mock-isolation: Mailbox ordering uses fixture-owned run admission instead of the process-wide model and tool authority context.
vi.mock("../../agents/admitted-run-context.js", () => ({
  closeAdmittedRunDelegatedAuthority: vi.fn(),
  createOperationalRunInstanceRef: mocks.createOperationalRunInstanceRef,
  prepareAgentRunAdmission: mocks.prepareAgentRunAdmission,
}));
// mock-isolation: The gated backend controls mailbox execution order without starting a real model run.
vi.mock("../../agents/embedded-agent.js", () => ({
  runEmbeddedAgent: mocks.runEmbeddedAgentCore,
}));
// mock-isolation: command-owner stand-in keeps the gated backend in control of mailbox ordering.
vi.mock("../../agents/agent-command.js", async () => {
  const { createTalkCommandOwnerStandIn } =
    await import("./client-agent-runtime.command-owner.test-support.js");
  return {
    agentCommandFromGatewayIngress: createTalkCommandOwnerStandIn({
      run: (params) => mocks.runEmbeddedAgentCore(params),
      prepareAdmission: (params) => mocks.prepareAgentRunAdmission(params),
    }),
  };
});
vi.mock("../../talk/agent-consult-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../talk/agent-consult-runtime.js")>()),
  consultRealtimeVoiceAgentInSessionRuntime: mocks.consultRealtimeVoiceAgent,
}));

import { parseRealtimeVoiceAgentConsultArgs } from "../../talk/agent-consult-tool.js";
import {
  createConsultRunner,
  resetConsultFixture,
} from "./client-gateway-control.agent-consult-fixture.test-support.js";
import type { ConsultParams } from "./client-gateway-control.agent-consult.test-support.js";
import { controlContext } from "./client-gateway-control.test-support.js";
import { createTalkRunCancel } from "./realtime-run-control.js";

const sessionTarget = {
  agentId: "researcher",
  sessionKey: "agent:researcher:talk",
  canonicalKey: "agent:researcher:talk",
  storePath: "/tmp/sessions",
  assertCurrent: () => {},
};
const channelTurn = {
  sessionKey: sessionTarget.canonicalKey,
  sessionId: "session-talk",
  agentId: sessionTarget.agentId,
  storePath: sessionTarget.storePath,
};

const order: string[] = [];

/** Parks the next backend run until the returned gate is released. */
function gate(backend = true) {
  const started = createDeferred();
  const released = createDeferred();
  const run = async (params: { prompt: string; abortSignal?: AbortSignal }) => {
    order.push(params.prompt);
    started.resolve();
    params.abortSignal?.addEventListener(
      "abort",
      () => released.reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
    await released.promise;
    return {
      payloads: [],
      meta: { durationMs: 0, terminalReply: { disposition: "visible", text: "done" } },
    };
  };
  if (backend) {
    mocks.runEmbeddedAgentCore.mockImplementationOnce(run);
  }
  return { started, release: () => released.resolve(), run };
}

function createOwner(
  flushTranscript: () => Promise<void> = async () => undefined,
  boundGateway = false,
) {
  const context: GatewayRequestContext = controlContext();
  if (boundGateway) {
    context.resolveGatewayContext = () => context;
  }
  const runner = createConsultRunner({
    context,
    sessionTarget,
    ownerConnId: "conn-talk",
    getVoiceSessionId: () => "voice-talk",
  });
  const { owner, bridge } = createControlFixture({
    voiceSessionId: "voice-talk",
    sessionTarget,
    connId: "conn-talk",
    runToolAgentConsult: runner.runArgs,
    runAgentConsult: runner.runOwnedArgs,
    flushTranscript,
    context,
  });
  owner.control.bindBridge(bridge);
  owner.activate();
  const consult = (callId: string, question: string) =>
    owner.control.onToolCall?.({
      itemId: `item-${callId}`,
      callId,
      name: "openclaw_agent_consult",
      args: { question },
    });
  return {
    owner,
    bridge,
    consult,
    enqueue: (kind: "channel" | "consult", prompt: string) => {
      const task = gate(kind === "consult");
      const done =
        kind === "channel" ? withSessionTurn(channelTurn, () => task.run({ prompt })) : undefined;
      if (kind === "consult") {
        consult(prompt, prompt);
      }
      return { ...task, done };
    },
    expectResults: (...ids: string[]) =>
      vi.waitFor(() =>
        expect(bridge.submitToolResult.mock.calls).toEqual(
          ids.map((id) => [id, { result: `answer: ${id}` }]),
        ),
      ),
  };
}

let runSequence = 0;
const startedRunIds: string[] = [];

beforeEach(() => {
  mocks.runEmbeddedAgentCore.mockReset();
  resetConsultFixture();
  appendInjectedAssistantMessageToTranscript.mockClear();
  order.length = 0;
  startedRunIds.length = 0;
  mocks.consultRealtimeVoiceAgent.mockImplementation(async (params: ConsultParams) => {
    const { question } = parseRealtimeVoiceAgentConsultArgs(params.args);
    const runId = `talk-run-${++runSequence}`;
    startedRunIds.push(runId);
    const registration = await params.onRunStarted?.({
      runId,
      sessionId: "session-talk",
      timeoutMs: 60_000,
    });
    try {
      await params.agentRuntime.runEmbeddedAgent({
        ...coreParams,
        runId,
        prompt: question,
        abortSignal: registration?.abortSignal ?? params.abortSignal,
      });
      return { text: `answer: ${question}` };
    } finally {
      registration?.cleanup?.();
    }
  });
});

afterEach(resetSessionControllerStateForTest);

it("runs a Gateway-bound voice consult outside the request scope", async ({ signal }) => {
  const { bridge, enqueue, owner, expectResults } = createOwner(undefined, true);
  const earlyReply = createDeferred<never>();
  bridge.submitToolResult.mockImplementationOnce(async (...args: unknown[]) => {
    earlyReply.reject(
      new Error(`Talk settled before its backend started: ${JSON.stringify(args[1])}`),
    );
  });
  const task = enqueue("consult", "configure the Dial");
  try {
    await withinTest(Promise.race([task.started.promise, earlyReply.promise]), signal);
    expect(order).toEqual(["configure the Dial"]);
    task.release();
    await expectResults("configure the Dial");
  } finally {
    task.release();
    await owner.close();
  }
});

it.each([
  ["consult", "consult", ["first", "second"]],
  ["channel", "consult", ["second"]],
  ["consult", "channel", ["first"]],
] as const)(
  "runs %s then %s FIFO across transcript flush",
  async (firstKind, secondKind, callIds) => {
    const flush = createDeferred();
    const { enqueue, owner, expectResults } = createOwner(() => flush.promise);
    const first = enqueue(firstKind, "first");
    const second = enqueue(secondKind, "second");
    flush.resolve();
    await first.started.promise;
    if (firstKind === "channel") {
      await vi.waitFor(() => expect(mocks.consultRealtimeVoiceAgent).toHaveBeenCalledOnce());
    }
    expect(order).toEqual(["first"]);
    first.release();
    await second.started.promise;
    expect(order).toEqual(["first", "second"]);
    second.release();
    await Promise.all([first.done, second.done]);
    await expectResults(...callIds);
    expect(order).toEqual(["first", "second"]);
    await owner.close();
  },
);

it("cancels a running consult through Stop and keeps the session's waiting turn", async () => {
  const hook = vi.fn();
  registerInternalHook("command:stop", hook);
  const consultGate = gate();
  const { bridge, consult, owner } = createOwner();
  try {
    consult("call-1", "cancel me");
    await consultGate.started.promise;
    const waitingRan = vi.fn();
    const waiting = withSessionTurn(channelTurn, async () => waitingRan());
    const cancelRun = createTalkRunCancel({
      sessionTarget,
      context: {
        getRuntimeConfig: () => config,
        chatRunState: createChatRunState(),
        removeChatRun: vi.fn(),
        agentRunSeq: new Map(),
        broadcast: vi.fn(),
        nodeSendToSession: vi.fn(),
      },
      connId: "conn-talk",
    });

    await expect(cancelRun(startedRunIds[0]!)).resolves.toBe(true);
    await waiting;
    expect(waitingRan).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(bridge.submitToolResult.mock.calls).toEqual([
        [
          "call-1",
          {
            status: "cancelled_by_user",
            message: "The user stopped this task. Do not retry unless the user asks again.",
          },
        ],
      ]),
    );
    await vi.waitFor(() =>
      expect(appendInjectedAssistantMessageToTranscript).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionKey: sessionTarget.canonicalKey,
          sessionId: "session-talk",
          requireScopeIdentity: true,
          idempotencyKey: `talk-consult-stop:${startedRunIds[0]}`,
          message: "The user stopped this task. Do not retry unless the user asks again.",
        }),
      ),
    );
    expect(hook).toHaveBeenCalledOnce();
    expect(hook.mock.calls[0]?.[0]).toMatchObject({
      action: "stop",
      context: { commandSource: "talk", senderId: "conn-talk" },
    });
  } finally {
    unregisterInternalHook("command:stop", hook);
    await owner.close();
  }
});

it("keeps an in-flight consult running across a preserveRuns transport replacement", async () => {
  const consultGate = gate();
  const { bridge, consult, owner } = createOwner();
  consult("call-1", "survives");
  await consultGate.started.promise;

  await owner.close({ preserveLogicalSession: true, preserveRuns: true });
  consultGate.release();

  await expect(mocks.consultRealtimeVoiceAgent.mock.results[0]?.value).resolves.toEqual({
    text: "answer: survives",
  });
  // The retired transport owns no presentation; the run itself still completed.
  expect(bridge.submitToolResult).not.toHaveBeenCalled();
  expect(appendInjectedAssistantMessageToTranscript).not.toHaveBeenCalled();
  const next = gate();
  const replacement = createOwner();
  replacement.consult("call-2", "next");
  await next.started.promise;
  next.release();
  await vi.waitFor(() =>
    expect(replacement.bridge.submitToolResult.mock.calls).toEqual([
      ["call-2", { result: "answer: next" }],
    ]),
  );
  await replacement.owner.close();
});
