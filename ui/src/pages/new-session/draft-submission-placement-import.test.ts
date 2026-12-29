import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  createDraftFixture,
  readyChatRoute,
  resetSubmissionMocks,
} from "./draft-submission-flow.test-support.ts";
import { selectCloudWorktree } from "./draft-worktree-submission.test-support.ts";

afterEach(resetSubmissionMocks);

function makePlacementChunkUnavailable() {
  const unavailableChunk = vi.fn(() => {
    throw new Error("Placement chunk unavailable");
  });
  // mock-isolation: the placement module must fail to load, before any of its exports are available.
  vi.doMock("./draft-session-placement-completion.ts", unavailableChunk);
  onTestFinished(() => vi.doUnmock("./draft-session-placement-completion.ts"));
  return unavailableChunk;
}

it("keeps a placed draft retryable when its completion chunk fails to load", async () => {
  const unavailableChunk = makePlacementChunkUnavailable();
  const fixture = createDraftFixture({
    methods: ["sessions.create", "sessions.dispatch"],
    scopes: ["operator.admin", "operator.read", "operator.write"],
  });
  const { context, flow } = fixture;
  onTestFinished(() => flow.disconnect());
  selectCloudWorktree(fixture);
  flow.setMessage("Review the local draft");
  vi.mocked(context.sessions.createResult).mockResolvedValue({
    key: "agent:main:created",
    initialRun: { status: "idle" },
  });
  context.placementStartup.start = vi.fn();
  vi.mocked(context.navigateAndWait).mockImplementation(readyChatRoute);

  await flow.submit();

  expect(unavailableChunk).toHaveBeenCalledOnce();
  expect(flow.error).toBeTruthy();
  expect(flow.message).toBe("Review the local draft");
  expect(context.sessions.createResult).not.toHaveBeenCalled();
  expect(context.navigateAndWait).not.toHaveBeenCalled();
  expect(flow.canSubmit()).toBe(true);

  vi.doUnmock("./draft-session-placement-completion.ts");
  await flow.submit();

  expect(context.sessions.createResult).toHaveBeenCalledOnce();
  expect(context.placementStartup.start).toHaveBeenCalledOnce();
  expect(flow.error).toBeNull();
});

it("creates an unplaced draft without loading the placement completion chunk", async () => {
  const unavailableChunk = makePlacementChunkUnavailable();
  const { context, flow } = createDraftFixture();
  onTestFinished(() => flow.disconnect());
  flow.setMessage("Start locally");
  vi.mocked(context.sessions.createResult).mockResolvedValue({
    key: "agent:main:local",
    initialRun: { status: "started", runId: "local-run" },
  });
  vi.mocked(context.navigateAndWait).mockImplementation(readyChatRoute);

  await flow.submit();

  expect(unavailableChunk).not.toHaveBeenCalled();
  expect(context.sessions.createResult).toHaveBeenCalledOnce();
  expect(flow.error).toBeNull();
});
