import assert from "node:assert/strict";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
  WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE,
} from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
  WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES as MAX_BYTES,
  WORKER_INFERENCE_MAX_CONTEXT_MESSAGES as MAX_MESSAGES,
} from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import type { OperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "../../agents/admitted-run-context.test-support.js";
import { buildRuntimeContextCustomMessage } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { prepareParticipationTestRun } from "../../agents/participation-ceiling.test-support.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { createZeroUsageFixture } from "../../agents/test-helpers/usage-fixtures.js";
import { testWorkerDescriptor } from "../../node-host/node-worker-supervisor.test-support.js";
import {
  parseWorkerLaunchDescriptor,
  parseWorkerLaunchPlan,
  type WorkerLaunchPlan,
} from "../../worker/launch-descriptor.js";
import {
  nodeWorkerPlanHash,
  parseNodeWorkerLaunchInput,
} from "../../worker/node-supervisor-protocol.js";
import { createWorkerImageHistory } from "../../worker/replay-images.test-support.js";
import { parseWorkerProcessRequest } from "../../worker/worker-process-protocol.js";
import { measureNodeWorkerLaunchBytes } from "./node-launch-adapter.js";
import {
  assertSupportedTurn,
  fitLaunchDescriptorWithRuntimeIdentity,
  prepareWorkerExecutionAssignment,
  windowInitialMessages,
} from "./worker-turn-payload.js";

it("preserves the worker plan identity across the requester wire encoding", () => {
  const plan = testWorkerDescriptor("/tmp/workspace", "prompt", "turn");
  Object.assign(
    plan.assignment,
    prepareWorkerExecutionAssignment({
      operator: createTestOperatorAuthority({ profileId: "person", scopes: ["operator.admin"] }),
      protocolFeatures: [WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE],
      supervisorSupportsRequesterProcessStop: true,
      permissionMode: undefined,
      workspaceDir: "/tmp/workspace",
      session: { agentId: "main", sessionKey: "agent:main:proof", sessionId: "session" },
    }),
  );
  const input = launchInput(plan);
  expect(nodeWorkerPlanHash(parseNodeWorkerLaunchInput(JSON.stringify(input)))).toBe(
    nodeWorkerPlanHash(input),
  );
});

it("refuses participating input at direct worker execution preflight", () => {
  expect(() =>
    assertSupportedTurn({
      runId: "participant-worker",
      timeoutMs: 60_000,
      sessionId: "session",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/workspace",
      prompt: "hello",
      ...prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:session",
      }),
    }),
  ).toThrow(
    "Participating inputs require Gateway-local OpenClaw execution. Worker placements cannot enforce their permission ceiling; use a Gateway-local OpenClaw session.",
  );
});

const runtimeIdentityToken = vi.hoisted(() => ({
  value: "fixture-runtime-identity-token",
  measure: vi.fn(() => Buffer.byteLength("fixture-runtime-identity-token", "utf8")),
  mint: vi.fn(
    async (_params: { operationalRunInstance: OperationalRunInstanceRef }) =>
      "fixture-runtime-identity-token",
  ),
}));

vi.mock("../agent-runtime-identity-token.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-identity-token.js")>()),
  measureAgentRuntimeIdentityTokenBytes: runtimeIdentityToken.measure,
}));

const PROVIDER_REPLAY = {
  v: 1 as const,
  type: "openai-responses-compaction",
  data: "opaque-worker-replay",
  provider: "openai",
  api: "openai-responses",
  model: "gpt-5.6-luna",
  baseUrlHash: "ozhevd1smnk8s",
};
type Messages = WorkerLaunchPlan["assignment"]["initialMessages"];
let runInstance: OperationalRunInstanceRef;

function userMessage(text: string, timestamp: number): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp };
}

function userHistory(count: number, prefix: string, start = 1) {
  return Array.from({ length: count }, (_, index) =>
    userMessage(`${prefix}-${index}`, start + index),
  );
}

function assistantMessage(timestamp: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "visible" }],
    api: PROVIDER_REPLAY.api,
    provider: PROVIDER_REPLAY.provider,
    model: PROVIDER_REPLAY.model,
    providerReplay: structuredClone(PROVIDER_REPLAY),
    usage: { ...createZeroUsageFixture(), input: 1, output: 1, totalTokens: 2 },
    stopReason: "stop",
    timestamp,
  };
}

function toolResultMessage(details: unknown, timestamp: number): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "call-replay",
    toolName: "read",
    content: [{ type: "text", text: "result" }],
    details,
    isError: false,
    timestamp,
  };
}

