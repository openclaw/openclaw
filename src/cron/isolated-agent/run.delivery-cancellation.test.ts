import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { makeCfg, withTempCronHome } from "../isolated-agent.test-harness.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeResolvedDelivery } from "./delivery-dispatch.test-fixtures.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  callGatewayMock,
  dispatchCronDeliveryMock,
  listDescendantRunsForRequesterMock,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  mockRunCronFallbackPassthrough,
  resolveAgentTimeoutMsMock,
  resolveCronDeliveryPlanMock,
  resolveCronSessionMock,
  resolveDeliveryTargetMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const { hasUnsettledCronDescendants, sendCronAnnouncePayloadStrict } = vi.hoisted(() => ({
  hasUnsettledCronDescendants: vi.fn(),
  sendCronAnnouncePayloadStrict: vi.fn(),
}));
vi.mock("./delivery-subagent-registry.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delivery-subagent-registry.runtime.js")>()),
  hasUnsettledCronDescendants,
}));
vi.mock("../delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../delivery.js")>()),
  sendCronAnnouncePayloadStrict,
}));

vi.doUnmock("./helpers.js");
const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const { resolveCronDeliveryPlan } =
  await vi.importActual<typeof import("../delivery-plan.js")>("../delivery-plan.js");

describe("isolated hook delivery cancellation", () => {
  setupRunCronIsolatedAgentTurnSuite({ fast: true });

  it.each(["resolved", "rejected"])(
    "keeps a completed hook reader successful when delivery preparation is cancelled (%s)",
    async (settlement) => {
      await withTempCronHome(async (home) => {
        const storePath = path.join(home, "agents", "main", "sessions", "sessions.json");
        resolveCronSessionMock.mockReturnValue(makeCronSession({ storePath }));
        resolveDeliveryTargetMock.mockResolvedValue(makeResolvedDelivery());
        resolveCronDeliveryPlanMock.mockImplementation(resolveCronDeliveryPlan);
        dispatchCronDeliveryMock.mockImplementation(dispatchCronDelivery);
        mockRunCronFallbackPassthrough();
        const controller = new AbortController();
        const reason = new Error("Hook cancelled during delivery preparation");
        runEmbeddedAgentMock.mockResolvedValue({
          payloads: [{ text: "Mail reader finished." }],
          meta: { agentMeta: {} },
        });
        hasUnsettledCronDescendants.mockImplementationOnce(async () => {
          controller.abort(reason);
          if (settlement === "rejected") {
            throw reason;
          }
          return false;
        });
        const result = await runCronIsolatedAgentTurn(
          makeIsolatedAgentParamsFixture({
            cfg: makeCfg(home, storePath),
            agentId: "main",
            sessionKey: "hook:imap:inbox:1:1",
            abortSignal: controller.signal,
            job: makeIsolatedAgentJobFixture({
              delivery: { mode: "announce", channel: "telegram", to: "123456" },
            }),
          }),
        );

        expect(result.status).toBe("ok");
        expect(result.error).toBeUndefined();
        expect(result.delivered).toBe(false);
        expect(result.deliveryError).toBe(reason.message);
        expect(result.summary).toBe("Mail reader finished.");
        expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
        expect(sendCronAnnouncePayloadStrict).not.toHaveBeenCalled();
      });
    },
  );
});

describe("isolated cron child wait and the reply watchdog", () => {
  setupRunCronIsolatedAgentTurnSuite({ fast: true });
  afterEach(() => vi.useRealTimers());

  const minutes = (count: number) => count * 60_000;

  function startChildWait(home: string, announces = false, quietHelper = false) {
    const phases: string[] = [];
    const storePath = path.join(home, "agents", "main", "sessions", "sessions.json");
    resolveCronSessionMock.mockReturnValue(makeCronSession({ storePath }));
    resolveDeliveryTargetMock.mockResolvedValue(makeResolvedDelivery());
    resolveCronDeliveryPlanMock.mockImplementation(resolveCronDeliveryPlan);
    dispatchCronDeliveryMock.mockImplementation(dispatchCronDelivery);
    resolveAgentTimeoutMsMock.mockReturnValue(minutes(20));
    mockRunCronFallbackPassthrough();
    const settled = createDeferredCore<{ status: string }>();
    const child = createSubagentRunRecord({ runId: "child-run" });
    listDescendantRunsForRequesterMock.mockImplementation(async () => [child]);
    hasUnsettledCronDescendants.mockImplementation(async () => !child.execution.endedAt);
    callGatewayMock.mockImplementation(async ({ method }: { method: string }) =>
      method === "agent.wait" ? await settled.promise : { messages: [] },
    );
    let operation: ReplyOperation | undefined;
    runEmbeddedAgentMock.mockImplementation(async () => {
      operation = getCurrentSessionControllerOwner();
      return {
        payloads: [{ text: quietHelper ? "Parent report" : "NO_REPLY" }],
        meta: {
          agentMeta: {},
          terminalReply: { disposition: quietHelper ? "visible" : "silent" },
        },
        acceptedSessionSpawns: [
          {
            runId: child.runId,
            childSessionKey: child.childSessionKey,
            ...(quietHelper ? { expectsCompletionMessage: false } : { collector: true }),
          },
        ],
      };
    });
    vi.useFakeTimers();
    const result = runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        cfg: makeCfg(home, storePath),
        agentId: "main",
        job: makeIsolatedAgentJobFixture({
          delivery: announces
            ? { mode: "announce", channel: "telegram", to: "123" }
            : { mode: "none" },
        }),
        onExecutionPhase: ({ phase }: { phase: string }) => phases.push(phase),
      }),
    );
    return {
      result,
      phases,
      operationResult: () => operation?.result,
      waiting: () =>
        vi.waitFor(
          () =>
            expect(callGatewayMock).toHaveBeenCalledWith(
              expect.objectContaining({ method: "agent.wait" }),
            ),
          { timeout: 10_000 },
        ),
      finishChild() {
        child.execution = { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } };
        child.completion = {
          required: false,
          terminalReply: { disposition: "visible", text: "Child report" },
        };
        vi.useRealTimers();
        settled.resolve({ status: "ok" });
      },
    };
  }

  it("keeps a quiet run live until its child reports", async () => {
    await withTempCronHome(async (home) => {
      const run = startChildWait(home);
      await run.waiting();
      await vi.advanceTimersByTimeAsync(minutes(10));
      expect(run.operationResult()).toBeNull();
      run.finishChild();
      await expect(run.result).resolves.toMatchObject({ status: "ok", summary: "Child report" });
      expect(run.operationResult()).toMatchObject({ kind: "completed" });
    });
  });

  it.each([
    ["a helper that owes a result", false],
    ["a quiet helper", true],
  ])("reports a result ready only after %s finishes", async (_name, quietHelper) => {
    await withTempCronHome(async (home) => {
      const run = startChildWait(home, true, quietHelper);
      await run.waiting();
      expect(run.phases).not.toContain("result_ready");
      run.finishChild();
      await run.result;
      expect(run.phases.filter((phase) => phase === "result_ready")).toHaveLength(1);
    });
  });

  it("still stops a child wait that hangs past the job timeout", async () => {
    await withTempCronHome(async (home) => {
      const run = startChildWait(home);
      await run.waiting();
      await vi.advanceTimersByTimeAsync(minutes(20));
      expect(run.operationResult()).toBeNull();
      await vi.advanceTimersByTimeAsync(minutes(7));
      expect(run.operationResult()).toEqual({ kind: "failed", code: "run_stalled" });
      run.finishChild();
      await run.result;
    });
  });
});
