import { expect, it, vi } from "vitest";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { testWorkerDescriptor } from "../../node-host/node-worker-supervisor.test-support.js";
import type { WorkerLaunchPlan } from "../../worker/launch-descriptor.js";
import { parseNodeWorkerLaunchInput } from "../../worker/node-supervisor-protocol.js";
import { fitLaunchDescriptorWithRuntimeIdentity } from "./worker-turn-payload.js";

vi.mock("../agent-runtime-identity-token.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-identity-token.js")>()),
  measureAgentRuntimeIdentityTokenBytes: () => 5,
}));

it("does not return a launch plan that the node rejects on its context budget", async () => {
  const base = testWorkerDescriptor("/tmp/workspace", "prompt", "turn-1");
  const hugeResult: AgentMessage = {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "result" }],
    details: { payload: "x".repeat(4 * 1024 * 1024 + 1024) },
    isError: false,
    timestamp: 2,
  } as AgentMessage;
  const messages = [
    { role: "user", content: [{ type: "text", text: "old turn" }], timestamp: 1 },
    hugeResult,
    { role: "user", content: [{ type: "text", text: "current turn" }], timestamp: 3 },
  ] as unknown as WorkerLaunchPlan["assignment"]["initialMessages"];
  const oversizedPlan = {
    ...base,
    assignment: { ...base.assignment, initialMessages: messages },
  };
  const oversizedInput = {
    environmentSession: 1,
    launchId: oversizedPlan.assignment.turnId,
    gatewayNamespace: "fixture-gateway",
    expectedBundleHash: oversizedPlan.admission.handshake.bundleHash,
    placementGeneration: 1,
    descriptor: oversizedPlan,
  };
  expect(() => parseNodeWorkerLaunchInput(JSON.stringify(oversizedInput))).toThrow(
    "invalid worker launch descriptor",
  );
  const result = await fitLaunchDescriptorWithRuntimeIdentity({
    build: (token, initialMessages) => ({
      ...base,
      assignment: {
        ...base.assignment,
        agentRuntimeIdentityToken: token,
        initialMessages: [...initialMessages],
      },
    }),
    measure: () => 1_000,
    messages,
    runtimeIdentity: {
      agentId: "main",
      sessionKey: "worker:session",
      operationalRunInstance: base.assignment.operationalRunInstance,
    },
    mintToken: async () => "token",
  });
  expect(result.kind).toBe("launch");
  if (result.kind !== "launch") {
    throw new Error("expected a fitted launch plan");
  }
  const input = {
    environmentSession: 1,
    launchId: result.plan.assignment.turnId,
    gatewayNamespace: "fixture-gateway",
    expectedBundleHash: result.plan.admission.handshake.bundleHash,
    placementGeneration: 1,
    descriptor: result.plan,
  };
  expect(() => parseNodeWorkerLaunchInput(JSON.stringify(input))).not.toThrow();
  expect(result.plan.assignment.initialMessages).toHaveLength(1);
});
