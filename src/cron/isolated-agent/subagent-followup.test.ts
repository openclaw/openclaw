import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasDescendantRunAwaitingSettleFromRuns } from "../../agents/subagents/registry/subagent-registry-queries.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";

vi.hoisted(() => vi.stubEnv("OPENCLAW_TEST_FAST", "1"));

import {
  readDescendantSubagentFallbackReply,
  waitForDescendantSubagentResult,
  waitForDescendantSubagentSummary,
} from "./subagent-followup.js";

vi.mock("./run-subagent-registry.runtime.js", () => ({
  listDescendantRunsForRequester: vi.fn().mockResolvedValue([]),
}));

vi.mock("./delivery-subagent-registry.runtime.js", () => ({
  hasUnsettledCronDescendants: vi.fn().mockResolvedValue(false),
}));

vi.mock("../../agents/run-wait.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/run-wait.js")>(
    "../../agents/run-wait.js",
  );
  return {
    ...actual,
    readLatestAssistantReply: vi.fn().mockResolvedValue(undefined),
  };
});

import * as announceOutput from "../../agents/subagents/announce/subagent-announce-output.js";
import * as gatewayCallRuntime from "../../gateway/call.js";
const callGateway = vi.spyOn(gatewayCallRuntime, "callGateway").mockResolvedValue({ status: "ok" });
const finalAnswer = vi.spyOn(announceOutput, "readSubagentRunFinalAnswer");
afterAll(() => [callGateway, finalAnswer].forEach((spy) => spy.mockRestore()));

const { listDescendantRunsForRequester } = await import("./run-subagent-registry.runtime.js");
const { hasUnsettledCronDescendants } = await import("./delivery-subagent-registry.runtime.js");
const { readLatestAssistantReply } = await import("../../agents/run-wait.js");
const listRuns = vi.mocked(listDescendantRunsForRequester);
const latestReply = vi.mocked(readLatestAssistantReply);
const unsettled = vi.mocked(hasUnsettledCronDescendants);

async function resolveAfterAdvancingTimers<T>(promise: Promise<T>, advanceMs = 100): Promise<T> {
  await vi.advanceTimersByTimeAsync(advanceMs);
  return promise;
}

function waitSummary(params: Partial<Parameters<typeof waitForDescendantSubagentSummary>[0]> = {}) {
  return waitForDescendantSubagentSummary({
    sessionKey: "cron-session",
    initialReply: "on it",
    timeoutMs: 100,
    observedActiveDescendants: true,
    ...params,
  });
}

const fallbackReply = () =>
  readDescendantSubagentFallbackReply({ sessionKey: "test-session", runStartedAt: 1000 });

function createDescendantRun(
  params: Partial<SubagentRunRecord> & {
    endedAt?: number;
    active?: boolean;
    resultText?: string | null;
  } = {},
): SubagentRunRecord {
  const { endedAt = 2000, active, resultText, ...overrides } = params;
  return {
    runId: "run-1",
    childSessionKey: "child-1",
    requesterSessionKey: "test-session",
    requesterDisplayKey: "test-session",
    task: "task-1",
    cleanup: "keep",
    createdAt: 1000,
    execution: active
      ? { status: "running" }
      : { status: "terminal", endedAt, outcome: { status: "ok" } },
    ...(resultText === undefined
      ? {}
      : {
          completion: {
            required: true,
            resultText,
            terminalReply: resultText
              ? { disposition: "visible", text: resultText }
              : { disposition: "empty" },
          },
        }),
    ...overrides,
  };
}

function terminalRun(
  terminalReply: NonNullable<SubagentRunRecord["completion"]>["terminalReply"],
  resultText = "stale output",
  outcome: "ok" | "error" = "ok",
) {
  return createDescendantRun({
    execution: { status: "terminal", endedAt: 2000, outcome: { status: outcome } },
    completion: { required: true, terminalReply, resultText, fallbackResultText: "older fallback" },
  });
}

