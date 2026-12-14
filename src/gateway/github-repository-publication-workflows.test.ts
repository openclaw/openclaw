// Register shared transport mocks before publication owners load.
// oxfmt-ignore
import {
  SESSION_ID,
  SESSION_KEY,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
} from "./github-publication.test-support.js";
import { describe, expect, it, vi } from "vitest";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import {
  createRequesterPublicationFixture,
  guestScopes,
  holdWorkerTurn,
} from "./github-publication-requester.test-support.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";

const mocks = githubPublicationTestMocks();
const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Synthetic checkpoints isolate publication from real repository and session state.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));

const workflow = ".github/workflows/example.yaml";
const definition = "name: synthetic\non: workflow_dispatch\njobs: {}\n";
const published = { status: "published" };
const createFixture = async (baseFiles: Record<string, string> = {}, requestedRef?: string) => {
  const f = await createRequesterPublicationFixture(
    checkpoint,
    "repository",
    { sessionId: SESSION_ID, sessionKey: SESSION_KEY },
    { baseFiles, requestedRef },
  );
  if (!f.repository) {
    throw new Error("Expected a repository publication fixture.");
  }
  const { git, remote, baseCommit } = f.repository;
  return {
    ...f,
    repository: f.repository,
    publish: (key: string, requester = f.guest) =>
      f.coordinator.requestForSessionV2(f.request(key, requester)),
    commitTree: (tree: string, parent = baseCommit) =>
      git(["commit-tree", tree, "-p", parent], "candidate workflows\n"),
    /** Moves the base branch on the remote to a new commit with this tree. */
    targetTree: (tree: string, parent = baseCommit, message = "target workflows\n") => {
      const head = git(["commit-tree", tree, "-p", parent], message);
      git(["push", "-q", "-f", remote, `${head}:refs/heads/main`]);
    },
  };
};
const rejected = {
  status: "failed",
  code: "github_rejected",
  nextAction: expect.stringMatching(/Ask a (Gateway admin to do it|maintainer to publish)/),
};
const writes = () =>
  mocks.runCommand.mock.calls.filter(([args]) => args.includes("POST") || args.includes("push"));
const checkpointRef = async (f: { repository: { workspace: { workspaceId: string } } }) =>
  (await getSessionRepositoryWorkspaceStore().get(f.repository.workspace.workspaceId))
    ?.checkpointRef;