function buildDescriptor(messages: Messages, token = runtimeIdentityToken.value): WorkerLaunchPlan {
  const plan = testWorkerDescriptor("/tmp/workspace", "prompt", "turn");
  Object.assign(plan.assignment, {
    agentId: "main",
    operationalRunInstance: runInstance,
    agentRuntimeIdentityToken: token,
    runId: "run",
    suppressPromptTranscript: true,
    modelRef: { provider: "openai", model: "gpt-5.6-luna" },
    initialMessages: messages,
  });
  return plan;
}

function launchInput(plan: WorkerLaunchPlan): Parameters<typeof measureNodeWorkerLaunchBytes>[1] {
  return {
    environmentSession: 1,
    launchId: plan.assignment.turnId,
    gatewayNamespace: "fixture-gateway",
    expectedBundleHash: plan.admission.handshake.bundleHash,
    placementGeneration: 1,
    descriptor: plan,
  };
}

function measureLaunch(plan: WorkerLaunchPlan): number {
  return measureNodeWorkerLaunchBytes("fixture-node", launchInput(plan));
}

function fit(messages: Messages, parsed = false) {
  return fitLaunchDescriptorWithRuntimeIdentity({
    build: (token, initialMessages) => {
      const plan = buildDescriptor(initialMessages, token);
      return parsed ? parseWorkerLaunchPlan(plan) : plan;
    },
    measure: measureLaunch,
    mintToken: runtimeIdentityToken.mint,
    messages,
    runtimeIdentity: {
      agentId: "main",
      sessionKey: "worker:session",
      operationalRunInstance: runInstance,
    },
  });
}

it("prepares and sizes a fitting launch only once, including an empty first-turn history", async () => {
  const build = vi.fn((token: string, messages: Messages) =>
    parseWorkerLaunchPlan(buildDescriptor(messages, token)),
  );
  const measure = vi.fn(measureLaunch);
  const result = await fitLaunchDescriptorWithRuntimeIdentity({
    build,
    measure,
    messages: [],
    mintToken: runtimeIdentityToken.mint,
    runtimeIdentity: {
      agentId: "main",
      sessionKey: "worker:session",
      operationalRunInstance: runInstance,
    },
  });
  expect(result.kind).toBe("launch");
  expect(build).toHaveBeenCalledOnce();
  expect(measure).toHaveBeenCalledOnce();
});

function completeWindow(messages: AgentMessage[], promptMessages = 1) {
  const projected = windowInitialMessages(messages, promptMessages);
  assert(projected.kind === "complete", "expected complete projection");
  return projected.messages;
}

function toolResultAt(messages: Messages, index: number) {
  const message = messages[index];
  assert(message?.role === "toolResult", "expected tool result");
  return message;
}

function replayPayload() {
  return completeWindow([assistantMessage(1), toolResultMessage({ payload: "" }, 2)]);
}

function measuredDescriptor(messages: Messages) {
  return parseWorkerLaunchPlan(buildDescriptor(messages));
}

async function launched(messages: Messages, parsed = false) {
  const result = await fit(messages, parsed);
  assert(result.kind === "launch", "expected launch plan");
  return result.plan;
}

beforeEach(() => {
  vi.clearAllMocks();
  runInstance = createTestAdmittedRunContext("run").operationalRunInstance;
});

describe("windowInitialMessages", () => {
  it.each([{}, { source: "openclaw-runtime-context", runtimeContextCarrier: false }])(
    "rejects invalid runtime carrier metadata %j",
    (details) => {
      expect(() =>
        windowInitialMessages([
          {
            role: "custom",
            customType: "openclaw.runtime-context",
            content: "retained context",
            display: false,
            details,
            timestamp: 1,
          },
        ]),
      ).toThrow("Invalid worker runtime context");
    },
  );

  it.each([false, true])(
    "retains hidden runtime context before the provider replay anchor (structured: %s)",
    (structured) => {
      const context = buildRuntimeContextCustomMessage(
        "Active exec sessions: none",
        structured
          ? [{ kind: "conversation-data", text: "Active exec sessions: none" }]
          : undefined,
      );
      assert(context, "Expected runtime context");
      const history = [userMessage("previous turn", 1), context, assistantMessage(3)];
      expect(windowInitialMessages(history)).toEqual({ kind: "complete", messages: history });
    },
  );

  it("pins the newest replay carrier when the normal cutoff would pass it", () => {
    const result = completeWindow([
      userMessage("old", 1),
      assistantMessage(2),
      ...userHistory(MAX_MESSAGES - 2, "suffix", 3),
    ]);
    expect(result).toHaveLength(MAX_MESSAGES - 1);
    expect(result[0]).toMatchObject({ role: "assistant", providerReplay: PROVIDER_REPLAY });
  });

  it("reserves two context slots for the complete current prompt", () => {
    const result = completeWindow(userHistory(MAX_MESSAGES, "history"), 2);
    expect(result).toHaveLength(MAX_MESSAGES - 2);
    expect(result[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "history-2" }],
    });
  });

  it("rejects replay that cannot leave two current-prompt slots", () => {
    const history = [assistantMessage(1), ...userHistory(MAX_MESSAGES - 2, "suffix", 2)];
    expect(windowInitialMessages(history, 2)).toEqual({
      kind: "provider-replay-unavailable",
      details: {
        reason: "provider-replay-message-limit",
        messageCount: MAX_MESSAGES - 1,
      },
    });
  });
});