describe("readDescendantSubagentFallbackReply", () => {
  const publicChild = createDescendantRun({ resultText: "public" });
  const privateChild = createDescendantRun({
    runId: "private",
    childSessionKey: "private-child",
    completionTarget: "parent",
    resultText: "internal",
  });

  const worker = createDescendantRun({
    runId: "worker",
    childSessionKey: "worker",
    requesterSessionKey: privateChild.childSessionKey,
    resultText: "notes",
  });

  it("keeps a failed private child visible as a failure beside a silent public child", async () => {
    listRuns.mockResolvedValue([
      {
        ...privateChild,
        execution: terminalRun({ disposition: "empty" }, "", "error").execution,
        completion: undefined,
      },
      terminalRun({ disposition: "silent" }),
    ]);
    await expect(
      waitForDescendantSubagentResult({
        sessionKey: "test-session",
        runStartedAt: 1000,
        timeoutMs: 100,
      }),
    ).resolves.toEqual({ disposition: "empty" });
  });

  it.each([
    [["alert", "", "", "", ""], "alert"],
    [["A", "B", "C", "D", null], "A\n\nB\n\nC\n\nD"],
    [["A", "B", "C", "D", "E"], "B\n\nC\n\nD\n\nE"],
  ] as const)("keeps the latest four visible child replies from %j", async (results, expected) => {
    listRuns.mockResolvedValue(
      results.map((text, index) =>
        createDescendantRun({
          runId: `run-${index}`,
          childSessionKey: `child-${index}`,
          endedAt: 2000 + index,
          ...(text
            ? { resultText: text }
            : text === null
              ? { resultText: null }
              : { completion: { required: true, terminalReply: { disposition: "silent" } } }),
        }),
      ),
    );
    await expect(fallbackReply()).resolves.toBe(expected);
  });

  it.each([
    [
      "joined report followed by three ordinary reports",
      ["old", "B", "C", "D", "E"].map((text, index) =>
        createDescendantRun({
          runId: `run-${index}`,
          childSessionKey: `child-${index}`,
          endedAt: 2000 + index,
          resultText: text,
          ...(text === "B"
            ? {
                completion: {
                  required: true,
                  resultText: "early\n\nB",
                  terminalReply: { disposition: "visible", text },
                },
              }
            : {}),
        }),
      ),
      "early\n\nB\n\nC\n\nD\n\nE",
    ],
    ["private child", [privateChild], undefined],
    ["private and public children", [privateChild, publicChild], "public"],
    [
      "private grandchild",
      [publicChild, { ...privateChild, requesterSessionKey: publicChild.childSessionKey }],
      "public",
    ],
    ["worker for a private child", [privateChild, publicChild, worker], "public"],
    ["child without a completion target", [publicChild], "public"],
    ["visible", [terminalRun({ disposition: "visible", text: "brief" }, "full")], "brief"],
    ["silent", [terminalRun({ disposition: "silent" })], undefined],
    ["empty", [terminalRun({ disposition: "empty" })], undefined],
    ["token", [terminalRun({ disposition: "visible", text: "NO_REPLY" }, "NO_REPLY")], "NO_REPLY"],
    ["missing terminal token", [terminalRun(undefined, "NO_REPLY")], undefined],
    ["missing terminal answer", [terminalRun(undefined, "captured answer")], undefined],
    [
      "early and final answers joined",
      [{ ...terminalRun(undefined, "early\n\nfinal"), expectsCompletionMessage: true }],
      "early\n\nfinal",
    ],
    [
      "joined answer with its final reply",
      [terminalRun({ disposition: "visible", text: "final" }, "early\n\nfinal")],
      "early\n\nfinal",
    ],
    [
      "required run with only a silent token",
      [{ ...terminalRun(undefined, "NO_REPLY"), expectsCompletionMessage: true }],
      undefined,
    ],
    [
      "failed run without terminal answer",
      [{ ...terminalRun(undefined, "captured", "error"), expectsCompletionMessage: true }],
      undefined,
    ],
    ["null result", [createDescendantRun({ cleanup: "delete", resultText: null })], undefined],
    ["old", [createDescendantRun({ endedAt: 900, resultText: "old" })], undefined],
    [
      "skip silent child",
      [
        terminalRun({ disposition: "silent" }),
        createDescendantRun({
          runId: "run-2",
          childSessionKey: "child-2",
          task: "task-2",
          endedAt: 3000,
          resultText: "useful output",
        }),
      ],
      "useful output",
    ],
  ] as const)("%s uses only current terminal evidence", async (_name, runs, expected) => {
    listRuns.mockResolvedValue([...runs]);
    latestReply.mockResolvedValue("stale transcript").mockClear();
    await expect(fallbackReply()).resolves.toBe(expected);
    expect(latestReply).not.toHaveBeenCalled();
  });

  it.each([
    ["ok", "\nrecovered\n", "recovered"],
    ["ok", undefined, "brief…"],
    ["error", "must not publish", "brief…"],
  ] as const)("capped child preview %# (%s)", async (outcome, answer, expected) => {
    const run = terminalRun({ disposition: "visible", text: "brief…" }, "stale output", outcome);
    listRuns.mockResolvedValue([run]);
    finalAnswer.mockReset().mockResolvedValue(answer);
    await expect(fallbackReply()).resolves.toBe(expected);
  });
});