describe("repository checkpoint workflow authority", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it.each(["add", "modify", "delete", "source-commit"] as const)(
    "rejects %s workflow changes before upload and retains the checkpoint",
    async (operation) => {
      const f = await createFixture(
        operation === "add" ? {} : { [workflow]: definition },
        operation === "source-commit" ? "topic" : undefined,
      );
      if (operation === "source-commit") {
        // The pinned source itself adds the workflow relative to the base branch.
        f.repository.remoteGit(["update-ref", "refs/heads/main", f.repository.baseCommit + "^"]);
      }
      const saved =
        operation === "source-commit"
          ? undefined
          : await f.repository.capture("accepted code\n", operation, {
              [workflow]: operation === "delete" ? null : definition + "# accepted change\n",
            });
      const result = await f.publish(operation);
      expect(result).toMatchObject(rejected);
      expect(writes()).toEqual([]);
      if (saved) {
        expect(f.repository.runtime.effects).toEqual([]);
        expect(await checkpointRef(f)).toBe(saved.ref);
        const calls = mocks.runCommand.mock.calls.length;
        expect(await f.publish(operation)).toEqual(result);
        expect(mocks.runCommand.mock.calls).toHaveLength(calls);
      }
    },
  );

  it("publishes ordinary guest changes with unchanged workflows", async () => {
    const f = await createFixture({ [workflow]: definition });
    await f.repository.capture("ordinary code\n", "ordinary", {
      ".github/workflows/README.md": "workflow documentation\n",
    });
    expect(await f.publish("ordinary")).toMatchObject(published);
    expect(f.repository.runtime.effects).toEqual(["push", "pull_request"]);
  });

  it("preserves a maintainer-published workflow in guest updates but rejects its removal", async () => {
    const f = await createFixture();
    await f.repository.capture("maintainer code\n", "maintainer", { [workflow]: definition });
    expect(await f.publish("maintainer", f.maintainer)).toMatchObject(published);
    await f.repository.capture("guest code\n", "guest", { [workflow]: definition });
    expect(await f.publish("guest")).toMatchObject(published);
    const effectCount = writes().length;
    const saved = await f.repository.capture("retained guest code\n", "restore-source");
    expect(await f.publish("restore-source")).toMatchObject(rejected);
    expect(writes()).toHaveLength(effectCount);
    expect(await checkpointRef(f)).toBe(saved.ref);
  });

  it.each([false, true])(
    "inherits target-only checkpoint workflows while preserving approved definitions (update=%s)",
    async (update) => {
      const removed = ".github/workflows/removed.yml";
      const renamed = ".github/workflows/renamed.yml";
      const renamedTo = ".github/workflows/new-name.yml";
      const conflict = ".github/workflows/conflict.yml";
      const f = await createFixture({
        [workflow]: definition,
        [removed]: definition,
        [renamed]: definition,
        [conflict]: definition,
      });
      const { remoteGit, runtime, capture } = f.repository;
      const approved = definition + "# branch-approved\n";
      if (update) {
        await capture("initial source\n", "initial", { [conflict]: approved });
        expect(await f.publish("initial", f.maintainer)).toMatchObject(published);
      }
      const upstream = {
        [workflow]: definition + "# target update\n",
        [removed]: null,
        [renamed]: null,
        [renamedTo]: definition,
        [conflict]: definition + "# target conflict\n",
      };
      const target = await capture(null, "target", upstream);
      f.targetTree(target.workspaceTree);
      const accepted = { ...upstream, ...(update ? { [conflict]: approved } : {}) };
      await capture("source after target update\n", "inherited", accepted);
      const result = await f.publish("inherited");
      expect(result, JSON.stringify(result)).toMatchObject(published);
      expect(remoteGit(["show", runtime.head + ":" + workflow])).toBe(upstream[workflow].trim());
      if (update) {
        expect(remoteGit(["show", runtime.head + ":" + conflict])).toBe(approved.trim());
        const before = writes().length;
        await capture("conflicting resolution\n", "conflict", upstream);
        expect(await f.publish("conflict")).toMatchObject(rejected);
        expect(writes()).toHaveLength(before);
      }
    },
  );

  it.each(["stale", "diverged"] as const)(
    "does not exempt an inherited checkpoint with %s target facts",
    async (failure) => {
      const f = await createFixture({ [workflow]: definition });
      const { git, runtime, baseCommit, capture } = f.repository;
      const candidate = definition + "# candidate upstream\n";
      const target = await capture(null, "target", {
        [workflow]: failure === "stale" ? definition + "# newer target\n" : candidate,
      });
      const accepted = await capture("accepted source\n", "candidate", { [workflow]: candidate });
      const parent =
        failure === "diverged"
          ? git(["rev-parse", baseCommit + "^"])
          : f.commitTree(accepted.workspaceTree);
      f.targetTree(target.workspaceTree, parent, "authenticated target\n");
      const result = await f.publish(failure);
      expect(result).toMatchObject(rejected);
      expect(writes()).toEqual([]);
      expect(runtime.effects).toEqual([]);
    },
  );

  it("retains the original workflow scope after deferral, promotion, and coordinator restart", async () => {
    const f = await createRequesterPublicationFixture(checkpoint, "repository");
    if (!f.repository) {
      throw new Error("Expected a repository publication fixture.");
    }
    const saved = await f.repository.capture("accepted code\n", "deferred-workflow", {
      [workflow]: definition,
    });
    const claim = await holdWorkerTurn(f);
    const accepted = await f.coordinator.requestForSessionV2(
      f.request("deferred-workflow", f.guest),
    );
    expect(accepted.status).toBe("requested");
    const original = f.readRequester(accepted.requestId);
    expect(original?.scopes).toEqual(guestScopes);
    await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
    invalidateOperatorRolePolicy(f.guestProfile);
    await f.placements.releaseTurn(claim);
    f.guestSource.release();

    const restarted = f.restart();
    await restarted.resumeSessionRequests();
    expect(await restarted.readAsync(accepted.requestId)).toMatchObject(rejected);
    expect(f.readRequester(accepted.requestId)).toEqual(original);
    expect(f.externalWrites).toEqual([]);
    expect(await checkpointRef({ repository: f.repository })).toBe(saved.ref);
  });
});
