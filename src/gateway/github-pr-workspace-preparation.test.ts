// oxfmt-ignore
import { interruptCanonicalWorkspaceAcceptance, bindFixtureRuntime, admitSharedParent, continuationFixture, fixture, mocks, observeManagedLayoutCaptures } from "./github-pr-workspace-preparation.test-support.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isNodeError } from "@openclaw/fs-safe/path";
import { describe, expect, it, vi } from "vitest";
import * as sandboxBackend from "../agents/sandbox/backend.js";
import { resolveSandboxContext } from "../agents/sandbox/context.js";
import { acquireSandboxGatewayOwner } from "../agents/sandbox/registry.test-support.js";
import { ensureEmptyWorktreeSource } from "../agents/worktrees/empty-source.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { removeSessionMember } from "../config/sessions/session-sharing-store.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import {
  commandResult,
  installGitHubPublicationTestHarness,
  overrideCommands,
} from "./github-publication.test-support.js";

describe("existing PR preparation through the registered agent action", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it.each([false, true])(
    "lets the current maintainer prepare a guest's PR without transferring authority (private=%s)",
    async (privateRepository) => {
      const f = await fixture({ fork: true });
      f.pr.base.repo.private = privateRepository;
      f.pr.head.repo.private = privateRepository;
      const before = f.readSession();
      await expect(
        f.invoke({}, f.sandbox, undefined, { requester: "maintainer" }),
      ).resolves.toMatchObject({ status: "prepared", headCommit: f.headCommit });
      expect(f.readSession().createdActor).toEqual(before.createdActor);
      expect(f.readSession().owner).toEqual(before.owner);
      expect(f.readSession().worktree?.githubPullRequest?.origin).toBe("external-pr");
      expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
        "original PR contents\n",
      );
      await expect(
        f.invoke({ action: "refresh_base", pullRequestUrl: undefined }, f.sandbox, undefined, {
          requester: "maintainer",
        }),
      ).resolves.toMatchObject({ status: "refreshed", baseCommit: f.pr.base.sha });
      expect(await fs.readFile(path.join(f.projection, "newer-base.txt"), "utf8")).toBe(
        "base advanced after PR\n",
      );
      await expect(f.invoke()).resolves.toMatchObject({
        status: "prepared",
        headCommit: f.headCommit,
        review: { base: f.pr.base.sha },
      });
      await expect(
        f.invoke({
          action: "merge",
          pullRequestUrl: undefined,
          expectedHeadCommit: f.headCommit,
          mergeMethod: "squash",
        }),
      ).rejects.toThrow("missing scope: operator.write");
      f.pr.user.id = 999;
      await expect(f.invoke()).rejects.toThrow("not authored by a GitHub account linked to you");
      expect(f.writes).toEqual([]);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("imports a publisher-authored PR for its linked coauthor without a prior session receipt", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    overrideCommands((argv) => {
      if (!argv.includes("graphql")) {
        return undefined;
      }
      return commandResult(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: f.headCommit,
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "commit-node",
                        authors: {
                          nodes: [{ user: { databaseId: 42 } }, { user: { databaseId: 101 } }],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                        committer: { user: { databaseId: 42 } },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
      );
    });
    await expect(f.invoke()).resolves.toMatchObject({
      status: "prepared",
      headCommit: f.headCommit,
    });
    expect(f.readSession().worktree?.githubPullRequest?.origin).toBe("external-pr");
    expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
      "original PR contents\n",
    );
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });

  it.each([false, true])(
    "recovers an initial import that stopped before recording completion (empty source=%s)",
    async (empty) => {
      const f = await fixture({ empty });
      await f.invoke();
      await fs.writeFile(path.join(f.projection, "pr.txt"), "guest edit after the import\n");
      const scope = { agentId: "main", sessionKey: f.session.sessionKey };
      await patchSessionEntryCore(scope, (entry) => ({
        worktree: {
          ...entry.worktree!,
          githubPullRequest: {
            ...entry.worktree!.githubPullRequest!,
            preparedHeadCommit: undefined,
          },
        },
      }));
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBeUndefined();
      expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: f.headCommit });
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBe(f.headCommit);
      expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
        "guest edit after the import\n",
      );
      expect(f.writes).toEqual([]);
    },
  );

  it("records a maintainer's foreign publisher-authored PR as imported", async () => {
    const f = await fixture({ linked: false });
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    await expect(
      f.invoke({}, f.sandbox, undefined, { requester: "maintainer" }),
    ).resolves.toMatchObject({ status: "prepared", headCommit: f.headCommit });
    expect(f.readSession().worktree?.githubPullRequest?.origin).toBe("external-pr");
    await expect(f.invoke()).rejects.toThrow("Your Gateway profile has no linked GitHub account");
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });

  it("preserves the bound workspace when base refresh is unauthorized (private PR)", async () => {
    const f = await fixture({ fork: true, linked: false, conflict: true });
    f.pr.base.repo.private = f.pr.head.repo.private = true;
    expect(await f.invoke({}, f.sandbox, undefined, { requester: "maintainer" })).toMatchObject({
      status: "prepared",
    });
    const upstreamGit = (...args: string[]) => f.local!.git("-C", f.upstream, ...args);
    await upstreamGit("checkout", "main");
    await fs.writeFile(path.join(f.upstream, "artifact.txt"), "new target change\n");
    await upstreamGit("add", "artifact.txt");
    await upstreamGit("commit", "-m", "Advance the target after preparation");
    f.pr.base.sha = await upstreamGit("rev-parse", "HEAD");
    const snapshot = async () => ({
      binding: f.readSession().worktree,
      hostHead: await f.git("rev-parse", "HEAD"),
      hostIndex: await f.git("write-tree"),
      guestHead: await f.guestGit("rev-parse", "HEAD"),
      guestIndex: await f.guestGit("write-tree"),
      hostFiles: await fs.readFile(path.join(f.cwd, "artifact.txt"), "utf8"),
      guestFiles: await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8"),
    });
    const before = await snapshot();
    await expect(f.invoke({ action: "refresh_base", pullRequestUrl: undefined })).rejects.toThrow(
      /verified|permission|access|linked github/i,
    );
    expect(await snapshot()).toEqual(before);
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });

  it.each([
    { fork: false, baseBranch: "main", projectFork: false },
    { fork: true, baseBranch: "main", projectFork: false },
    { fork: true, baseBranch: "release", projectFork: false },
    { fork: true, baseBranch: "release", projectFork: true },
  ])(
    "installs the exact PR head from a clean newer project base and preserves later work (fork=$fork, base=$baseBranch, projectFork=$projectFork)",
    async ({ fork, baseBranch, projectFork }) => {
      const f = await fixture({ fork, baseBranch, projectFork, newerProjectBase: true });
      const before = f.readSession();
      const originalHead = await f.git("rev-parse", "HEAD");
      const originalGuestHead = await f.guestGit("rev-parse", "HEAD");
      const guestBranch = await f.guestGit("symbolic-ref", "HEAD");
      expect(await f.git("rev-list", "--count", `${f.pr.base.sha}..HEAD`)).toBe("5");
      expect(await f.git("merge-base", originalHead, f.pr.base.sha)).toBe(f.pr.base.sha);
      expect(await f.git("status", "--porcelain")).toBe("");
      expect(await fs.readFile(path.join(f.projection, "newer-base.txt"), "utf8")).toBe(
        "base advanced after PR\n",
      );
      await expect(f.invoke({}, null)).rejects.toThrow("sandboxed agent");
      await expect(f.invoke({}, { ...f.sandbox, workspaceAccess: "ro" })).rejects.toThrow(
        "read-only",
      );
      expect(f.readSession().worktree?.githubPullRequest).toBeUndefined();
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        url: f.pr.html_url,
        headCommit: f.headCommit,
        headChanged: false,
        review: { mode: "local", base: f.commonAncestor },
      });
      expect(f.readSession()).toMatchObject({
        sessionId: before.sessionId,
        worktree: {
          ...before.worktree,
          githubPullRequest: {
            url: f.pr.html_url,
            host: "github.com",
            number: 7,
            base: {
              repository: "openclaw/openclaw",
              repositoryId: 10,
              branch: baseBranch,
              commit: f.pr.base.sha,
            },
            head: {
              repository: fork ? "contributor/openclaw" : "openclaw/openclaw",
              repositoryId: fork ? 20 : 10,
              branch: "topic/existing",
              commit: f.headCommit,
            },
            origin: "external-pr",
            preparedHeadCommit: f.headCommit,
          },
        },
      });
      const prTree = await f.local!.git("-C", f.upstream, "rev-parse", `${f.headCommit}^{tree}`);
      expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
      expect(await f.git("write-tree")).toBe(prTree);
      expect(await f.git("diff", "--name-only", f.headCommit)).toBe("");
      expect(await f.git("status", "--porcelain")).toBe("");
      expect(await f.guestGit("write-tree")).toBe(prTree);
      expect(await f.guestGit("diff", "--name-only")).toBe("");
      for (const directory of [f.cwd, f.projection]) {
        expect(await fs.readFile(path.join(directory, "pr.txt"), "utf8")).toBe(
          "original PR contents\n",
        );
        await expect(fs.stat(path.join(directory, "newer-base.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      expect(await f.git("rev-parse", "ORIG_HEAD")).toBe(originalHead);
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(originalGuestHead);
      expect(await f.guestGit("symbolic-ref", "HEAD")).toBe(guestBranch);
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(f.commonAncestor);
      expect(
        (await f.guestGit("diff", "--cached", "--name-only", f.commonAncestor)).split("\n"),
      ).toContain("pr.txt");

      await fs.writeFile(path.join(f.projection, "guest-commit.txt"), "unpublished guest commit\n");
      await f.guestGit("add", "guest-commit.txt");
      await f.guestGit("commit", "-m", "Guest work after PR preparation");
      const continuedGuestHead = await f.guestGit("rev-parse", "HEAD");
      await fs.writeFile(path.join(f.projection, "artifact.txt"), "guest saved dirty work\n");
      await fs.writeFile(path.join(f.projection, "untracked.txt"), "guest untracked work\n");
      const association = f.readSession().worktree?.githubPullRequest;
      const workspaceState = async () => ({
        hostHead: await f.git("rev-parse", "HEAD"),
        hostIndex: await f.git("write-tree"),
        hostStatus: await f.git("status", "--porcelain"),
        guestHead: await f.guestGit("rev-parse", "HEAD"),
        guestIndex: await f.guestGit("write-tree"),
        guestStatus: await f.guestGit("status", "--porcelain"),
        guestArtifact: await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8"),
        guestUntracked: await fs.readFile(path.join(f.projection, "untracked.txt"), "utf8"),
      });
      const beforeRepeat = await workspaceState();
      await closeOpenClawAgentDatabasesAsync();
      expect(f.readSession().worktree?.githubPullRequest).toEqual(association);
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: f.headCommit,
        headChanged: false,
      });
      for (const [file, contents] of Object.entries({
        "guest-commit.txt": "unpublished guest commit\n",
        "artifact.txt": "guest saved dirty work\n",
        "untracked.txt": "guest untracked work\n",
      })) {
        expect(await fs.readFile(path.join(f.projection, file), "utf8")).toBe(contents);
      }
      expect(await workspaceState()).toEqual(beforeRepeat);
      expect(f.readSession().worktree?.githubPullRequest).toEqual(association);
      expect(await fs.readFile(path.join(f.cwd, "artifact.txt"), "utf8")).toBe("base\n");
      for (const file of ["guest-commit.txt", "untracked.txt"]) {
        await expect(fs.stat(path.join(f.cwd, file))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(continuedGuestHead);
      expect(await f.guestGit("symbolic-ref", "HEAD")).toBe(guestBranch);
      await f.local!.git("-C", f.upstream, "branch", "another-base", f.pr.base.sha);
      for (const advance of [false, true]) {
        if (advance) {
          await f.advanceHead({ "newer-pr.txt": "newer remote PR work\n" });
        }
        f.pr.base.ref = "another-base";
        const beforeRetarget = await workspaceState();
        expect(await f.invoke()).toMatchObject({ status: "prepared", headCommit: f.pr.head.sha });
        expect(f.readSession().worktree?.githubPullRequest?.base.branch).toBe("another-base");
        if (!advance) {
          expect(await workspaceState()).toEqual(beforeRetarget);
        }
      }
      const refreshedAssociation = f.readSession().worktree?.githubPullRequest;
      expect(refreshedAssociation?.preparedHeadCommit).toBe(f.pr.head.sha);
      await f.git("merge-base", "--is-ancestor", f.headCommit, "HEAD");
      await f.git("merge-base", "--is-ancestor", f.pr.head.sha, "HEAD");
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(continuedGuestHead);
      expect(await f.guestGit("symbolic-ref", "HEAD")).toBe(guestBranch);
      expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe(
        "guest saved dirty work\n",
      );
      expect(await fs.readFile(path.join(f.projection, "untracked.txt"), "utf8")).toBe(
        "guest untracked work\n",
      );
      for (const directory of [f.cwd, f.projection]) {
        expect(await fs.readFile(path.join(directory, "newer-pr.txt"), "utf8")).toBe(
          "newer remote PR work\n",
        );
      }
      await f.advanceHead({ "newest-pr.txt": "unaccepted remote PR work\n" });
      await expect(
        f.invoke({ action: "publish", pullRequestUrl: undefined }),
      ).resolves.toMatchObject({
        status: "failed",
        code: "push_rejected",
        nextAction: `OpenClaw couldn’t check whether this session includes the pull request’s current commit. Ask the agent to check the pull request at ${f.pr.html_url} against this session.`,
      });
      await expect(
        f.invoke({ action: "refresh_base", pullRequestUrl: undefined }),
      ).resolves.toMatchObject({
        status: "refreshed",
        baseCommit: f.pr.base.sha,
      });
      await expect(
        f.invoke({ action: "publish", pullRequestUrl: undefined }),
      ).resolves.toMatchObject({
        status: "failed",
        code: "push_rejected",
      });
      await expect(
        f.invoke({
          action: "request_review",
          pullRequestUrl: undefined,
          requestId: randomUUID(),
          expectedHeadCommit: f.headCommit,
        }),
      ).rejects.toThrow("without a publication requestId");
      f.pr.number = 8;
      f.pr.html_url = "https://github.com/openclaw/openclaw/pull/8";
      await expect(f.invoke()).rejects.toThrow("already continues another PR");
      expect(f.readSession().worktree?.githubPullRequest).toEqual(refreshedAssociation);
      expect(await fs.readFile(path.join(f.projection, "untracked.txt"), "utf8")).toBe(
        "guest untracked work\n",
      );
      expect(f.writes).toEqual([]);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("reconciles a new destination and its advancing tip without restaging saved work", async () => {
    const f = await fixture();
    const acceptedHead = await f.advanceHead({ "continued-pr.txt": "later contribution\n" });
    expect(await f.invoke()).toMatchObject({ review: { base: f.commonAncestor } });
    await fs.writeFile(path.join(f.projection, "notes.txt"), "saved guest history\n");
    await f.guestGit("add", "notes.txt");
    await f.guestGit("commit", "-m", "Save guest work");
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "staged version\n");
    await f.guestGit("add", "artifact.txt");
    await fs.writeFile(path.join(f.projection, "artifact.txt"), "working version\n");
    await fs.writeFile(path.join(f.projection, "untracked.txt"), "untracked work\n");
    const snapshot = async () => ({
      hostHead: await f.git("rev-parse", "HEAD"),
      hostIndex: await f.git("write-tree"),
      guestHead: await f.guestGit("rev-parse", "HEAD"),
      guestIndex: await f.guestGit("write-tree"),
      guestStatus: await f.guestGit("status", "--porcelain"),
      artifact: await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8"),
      notes: await fs.readFile(path.join(f.projection, "notes.txt"), "utf8"),
      untracked: await fs.readFile(path.join(f.projection, "untracked.txt"), "utf8"),
    });
    const before = await snapshot();
    f.pr.base.ref = "new-destination";
    f.pr.base.sha = f.headCommit;
    await f.local!.git("-C", f.upstream, "checkout", "-b", f.pr.base.ref, f.headCommit);
    for (const advance of [false, true]) {
      if (advance) {
        await fs.writeFile(path.join(f.upstream, "destination-only.txt"), "new destination work\n");
        await f.local!.git("-C", f.upstream, "add", "destination-only.txt");
        await f.local!.git("-C", f.upstream, "commit", "-m", "Advance destination");
        f.pr.base.sha = await f.local!.git("-C", f.upstream, "rev-parse", "HEAD");
      }
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: acceptedHead,
        headChanged: false,
        changedPaths: [],
        conflictPaths: [],
        review: { mode: "local", base: f.headCommit },
      });
      expect(await f.guestGit("rev-parse", "refs/openclaw/review-base")).toBe(f.headCommit);
      expect(f.readSession().worktree?.githubPullRequest).toMatchObject({
        base: { branch: f.pr.base.ref, commit: f.pr.base.sha },
        head: { commit: acceptedHead },
        preparedHeadCommit: acceptedHead,
      });
      expect(await snapshot()).toEqual(before);
      await expect(fs.stat(path.join(f.projection, "destination-only.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(f.writes).toEqual([]);
  });

  it.each(["clean", "authored directory", "cache-only directory"] as const)(
    "admits only pristine source after native managed sandbox layout (%s)",
    async (contents) => {
      const f = await fixture({ empty: true, fork: true, sandboxLayout: true });
      f.config.agents ??= {};
      f.config.agents.defaults ??= {};
      f.config.agents.defaults.sandbox = {
        mode: "all",
        workspaceAccess: "rw",
        prune: { idleHours: 0, maxAgeDays: 0 },
        docker: { user: "1000:1000" },
      };
      using gatewayOwner = acquireSandboxGatewayOwner(process.env.OPENCLAW_STATE_DIR!);
      const create = vi
        .spyOn(sandboxBackend, "createSandboxBackend")
        .mockResolvedValue(f.sandbox.backend!);
      using captures = observeManagedLayoutCaptures();
      let sandbox: Awaited<ReturnType<typeof resolveSandboxContext>> = null;
      try {
        sandbox = await resolveSandboxContext({
          config: f.config,
          agentId: "main",
          sessionKey: f.session.sessionKey,
          workspaceDir: f.cwd,
          assertCurrent: () => {
            gatewayOwner.assertCurrent();
            f.guest.assertCurrent();
          },
        });
        expect(sandbox?.workspaceSource).toBe("managed-worktree");
        expect(captures.observations).toEqual([]);
        if (contents === "authored directory") {
          await fs.mkdir(path.join(f.projection, "saved-empty"));
        } else if (contents === "cache-only directory") {
          await fs.mkdir(path.join(f.projection, ".cache", "vitest"), { recursive: true });
        }
        expect(await f.invoke({}, sandbox)).toMatchObject({
          status: "prepared",
          headCommit: f.headCommit,
        });
        expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
          "original PR contents\n",
        );
        expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
        await expect(fs.stat(path.join(f.cwd, ".cache"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(f.writes).toEqual([]);
      } finally {
        sandbox?.[Symbol.dispose]?.();
        create.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "uses the actual empty source only when no earlier work needs preserving (earlier notes=%s)",
    async (earlierNotes) => {
      const f = await fixture({ empty: true, fork: true });
      const before = f.readSession();
      const emptyHead = await f.local!.git("-C", f.emptySource!, "rev-parse", "HEAD");
      const guestHead = await f.guestGit("rev-parse", "HEAD");
      const guestBranch = await f.guestGit("symbolic-ref", "HEAD");
      if (earlierNotes) {
        await fs.writeFile(path.join(f.projection, "notes.txt"), "work before the URL arrived\n");
        await expect(f.invoke()).rejects.toThrow("existing dirty, untracked, or unpublished work");
        expect(f.readSession().worktree).toEqual(before.worktree);
        expect(await f.git("rev-parse", "HEAD")).toBe(emptyHead);
        expect(await fs.readFile(path.join(f.projection, "notes.txt"), "utf8")).toBe(
          "work before the URL arrived\n",
        );
        await expect(fs.stat(path.join(f.projection, "pr.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } else {
        expect(await f.invoke()).toMatchObject({
          status: "prepared",
          headCommit: f.headCommit,
          review: { mode: "local", base: f.commonAncestor },
        });
        expect(f.readSession()).toMatchObject({
          sessionId: before.sessionId,
          spawnedCwd: before.spawnedCwd,
          sessionRoot: before.sessionRoot,
          worktree: { ...before.worktree, githubPullRequest: { preparedHeadCommit: f.headCommit } },
        });
        expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
        const prTree = await f.local!.git("-C", f.upstream, "rev-parse", `${f.headCommit}^{tree}`);
        expect(await f.git("write-tree")).toBe(prTree);
        expect(await f.git("status", "--porcelain")).toBe("");
        expect(await f.guestGit("write-tree")).toBe(prTree);
        expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
          "original PR contents\n",
        );
      }
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(guestHead);
      expect(await f.guestGit("symbolic-ref", "HEAD")).toBe(guestBranch);
      expect(await f.local!.git("-C", f.emptySource!, "rev-parse", "HEAD")).toBe(emptyHead);
      expect(await f.local!.git("-C", f.emptySource!, "status", "--porcelain")).toBe("");
      expect(
        await ensureEmptyWorktreeSource({
          env: process.env,
          ownerId: f.session.sessionKey,
          commitGuard: () => {},
        }),
      ).toBe(f.emptySource);
      expect(f.writes).toEqual([]);
    },
  );

  it("refuses initial dirty, untracked, and unpublished work before changing files, heads or association", async () => {
    const f = await fixture();
    const before = f.readSession();
    const initialHostHead = await f.git("rev-parse", "HEAD");
    const initialGuestHead = await f.guestGit("rev-parse", "HEAD");
    const originalContents = await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8");
    const contents = (directory: string, file: string) =>
      fs.readFile(path.join(directory, file), "utf8").catch((error: unknown) => {
        if (isNodeError(error) && error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
    for (const condition of [
      "staged-only",
      "dirty",
      "untracked",
      "guest commit",
      "host commit",
    ] as const) {
      if (condition === "staged-only") {
        await fs.writeFile(path.join(f.projection, "artifact.txt"), "private staged edit\n");
        await f.guestGit("add", "artifact.txt");
        await fs.writeFile(path.join(f.projection, "artifact.txt"), originalContents);
      } else if (condition === "dirty") {
        await fs.writeFile(path.join(f.projection, "artifact.txt"), "private unfinished edit\n");
      } else if (condition === "untracked") {
        await fs.writeFile(path.join(f.projection, "notes.txt"), "private notes\n");
      } else if (condition === "guest commit") {
        await fs.writeFile(path.join(f.projection, "notes.txt"), "unpublished guest work\n");
        await f.guestGit("add", "notes.txt");
        await f.guestGit("commit", "-m", "Unpublished guest work");
      } else {
        await fs.writeFile(path.join(f.cwd, "notes.txt"), "unpublished host work\n");
        await f.git("add", "notes.txt");
        await f.git("commit", "-m", "Unpublished host work");
      }
      const snapshot = async () => ({
        hostHead: await f.git("rev-parse", "HEAD"),
        guestHead: await f.guestGit("rev-parse", "HEAD"),
        hostStatus: await f.git("status", "--porcelain"),
        guestStatus: await f.guestGit("status", "--porcelain"),
        hostIndex: await f.git("write-tree"),
        guestIndex: await f.guestGit("write-tree"),
        hostArtifact: await contents(f.cwd, "artifact.txt"),
        guestArtifact: await contents(f.projection, "artifact.txt"),
        hostNotes: await contents(f.cwd, "notes.txt"),
        guestNotes: await contents(f.projection, "notes.txt"),
      });
      const saved = await snapshot();
      await expect(f.invoke(), condition).rejects.toThrow(
        "existing dirty, untracked, or unpublished work",
      );
      expect(f.readSession().worktree, condition).toEqual(before.worktree);
      expect(await snapshot(), condition).toEqual(saved);
      await expect(fs.stat(path.join(f.projection, "pr.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (condition === "staged-only") {
        await f.guestGit("restore", "--staged", "artifact.txt");
      } else if (condition === "dirty") {
        await fs.writeFile(path.join(f.projection, "artifact.txt"), originalContents);
      } else if (condition === "untracked") {
        await fs.rm(path.join(f.projection, "notes.txt"));
      } else if (condition === "guest commit") {
        await f.guestGit("reset", "--hard", initialGuestHead);
      }
    }
    expect(await f.guestGit("rev-parse", "HEAD")).toBe(initialGuestHead);
    expect(await f.git("show", `${initialHostHead}:artifact.txt`)).toBe("base");
    expect(f.writes).toEqual([]);
  });

  it("preserves work from an earlier publication rather than treating its receipt as the requested PR", async () => {
    const f = await fixture({ priorPublication: true });
    const before = f.readSession();
    const head = await f.git("rev-parse", "HEAD");
    const tree = await f.git("write-tree");
    expect(await fs.readFile(path.join(f.cwd, "artifact.txt"), "utf8")).toBe("accepted\n");
    await expect(f.invoke()).rejects.toThrow("existing dirty, untracked, or unpublished work");
    expect(f.readSession().worktree).toEqual(before.worktree);
    expect(await f.git("rev-parse", "HEAD")).toBe(head);
    expect(await f.git("write-tree")).toBe(tree);
    expect(await fs.readFile(path.join(f.projection, "artifact.txt"), "utf8")).toBe("accepted\n");
    expect(f.publishedTitles).toEqual(["earlier-pr"]);
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });

  it("preserves a clean initial projection containing unpublished project history", async () => {
    const f = await fixture({
      fork: true,
      projectFork: true,
      baseBranch: "release",
      newerProjectBase: true,
      unpublishedProjectWork: true,
    });
    const before = f.readSession().worktree;
    const head = await f.git("rev-parse", "HEAD");
    const tree = await f.git("write-tree");
    expect(await f.guestGit("rev-parse", "HEAD")).toBe(head);
    expect(await f.git("status", "--porcelain")).toBe("");
    expect(await f.guestGit("status", "--porcelain")).toBe("");
    await expect(f.invoke()).rejects.toThrow("existing dirty, untracked, or unpublished work");
    expect(f.readSession().worktree).toEqual(before);
    for (const git of [f.git, f.guestGit]) {
      expect(await git("rev-parse", "HEAD")).toBe(head);
      expect(await git("write-tree")).toBe(tree);
      expect(await git("status", "--porcelain")).toBe("");
    }
    for (const directory of [f.cwd, f.projection]) {
      expect(await fs.readFile(path.join(directory, "notes.txt"), "utf8")).toBe(
        "unpublished project work\n",
      );
      await expect(fs.stat(path.join(directory, "pr.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(f.writes).toEqual([]);
    expect(f.externalWrites).toEqual([]);
  });

  it.each(["authorized", "wrong author", "aborted", "sharing"])(
    "keeps private source transfer on its bound requester and destination (%s)",
    async (variant) => {
      const f = await fixture({ fork: true });
      const sharingScope = { agentId: "main", sessionKey: "agent:main:publication-parent" };
      const client = variant === "sharing" ? await admitSharedParent(f, sharingScope) : undefined;
      const cancellation = new AbortController();
      f.pr.base.repo.private = true;
      f.pr.head.repo.private = true;
      if (variant === "wrong author") {
        f.pr.user.id = 999;
      }
      const snapshot = async () => ({
        worktree: structuredClone(f.readSession().worktree),
        hostHead: await f.git("rev-parse", "HEAD"),
        guestHead: await f.guestGit("rev-parse", "HEAD"),
        hostIndex: await f.git("write-tree"),
        guestIndex: await f.guestGit("write-tree"),
        hostStatus: await f.git("status", "--porcelain"),
        guestStatus: await f.guestGit("status", "--porcelain"),
      });
      const before = await snapshot();
      const transport = mocks.runCommand.getMockImplementation()!;
      let privateAccessReads = 0;
      let fetched = false;
      let authorityChanged = false;
      let observing = true;
      let commandsAfterRevocation = 0;
      const sandboxCommand = f.sandbox.backend!.runShellCommand.bind(f.sandbox.backend);
      vi.spyOn(f.sandbox.backend!, "runShellCommand").mockImplementation(async (input) => {
        if (observing && authorityChanged) {
          commandsAfterRevocation += 1;
        }
        return sandboxCommand(input);
      });
      mocks.runCommand.mockImplementation(
        async (
          argv: string[],
          options?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
        ) => {
          if (observing && authorityChanged && argv[0] === "git") {
            commandsAfterRevocation += 1;
          }
          if (argv[0] === "gh" && argv.includes("GET") && argv.at(-1) === "user/101") {
            return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
          }
          if (
            argv[0] === "gh" &&
            argv.includes("GET") &&
            argv.at(-1)?.endsWith("/collaborators/contributor/permission")
          ) {
            privateAccessReads += 1;
            return commandResult(
              JSON.stringify({ permission: "read", user: { id: 101, login: "contributor" } }),
            );
          }
          const result = await transport(argv, options);
          if (argv.includes("fetch") && argv.some((arg) => arg.split(":")[0] === f.headCommit)) {
            expect(result.code).toBe(0);
            fetched = true;
            if (!authorityChanged && variant === "aborted") {
              cancellation.abort(new Error("PR preparation cancelled"));
              authorityChanged = true;
            } else if (!authorityChanged && variant === "sharing") {
              await removeSessionMember(sharingScope, f.guestProfile);
              authorityChanged = true;
            }
          }
          return result;
        },
      );
      if (variant === "authorized" || variant === "sharing") {
        await expect(
          f.invoke({}, f.sandbox, cancellation.signal, { client }),
        ).resolves.toMatchObject({
          status: "prepared",
          headCommit: f.headCommit,
        });
        observing = false;
        expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
          "original PR contents\n",
        );
      } else {
        await expect(f.invoke({}, f.sandbox, cancellation.signal, { client })).rejects.toThrow(
          variant === "wrong author" ? "not authored by a GitHub account linked to you" : undefined,
        );
        observing = false;
        expect(await snapshot()).toEqual(before);
        for (const directory of [f.cwd, f.projection]) {
          await expect(fs.stat(path.join(directory, "pr.txt"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      }
      expect(privateAccessReads).toBeGreaterThan(0);
      expect(fetched).toBe(variant !== "wrong author");
      expect(authorityChanged).toBe(variant !== "authorized" && variant !== "wrong author");
      if (variant !== "sharing") {
        expect(commandsAfterRevocation).toBe(0);
      }
      expect(f.writes).toEqual([]);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("checks current write eligibility before binding or changing the workspace", async () => {
    const f = await fixture({ fork: true });
    const before = f.readSession();
    const head = await f.git("rev-parse", "HEAD");
    let failedRead = false;
    overrideCommands((argv) => {
      if (
        !failedRead &&
        argv[0] === "gh" &&
        argv.includes("GET") &&
        argv.at(-1) ===
          `repos/${f.pr.head.repo.full_name}/branches/${encodeURIComponent(f.pr.head.ref)}`
      ) {
        failedRead = true;
        return commandResult("", 1);
      }
      return undefined;
    });
    await expect(f.invoke()).rejects.toThrow(
      "The original PR's write eligibility could not be verified",
    );
    expect(failedRead).toBe(true);
    f.pr.maintainer_can_modify = false;
    await expect(f.invoke()).rejects.toThrow("no observed write permission");
    f.pr.maintainer_can_modify = true;
    f.branch.protected = true;
    await expect(f.invoke()).rejects.toThrow("head branch is protected");
    f.branch.protected = false;
    f.branch.commit.sha = "f".repeat(40);
    await expect(f.invoke()).rejects.toThrow("head branch changed");
    f.branch.commit.sha = f.headCommit;
    f.pr.head.repo.archived = true;
    await expect(f.invoke()).rejects.toThrow("repository is archived");
    expect(f.readSession().worktree).toEqual(before.worktree);
    expect(await f.git("rev-parse", "HEAD")).toBe(head);
    await expect(fs.stat(path.join(f.projection, "pr.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(f.writes).toEqual([]);
  });

  it.each(["different repository", "pending refresh"])(
    "refuses %s before binding or applying PR files",
    async (reason) => {
      const f = await fixture({ conflict: true });
      if (reason === "different repository") {
        mocks.resolveRepository.mockResolvedValue({
          checkoutRoot: f.cwd,
          repoRoot: f.cwd,
          fingerprint: "fingerprint-1",
          originUrl: "https://github.com/other/project.git",
        });
      } else {
        await fs.writeFile(path.join(f.cwd, "artifact.txt"), "existing workspace work\n");
        await f.git("add", "artifact.txt");
        await f.git("commit", "-m", "Existing workspace work");
        await f.git("fetch", f.upstream, f.headCommit);
        await expect(f.git("merge", "--no-commit", "--no-ff", f.headCommit)).rejects.toThrow();
        expect(await f.git("rev-parse", "MERGE_HEAD")).toBe(f.headCommit);
      }
      const before = f.readSession();
      const files = await fs.readFile(path.join(f.cwd, "artifact.txt"), "utf8");
      const head = await f.git("rev-parse", "HEAD");
      await expect(f.invoke()).rejects.toThrow(
        reason === "different repository" ? "another repository" : "Finish refresh_base",
      );
      expect(f.readSession().worktree).toEqual(before.worktree);
      expect(await f.git("rev-parse", "HEAD")).toBe(head);
      expect(await fs.readFile(path.join(f.cwd, "artifact.txt"), "utf8")).toBe(files);
      await expect(fs.stat(path.join(f.projection, "pr.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(f.writes).toEqual([]);
    },
  );

  it.each([false, true])(
    "recovers an interrupted initial exact install (bound runtime=%s)",
    async (boundRuntime) => {
      const f = await fixture();
      const runtime = boundRuntime ? await bindFixtureRuntime(f) : undefined;
      using _ = runtime?.projection;
      const originalHead = await f.git("rev-parse", "HEAD");
      const guestHead = await f.guestGit("rev-parse", "HEAD");
      const guestBranch = await f.guestGit("symbolic-ref", "HEAD");
      const { interruption, wasInterrupted } = interruptCanonicalWorkspaceAcceptance(
        "interrupted after initial canonical acceptance",
      );
      try {
        await expect(f.invoke()).rejects.toThrow(
          "Accepted workspace publication is indeterminate and requires recovery",
        );
      } finally {
        interruption.mockRestore();
      }
      expect(wasInterrupted()).toBe(true);
      expect(f.readSession().worktree?.githubPullRequest).toMatchObject({
        head: { commit: f.headCommit },
      });
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBeUndefined();
      expect(await f.git("rev-parse", "HEAD")).toBe(originalHead);
      expect(await f.git("rev-parse", "ORIG_HEAD")).toBe(originalHead);
      expect(await f.git("show", "ORIG_HEAD:newer-base.txt")).toBe("base advanced after PR");
      if (boundRuntime) {
        expect(runtime?.isPaused()).toBe(false);
        await fs.writeFile(path.join(f.projection, "during-install.txt"), "later guest write\n");
      }
      await f.advanceHead({ "newer-pr.txt": "remote advanced during first import\n" });
      if (!boundRuntime) {
        await closeOpenClawAgentDatabasesAsync();
      }
      expect(await f.invoke()).toMatchObject({
        status: "prepared",
        headCommit: f.headCommit,
        headChanged: true,
      });
      expect(runtime?.isPaused() ?? false).toBe(false);
      if (boundRuntime) {
        expect(await fs.readFile(path.join(f.projection, "during-install.txt"), "utf8")).toBe(
          "later guest write\n",
        );
        expect(await fs.readFile(path.join(f.cwd, "during-install.txt"), "utf8")).toBe(
          "later guest write\n",
        );
      }
      expect(await f.git("rev-parse", "HEAD")).toBe(f.headCommit);
      expect(await f.git("status", "--porcelain")).toBe(
        boundRuntime ? "?? during-install.txt" : "",
      );
      expect(await f.guestGit("rev-parse", "HEAD")).toBe(guestHead);
      expect(await f.guestGit("symbolic-ref", "HEAD")).toBe(guestBranch);
      expect(await fs.readFile(path.join(f.projection, "pr.txt"), "utf8")).toBe(
        "original PR contents\n",
      );
      await expect(fs.stat(path.join(f.projection, "newer-base.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.stat(path.join(f.projection, "newer-pr.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(f.readSession().worktree?.githubPullRequest?.preparedHeadCommit).toBe(f.headCommit);
      expect(f.writes).toEqual([]);
    },
  );

  it.each([false, true])(
    "binds an earlier own publication without changing either checkout and publishes twice (sandbox=%s)",
    async (sandbox) => {
      const f = await continuationFixture();
      const destination = await f.createSession();
      await patchSessionEntryCore(f.session, () => ({ archivedAt: Date.now() }));
      await fs.writeFile(path.join(destination.cwd, "continued.txt"), "staged continuation\n");
      await destination.git("add", "continued.txt");
      await fs.writeFile(path.join(destination.cwd, "continued.txt"), "unstaged continuation\n");
      await fs.writeFile(path.join(destination.cwd, "untracked.txt"), "untracked continuation\n");
      const snapshot = async () => ({
        source: f.readSession(),
        sourceHead: await f.git("rev-parse", "HEAD"),
        sourceBranch: await f.git("symbolic-ref", "HEAD"),
        sourceIndex: await fs.readFile(
          path.resolve(f.cwd, await f.git("rev-parse", "--git-path", "index")),
        ),
        sourceDiff: await f.git(
          "--no-optional-locks",
          "-c",
          "diff.autoRefreshIndex=false",
          "diff",
          "HEAD",
        ),
        destinationHead: await destination.git("rev-parse", "HEAD"),
        destinationBranch: await destination.git("symbolic-ref", "HEAD"),
        destinationIndex: await fs.readFile(
          path.resolve(destination.cwd, await destination.git("rev-parse", "--git-path", "index")),
        ),
        destinationDiff: await destination.git(
          "--no-optional-locks",
          "-c",
          "diff.autoRefreshIndex=false",
          "diff",
          "HEAD",
        ),
        untracked: await fs.readFile(path.join(destination.cwd, "untracked.txt"), "utf8"),
      });
      const before = await snapshot();
      f.commands.length = 0;
      const bound = {
        status: "bound",
        url: f.pr.html_url,
        repository: "openclaw/openclaw",
        branch: f.pr.head.ref,
        headCommit: f.pr.head.sha,
      };
      const copiedUrl = `${f.pr.html_url}/files?diff=unified#discussion`;
      expect(await destination.invoke({ pullRequestUrl: copiedUrl }, "guest", sandbox)).toEqual(
        bound,
      );
      expect(
        await destination.invoke(
          { action: "inspect_pr", pullRequestUrl: copiedUrl },
          "guest",
          sandbox,
        ),
      ).toMatchObject({ url: f.pr.html_url });
      expect(await destination.invoke({}, "guest", sandbox)).toEqual(bound);
      expect(await snapshot()).toEqual(before);
      expect(destination.read().worktree?.githubPullRequest?.origin).toBe("external-pr");
      expect(f.pushes).toEqual([]);
      expect(f.mutations).toEqual([]);
      expect(
        f.commands.some((argv) =>
          argv.some((arg) => ["fetch", "reset", "stash", "checkout", "push"].includes(arg)),
        ),
      ).toBe(false);
      expect(await f.publish(destination, "continue-first")).toMatchObject({
        status: "published",
        url: f.pr.html_url,
      });
      await fs.writeFile(path.join(destination.cwd, "continued.txt"), "second continuation\n");
      expect(await f.publish(destination, "continue-second")).toMatchObject({
        status: "published",
        url: f.pr.html_url,
      });
      expect(f.pushes).toHaveLength(2);
      expect(f.mutations).toEqual([]);
      expect(await destination.git("symbolic-ref", "--short", "HEAD")).toBe(destination.branch);
      expect(f.readSession()).toEqual(before.source);
      expect(await f.git("rev-parse", "HEAD")).toBe(before.sourceHead);
      expect(await f.git("diff", "HEAD")).toBe(before.sourceDiff);
      expect(destination.read().worktree?.githubPullRequest?.origin).toBe("external-pr");
    },
  );

  it.each([
    "repository rate limit",
    "pull request unavailable",
    "forbidden",
    "not found",
    "wrong human",
    "imported source",
  ])(
    "recovers an accepted unlinked continuation after source proof failure: %s",
    async (scenario) => {
      const f = await continuationFixture();
      const destination = await f.createSession();
      expect(await destination.invoke()).toMatchObject({ status: "bound" });
      expect(destination.read().worktree?.githubPullRequest?.origin).toBe("external-pr");
      await fs.writeFile(path.join(destination.cwd, "continued.txt"), "Accepted continuation\n");
      const transport = mocks.runCommand.getMockImplementation()!;
      let stopped = false;
      let offline = false;
      const failures: string[] = [];
      mocks.runCommand.mockImplementation(async (argv: string[], options) => {
        const endpoint = argv.find((arg) => arg.startsWith("repos/"));
        const requiredRead =
          scenario === "repository rate limit"
            ? `repos/${f.pr.base.repo.full_name}`
            : `repos/${f.pr.base.repo.full_name}/pulls/${f.pr.number}`;
        if (
          offline &&
          endpoint === requiredRead &&
          argv.includes("GET") &&
          !argv.includes("--jq") &&
          scenario !== "wrong human" &&
          scenario !== "imported source"
        ) {
          failures.push(endpoint);
          const reason =
            scenario === "repository rate limit"
              ? "gh: API rate limit exceeded (HTTP 403)"
              : scenario === "pull request unavailable"
                ? "gh: Service Unavailable (HTTP 503)"
                : scenario === "forbidden"
                  ? "gh: Forbidden (HTTP 403)"
                  : "gh: Not Found (HTTP 404)";
          return { ...commandResult("", 1), stderr: Buffer.from(reason) };
        }
        const result = await transport(argv, options);
        if (!stopped && argv.includes("push")) {
          stopped = true;
          throw Object.assign(new Error("Gateway stopping after accepted continuation"), {
            name: "AbortError",
          });
        }
        return result;
      });
      await expect(f.publish(destination, "interrupted-continuation")).rejects.toThrow(
        "Gateway stopping after accepted continuation",
      );
      const session = {
        agentId: destination.agentId,
        sessionKey: destination.sessionKey,
        sessionId: destination.sessionId,
      };
      const pending = (await f.coordinator.latestShared(session))!.result;
      const headCommit = f.pr.head.sha;
      expect(pending).toMatchObject({ status: "publishing" });
      expect(f.readReceipt(pending.requestId)).toMatchObject({ head_commit: headCommit });
      await fs.writeFile(path.join(destination.cwd, "continued.txt"), "Later unrequested work\n");
      const snapshot = async () => ({
        head: await destination.git("rev-parse", "HEAD"),
        index: await fs.readFile(
          path.resolve(destination.cwd, await destination.git("rev-parse", "--git-path", "index")),
        ),
        diff: await destination.git("--no-optional-locks", "diff", "HEAD"),
      });
      const before = await snapshot();
      if (scenario === "wrong human") {
        f.replaceRequesterSnapshot(
          f.published.requestId,
          JSON.stringify({
            ...f.readRequester(f.published.requestId),
            actor: { kind: "operator", profileId: f.maintainerProfile },
          }),
        );
        expect(f.readRequester(f.published.requestId)).toMatchObject({
          actor: { kind: "operator", profileId: f.maintainerProfile },
        });
      } else if (scenario === "imported source") {
        await patchSessionEntryCore(f.session, (entry) => ({
          worktree: {
            ...entry.worktree!,
            githubPullRequest: { ...entry.worktree!.githubPullRequest!, origin: "external-pr" },
          },
        }));
      }
      offline = true;
      const restarted = f.restart();
      await restarted.resumeSessionRequests();
      if (scenario === "repository rate limit" || scenario === "pull request unavailable") {
        const duringOutage = await restarted.readAsync(pending.requestId);
        expect(duringOutage, JSON.stringify(duringOutage)).toMatchObject({
          requestId: pending.requestId,
          status: "publishing",
        });
        offline = false;
        await restarted.resumeSessionRequests();
        const recovered = await restarted.readAsync(pending.requestId);
        expect(recovered, JSON.stringify(recovered)).toMatchObject({
          requestId: pending.requestId,
          status: "published",
          url: f.pr.html_url,
          headCommit,
        });
      } else {
        expect(await restarted.readAsync(pending.requestId)).toMatchObject({
          requestId: pending.requestId,
          status: "failed",
          code: "identity_changed",
        });
      }
      if (scenario !== "wrong human" && scenario !== "imported source") {
        expect(failures).toHaveLength(1);
      }
      expect((await restarted.latestShared(session))!.result.requestId).toBe(pending.requestId);
      expect(f.pr.head.sha).toBe(headCommit);
      expect(await destination.git("show", `${headCommit}:continued.txt`)).toBe(
        "Accepted continuation",
      );
      expect(await snapshot()).toEqual(before);
      expect(f.pushes).toHaveLength(1);
      expect(f.mutations).toEqual([]);
    },
  );

  it("continues the creator's later publication from another person's writable conversation", async () => {
    const f = await continuationFixture();
    const shared = await f.createSession("maintainer");
    expect(await f.publish(shared, "alice-in-bobs-session", "guest", true)).toMatchObject({
      status: "published",
    });
    const aliceBody = f.pr.body;
    expect(await f.publish(shared, "bob-in-bobs-session", "maintainer")).toMatchObject({
      status: "published",
    });
    expect(f.pr.body).toBe(aliceBody);
    const destination = await f.createSession("guest");
    const mutations = [...f.mutations];
    expect(await destination.invoke({}, "maintainer")).toMatchObject({
      status: "bound",
      url: f.pr.html_url,
    });
    expect(destination.read().worktree?.githubPullRequest?.origin).toBe("external-pr");
    expect(f.mutations).toEqual(mutations);
    expect(await shared.invoke()).toMatchObject({ status: "bound" });
    expect(shared.read().worktree?.githubPullRequest?.origin).toBe("session-publication");
    expect(await shared.invoke()).toMatchObject({ status: "bound" });
    expect(shared.read().worktree?.githubPullRequest?.origin).toBe("session-publication");
  });

  it.each([
    "wrong human",
    "reassigned owner",
    "imported source",
    "missing requester",
    "replaced source",
    "wrong repository",
    "closed PR",
    "missing head",
    "missing head repository",
    "protected head",
    "no publisher write",
    "conflicting association",
  ])("refuses continuation with %s without effects", async (scenario) => {
    const f = await continuationFixture();
    const otherHuman = scenario === "wrong human" || scenario === "reassigned owner";
    const destination = await f.createSession(otherHuman ? "maintainer" : "guest");
    if (scenario === "reassigned owner") {
      await patchSessionEntryCore(f.session, () => ({
        owner: { actor: { type: "human", id: f.maintainerProfile } },
      }));
    }
    if (scenario === "imported source") {
      await f.invoke({ action: "continue_pr" }, null);
      await patchSessionEntryCore(f.session, (entry) => ({
        worktree: {
          ...entry.worktree!,
          githubPullRequest: { ...entry.worktree!.githubPullRequest!, origin: "external-pr" },
        },
      }));
    }
    if (scenario === "missing requester") {
      f.removeRequesterSnapshot(f.published.requestId);
    }
    if (scenario === "replaced source") {
      await patchSessionEntryCore(f.session, () => ({ lifecycleRevision: randomUUID() }));
    }
    if (scenario === "wrong repository") {
      mocks.resolveRepository.mockResolvedValue({
        checkoutRoot: destination.cwd,
        repoRoot: f.source.repoRoot,
        fingerprint: f.source.repoFingerprint,
        originUrl: "https://github.com/another/project.git",
      });
    }
    if (scenario === "closed PR") {
      f.pr.state = "closed";
    }
    if (scenario === "missing head") {
      f.pr.head.sha = "f".repeat(40);
    }
    if (scenario === "missing head repository") {
      Object.assign(f.pr.head, { repo: null });
    }
    if (scenario === "no publisher write") {
      f.pr.base.repo.permissions.push = false;
    }
    if (scenario === "protected head") {
      f.branch.protected = true;
    }
    if (scenario === "conflicting association") {
      await destination.invoke();
      await patchSessionEntryCore(destination, (entry) => ({
        worktree: {
          ...entry.worktree!,
          githubPullRequest: { ...entry.worktree!.githubPullRequest!, number: 999 },
        },
      }));
    }
    await fs.writeFile(path.join(destination.cwd, "untouched.txt"), "keep this work\n");
    const snapshot = async () => ({
      source: f.readSession(),
      destination: destination.read(),
      sourceHead: await f.git("rev-parse", "HEAD"),
      destinationHead: await destination.git("rev-parse", "HEAD"),
      branch: await destination.git("symbolic-ref", "HEAD"),
      index: await fs.readFile(
        path.resolve(destination.cwd, await destination.git("rev-parse", "--git-path", "index")),
      ),
      file: await fs.readFile(path.join(destination.cwd, "untouched.txt"), "utf8"),
    });
    const before = await snapshot();
    await expect(destination.invoke()).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(f.pushes).toEqual([]);
    expect(f.mutations).toEqual([]);
  });

  it("does not turn an imported destination's later receipts into source ownership proof", async () => {
    const f = await continuationFixture();
    const imported = await f.createSession();
    await imported.invoke();
    await fs.writeFile(path.join(imported.cwd, "continued.txt"), "imported update\n");
    expect(await f.publish(imported, "imported-update")).toMatchObject({ status: "published" });
    f.removeRequesterSnapshot(f.published.requestId);
    const destination = await f.createSession();
    const before = destination.read();
    await expect(destination.invoke()).rejects.toThrow("No earlier publication");
    expect(destination.read()).toEqual(before);
    expect(f.pushes).toHaveLength(1);
    expect(f.mutations).toEqual([]);
  });

  it("does not infer missing source creation provenance from a full-write publication", async () => {
    const f = await continuationFixture();
    const source = await f.createSession("missing");
    expect(await f.publish(source, "unattributed-source", "maintainer", true)).toMatchObject({
      status: "published",
    });
    const destination = await f.createSession("maintainer");
    const before = destination.read();
    const pushes = [...f.pushes];
    await expect(destination.invoke()).rejects.toThrow("No earlier publication");
    expect(destination.read()).toEqual(before);
    expect(f.pushes).toEqual(pushes);
  });
});
