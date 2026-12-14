// Register shared transport mocks before publication owners load.
// oxfmt-ignore
import {
  SESSION_ID,
  SESSION_KEY,
  createTestGitHubPublicationCoordinator,
  installGitHubPublicationTestHarness,
} from "./github-publication.test-support.js";
import { expect, it, vi } from "vitest";
import { GitHubPublicationRecoveryPendingError } from "./github-publication-failure.js";
import {
  createRepositoryPublicationFixture,
  observeRepositoryCommands,
  repositoryPublicationTestUrl as url,
} from "./github-repository-publication.test-support.js";

// The worker checkpoint is real: the worker snapshot program reads a cloud checkout, and the
// checkpoint owner stages and accepts it. Publication then runs real Git against a local bare
// remote; only the GitHub REST API is simulated.
installGitHubPublicationTestHarness();

const handoff = () =>
  createRepositoryPublicationFixture(
    vi.fn(),
    undefined,
    { sessionId: SESSION_ID, sessionKey: SESSION_KEY },
    {},
    false,
    undefined,
    true,
  );

it("publishes a worker checkpoint to the session branch and continues its PR", async () => {
  const f = await handoff();
  await f.stageWorkerCheckpoint({ "feature.txt": "from the worker\n" });
  const first = await f.publish("first");
  expect(first).toMatchObject({ status: "published", url });
  const head = f.runtime.head!;
  expect(f.remoteGit(["show", `${head}:feature.txt`])).toBe("from the worker");
  expect(f.remoteGit(["rev-parse", `${head}^`])).toBe(f.baseCommit);

  await f.stageWorkerCheckpoint({ "feature.txt": "second turn\n" });
  expect(await f.publish("second")).toMatchObject({ status: "published", url });
  expect(f.remoteGit(["rev-parse", `${f.runtime.head}^`])).toBe(head);
  expect(f.remoteGit(["show", `${f.runtime.head}:feature.txt`])).toBe("second turn");
  expect(f.runtime.effects).toEqual(["push", "pull_request", "push"]);
});

it("finishes after a Gateway stop between push and PR creation without a duplicate PR", async () => {
  const f = await handoff();
  await f.stageWorkerCheckpoint({ "feature.txt": "pushed before the stop\n" });
  f.runtime.interruptPush = true;
  await expect(f.publish("crash")).rejects.toThrow(GitHubPublicationRecoveryPendingError);
  const pushed = f.runtime.head;
  expect(pushed).not.toBeNull();
  expect(f.runtime.pr).toBeNull();

  await createTestGitHubPublicationCoordinator({
    placements: f.placements,
  }).resumeSessionRequests();
  expect(await f.publish("crash")).toMatchObject({ status: "published", url });
  expect(f.runtime.head).toBe(pushed);
  expect(f.runtime.effects).toEqual(["push", "pull_request"]);
});

it("refuses a branch someone else moved with one redacted line", async () => {
  const f = await handoff();
  await f.stageWorkerCheckpoint({ "feature.txt": "first\n" });
  await f.publish("first");
  const foreign = f.git(["commit-tree", f.baseTree, "-p", f.baseCommit], "foreign\n");
  f.runtime.head = foreign;
  await f.stageWorkerCheckpoint({ "feature.txt": "after foreign push\n" });
  const pushes: string[][] = [];
  observeRepositoryCommands((args) => {
    if (args.includes("push")) {
      pushes.push(args);
    }
  });
  const refused = await f.publish("refused");
  expect(refused).toMatchObject({ status: "failed", code: "push_rejected" });
  const line = refused.status === "failed" ? refused.nextAction : "";
  expect(line).not.toContain("\n");
  expect(line).not.toContain("synthetic-publication-token");
  expect(line).toMatch(/Retry/u);
  expect(pushes).toHaveLength(1);
  expect(f.runtime.head).toBe(foreign);
});
