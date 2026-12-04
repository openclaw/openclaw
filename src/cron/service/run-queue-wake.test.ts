import { expect, it, vi } from "vitest";
import {
  captureAgentQuestionAnswerAuthority,
  createAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
} from "../../agents/harness/host-private-capabilities.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { registerCronRunQueue, releaseCronRunQueue, wakeCronRunQueues } from "./run-queue-wake.js";
import { createCronServiceState } from "./state.js";

it("drains queued runs outside the waking turn's question authority", async () => {
  const state = createCronServiceState({
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    storePath: "unused-cron-run-queue-wake.json",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
  // An agent turn removes a cron job; the freed slot goes to an unrelated script job.
  const turn = createAgentQuestionAnswerAuthority({
    sessionKey: "agent:main:dashboard:operator",
    fingerprint: "turn",
    project: () => "turn",
    assertActive: () => {},
  });
  const drained = Promise.withResolvers<unknown>();
  registerCronRunQueue(state, async () => {
    try {
      drained.resolve(captureAgentQuestionAnswerAuthority("agent:main:cron:monitor:trigger"));
    } catch (error) {
      drained.resolve(error);
    }
  });
  try {
    withAgentQuestionAnswerAuthority(turn, () => wakeCronRunQueues(state));
    expect(await drained.promise).toBeUndefined();
  } finally {
    releaseCronRunQueue(state);
  }
});
