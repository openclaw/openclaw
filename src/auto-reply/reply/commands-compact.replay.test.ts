import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeReplyOperationCompactionReplay,
  registerReplyOperationCompactionReplay,
} from "../../sessions/reply-operation-compaction-replay.js";
import type { createReplyOperation } from "../../sessions/session-controller.js";
import {
  buildCompactParams,
  compactEmbeddedAgentSession,
  handleCompactCommand,
  prepareCurrentSessionEntry,
  resetCompactCommandMocks,
  startCompactActiveRun as createActiveRun,
  waitForSessionControllerSettlement,
} from "./commands-compact.test-support.js";
import type { HandleCommandsParams } from "./commands-types.js";

function buildReplayParams(overrides: Partial<HandleCommandsParams> = {}): HandleCommandsParams {
  return {
    ...buildCompactParams("/compact", {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    }),
    sessionEntry: { sessionId: "session-1", updatedAt: 1 },
    ...overrides,
  };
}

const operations: ReturnType<typeof createReplyOperation>[] = [];
function startCompactActiveRun(...args: Parameters<typeof createActiveRun>) {
  const run = createActiveRun(...args);
  operations.push(run.operation);
  return run;
}

describe("handleCompactCommand compaction replay", () => {
  beforeEach(resetCompactCommandMocks);
  afterEach(async () => {
    for (const operation of operations.splice(0)) {
      consumeReplyOperationCompactionReplay(operation);
      operation.complete();
      await operation.ownerSettlement;
    }
  });

  it("replays an aborted in-flight user request once after compaction completes", async () => {
    const order: string[] = [];
    const params = buildReplayParams();
    const { operation } = startCompactActiveRun(params, {
      onCancel: () => order.push("cancel"),
    });
    const replay = vi.fn(() => {
      order.push("replay");
      return true;
    });
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockImplementationOnce(async () => {
      order.push("compact");
      expect(operation.abortSignal.aborted).toBe(true);
      expect(replay).not.toHaveBeenCalled();
      return { ok: true, compacted: true, result: { tokensBefore: 1000, tokensAfter: 400 } };
    });

    const result = await handleCompactCommand(params, true);

    expect(order).toEqual(["cancel", "compact", "replay"]);
    expect(replay).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledWith(undefined);
    expect(consumeReplyOperationCompactionReplay(operation)).toBeUndefined();
    expect(result?.reply?.text).toContain(
      "Your in-flight request was interrupted by compaction and will run again now.",
    );
    expect(result?.reply?.text).not.toContain("please resend it");
  });

  it("replays after a benign compaction skip and forwards successor session id on commit", async () => {
    const params = buildReplayParams();
    const { operation } = startCompactActiveRun(params);
    const replay = vi.fn(() => true);
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockImplementationOnce(async (input, host) => {
      host?.onCommitted?.({
        sessionId: "successor-session",
        sessionFile: input.sessionFile,
        sessionTarget: input.sessionTarget!,
        entry: { sessionId: "successor-session", updatedAt: 2 },
      });
      return { ok: true, compacted: false, reason: "nothing to compact" };
    });

    const result = await handleCompactCommand(params, true);

    expect(replay).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledWith({ nextSessionId: "successor-session" });
    expect(result?.reply?.text).toContain(
      "Your in-flight request was interrupted by compaction and will run again now.",
    );
  });

  it("keeps the resend notice when replay enqueue returns false", async () => {
    const params = buildReplayParams();
    const { operation } = startCompactActiveRun(params);
    const replay = vi.fn(() => false);
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockResolvedValueOnce({
      ok: true,
      compacted: true,
    });

    const result = await handleCompactCommand(params, true);

    expect(replay).toHaveBeenCalledOnce();
    expect(result?.reply?.text).toContain(
      "Your in-flight request was aborted by compaction — please resend it.",
    );
  });

  it("keeps the resend notice when no replay handle is registered", async () => {
    const params = buildReplayParams();
    startCompactActiveRun(params);
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockResolvedValueOnce({
      ok: true,
      compacted: true,
    });

    const result = await handleCompactCommand(params, true);

    expect(result?.reply?.text).toContain(
      "Your in-flight request was aborted by compaction — please resend it.",
    );
  });

  it("does not replay when compaction is aborted after preemption", async () => {
    const controller = new AbortController();
    const params = buildReplayParams({ opts: { abortSignal: controller.signal } });
    const { operation } = startCompactActiveRun(params);
    const replay = vi.fn(() => true);
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockImplementationOnce(async () => {
      controller.abort(new Error("caller closed"));
      return { ok: true, compacted: true };
    });

    const result = await handleCompactCommand(params, true);

    expect(replay).not.toHaveBeenCalled();
    expect(result?.sessionCompaction?.reason).toBe("command invocation closed");
  });

  it("does not replay when compaction fails hard", async () => {
    const params = buildReplayParams();
    const { operation } = startCompactActiveRun(params);
    const replay = vi.fn(() => true);
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(compactEmbeddedAgentSession).mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "provider error",
    });

    const result = await handleCompactCommand(params, true);

    expect(replay).not.toHaveBeenCalled();
    expect(result?.reply?.text).toContain("Compaction failed");
    expect(result?.reply?.text).toContain("please resend it");
  });

  it("does not replay when the session changed before compaction ran", async () => {
    const params = buildReplayParams();
    const { operation } = startCompactActiveRun(params);
    const replay = vi.fn(() => true);
    registerReplyOperationCompactionReplay(operation, { replay });
    vi.mocked(waitForSessionControllerSettlement).mockResolvedValueOnce(false);
    vi.mocked(prepareCurrentSessionEntry).mockResolvedValueOnce(undefined);

    const result = await handleCompactCommand(params, true);

    expect(replay).not.toHaveBeenCalled();
    expect(result?.sessionCompaction?.reason).toBe("command session changed");
  });

  it("consumes a registered replay entry only once to prevent duplicate replays", () => {
    const op = {};
    const replay = vi.fn(() => true);
    registerReplyOperationCompactionReplay(op, { replay });

    const first = consumeReplyOperationCompactionReplay(op);
    const second = consumeReplyOperationCompactionReplay(op);

    expect(first?.replay).toBe(replay);
    expect(second).toBeUndefined();
  });
});
