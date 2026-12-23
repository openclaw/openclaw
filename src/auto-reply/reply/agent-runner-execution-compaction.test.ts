import { describe, expect, it, vi } from "vitest";
import { formatBillingErrorMessage } from "../../agents/failover/user-copy.js";
import * as autoFallback from "./agent-runner-auto-fallback.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createFollowupRun,
  initialFallbackAttemptOptions,
  expectBlockReplyCall,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";
import type {
  FallbackRunnerParams,
  EmbeddedAgentParams,
} from "./agent-runner-execution.test-support.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

vi.mock("./agent-runner-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-memory.js")>()),
  runMemoryFlushIfNeeded: vi.fn(async (params: { onFlushStart?: () => Promise<void> }) => {
    await params.onFlushStart?.();
    return { outcome: "completed" };
  }),
}));

const state = await setupAgentRunnerExecutionTestState();

async function executeTestTurn(
  params?: Parameters<typeof createMinimalRunAgentTurnParams>[0],
  overrides?: Partial<AgentTurnParams>,
) {
  const executeAgentTurn = await getExecuteAgentTurnForTest();
  return executeAgentTurn({ ...createMinimalRunAgentTurnParams(params), ...overrides });
}

function createNotifyUserRun() {
  const followupRun = createFollowupRun();
  followupRun.run.config = {
    agents: { defaults: { compaction: { notifyUser: true } } },
  };
  return followupRun;
}

type CompactionData = Parameters<NonNullable<EmbeddedAgentParams["onAgentEvent"]>>[0]["data"];

function mockCompaction(start: CompactionData = {}, end: CompactionData = {}) {
  state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
    await params.onAgentEvent?.({ stream: "compaction", data: { phase: "start", ...start } });
    await params.onAgentEvent?.({
      stream: "compaction",
      data: { phase: "end", completed: true, ...end },
    });
    return { payloads: [{ text: "final" }], meta: {} };
  });
}

function expectNotices(reply: ReturnType<typeof vi.fn>, texts: string[], addressed = false) {
  texts.forEach((text, index) => {
    expectBlockReplyCall(reply, index, {
      text,
      isCompactionNotice: true,
      ...(addressed ? { replyToId: "msg", replyToCurrent: true } : {}),
    });
  });
}

