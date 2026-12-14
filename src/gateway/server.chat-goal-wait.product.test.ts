// Practical proof of the goal-wait wake path on a real, isolated Gateway.
//
// Turns are counted as distinct embedded-agent runs, never as provider requests:
// one tool call and its result can take several provider requests inside one turn.
// Only the provider decisions are scripted; the tools, the goal store, the arming
// timer, the end-of-turn gate and the wake dispatch are the shipped code path.
import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { GOAL_WAIT_WAKE_MARKER } from "../auto-reply/reply/goal-wait.js";
import { getRuntimeConfig } from "../config/config.js";
import { isGoalWaitEnabled } from "../config/sessions/goal-wait-config.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

/** Decode nested records out of raw provider bodies, never fabricate receipts. */
function records(value: unknown): Record<string, unknown>[] {
  if (typeof value === "string") {
    try {
      return records(JSON.parse(value) as unknown);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return value.flatMap(records);
  }
  const record = asOptionalRecord(value);
  return record ? [record, ...Object.values(record).flatMap(records)] : [];
}

function latestToolOutput(body: string) {
  const output = records(JSON.parse(body) as unknown).findLast(
    (record) => record.type === "function_call_output",
  );
  return records(output?.output);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  return haystack.split(needle).length - 1;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

// One spy for the whole file: each turn is one embedded-agent run, and the
// per-test session key keeps the counts apart.
const runs = vi.spyOn(embeddedAgent, "runEmbeddedAgent");

function createWaitProof(name: string, waitSeconds: number) {
  const objective = `GOAL_WAIT_PROOF_${randomUUID()} advance the fixture objective`;
  const reason = `waiting for the fixture deploy ${randomUUID()}`;
  const sessionKey = `agent:main:goal-wait-proof-${randomUUID()}`;
  const wakeRequests: string[] = [];
  const armingOutputs: Record<string, unknown>[] = [];
  let armingCalls = 0;
  let wakeCalls = 0;
  const waitStored = createDeferredCore();
  const fixture = createChatFixture(name, {
    configure: (config) => ({
      ...config,
      agents: {
        ...config.agents,
        ownership: "explicit",
        entries: { main: {} },
        defaults: { ...config.agents?.defaults, experimental: { goalWait: true } },
      },
      plugins: { slots: { memory: "none" } },
      tools: { profile: "coding", toolSearch: false },
    }),
    respond: async (body, _sessionId, response) => {
      if (body.includes("conversationLabelSource")) {
        return "Goal wait proof";
      }
      if (isCompletionCheckRequest(body)) {
        return "NO_REPLY";
      }
      if (countOccurrences(body, GOAL_WAIT_WAKE_MARKER) > 0) {
        // The wake turn: complete the goal once, then end the turn.
        wakeRequests.push(body);
        wakeCalls += 1;
        if (wakeCalls === 1) {
          writeToolCall(response, "update_goal", { status: "complete" });
          return undefined;
        }
        return "The goal is complete.";
      }
      armingCalls += 1;
      if (armingCalls === 1) {
        writeToolCall(response, "goal_wait", { seconds: waitSeconds, reason });
        return undefined;
      }
      armingOutputs.push(...latestToolOutput(body));
      if (armingOutputs.some((entry) => entry.status === "waiting")) {
        waitStored.resolve();
      }
      return "Waiting on the fixture deploy.";
    },
  });
  return {
    fixture,
    sessionKey,
    objective,
    reason,
    wakeRequests,
    waitStored: waitStored.promise,
    turns: () => runs.mock.calls.filter((call) => call[0]?.sessionKey === sessionKey).length,
    goal: () => loadSessionEntry({ agentId: "main", sessionKey })?.goal,
    ask: (message: string) =>
      fixture.client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey,
        message,
        deliver: false,
        idempotencyKey: randomUUID(),
      }),
    start: (message: string) =>
      fixture.client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey,
        message,
        deliver: false,
        idempotencyKey: randomUUID(),
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      }),
    settle: (runId: string) =>
      fixture.client.request("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 }),
  };
}