describe("fitLaunchDescriptor", () => {
  it.each([0, 1])("fits the complete transport bound at cap %+i byte(s)", async (delta) => {
    const messages = replayPayload();
    const targetBytes = MAX_BYTES + delta;
    const emptyBytes = measureLaunch(measuredDescriptor(messages));
    toolResultAt(messages, 1).details = { payload: "x".repeat(targetBytes - emptyBytes) };
    expect(measureLaunch(measuredDescriptor(messages))).toBe(targetBytes);
    const fitted = await fit(messages, true);
    expect(fitted.kind).toBe(delta > 0 ? "provider-replay-unavailable" : "launch");
    expect(runtimeIdentityToken.mint).toHaveBeenCalledTimes(delta > 0 ? 0 : 1);
    if (fitted.kind === "launch") {
      expect(fitted.plan.assignment.operationalRunInstance).toEqual(runInstance);
      expect(fitted.plan.assignment.initialMessages[0]).toMatchObject({
        providerReplay: PROVIDER_REPLAY,
      });
    } else {
      expect(fitted).toMatchObject({
        reason: "provider-replay-launch-payload-limit",
        limitBytes: MAX_BYTES,
      });
    }
  });

  it("fits the actual near-ceiling launch transport with nested escaping", async () => {
    const messages = replayPayload();
    const emptyBytes = Buffer.byteLength(JSON.stringify(buildDescriptor(messages)));
    const payloadBytes = MAX_BYTES - 4_608 - emptyBytes;
    const escaped = '"\\\0\n'.repeat(500_000);
    toolResultAt(messages, 1).details = {
      payload: escaped + "x".repeat(payloadBytes - (JSON.stringify(escaped).length - 2)),
    };
    const candidate = measuredDescriptor(messages);
    parseNodeWorkerLaunchInput(JSON.stringify(launchInput(candidate)));
    const suffix = "/__openclaw__/worker";
    const prefix = "wss://worker.invalid/";
    const descriptor = parseWorkerLaunchDescriptor({
      ...candidate,
      connectionEndpoint: {
        kind: "websocket",
        url: prefix + "x".repeat(4_096 - prefix.length - suffix.length) + suffix,
        tlsFingerprint: "a".repeat(64),
        cloudflareAccess: { clientId: "i".repeat(4_096), clientSecret: "s".repeat(4_096) },
      },
    });
    const frame = { type: "turn", turnId: candidate.assignment.turnId, descriptor };
    const line = JSON.stringify(frame);
    parseWorkerProcessRequest(JSON.parse(line));

    await expect(fit(messages)).resolves.toMatchObject({ kind: "provider-replay-unavailable" });
    expect(runtimeIdentityToken.mint).not.toHaveBeenCalled();
  });

  it("retains history when pruning one processed image fits the exact node transport bound", async () => {
    const messages = createWorkerImageHistory().slice(0, 5);
    const latest = toolResultAt(messages, 4);
    latest.details = { payload: '"'.repeat(100_000) };
    const expected = structuredClone(messages);
    toolResultAt(expected, 2).content[1] = {
      type: "text",
      text: "[image data removed - already processed by model]",
    };
    const padding = MAX_BYTES - measureLaunch(measuredDescriptor(expected));
    latest.details = { payload: '"'.repeat(100_000) + "x".repeat(padding) };
    expected[4] = structuredClone(latest);
    expect(measureLaunch(measuredDescriptor(expected))).toBe(MAX_BYTES);
    const original = structuredClone(messages);
    const plan = await launched(messages, true);
    expect(plan.assignment.initialMessages).toEqual(expected);
    expect(measureLaunch(plan)).toBe(MAX_BYTES);
    expect(messages).toEqual(original);
  });

  it("drops complete old turns while retaining the replay anchor", async () => {
    const large = "x".repeat(13 * 1024 * 1024);
    const messages = completeWindow([
      userMessage("old turn", 1),
      toolResultMessage({ payload: large }, 2),
      assistantMessage(3),
      userMessage("new turn", 4),
      toolResultMessage({ payload: large }, 5),
      assistantMessage(6),
    ]);
    const plan = await launched(messages);
    parseWorkerLaunchPlan(plan);
    expect(plan.assignment.initialMessages.map((message) => message.timestamp)).toEqual([4, 5, 6]);
    expect(plan.assignment.initialMessages[2]).toMatchObject({
      role: "assistant",
      providerReplay: PROVIDER_REPLAY,
    });
    expect(plan.assignment.agentRuntimeIdentityToken).toBe(runtimeIdentityToken.value);
    expect(plan.assignment.operationalRunInstance).toBe(runInstance);
    expect(runtimeIdentityToken.mint).toHaveBeenCalledOnce();
    expect(runtimeIdentityToken.mint.mock.calls[0]?.[0].operationalRunInstance).toBe(runInstance);
  });

  it("drops a non-user prefix directly to the replay owner", async () => {
    const messages = completeWindow([
      toolResultMessage({ payload: "x".repeat(MAX_BYTES) }, 1),
      assistantMessage(2),
    ]);
    const plan = await launched(messages);
    expect(plan.assignment.initialMessages).toEqual([
      expect.objectContaining({ role: "assistant", providerReplay: PROVIDER_REPLAY }),
    ]);
    expect(plan.assignment.operationalRunInstance).toBe(runInstance);
    expect(runtimeIdentityToken.mint.mock.calls[0]?.[0].operationalRunInstance).toBe(runInstance);
  });
});

