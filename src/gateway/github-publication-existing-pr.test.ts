// oxfmt-ignore
import { publicationCheckpoint as checkpoint } from "./github-publication-actions.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import { syncCanonicalGitHubIdentity } from "../state/user-profile-writes.js";
import * as requesterAdmission from "./github-publication-requester.js";
import {
  createGitHubPublicationRequesterFixture,
  createPublicationRepositories,
  createRequesterPublicationFixture,
  guestScopes,
  holdWorkerTurn,
  readPublicationWorktreeState,
} from "./github-publication-requester.test-support.js";
import {
  commandResult,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  overrideCommands,
} from "./github-publication.test-support.js";

const mocks = githubPublicationTestMocks();

async function fixture(fork = false, linked = true, maintainer = false, sameBranch = false) {
  const f = await createRequesterPublicationFixture(checkpoint, "local");
  const local = f.local!;
  if (linked) {
    await syncCanonicalGitHubIdentity({
      identity: { accountId: 101, login: "contributor" },
      authenticationAlias: { kind: "email", email: "publication-guest@example.test" },
    });
  }
  await local.git("reset", "--hard", "HEAD");
  const baseHead = await local.git("rev-parse", "HEAD");
  await fs.writeFile(path.join(local.cwd, "original.txt"), "Original contribution\n");
  await local.git("add", "original.txt");
  await local.git("commit", "-m", "Original contributor work");
  const originalHead = await local.git("rev-parse", "HEAD");
  const repositories = createPublicationRepositories(fork);
  const baseRepo = {
    ...repositories.baseRepo,
    fork: false,
    default_branch: "main",
    owner: { ...repositories.baseRepo.owner, id: 10, login: "openclaw" },
  };
  const headRepo = fork
    ? {
        ...repositories.headRepo,
        fork: true,
        default_branch: "main",
        parent: { name: "openclaw", default_branch: "main", owner: { login: "openclaw" } },
        owner: { ...repositories.headRepo.owner, id: 101, login: "contributor" },
      }
    : baseRepo;
  const pr = {
    number: 7,
    html_url: "https://github.com/openclaw/openclaw/pull/7",
    user: { id: 101, login: "contributor" },
    state: "open",
    draft: true,
    merged: false,
    maintainer_can_modify: true,
    base: { repo: baseRepo, ref: "main", sha: baseHead },
    head: { repo: headRepo, ref: "topic/original", sha: originalHead },
  };
  const scope = { agentId: "main", sessionKey: f.session.sessionKey };
  const entry = loadSessionEntryReadOnly(scope)!;
  const publicationSession = { ...scope, sessionId: f.session.sessionId };
  if (sameBranch) {
    pr.head.ref = entry.worktree!.branch;
  }
  const updateBinding = async (binding: SessionGitHubPullRequestBinding) => {
    const current = loadSessionEntryReadOnly(scope)!;
    await upsertSessionEntryCore(scope, {
      ...current,
      worktree: { ...current.worktree!, githubPullRequest: binding },
    });
  };
  await updateBinding({
    url: pr.html_url,
    host: "github.com",
    number: 7,
    base: {
      repository: baseRepo.full_name,
      repositoryId: 10,
      branch: "main",
      commit: baseHead,
    },
    head: {
      repository: headRepo.full_name,
      repositoryId: headRepo.id,
      branch: pr.head.ref,
      commit: originalHead,
    },
    origin: "external-pr",
    preparedHeadCommit: originalHead,
  });
  await fs.writeFile(path.join(local.cwd, "continued.txt"), "Guest continuation\n");
  const openPullRequests = [pr];
  const baseReads: string[] = [];
  const transport = mocks.runCommand.getMockImplementation()!;
  const pushes: string[][] = [];
  const mutations: string[][] = [];
  const remoteCommits = new Set([originalHead]);
  let branchHead = originalHead;
  let afterPush: (() => Promise<void>) | undefined;
  let beforeRead: ((endpoint: string) => Promise<void>) | undefined;
  mocks.runCommand.mockImplementation(async (argv: string[], options) => {
    if (argv.includes("push")) {
      pushes.push(argv);
      const refspec = argv.at(-1)!;
      const [commit, ref] = refspec.split(":");
      expect(ref).toBe(`refs/heads/${pr.head.ref}`);
      expect(argv.at(-2)).toBe(`https://github.com/${headRepo.full_name}.git`);
      expect(argv).toContain(`--force-with-lease=refs/heads/${pr.head.ref}:${branchHead}`);
      expect(await local.git("merge-base", branchHead, commit!)).toBe(branchHead);
      branchHead = commit!;
      pr.head.sha = commit!;
      remoteCommits.add(commit!);
      await afterPush?.();
      return commandResult();
    }
    if (argv.includes("ls-remote")) {
      return commandResult(`${branchHead}\trefs/heads/${pr.head.ref}\n`);
    }
    if (argv[0] === "gh") {
      if (argv.includes("graphql")) {
        return commandResult(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: pr.head.sha,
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
      }
      const endpoint = argv.find((arg) => arg.startsWith("repos/")) ?? "";
      if (argv.includes("POST") || argv.includes("PATCH") || argv.includes("DELETE")) {
        mutations.push(argv);
        if (
          argv.includes("POST") &&
          endpoint === `repos/${baseRepo.full_name}/pulls` &&
          openPullRequests.length === 0
        ) {
          openPullRequests.push(pr);
          return commandResult(JSON.stringify(pr));
        }
        throw new Error("An imported publication must not create or edit a PR");
      }
      await beforeRead?.(endpoint);
      if (endpoint.startsWith(`repos/${baseRepo.full_name}/pulls?`)) {
        const query = new URLSearchParams(endpoint.split("?")[1]);
        const perPage = Number(query.get("per_page") ?? 30);
        const start = (Number(query.get("page") ?? 1) - 1) * perPage;
        return commandResult(
          JSON.stringify(
            openPullRequests
              .filter(
                (pull) =>
                  pull.state === "open" &&
                  `${pull.head.repo.owner.login}:${pull.head.ref}` === query.get("head"),
              )
              .slice(start, start + perPage),
          ),
        );
      }
      if (endpoint.startsWith(`repos/${baseRepo.full_name}/git/ref/heads/`)) {
        baseReads.push(endpoint);
        const branch = endpoint.slice(endpoint.indexOf("/heads/") + 7);
        return commandResult(
          JSON.stringify({
            ref: `refs/heads/${branch}`,
            sha: branch === pr.base.ref ? pr.base.sha : baseHead,
          }),
        );
      }
      const value =
        endpoint === `repos/${baseRepo.full_name}`
          ? baseRepo
          : endpoint === `repos/${headRepo.full_name}`
            ? headRepo
            : endpoint === `repos/${baseRepo.full_name}/pulls/7`
              ? argv.includes("--jq")
                ? {
                    url: pr.html_url,
                    userId: pr.user.id,
                    state: pr.state,
                    body: "",
                    headSha: pr.head.sha,
                    headRef: pr.head.ref,
                    baseRef: pr.base.ref,
                    headRepository: headRepo.full_name,
                    headRepositoryId: headRepo.id,
                    baseRepository: baseRepo.full_name,
                    baseRepositoryId: baseRepo.id,
                  }
                : pr
              : endpoint ===
                  `repos/${headRepo.full_name}/branches/${encodeURIComponent(pr.head.ref)}`
                ? { name: pr.head.ref, commit: { sha: branchHead }, protected: false }
                : undefined;
      if (value) {
        return commandResult(JSON.stringify(value));
      }
      const comparePrefix = `repos/${headRepo.full_name}/compare/`;
      if (endpoint.startsWith(comparePrefix)) {
        const [from, to] = endpoint.slice(comparePrefix.length).split("?")[0]!.split("...");
        if (!remoteCommits.has(from!) || !remoteCommits.has(to!)) {
          return commandResult("", 1);
        }
        return commandResult(JSON.stringify({ sha: await local.git("merge-base", from!, to!) }));
      }
      const commitPrefix = `repos/${headRepo.full_name}/git/commits/`;
      if (endpoint.startsWith(commitPrefix)) {
        const sha = endpoint.slice(commitPrefix.length);
        if (!remoteCommits.has(sha)) {
          return commandResult("", 1);
        }
        return commandResult(
          JSON.stringify({
            sha,
            tree: { sha: await local.git("rev-parse", `${sha}^{tree}`) },
            parents: (await local.git("show", "-s", "--format=%P", sha))
              .split(" ")
              .map((parent) => ({ sha: parent })),
            message: await local.git("show", "-s", "--format=%B", sha),
          }),
        );
      }
    }
    return await transport(argv, options);
  });
  return {
    ...f,
    local,
    pr,
    baseRepo,
    headRepo,
    openPullRequests,
    baseReads,
    originalHead,
    pushes,
    mutations,
    entry,
    publicationSession,
    publish: (key: string, pullRequestUrl?: string) =>
      f.coordinator.requestForSessionV2({
        ...f.request(key, maintainer ? f.maintainer : f.guest),
        pullRequestUrl,
      }),
    async clearBinding() {
      const current = loadSessionEntryReadOnly(scope)!;
      await upsertSessionEntryCore(scope, {
        ...current,
        worktree: { ...current.worktree!, githubPullRequest: undefined },
      });
    },
    expectWrites(count: number) {
      expect(pushes).toHaveLength(count);
      expect(mutations).toEqual([]);
    },
    expectPublished(result: unknown, headCommit?: string) {
      expect(result).toMatchObject({
        status: "published",
        url: pr.html_url,
        ...(headCommit ? { headCommit } : {}),
      });
    },
    changeBoundHead(commit: string) {
      const binding = loadSessionEntryReadOnly(scope)!.worktree!.githubPullRequest!;
      return updateBinding({ ...binding, head: { ...binding.head, commit } });
    },
    onRead(callback: typeof beforeRead) {
      beforeRead = callback;
    },
    afterPush(callback: typeof afterPush) {
      afterPush = callback;
    },
    async acceptNewerSource() {
      await fs.writeFile(
        path.join(local.cwd, "remote-refresh.txt"),
        "Accepted newer remote work\n",
      );
      await local.git("add", "remote-refresh.txt");
      await local.git("commit", "-m", "Newer original PR head");
      branchHead = await local.git("rev-parse", "HEAD");
      pr.head.sha = branchHead;
      remoteCommits.add(branchHead);
      const binding = loadSessionEntryReadOnly(scope)!.worktree!.githubPullRequest!;
      await updateBinding({
        ...binding,
        head: { ...binding.head, commit: branchHead },
        preparedHeadCommit: branchHead,
      });
      return branchHead;
    },
  };
}

async function unboundPublisherFork(linked = false, maintainer = false) {
  const f = await fixture(true, linked, maintainer, true);
  f.pr.user = { id: 42, login: "roboclaw-bot" };
  f.headRepo.full_name = "roboclaw-bot/openclaw";
  f.headRepo.owner = { type: "User", id: 42, login: "roboclaw-bot" };
  f.headRepo.permissions.push = true;
  await f.clearBinding();
  return f;
}

describe("shared publication to a prepared original PR", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it("refuses another person's matching publisher-fork PR for an ordinary unlinked creator before writes", async () => {
    const f = await unboundPublisherFork();
    const before = await readPublicationWorktreeState(f.local);
    expect(f.guest.snapshot.participation).toBeUndefined();

    const result = await f.publish("foreign-named-fork", f.pr.html_url);

    expect(result).toMatchObject({ status: "failed", code: "identity_changed" });
    f.expectWrites(0);
    expect(f.pr.head.sha).toBe(f.originalHead);
    expect(await readPublicationWorktreeState(f.local)).toEqual(before);
  });

  it.each([false, true])(
    "preserves linked-contributor and full-write access to named fork updates (maintainer=%s)",
    async (maintainer) => {
      const f = await unboundPublisherFork(!maintainer, maintainer);
      f.pr.base = {
        ...f.pr.base,
        ref: "release",
        sha: await f.local.git(
          "commit-tree",
          "main^{tree}",
          "-p",
          f.pr.base.sha,
          "-m",
          "Release base",
        ),
      };
      if (maintainer) {
        f.openPullRequests.unshift({
          ...f.pr,
          number: 8,
          html_url: "https://github.com/openclaw/openclaw/pull/8",
          base: { ...f.pr.base, ref: "main" },
        });
      }
      const updated = await f.publish("eligible-named-fork", f.pr.html_url);
      f.expectPublished(updated);
      expect(f.readReceipt(updated.requestId)).toMatchObject({ base_branch: "release" });
      expect(f.baseReads).toContain("repos/openclaw/openclaw/git/ref/heads/release");
      f.expectWrites(1);
      expect(await f.local.git("merge-base", f.originalHead, f.pr.head.sha)).toBe(f.originalHead);
    },
  );

  it("updates a named publisher-fork PR on its recorded fallback branch despite a readable title", async () => {
    const id = "8a82bd5e-7c41-4f0e-9d2a-3b6f1c0e9a11";
    const branch = "openclaw/crisp-shrimp-8a82bd";
    const findWorktree = mocks.findWorktree.getMockImplementation()!;
    mocks.findWorktree.mockImplementation((ownerKind, ownerId) => ({
      ...findWorktree(ownerKind, ownerId),
      id,
      branch,
    }));
    const loadSession = mocks.loadSession.getMockImplementation()!;
    mocks.loadSession.mockImplementation((key, options) => {
      const loaded = loadSession(key, options);
      return {
        ...loaded,
        entry: {
          ...loaded.entry,
          displayName: "Fix the Publish button for renamed branches",
          worktree: { ...loaded.entry.worktree, id, branch },
        },
      };
    });
    const f = await unboundPublisherFork(true);
    await f.local.git("branch", "-m", branch);
    overrideCommands((argv) =>
      argv.includes(`repos/openclaw/openclaw/git/ref/heads/${branch}`)
        ? { ...commandResult("", 1), stderr: Buffer.from("gh: Not Found (HTTP 404)") }
        : undefined,
    );

    const updated = await f.publish("named-fallback-fork", f.pr.html_url);

    f.expectPublished(updated);
    expect(updated).toMatchObject({ branch });
    expect(f.readReceipt(updated.requestId)).toMatchObject({ branch });
    expect(await f.local.git("symbolic-ref", "--short", "HEAD")).toBe(branch);
    expect(f.pr.head.ref).toBe(branch);
    expect(f.openPullRequests).toHaveLength(1);
    f.expectWrites(1);
  });

  it("updates its creator's native fork publication after 100 other open PRs and records the selected base", async () => {
    const otherCount = 100;
    const f = await unboundPublisherFork();
    const repository = await mocks.resolveRepository(f.local.cwd);
    mocks.resolveRepository.mockResolvedValue({
      ...repository,
      originUrl: "https://github.com/roboclaw-bot/openclaw.git",
    });
    f.openPullRequests.length = 0;
    const original = await f.publish("native-fork");
    f.expectPublished(original);
    expect(f.readReceipt(original.requestId)).toMatchObject({
      status: "published",
      pull_request_url: f.pr.html_url,
    });
    expect(f.readRequester(original.requestId)).toMatchObject({
      actor: { kind: "operator", profileId: f.guestProfile },
    });
    f.pr.base = {
      ...f.pr.base,
      ref: "release",
      sha: await f.local.git(
        "commit-tree",
        "main^{tree}",
        "-p",
        f.pr.base.sha,
        "-m",
        "Release base",
      ),
    };
    f.openPullRequests.unshift(
      ...Array.from({ length: otherCount }, (_, index) => ({
        ...f.pr,
        number: 1000 + index,
        html_url: `https://github.com/openclaw/openclaw/pull/${1000 + index}`,
        base: { ...f.pr.base, ref: index === 0 ? "main" : `other-base-${index}` },
      })),
    );
    await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "Named fork follow-up\n");
    const previousHead = f.pr.head.sha;

    const updated = await f.publish("native-fork-update", f.pr.html_url);

    f.expectPublished(updated);
    expect(f.readReceipt(updated.requestId)).toMatchObject({
      status: "published",
      base_branch: "release",
      branch: f.entry.worktree!.branch,
      pull_request_url: f.pr.html_url,
      head_commit: f.pr.head.sha,
    });
    expect(f.baseReads).toContain("repos/openclaw/openclaw/git/ref/heads/release");
    expect(f.pushes).toHaveLength(2);
    expect(f.mutations).toHaveLength(1);
    expect(f.openPullRequests).toHaveLength(otherCount + 1);
    expect(await f.local.git("merge-base", previousHead, f.pr.head.sha)).toBe(previousHead);
    expect(await f.local.git("show", f.pr.head.sha + ":continued.txt")).toBe(
      "Named fork follow-up",
    );
  });

  it.each(["target replacement", "transferred origin reset"] as const)(
    "refuses recovered bound publication after %s before push",
    async (change) => {
      const f = await fixture(true);
      const target = { agentId: "main", sessionKey: f.session.sessionKey };
      let source = f.guestSource;
      let requester = f.guest;
      if (change === "transferred origin reset") {
        const parent = { agentId: "main", sessionKey: "agent:main:publication-origin" };
        await upsertSessionEntryCore(parent, {
          sessionId: "publication-origin",
          updatedAt: 1,
          createdActor: f.entry.createdActor,
          owner: f.entry.owner,
        });
        source = await createGitHubPublicationRequesterFixture({
          ...parent,
          profileId: f.guestProfile,
          scopes: guestScopes,
        });
        const transferred = await requesterAdmission.admitGitHubPublicationRequester(target, {
          transfer: source.requester,
          origin: {
            ...parent,
            sessionId: "publication-origin",
            lifecycleRevision: null,
            runId: "publication-origin-run",
          },
          getCommittedRuntimeConfig: source.context.getCommittedRuntimeConfig,
        });
        onTestFinished(transferred.release);
        requester = transferred.requester;
      }
      const claim = await holdWorkerTurn(f);
      const accepted = await f.coordinator.requestForSessionV2(
        f.request("lifecycle-custody", requester),
      );
      expect(accepted.status).toBe("requested");
      expect(f.readRequester(accepted.requestId)).toEqual(requester.snapshot);
      source.release();
      await f.placements.releaseTurn(claim);
      const readState = () =>
        readPublicationWorktreeState({
          ...f.local,
          git: (...args: string[]) =>
            f.local.git("--no-optional-locks", "-c", "diff.autoRefreshIndex=false", ...args),
        });
      let before: Awaited<ReturnType<typeof readState>> | undefined;
      let restored: requesterAdmission.GitHubPublicationRequesterV2 | undefined;
      const admit = requesterAdmission.admitGitHubPublicationRequester;
      const observer = vi
        .spyOn(requesterAdmission, "admitGitHubPublicationRequester")
        .mockImplementation(async (...args) => {
          const admitted = await admit(...args);
          if ("stored" in args[1]) {
            restored = admitted.requester;
          }
          return admitted;
        });
      onTestFinished(() => observer.mockRestore());
      let changed = false;
      const transport = mocks.runCommand.getMockImplementation()!;
      mocks.runCommand.mockImplementation(async (argv: string[], options) => {
        const result = await transport(argv, options);
        if (
          changed ||
          argv[0] !== "git" ||
          !argv.includes("reset") ||
          !argv.includes("--no-refresh")
        ) {
          return result;
        }
        before = await readState();
        expect(restored?.signal.aborted).toBe(false);
        expect(restored?.snapshot).toEqual(requester.snapshot);
        const scope = change === "target replacement" ? target : requester.snapshot.origin!;
        const current = loadSessionEntryReadOnly(scope)!;
        await upsertSessionEntryCore(scope, {
          ...current,
          ...(change === "target replacement"
            ? { sessionId: "publication-target-replaced" }
            : { lifecycleRevision: "publication-origin-reset" }),
        });
        expect(loadSessionEntryReadOnly(scope)).toMatchObject(
          change === "target replacement"
            ? { sessionId: "publication-target-replaced" }
            : { lifecycleRevision: "publication-origin-reset" },
        );
        expect(restored!.signal.aborted).toBe(false);
        changed = true;
        return result;
      });
      const restarted = f.restart();

      try {
        await expect(restarted.resumeSessionRequests()).rejects.toThrow(
          "GitHub publication session authorization is unavailable",
        );
      } finally {
        f.expectWrites(0);
      }

      expect(changed).toBe(true);
      expect(await restarted.readAsync(accepted.requestId)).toMatchObject({
        requestId: accepted.requestId,
        status: "publishing",
      });
      expect(f.readRequester(accepted.requestId)).toEqual(requester.snapshot);
      expect(f.pr.head.sha).toBe(f.originalHead);
      expect(await readState()).toEqual(before);
    },
  );

  it.each(["forbidden", "not found", "unavailable", "rate limit"] as const)(
    "classifies interrupted bound publication branch preflight: %s",
    async (failure) => {
      const f = await fixture(true);
      f.afterPush(async () => {
        throw Object.assign(new Error("Gateway stopped after the accepted push"), {
          name: "AbortError",
        });
      });
      await expect(f.publish("interrupted-preflight")).rejects.toThrow(
        "Gateway stopped after the accepted push",
      );
      f.afterPush(undefined);
      const pending = (await f.coordinator.latestShared(f.publicationSession))!.result;
      const headCommit = f.pr.head.sha;
      expect(pending.status).toBe("publishing");
      expect(f.readReceipt(pending.requestId)).toMatchObject({ head_commit: headCommit });
      await fs.writeFile(path.join(f.local.cwd, "later.txt"), "later staged work\n");
      await f.local.git("add", "later.txt");
      await fs.writeFile(path.join(f.local.cwd, "later.txt"), "later unstaged work\n");
      await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "unrequested continuation\n");
      const before = await readPublicationWorktreeState(f.local);
      let unavailable = true;
      const branchEndpoint = `repos/${f.headRepo.full_name}/branches/${encodeURIComponent(f.pr.head.ref)}`;
      const deniedReads: string[] = [];
      overrideCommands((argv) => {
        if (!unavailable || !argv.includes(branchEndpoint)) {
          return undefined;
        }
        deniedReads.push(branchEndpoint);
        const reason =
          failure === "forbidden"
            ? "gh: Forbidden (HTTP 403)"
            : failure === "not found"
              ? "gh: Not Found (HTTP 404)"
              : failure === "unavailable"
                ? "gh: Service Unavailable (HTTP 503)"
                : "gh: API rate limit exceeded (HTTP 403)";
        return { ...commandResult("", 1), stderr: Buffer.from(reason) };
      });
      const restarted = f.restart();
      await restarted.resumeSessionRequests();
      const result = await restarted.readAsync(pending.requestId);
      if (failure === "forbidden" || failure === "not found") {
        expect(result, JSON.stringify(result)).toMatchObject({
          requestId: pending.requestId,
          status: "failed",
          code: "unavailable",
          nextAction: expect.stringContaining("write eligibility"),
        });
      } else {
        expect(result, JSON.stringify(result)).toMatchObject({
          requestId: pending.requestId,
          status: "publishing",
        });
        unavailable = false;
        await restarted.resumeSessionRequests();
        expect(await restarted.readAsync(pending.requestId)).toMatchObject({
          requestId: pending.requestId,
          status: "published",
          url: f.pr.html_url,
          headCommit,
        });
      }
      expect(deniedReads).toHaveLength(1);
      expect(f.pr.head.sha).toBe(headCommit);
      expect(await readPublicationWorktreeState(f.local)).toEqual(before);
      expect((await restarted.latestShared(f.publicationSession))!.result.requestId).toBe(
        pending.requestId,
      );
      f.expectWrites(1);
    },
  );

  it.each([
    "rate limit",
    "service unavailable",
    "forbidden",
    "not found",
    "wrong target",
    "moved remote head",
    "retargeted base",
    "wrong exact PR",
    "exact PR unavailable",
  ])("recovers an accepted named update after paginated lookup failure: %s", async (scenario) => {
    const f = await unboundPublisherFork(true);
    f.openPullRequests.unshift(
      ...Array.from({ length: 100 }, (_, index) => ({
        ...f.pr,
        number: 1000 + index,
        html_url: `https://github.com/openclaw/openclaw/pull/${1000 + index}`,
      })),
    );
    f.afterPush(async () => {
      throw Object.assign(new Error("Gateway stopping after accepted push"), {
        name: "AbortError",
      });
    });
    await expect(f.publish("interrupted-named-update", f.pr.html_url)).rejects.toThrow(
      "Gateway stopping after accepted push",
    );
    f.afterPush(undefined);
    const pending = (await f.coordinator.latestShared(f.publicationSession))!.result;
    const headCommit = f.pr.head.sha;
    expect(pending).toMatchObject({ status: "publishing" });
    expect(f.readReceipt(pending.requestId)).toMatchObject({
      head_commit: headCommit,
      workspace_tree: await f.local.git("rev-parse", `${headCommit}^{tree}`),
    });
    await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "Later unrequested work\n");
    const before = await readPublicationWorktreeState(f.local);
    const failures: string[] = [];
    let offline = true;
    let recoveringBranch = false;
    if (scenario === "retargeted base") {
      f.pr.base.ref = "release";
    }
    if (scenario === "wrong target") {
      f.openPullRequests.pop();
    }
    overrideCommands((argv) => {
      if (argv.includes("ls-remote")) {
        recoveringBranch = true;
        if (scenario === "moved remote head") {
          return commandResult(`${f.originalHead}\trefs/heads/${f.pr.head.ref}\n`);
        }
      }
      if (recoveringBranch && argv.includes(`repos/${f.baseRepo.full_name}/pulls/${f.pr.number}`)) {
        if (scenario === "wrong exact PR") {
          return commandResult(
            JSON.stringify({
              ...f.pr,
              number: 8,
              html_url: "https://github.com/openclaw/openclaw/pull/8",
            }),
          );
        }
        if (offline && scenario === "exact PR unavailable") {
          failures.push("exact PR");
          return {
            ...commandResult("", 1),
            stderr: Buffer.from("gh: Service Unavailable (HTTP 503)"),
          };
        }
      }
      const endpoint = argv.find(
        (arg) => arg.includes("/pulls?") && arg.endsWith("&per_page=100&page=2"),
      );
      if (
        !offline ||
        !endpoint ||
        !["rate limit", "service unavailable", "forbidden", "not found"].includes(scenario)
      ) {
        return undefined;
      }
      failures.push(endpoint);
      const reason =
        scenario === "rate limit"
          ? "gh: API rate limit exceeded (HTTP 403)"
          : scenario === "service unavailable"
            ? "gh: Service Unavailable (HTTP 503)"
            : scenario === "forbidden"
              ? "gh: Forbidden (HTTP 403)"
              : "gh: Not Found (HTTP 404)";
      return { ...commandResult("", 1), stderr: Buffer.from(reason) };
    });
    const restarted = f.restart();
    await restarted.resumeSessionRequests();
    if (["rate limit", "service unavailable", "exact PR unavailable"].includes(scenario)) {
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
        code:
          scenario === "moved remote head"
            ? "workspace_changed"
            : scenario === "retargeted base"
              ? "push_rejected"
              : "github_rejected",
      });
    }
    if (
      [
        "rate limit",
        "service unavailable",
        "forbidden",
        "not found",
        "exact PR unavailable",
      ].includes(scenario)
    ) {
      expect(failures).toHaveLength(1);
    }
    expect((await restarted.latestShared(f.publicationSession))!.result.requestId).toBe(
      pending.requestId,
    );
    expect(f.pr.head.sha).toBe(headCommit);
    expect(await f.local.git("show", `${headCommit}:continued.txt`)).toBe("Guest continuation");
    expect(await readPublicationWorktreeState(f.local)).toEqual(before);
    f.expectWrites(1);
  });

  it.each([
    "missing",
    "closed",
    "head branch",
    "base repository",
    "head repository",
    "write access",
  ])(
    "refuses a named fork with %s eligibility before local or remote changes",
    async (scenario) => {
      const f = await unboundPublisherFork(false, true);
      const before = await readPublicationWorktreeState(f.local);
      if (scenario === "missing") {
        f.openPullRequests.splice(0, 1, {
          ...f.pr,
          number: 8,
          html_url: "https://github.com/openclaw/openclaw/pull/8",
          base: { ...f.pr.base, ref: "release" },
        });
      } else if (scenario === "closed") {
        f.pr.state = "closed";
      } else if (scenario === "head branch") {
        f.openPullRequests[0] = { ...f.pr, head: { ...f.pr.head } };
        f.pr.head.ref = "another-branch";
      } else if (scenario === "base repository") {
        f.pr.base.repo = { ...f.baseRepo, full_name: "other/repository" };
      } else if (scenario === "head repository") {
        f.pr.head.repo = { ...f.headRepo, id: 99 };
      } else {
        f.headRepo.permissions.push = false;
        f.baseRepo.permissions.push = false;
        f.pr.maintainer_can_modify = false;
      }

      const result = await f.publish(`invalid-named-fork-${scenario}`, f.pr.html_url);

      expect(result).toMatchObject({ status: "failed" });
      if (scenario === "missing" || scenario === "closed" || scenario === "head branch") {
        expect(result).toMatchObject({
          code: "github_rejected",
          nextAction: expect.stringContaining("No replacement PR was created."),
        });
      }
      f.expectWrites(0);
      expect(await readPublicationWorktreeState(f.local)).toEqual(before);
    },
  );

  it("lets a linked coauthor continue a publisher-authored PR from another session", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    const result = await f.publish("coauthor-continuation");
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "published",
      url: f.pr.html_url,
    });
    f.expectWrites(1);
    expect(await f.local.git("show", f.pr.head.sha + ":original.txt")).toBe(
      "Original contribution",
    );
  });

  it.each([
    { fork: false, maintainer: false },
    { fork: true, maintainer: false },
    { fork: true, maintainer: true },
  ])(
    "appends to the original PR and retains local branch custody across repeat publication (fork=$fork, maintainer=$maintainer)",
    async ({ fork, maintainer }) => {
      const f = await fixture(fork, true, maintainer);
      const result = await f.publish("first-update");
      expect(result).toMatchObject({
        status: "published",
        url: f.pr.html_url,
        branch: "topic/original",
        repository: "openclaw/openclaw",
        headCommit: f.pr.head.sha,
      });
      expect(await f.local.git("merge-base", f.originalHead, f.pr.head.sha)).toBe(f.originalHead);
      expect(await f.local.git("symbolic-ref", "--short", "HEAD")).toBe(f.entry.worktree!.branch);
      expect(f.pr).toMatchObject({ number: 7, user: { id: 101 }, draft: true });
      expect(f.mutations).toEqual([]);
      expect(await f.publish("first-update")).toEqual(result);
      await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "Second continuation\n");
      expect(await f.publish("second-update")).toMatchObject({
        status: "published",
        url: f.pr.html_url,
        branch: "topic/original",
      });
      f.expectWrites(2);
      expect(
        await f.coordinator.latestPublishedShared(f.publicationSession, undefined),
      ).toMatchObject({
        result: { status: "published", headCommit: f.pr.head.sha },
      });
      await f.changeBoundHead("f".repeat(40));
      await expect(f.publish("pending-preparation")).rejects.toThrow("Finish preparing");
      expect(f.pushes).toHaveLength(2);
      expect(
        await f.coordinator.latestPublishedShared(f.publicationSession, undefined),
      ).toMatchObject({
        result: { status: "published", url: f.pr.html_url, headCommit: f.pr.head.sha },
      });
    },
  );

  it.each(["unlinked", "wrong author", "maintainer edits disabled"])(
    "refuses %s without changing the original branch",
    async (scenario) => {
      const f = await fixture(true, scenario !== "unlinked");
      if (scenario === "wrong author") {
        f.pr.user.id = 202;
        f.headRepo.owner.id = 202;
      }
      if (scenario === "maintainer edits disabled") {
        f.pr.maintainer_can_modify = false;
      }
      try {
        const result = await f.publish(scenario);
        expect(result).toMatchObject({ status: "failed" });
      } catch (error) {
        expect(String(error)).toMatch(/authoriz|authority|scope/);
      }
      f.expectWrites(0);
      expect(await f.local.git("rev-parse", "HEAD")).toBe(f.originalHead);
    },
  );

  it.each(["ahead", "diverged", "unavailable"] as const)(
    "reports the %s PR head without changing either branch",
    async (scenario) => {
      const f = await fixture(true);
      f.pr.head.sha =
        scenario === "unavailable"
          ? "f".repeat(40)
          : await f.local.git(
              "commit-tree",
              "HEAD^{tree}",
              "-p",
              f.originalHead,
              "-m",
              "Pull request update",
            );
      if (scenario === "diverged") {
        await f.local.git("commit", "--allow-empty", "-m", "Session update");
      }
      const sessionHead = await f.local.git("rev-parse", "HEAD");
      const callStart = mocks.runCommand.mock.calls.length;
      const result = await f.publish(scenario);
      f.expectWrites(0);
      expect(await f.local.git("rev-parse", "HEAD")).toBe(sessionHead);
      expect(
        mocks.runCommand.mock.calls
          .slice(callStart)
          .map(([argv]) => argv)
          .filter((argv) => argv.includes("--is-ancestor")),
      ).toEqual([["git", "merge-base", "--is-ancestor", f.pr.head.sha, "HEAD"]]);
      expect(result).toMatchObject({
        status: "failed",
        code: "push_rejected",
        nextAction:
          scenario === "unavailable"
            ? `OpenClaw couldn’t check whether this session includes the pull request’s current commit. Ask the agent to check the pull request at ${f.pr.html_url} against this session.`
            : `This session doesn’t include the pull request’s current commit. Review the pull request at ${f.pr.html_url} and bring its changes into this session before publishing.`,
      });
    },
  );

  it.each([false, true])(
    "does not grant guest authorship from a maintainer's imported-PR update receipt (same branch=%s)",
    async (sameBranch) => {
      const f = await fixture(false, false, true, sameBranch);
      f.pr.user = { id: 42, login: "roboclaw-bot" };
      const { inspectOwnGitHubPullRequest } = await import("./github-publication-inspect.js");
      await expect(
        inspectOwnGitHubPullRequest({
          pullRequestUrl: f.pr.html_url,
          session: f.publicationSession,
          requester: f.guest,
          assertCurrent: () => f.guest.assertCurrent(),
        }),
      ).rejects.toThrow("Your Gateway profile has no linked GitHub account");
      f.expectPublished(await f.publish("maintainer-assistance"));
      expect(
        await f.coordinator.latestPublishedShared(f.publicationSession, undefined),
      ).toMatchObject({
        result: { status: "published", url: f.pr.html_url },
      });
      await fs.writeFile(path.join(f.local.cwd, "after-assistance.txt"), "guest change");
      const result = await f
        .restart()
        .requestForSessionV2(f.request("guest-after-assistance", f.guest));
      expect(result.status).toBe("failed");
      f.expectWrites(1);
    },
  );

  it("publishes a full revert to the original PR and reuses its unchanged head", async () => {
    const f = await fixture(true);
    const baseTree = await f.local.git("rev-parse", `${f.pr.base.sha}^{tree}`);
    await fs.rm(path.join(f.local.cwd, "original.txt"));
    await fs.rm(path.join(f.local.cwd, "continued.txt"));
    const result = await f.publish("full-revert");
    expect(result).toMatchObject({
      status: "published",
      url: f.pr.html_url,
      branch: "topic/original",
    });
    const revertedHead = f.pr.head.sha;
    expect(await f.local.git("rev-parse", `${revertedHead}^`)).toBe(f.originalHead);
    expect(await f.local.git("rev-parse", `${revertedHead}^{tree}`)).toBe(baseTree);
    expect(await f.publish("full-revert")).toEqual(result);
    expect(await f.publish("unchanged-full-revert")).toMatchObject({
      status: "published",
      url: f.pr.html_url,
      headCommit: revertedHead,
    });
    expect(await f.local.git("rev-parse", "HEAD")).toBe(revertedHead);
    f.expectWrites(1);
  });

  it("settles an accepted original-PR push after requester revocation without another write", async () => {
    const f = await fixture(true);
    f.afterPush(() => f.revoke());
    f.expectPublished(await f.publish("revoked-after-push"), f.pr.head.sha);
    f.expectWrites(1);
  });

  it("publishes accepted newer source instead of selecting an older publication receipt", async () => {
    const f = await fixture(true);
    expect(await f.publish("before-refresh")).toMatchObject({ status: "published" });
    const accepted = await f.acceptNewerSource();
    await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "Work after accepted refresh\n");
    f.expectPublished(await f.publish("after-refresh"));
    expect(await f.local.git("merge-base", accepted, f.pr.head.sha)).toBe(accepted);
    f.expectWrites(2);
  });
});