describe("executeAgentTurn: compaction events", () => {
  it.each([
    [undefined, false],
    [false, false],
    [true, false],
    [undefined, true],
    [false, true],
    [true, true],
  ] as const)(
    "sends one bounded-history notice only on opt-in (notifyUser=%s, queued=%s)",
    async (notifyUser, queued) => {
      const onBlockReply = vi.fn();
      const onCompactionNoticePayload = vi.fn();
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          await params.onAgentEvent?.({ stream: "compaction", data: { phase: "context_bounded" } });
        }
        return { payloads: [{ text: "final" }], meta: {} };
      });
      const followupRun = createFollowupRun({
        config:
          notifyUser === undefined ? {} : { agents: { defaults: { compaction: { notifyUser } } } },
      });
      const result = await executeTestTurn(
        { followupRun, opts: queued ? {} : { onBlockReply } },
        { onCompactionNoticePayload },
      );
      expect(result.kind).toBe("success");
      expect(onBlockReply).toHaveBeenCalledTimes(notifyUser && !queued ? 1 : 0);
      expect(onCompactionNoticePayload).toHaveBeenCalledTimes(notifyUser && queued ? 1 : 0);
      if (notifyUser) {
        expectBlockReplyCall(queued ? onCompactionNoticePayload : onBlockReply, 0, {
          text: expect.stringContaining("Full history remains saved"),
          isCompactionNotice: true,
        });
      }
    },
  );
  it.each([
    { summaryRefused: undefined, text: "/new or a larger model" },
    { summaryRefused: true, text: "Context trimmed because the summarizer refused" },
    {
      summaryRefused: undefined,
      historyDropped: true,
      text: "Older conversation history was not in view",
    },
  ])(
    "warns about degraded compaction only with notices enabled ($text)",
    async ({ summaryRefused, historyDropped, text }) => {
      const degraded = { qualityDegraded: true, summaryRefused, historyDropped };
      const silent = vi.fn();
      mockCompaction({}, degraded);
      const result = await executeTestTurn(undefined, { onCompactionNoticePayload: silent });
      expect(result.kind).toBe("success");
      expect(silent).not.toHaveBeenCalled();

      const notified = vi.fn();
      mockCompaction({}, degraded);
      await executeTestTurn(
        { followupRun: createNotifyUserRun() },
        { onCompactionNoticePayload: notified },
      );
      expect(notified.mock.calls.map(([payload]) => payload.text)).toEqual([
        "🧹 Compacting context...",
        expect.stringContaining(text),
      ]);
    },
  );
  it("keeps compaction notices silent by default", async () => {
    const onBlockReply = vi.fn();
    mockCompaction({ backend: "codex-app-server" }, { backend: "codex-app-server" });
    expect((await executeTestTurn({ opts: { onBlockReply } })).kind).toBe("success");
    expect(onBlockReply).not.toHaveBeenCalled();
  });

  it("carries committed compaction into a later CLI fallback failure", async () => {
    state.isCliProviderMock.mockImplementation((provider: unknown) => provider === "claude-cli");
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onAutoCompactionSucceeded?.(1);
      throw new Error("retry transcript preparation failed");
    });
    state.runCliAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "process_spawned" });
      return {
        payloads: [{ text: formatBillingErrorMessage(), isError: true }],
        meta: { error: { kind: "billing", message: "billing unavailable" } },
      };
    });
    state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
      await params
        .run("openai", "gpt-5.5", initialFallbackAttemptOptions(params))
        .catch(() => undefined);
      return {
        outcome: "exhausted",
        result: await params.run(
          "claude-cli",
          "claude-sonnet-4-6",
          initialFallbackAttemptOptions(params),
        ),
        provider: "claude-cli",
        model: "claude-sonnet-4-6",
        attempts: [
          {
            provider: "openai",
            model: "gpt-5.5",
            error: "retry transcript preparation failed",
            reason: "unknown",
          },
          {
            provider: "claude-cli",
            model: "claude-sonnet-4-6",
            error: "billing unavailable",
            reason: "billing",
          },
        ],
      };
    });

    const result = await executeTestTurn();

    expect(result).toMatchObject({
      kind: "success",
      autoCompactionCount: 1,
      postCompactionModelFailure: true,
    });
  });

  it("does not create the failure fact before the compacted retry reaches the model", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onAutoCompactionSucceeded?.(1);
      throw new Error("retry transcript preparation failed");
    });

    const result = await executeTestTurn();

    expect(result).toMatchObject({ kind: "final" });
    expect(result.postCompactionModelFailure).toBeUndefined();
  });

  it("keeps session settlement failures out of the model failure fact", async () => {
    using _ = vi
      .spyOn(autoFallback, "clearRecoveredAutoFallbackPrimaryProbeSelection")
      .mockRejectedValueOnce(new Error("session override settlement failed"));
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onAutoCompactionSucceeded?.(1);
      params.onExecutionPhase?.({ phase: "model_call_started" });
      return { payloads: [{ text: "recovered" }], meta: {} };
    });

    const result = await executeTestTurn();

    expect(result).toMatchObject({ kind: "final" });
    expect(result.postCompactionModelFailure).toBeUndefined();
  });

  it("delivers compaction hook messages alongside notifyUser notices (#90185)", async () => {
    const onBlockReply = vi.fn();
    mockCompaction({ messages: ["Hook before"] }, { messages: ["Hook after"] });

    const result = await executeTestTurn(
      { followupRun: createNotifyUserRun(), opts: { onBlockReply } },
      { commandBody: "hello" },
    );

    expect(result.kind).toBe("success");
    expect(onBlockReply).toHaveBeenCalledTimes(4);
    expectNotices(
      onBlockReply,
      ["Hook before", "🧹 Compacting context...", "Hook after", "🧹 Compaction complete"],
      true,
    );
  });

  it("delivers recovery hook notices without repeating lifecycle or accounting", async () => {
    const onBlockReply = vi.fn();
    const onCompactionStart = vi.fn();
    const onCompactionEnd = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      await params.onAgentEvent?.({ stream: "compaction", data: { phase: "start" } });
      await params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "notice", messages: ["Recovery hook before"] },
      });
      await params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "notice", messages: ["Recovery hook after"] },
      });
      await params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "end", completed: true },
      });
      return { payloads: [{ text: "final" }], meta: {} };
    });

    const result = await executeTestTurn({
      followupRun: createNotifyUserRun(),
      opts: { onBlockReply, onCompactionStart, onCompactionEnd },
    });

    expect(result).toMatchObject({ kind: "success", autoCompactionCount: 1 });
    expect(onCompactionStart).toHaveBeenCalledOnce();
    expect(onCompactionEnd).toHaveBeenCalledExactlyOnceWith({ completed: true });
    expect(onBlockReply).toHaveBeenCalledTimes(4);
    expectNotices(onBlockReply, [
      "🧹 Compacting context...",
      "Recovery hook before",
      "Recovery hook after",
      "🧹 Compaction complete",
    ]);
  });

  it("fires both notifyUser notices alongside onCompactionStart / onCompactionEnd callbacks (#87107)", async () => {
    const onBlockReply = vi.fn();
    const onCompactionStart = vi.fn();
    const onCompactionEnd = vi.fn();
    mockCompaction();

    const result = await executeTestTurn(
      {
        followupRun: createNotifyUserRun(),
        opts: { onBlockReply, onCompactionStart, onCompactionEnd },
      },
      { commandBody: "hello" },
    );

    expect(result.kind).toBe("success");
    expect(onCompactionStart).toHaveBeenCalledTimes(1);
    expect(onCompactionEnd).toHaveBeenCalledTimes(1);
    expect(onBlockReply).toHaveBeenCalledTimes(2);
    expectNotices(onBlockReply, ["🧹 Compacting context...", "🧹 Compaction complete"]);
  });

  it("emits an incomplete compaction notice when compaction ends without completing", async () => {
    const onBlockReply = vi.fn();
    const onCompactionEnd = vi.fn();
    mockCompaction({}, { completed: false });

    const result = await executeTestTurn(
      { followupRun: createNotifyUserRun(), opts: { onBlockReply, onCompactionEnd } },
      { commandBody: "hello" },
    );

    expect(result.kind).toBe("success");
    expect(onCompactionEnd).toHaveBeenCalledWith({ completed: false });
    expectNotices(onBlockReply, ["🧹 Compacting context...", "🧹 Compaction incomplete"]);
  });

  it("uses the compaction notice fallback when no block-reply dispatcher is wired", async () => {
    const onCompactionNoticePayload = vi.fn();
    mockCompaction();

    const result = await executeTestTurn(
      { followupRun: createNotifyUserRun() },
      { commandBody: "hello", onCompactionNoticePayload },
    );

    expect(result.kind).toBe("success");
    expect(onCompactionNoticePayload).toHaveBeenCalledTimes(2);
    expectNotices(
      onCompactionNoticePayload,
      ["🧹 Compacting context...", "🧹 Compaction complete"],
      true,
    );
  });

  it.each([
    { path: "threshold", notifyUser: true },
    { path: "threshold", notifyUser: false },
    { path: "overflow", notifyUser: true },
  ] as const)(
    "announces the memory save before a $path compaction only when it precedes the start notice (notifyUser=$notifyUser)",
    async ({ path, notifyUser }) => {
      const onBlockReply = vi.fn();
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        const start = () =>
          params.onAgentEvent?.({ stream: "compaction", data: { phase: "start" } });
        if (path === "overflow") {
          await start();
        }
        await params.beforeRecoveryCompaction?.({
          sessionId: "session",
          provider: "anthropic",
          model: "claude",
          authProfileIdSource: "auto",
          contextTokenBudget: 48_000,
          ...(path === "threshold" && { precedesCompactionStart: true as const }),
        });
        if (path === "threshold") {
          await start();
        }
        return { payloads: [{ text: "final" }], meta: {} };
      });

      await executeTestTurn(
        {
          followupRun: notifyUser ? createNotifyUserRun() : createFollowupRun(),
          opts: { onBlockReply },
        },
        { getActiveSessionEntry: () => ({ sessionId: "session", updatedAt: 0 }) },
      );

      const expected = !notifyUser
        ? []
        : path === "threshold"
          ? ["🧹 Saving memory before compaction...", "🧹 Compacting context..."]
          : ["🧹 Compacting context..."];
      expectNotices(onBlockReply, expected);
      expect(onBlockReply).toHaveBeenCalledTimes(expected.length);
    },
  );
});