it("omits only requester facts for an older supervisor or bundle", () => {
  const common = {
    operator: createTestOperatorAuthority({ profileId: "person", scopes: ["operator.admin"] }),
    supervisorSupportsRequesterProcessStop: true,
    permissionMode: "read-only" as const,
    workspaceDir: "/tmp/workspace",
    session: { agentId: "main", sessionKey: "agent:main:proof", sessionId: "session" },
  };
  const modern = prepareWorkerExecutionAssignment({
    ...common,
    protocolFeatures: [WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE],
  });
  const legacy = prepareWorkerExecutionAssignment({ ...common, protocolFeatures: [] });
  const { requester, ...unchanged } = modern;
  expect(requester?.profileId).toBe("person");
  expect(legacy).toEqual(unchanged);
  expect(
    prepareWorkerExecutionAssignment({
      ...common,
      protocolFeatures: [WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE],
      supervisorSupportsRequesterProcessStop: false,
    }),
  ).toEqual(unchanged);
  expect(legacy).toMatchObject({
    permissionMode: "read-only",
    workerContainmentRoot: "/tmp/workspace",
  });
});

it("retains the request incarnation only when the worker supports fenced Stop", () => {
  const params = {
    operator: createTestOperatorAuthority({ profileId: "person", scopes: ["operator.write"] }),
    supervisorSupportsRequesterProcessStop: true,
    permissionMode: undefined,
    workspaceDir: "/tmp/workspace",
    session: { agentId: "main", sessionKey: "agent:main:proof", sessionId: "session" },
    sessionLifecycleRevision: "incarnation-a",
    supervisorSupportsRequesterProcessStopLifecycle: true,
  };
  const legacy = prepareWorkerExecutionAssignment({
    ...params,
    protocolFeatures: [WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE],
  });
  const current = prepareWorkerExecutionAssignment({
    ...params,
    protocolFeatures: [
      WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
      WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE,
    ],
  });
  expect(legacy.requester).not.toHaveProperty("sessionLifecycleRevision");
  expect(
    prepareWorkerExecutionAssignment({
      ...params,
      supervisorSupportsRequesterProcessStopLifecycle: false,
      protocolFeatures: [
        WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
        WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE,
      ],
    }).requester,
  ).not.toHaveProperty("sessionLifecycleRevision");
  expect(current.requester).toMatchObject({
    profileId: "person",
    sessionLifecycleRevision: "incarnation-a",
  });
  expect(
    prepareWorkerExecutionAssignment({
      ...params,
      sessionLifecycleRevision: undefined,
      protocolFeatures: [
        WORKER_REQUESTER_PROCESS_STOP_PROTOCOL_FEATURE,
        WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE,
      ],
    }).requester,
  ).not.toHaveProperty("sessionLifecycleRevision");
});