describe("waitForDescendantSubagentSummary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    listRuns.mockResolvedValue([]);
    unsettled.mockResolvedValue(false);
    latestReply.mockResolvedValue(undefined);
    vi.mocked(callGateway).mockResolvedValue({ status: "ok" });
  });

  afterEach(() => vi.useRealTimers());

  it("returns initialReply immediately when no active descendants and observedActiveDescendants=false", async () => {
    const result = await waitSummary({ observedActiveDescendants: false });
    expect(result).toBe("on it");
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("waits for a queued descendant's successor to produce the synthesis", async () => {
    vi.useFakeTimers();
    let descendants = [createDescendantRun({ runId: "queued-run", active: true })];
    let parentReply = "on it";
    listRuns.mockImplementation(async () => descendants);
    latestReply.mockImplementation(async () => parentReply);
    callGateway.mockImplementation(async (request) => {
      if ((request.params as { runId: string }).runId === "queued-run") {
        setTimeout(() => {
          descendants = [createDescendantRun({ runId: "successor-run", active: true })];
        }, 0);
        return { status: "pending", timeoutPhase: "queue", providerStarted: false };
      }
      descendants = [];
      parentReply = "The successor completed the report.";
      return { status: "ok" };
    });

    const result = await resolveAfterAdvancingTimers(
      waitSummary({
        sessionKey: "test-session",
        initialReply: parentReply,
        timeoutMs: 300,
        observedActiveDescendants: undefined,
      }),
      300,
    );

    expect(result).toBe("The successor completed the report.");
    expect(
      callGateway.mock.calls.map(([request]) => (request.params as { runId: string }).runId),
    ).toEqual(["queued-run", "successor-run"]);
  });

  it.each(["on it\n\nMEDIA:/workspace/report.png", "HEARTBEAT_OK"])(
    "ignores unchanged/control-only parent reply %s",
    async (parentReply) => {
      vi.useFakeTimers();
      latestReply.mockResolvedValue(parentReply);
      expect(await resolveAfterAdvancingTimers(waitSummary())).toBeUndefined();
    },
  );

  it.each([false, true])(
    "waits through delayed successor admission (children already ended: %s)",
    async (childrenAlreadyEnded) => {
      vi.useFakeTimers();
      const cronSessionKey = "agent:main:cron:daily-report:run:scheduled-run";
      const orchestratorSessionKey = "agent:main:subagent:orchestrator";
      const orchestrator = createDescendantRun({
        runId: "orchestrator-yielded",
        childSessionKey: orchestratorSessionKey,
        requesterSessionKey: cronSessionKey,
        pauseReason: "sessions_yield",
      });
      const workers = ["worker-a", "worker-b"].map((runId) =>
        createDescendantRun({
          runId,
          childSessionKey: `agent:main:subagent:${runId}`,
          active: !childrenAlreadyEnded,
          requesterSessionKey: orchestratorSessionKey,
          delivery: { status: "delivered", disposition: "delivered" },
          cleanupCompletedAt: childrenAlreadyEnded ? 3000 : undefined,
        }),
      );
      let descendants = [orchestrator, ...workers];
      let cronReply = "spawned a subagent";
      const finalSynthesis = "Daily report complete: both findings reconciled.";
      listRuns.mockImplementation(async () => descendants);
      unsettled.mockImplementation(async () =>
        hasDescendantRunAwaitingSettleFromRuns(
          new Map(descendants.map((entry) => [entry.runId, entry])),
          cronSessionKey,
        ),
      );
      latestReply.mockImplementation(async () => cronReply);
      const admitSuccessor = () => {
        descendants = [
          {
            ...orchestrator,
            runId: "orchestrator-successor",
            pauseReason: undefined,
            execution: { status: "running" },
          },
          ...workers,
        ];
      };
      vi.mocked(callGateway).mockImplementation(async (request) => {
        const runId = (request.params as { runId: string }).runId;
        const completed = descendants.find((entry) => entry.runId === runId);
        expect(completed).toBeDefined();
        completed!.execution = { status: "terminal", endedAt: 3000 };
        completed!.cleanupCompletedAt = 3000;
        if (runId === "orchestrator-successor") {
          cronReply = finalSynthesis;
        } else if (workers.every((entry) => entry.execution.endedAt !== undefined)) {
          setTimeout(admitSuccessor, 100);
        }
        return { status: "ok" };
      });
      if (childrenAlreadyEnded) {
        setTimeout(admitSuccessor, 100);
      }

      let settled = false;
      const resultPromise = waitSummary({
        sessionKey: cronSessionKey,
        initialReply: cronReply,
        timeoutMs: 500,
        observedActiveDescendants: !childrenAlreadyEnded,
      }).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(80);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(await resultPromise).toBe(finalSynthesis);
      const waitedRunIds = vi
        .mocked(callGateway)
        .mock.calls.map(([request]) => (request.params as { runId: string }).runId);
      expect(waitedRunIds).toEqual(
        childrenAlreadyEnded
          ? ["orchestrator-successor"]
          : ["worker-a", "worker-b", "orchestrator-successor"],
      );
    },
  );

  it.each([-60_000, 0, 60_000])(
    "keeps the descendant wait budget after a %s ms wall-clock step",
    async (wallClockStepMs) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      listRuns.mockResolvedValue([createDescendantRun({ pauseReason: "sessions_yield" })]);
      unsettled.mockResolvedValue(true);
      latestReply.mockResolvedValue("Partial results are available.");
      let settled = false;
      const resultPromise = waitSummary({ timeoutMs: 300, abortSignal: controller.signal }).then(
        (result) => {
          settled = true;
          return result;
        },
      );
      try {
        await vi.advanceTimersByTimeAsync(100);
        vi.setSystemTime(Date.now() + wallClockStepMs);
        await vi.advanceTimersByTimeAsync(150);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
        expect(settled).toBe(true);
        await expect(resultPromise).resolves.toBeUndefined();
        expect([vi.getTimerCount(), callGateway.mock.calls.length]).toEqual([0, 0]);
      } finally {
        controller.abort();
        await resultPromise;
      }
    },
  );

  it.each(["handoff", "running"])("stops waiting when cron cancels during %s", async (phase) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const descendant = createDescendantRun({
      active: phase === "running",
      pauseReason: phase === "handoff" ? "sessions_yield" : undefined,
    });
    listRuns.mockResolvedValue([descendant]);
    unsettled.mockResolvedValue(true);
    latestReply.mockResolvedValue("on it");
    vi.mocked(callGateway).mockImplementation(async ({ signal }) => {
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted", { cause: signal.reason })),
          { once: true },
        );
      });
      return { status: "ok" };
    });

    const resultPromise = waitSummary({
      sessionKey: "test-session",
      timeoutMs: 500,
      abortSignal: controller.signal,
      observedActiveDescendants: undefined,
    });
    await vi.advanceTimersByTimeAsync(20);
    controller.abort(new Error("cron cancelled"));
    expect(await resultPromise).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(readLatestAssistantReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    "NO_REPLY",
    "NO_REPLY\nexample",
    "HEARTBEAT_OK child completed the scheduled reminder",
    '{"action":"HEARTBEAT_OK","message":"child completed the scheduled reminder"}',
  ])("preserves prepared synthesis without reclassifying its text: %s", async (synthesis) => {
    latestReply.mockResolvedValueOnce("on it").mockResolvedValue(synthesis);
    await expect(waitSummary({ initialReply: undefined })).resolves.toBe(synthesis);
  });
});