describe("goal wait wake path", () => {
  it(
    "wakes a persisted wait with one observed wake turn, carrying the objective and the reason",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-proof"), async () => {
        const proof = createWaitProof("goal-wait-proof", 3);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            expect(started.status).toBe("started");
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            // The arming turn is exactly one distinct turn; it stored the wait.
            expect(proof.turns()).toBe(1);
            expect(proof.goal()).toMatchObject({ objective: proof.objective, status: "active" });
            const wait = proof.goal()?.wait;
            expect(wait?.reason).toBe(proof.reason);
            // The stored wait is the requested 3 s (the two stamps are read a
            // millisecond apart, so allow the one-millisecond rounding).
            expect((wait?.untilMs ?? 0) - (wait?.setAtMs ?? 0)).toBeGreaterThanOrEqual(2_900);
            expect((wait?.untilMs ?? 0) - (wait?.setAtMs ?? 0)).toBeLessThanOrEqual(3_000);
            // Zero NEW turns before the deadline: the wait suppresses continuation.
            await sleep(1_800);
            expect(proof.turns()).toBe(1);
            expect(proof.wakeRequests).toHaveLength(0);
            // The deadline produces exactly ONE wake turn, which ends the goal.
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 30_000 });
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 30_000,
            });
            // One input identity: the wake prompt is one user message carrying
            // the objective verbatim and the wait reason.
            expect(proof.wakeRequests.length).toBeGreaterThanOrEqual(1);
            for (const body of proof.wakeRequests) {
              expect(countOccurrences(body, GOAL_WAIT_WAKE_MARKER)).toBe(1);
              expect(body).toContain(proof.objective);
              expect(body).toContain(`reason: ${proof.reason}`);
            }
            const drained = await waitForGatewayActiveWork(30_000);
            expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
            await sleep(1_500);
            expect(proof.turns()).toBe(2);
            expect(proof.goal()).toMatchObject({ status: "complete" });
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );

  // The measured gap of Round 5: a persisted wait survived a restart but the Gateway
  // startup maintenance pass delivered nothing, so the goal stayed active with the
  // wait still stored until something else reconciled it. The startup pass is now
  // wired into the effective post-ready maintenance path and hands a due wait to the
  // same accept-then-clear handoff the timer uses. This case restarts with a wait
  // whose deadline is still in the future and requires one wake, one input identity,
  // and a second startup pass that adds nothing.
  //
  // It does NOT isolate the delivering producer: the scan re-arms the still-pending
  // wait and that timer can deliver it, so the test shows the wait was delivered
  // through the one handoff, not that the scan delivered it. A deadline that is
  // already past when the scan runs is not exercised either.
  it(
    "reconciles a persisted wait after a restart with one observed wake turn, and a repeat pass adds nothing",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-restart"), async () => {
        const proof = createWaitProof("goal-wait-restart", 2);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            expect(proof.turns()).toBe(1);
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            await proof.fixture.restart();
            // The persisted wait survives the restart: the stored state is the
            // anchor the startup pass reads.
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            expect(proof.wakeRequests).toHaveLength(0);
            // Startup maintenance reconciles it; one wake turn, no more (the timer
            // re-armed from the stored wait may be the producer - this test does not
            // isolate that).
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 45_000 });
            // The wake is one durable input carrying the objective once; the wait
            // is gone only because that input was accepted.
            for (const body of proof.wakeRequests) {
              expect(countOccurrences(body, GOAL_WAIT_WAKE_MARKER)).toBe(1);
              expect(body).toContain(proof.objective);
              expect(body).toContain(`reason: ${proof.reason}`);
            }
            expect(proof.goal()?.wait).toBeUndefined();
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 60_000,
            });
            const drained = await waitForGatewayActiveWork(30_000);
            expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
            // A second startup pass over the admitted stores adds nothing: the wait
            // is delivered and cleared, and the durable input was consumed.
            const { listGoalWaitAdmittedStores, reconcileGoalWaitsForStore } =
              await import("../auto-reply/reply/goal-wait-startup.js");
            const admitted = listGoalWaitAdmittedStores();
            expect(admitted.length).toBeGreaterThan(0);
            const turnsBeforeRepeat = proof.turns();
            for (const store of admitted) {
              await reconcileGoalWaitsForStore({ ...store, enabled: true });
            }
            await sleep(2_000);
            expect(proof.turns()).toBe(turnsBeforeRepeat);
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );

  it(
    "does not wake again after a restart once the wait was cleared",
    { timeout: 240_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-cleared"), async () => {
        const proof = createWaitProof("goal-wait-cleared", 3);
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 30_000 });
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 30_000,
            });
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(proof.goal()?.wait).toBeUndefined();
            const turnsBeforeRestart = proof.turns();
            const wakeBeforeRestart = proof.wakeRequests.length;
            await proof.fixture.restart();
            // Startup reconciliation finds no wait: the cleared wait never revives.
            await sleep(4_000);
            expect(proof.turns()).toBe(turnsBeforeRestart);
            expect(proof.wakeRequests).toHaveLength(wakeBeforeRestart);
            expect(proof.goal()).toMatchObject({ status: "complete" });
            expect(proof.goal()?.wait).toBeUndefined();
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );

  // The switch has one owner - the applied runtime configuration. Turning it off
  // before the deadline must leave the stored wait inert and preserved (no wake,
  // no polling), and applying it on again must repair that state without fresh
  // chat traffic and without a restart.
  it(
    "holds a stored wait inert while the switch is off and repairs it when the switch is applied on",
    { timeout: 300_000 },
    async ({ signal }) =>
      withOpenClawTestState(kernelGatewayTestStateOptions("goal-wait-switch"), async () => {
        const proof = createWaitProof("goal-wait-switch", 8);
        const setGoalWait =
          (enabled: boolean) =>
          (config: OpenClawConfig): OpenClawConfig => ({
            ...config,
            agents: {
              ...config.agents,
              defaults: {
                ...config.agents?.defaults,
                experimental: { ...config.agents?.defaults?.experimental, goalWait: enabled },
              },
            },
          });
        await runQaGatewayFixture(
          async () => {
            await proof.fixture.start();
            const started = await proof.start(proof.objective);
            await withinTest(proof.settle(started.runId), signal);
            await withinTest(proof.waitStored, signal);
            expect(proof.turns()).toBe(1);
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            // Disable before the deadline: no chat, no restart, only the applied
            // runtime configuration changes.
            await proof.fixture.writeConfig(setGoalWait(false));
            // The applied runtime configuration is the switch's single source.
            await vi.waitFor(() => expect(isGoalWaitEnabled(getRuntimeConfig())).toBe(false), {
              timeout: 20_000,
            });
            // Past the deadline the stored wait is inert: no wake, still stored.
            await sleep(12_000);
            expect(proof.turns()).toBe(1);
            expect(proof.wakeRequests).toHaveLength(0);
            expect(proof.goal()).toMatchObject({ status: "active" });
            expect(proof.goal()?.wait?.reason).toBe(proof.reason);
            // Apply the switch on again with no intervening chat and no restart.
            await proof.fixture.writeConfig(setGoalWait(true));
            await vi.waitFor(() => expect(isGoalWaitEnabled(getRuntimeConfig())).toBe(true), {
              timeout: 20_000,
            });
            await vi.waitFor(() => expect(proof.turns()).toBe(2), { timeout: 60_000 });
            for (const body of proof.wakeRequests) {
              expect(countOccurrences(body, GOAL_WAIT_WAKE_MARKER)).toBe(1);
              expect(body).toContain(proof.objective);
              expect(body).toContain(`reason: ${proof.reason}`);
            }
            expect(proof.goal()?.wait).toBeUndefined();
            await vi.waitFor(() => expect(proof.goal()?.status).toBe("complete"), {
              timeout: 60_000,
            });
            const drained = await waitForGatewayActiveWork(30_000);
            expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
            await sleep(2_000);
            expect(proof.turns()).toBe(2);
            expect(proof.fixture.errors).toEqual([]);
          },
          async () => {
            await proof.fixture.close();
          },
        );
      }),
  );
});
