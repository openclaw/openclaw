import { beforeEach, expect, it, vi } from "vitest";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { createSandboxWorkspaceUpdateReporter } from "./sandbox-workspace-progress.js";
import type { Trial } from "./store.js";

const mocks = vi.hoisted(() => ({ trial: vi.fn(), read: vi.fn(), write: vi.fn(), wake: vi.fn() }));
vi.mock("./store.js", async (original) => ({
  ...(await original<typeof import("./store.js")>()),
  readTrial: mocks.trial,
}));
vi.mock("../infra/update-run-reader.js", async (original) => ({
  ...(await original<typeof import("../infra/update-run-reader.js")>()),
  getUpdateRunAsync: mocks.read,
}));
vi.mock("../infra/update-run-write.async.js", async (original) => ({
  ...(await original<typeof import("../infra/update-run-write.async.js")>()),
  recordUpdateRunStepAsync: mocks.write,
}));
vi.mock("../gateway/update-run-watcher.js", async (original) => ({
  ...(await original<typeof import("../gateway/update-run-watcher.js")>()),
  wakeUpdateRunWatcher: mocks.wake,
}));
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "test-version",
  resolveRuntimeServiceBuildId: () => "test-build",
}));

const context = {
  admission: { databasePath: "/test/state.sqlite" },
  environment: { OPENCLAW_STATE_DIR: "/test" },
} as OpenClawStateWorkerContext;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.trial.mockResolvedValue({
    phase: "committed",
    runId: "current",
    version: "test-version",
    buildId: "test-build",
  });
  mocks.read.mockResolvedValue({ steps: [] });
  mocks.write.mockResolvedValue(createUpdateRunRecordFixture("current", { status: "succeeded" }));
});

it("records maintenance against the matching trial without changing its outcome", async () => {
  const report = await createSandboxWorkspaceUpdateReporter(context);
  await report?.({
    state: "running",
    completed: 2,
    remaining: 1,
    operation: "Preparing workspace files",
    warnings: [],
  });
  await report?.({
    state: "blocked",
    completed: 2,
    remaining: 1,
    warnings: ["Restore original engine"],
  });
  expect(mocks.write).toHaveBeenLastCalledWith(
    "current",
    expect.objectContaining({
      step: "sandbox-workspaces",
      status: "in_progress",
      detail: expect.stringContaining("doctor --fix"),
    }),
    expect.objectContaining({ context }),
  );
  expect(mocks.wake).toHaveBeenCalledWith("current");
  const recovery =
    "OpenClaw left 1 item at /test/old. Recover any files you need into /test/shared.";
  await report?.({ state: "completed", completed: 3, remaining: 0, warnings: [recovery] });
  expect(mocks.write).toHaveBeenLastCalledWith(
    "current",
    expect.objectContaining({
      step: "sandbox-workspaces",
      status: "completed",
      detail: expect.stringContaining(
        `Shared workspaces are ready. Some files remain in their previous location. 3 prepared.\n${recovery}`,
      ),
    }),
    expect.objectContaining({ context }),
  );
});

it.each([
  null,
  { phase: "restoring" },
  { phase: "committed", version: "test-version", reported: true },
  { phase: "committed", version: "other" },
  { phase: "trial", version: "test-version", buildId: "other" },
])("does not attach an unrelated update %j", async (trial) => {
  mocks.trial.mockResolvedValue(trial);
  expect(await createSandboxWorkspaceUpdateReporter(context)).toBeUndefined();
  expect(mocks.write).not.toHaveBeenCalled();
});

it("does not rewrite completed history on a later restart", async () => {
  mocks.read.mockResolvedValue({
    steps: [{ step: "sandbox-workspaces", status: "completed", startedAtMs: 10, endedAtMs: 20 }],
  });
  expect(await createSandboxWorkspaceUpdateReporter(context)).toBeUndefined();
  expect(mocks.write).not.toHaveBeenCalled();
});

it("keeps an update with no preparation work closed to later configuration changes", async () => {
  const report = await createSandboxWorkspaceUpdateReporter(context);
  await report?.({ state: "completed", completed: 0, remaining: 0, warnings: [] });
  await report?.({ state: "running", completed: 0, remaining: 1, warnings: [] });
  expect(mocks.write).not.toHaveBeenCalled();
});

it("retries completion when the ledger skips optional bookkeeping", async () => {
  const report = await createSandboxWorkspaceUpdateReporter(context, undefined, true);
  const done = { state: "completed" as const, completed: 1, remaining: 0, warnings: [] };
  mocks.write.mockResolvedValueOnce(undefined);
  await report?.(done);
  expect(mocks.write).toHaveBeenCalledTimes(2);
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});

it("bounds final history retries and remains available for a later publication", async () => {
  const report = await createSandboxWorkspaceUpdateReporter(context, undefined, true);
  const done = { state: "completed" as const, completed: 1, remaining: 0, warnings: [] };
  mocks.write
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined);
  await expect(report?.(done)).rejects.toThrow("history was not recorded");
  expect(mocks.write).toHaveBeenCalledTimes(3);
  expect(mocks.wake).not.toHaveBeenCalled();
  await report?.(done);
  expect(mocks.write).toHaveBeenCalledTimes(4);
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});

it("records work that finished before the active trial attached", async () => {
  const captured: Trial = {
    v: 2,
    runId: "current",
    phase: "committed",
    target: "current",
    previous: "previous",
    version: "test-version",
    buildId: "test-build",
    createdAt: 1,
    attempts: 1,
  };
  mocks.trial.mockResolvedValue({ ...captured, reported: true });
  const report = await createSandboxWorkspaceUpdateReporter(context, captured, true);
  await report?.({ state: "completed", completed: 2, remaining: 0, warnings: [] });
  expect(mocks.write).toHaveBeenCalledWith(
    "current",
    expect.objectContaining({ status: "completed", endedAtMs: expect.any(Number) }),
    expect.anything(),
  );
});

it("resumes recorded unfinished maintenance after a restart", async () => {
  mocks.trial.mockResolvedValue({
    phase: "committed",
    runId: "current",
    version: "test-version",
    buildId: "test-build",
    reported: true,
  });
  mocks.read.mockResolvedValue({
    steps: [{ step: "sandbox-workspaces", status: "in_progress", startedAtMs: 10 }],
  });
  const report = await createSandboxWorkspaceUpdateReporter(context);
  const done = { state: "completed" as const, completed: 1, remaining: 0, warnings: [] };
  await report?.(done);
  await report?.(done);
  expect(mocks.write).toHaveBeenCalledTimes(1);
  expect(mocks.write).toHaveBeenCalledWith(
    "current",
    expect.objectContaining({ status: "completed", startedAtMs: 10 }),
    expect.anything(),
  );
});
