import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectRuntimeReplyParams } from "./agent-runner-direct-runtime-config.test-fixtures.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";

const { resolveQueuedReplyExecutionConfigMock, enqueueFollowupRunMock } = vi.hoisted(() => ({
  resolveQueuedReplyExecutionConfigMock: vi.fn(),
  enqueueFollowupRunMock: vi.fn(),
}));

vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: resolveQueuedReplyExecutionConfigMock,
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: enqueueFollowupRunMock,
}));

const { runReplyAgent } = await import("./agent-runner-run.js");

describe("runReplyAgent runtime config", () => {
  beforeEach(() => {
    resolveQueuedReplyExecutionConfigMock.mockReset();
    enqueueFollowupRunMock.mockReset();
  });

  it("does not resolve secrets before the enqueue-followup queue path", async () => {
    const { replyParams } = createDirectRuntimeReplyParams({
      shouldFollowup: true,
      isActive: true,
      queueMode: "followup",
    });
    const runState: ReplyOperationRunState = {};
    replyParams.opts = { [REPLY_OPERATION_RUN_STATE]: runState };
    enqueueFollowupRunMock.mockReturnValueOnce(true);

    await expect(runReplyAgent(replyParams)).resolves.toBeUndefined();

    expect(runState.admission).toEqual({ status: "accepted", mode: "followup" });
    expect(resolveQueuedReplyExecutionConfigMock).not.toHaveBeenCalled();
    expect(enqueueFollowupRunMock).toHaveBeenCalledOnce();
  });
});
