import {
  resetGeneratedMediaTaskActivityForTests,
  admitMediaHandle,
} from "../media-generation-activity.test-support.js";

type MockWithReset = { mockReset(): void };

type TaskExecutorBackgroundMocks = {
  createOperation: MockWithReset;
  recordProgress: MockWithReset;
  completeOperation: MockWithReset;
  failOperation: MockWithReset;
};

type CompletionFixtureParams = {
  mediaUrls?: string[];
  result: string;
  runId: string;
  taskLabel: string;
};

export function createMediaCompletionFixture({
  mediaUrls,
  result,
  runId,
  taskLabel,
}: CompletionFixtureParams) {
  return {
    handle: admitMediaHandle({
      taskId: "task-123",
      runId,
      requesterSessionKey: "agent:main:discord:direct:123",
      requesterOrigin: {
        channel: "discord",
        to: "channel:1",
        threadId: "thread-1",
      },
      taskLabel,
    }),
    status: "ok" as const,
    statusLabel: "completed successfully",
    result,
    ...(mediaUrls ? { mediaUrls } : {}),
  };
}

export function resetMediaBackgroundMocks(mocks: TaskExecutorBackgroundMocks): void {
  resetGeneratedMediaTaskActivityForTests();
  mocks.createOperation.mockReset();
  mocks.recordProgress.mockReset();
  mocks.completeOperation.mockReset();
  mocks.failOperation.mockReset();
}
