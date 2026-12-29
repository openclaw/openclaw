// oxfmt-ignore
import { publicationCheckpoint as checkpoint } from "./github-publication-actions.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import { syncCanonicalGitHubIdentity } from "../state/user-profile-writes.js";
import { GitHubPublicationReadUnavailableError } from "./github-publication-json-read.js";
import {
  createPublicationRepositories,
  createRequesterPublicationFixture,
  holdWorkerTurn,
  publicationContributors,
  readPublicationWorktreeState,
  useRealSessionReads,
} from "./github-publication-requester.test-support.js";
import {
  commandResult,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  overrideCommands,
} from "./github-publication.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";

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
  const { baseRepo, headRepo } = createPublicationRepositories(fork);
  const pr = {
    body: "",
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
  const transport = mocks.runCommand.getMockImplementation()!;
  const pushes: string[][] = [];
  const mutations: string[][] = [];
  const contributors = [42, 101];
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
        return publicationContributors(pr.head.sha, contributors);
      }
      if (argv.includes("POST") || argv.includes("PATCH") || argv.includes("DELETE")) {
        mutations.push(argv);
        throw new Error("An imported publication must not create or edit a PR");
      }
      const endpoint = argv[argv.indexOf("GET") + 1]!;
      await beforeRead?.(endpoint);
      const value =
        endpoint === `repos/${baseRepo.full_name}`
          ? baseRepo
          : endpoint === `repos/${headRepo.full_name}`
            ? headRepo
            : endpoint === `repos/${baseRepo.full_name}/pulls/${pr.number}`
              ? argv.includes("--jq")
                ? {
                    url: pr.html_url,
                    userId: pr.user.id,
                    state: pr.state,
                    body: pr.body,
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
    originalHead,
    contributors,
    pushes,
    mutations,
    entry,
    publicationSession,
    publish: (key: string) =>
      f.coordinator.requestForSessionV2(f.request(key, maintainer ? f.maintainer : f.guest)),
    expectWrites(count: number) {
      expect(pushes).toHaveLength(count);
      expect(mutations).toEqual([]);
    },
    expectPublished(result: unknown, headCommit?: string) {
      expect(result, JSON.stringify(result)).toMatchObject({
        status: "published",
        url: pr.html_url,
        ...(headCommit ? { headCommit } : {}),
      });
    },
    async unbind() {
      const current = loadSessionEntryReadOnly(scope)!;
      await upsertSessionEntryCore(scope, {
        worktree: { ...current.worktree!, githubPullRequest: undefined },
      });
    },
    binding: () => loadSessionEntryReadOnly(scope)!.worktree!.githubPullRequest,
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

async function queueNamedWorkerPublication() {
  const f = await fixture(false, true, false, true);
  await f.unbind();
  await useRealSessionReads();
  await f.local.git("reset", "--hard", f.pr.base.sha);
  const before = await readPublicationWorktreeState(f.local);
  const claim = await holdWorkerTurn(f);
  const requested = await f.coordinator.requestForSessionV2({
    ...f.request("named-worker", f.guest),
    pullRequestUrl: f.pr.html_url,
    expectedRunId: claim.runId,
  });
  return { ...f, before, claim, requested };
}

describe("shared publication to a prepared original PR", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it.each(["session", "claim", "CLI-created"] as const)(
    "updates a named fork PR and preserves the checkout: %s",
    async (route) => {
      const f = await fixture(true, true, false, true);
      if (route === "CLI-created") {
        f.pr.user = { id: 42, login: "roboclaw-bot" };
      }
      await f.unbind();
      await useRealSessionReads();
      await f.local.git("remote", "add", "origin", "https://github.com/openclaw/openclaw.git");
      const before = await readPublicationWorktreeState(f.local);
      const branch = await f.local.git("symbolic-ref", "HEAD");
      const origin = await f.local.git("remote", "get-url", "origin");
      const input = { ...f.request("named-fork", f.guest), pullRequestUrl: f.pr.html_url };
      if (route === "claim") {
        const claim = await f.placements.claimTurn({
          ...f.session,
          agentId: "main",
          owner: { kind: "local" },
          claimId: "named-fork-claim",
          runId: "named-fork-run",
        });
        const accepted = await f.coordinator.requestForClaimV2({ ...input, claim });
        expect(accepted.status).toBe("requested");
        expect(await readPublicationWorktreeState(f.local)).toEqual(before);
        expect(f.pushes).toEqual([]);
        expect(f.readReceipt(accepted.requestId)?.branch).toBe(f.pr.head.ref);
        await f.placements.releaseTurn(claim);
        await f.coordinator.deferOrphanedRequestsAsync();
        await f.coordinator.resumeSessionRequests();
        f.expectPublished(await f.coordinator.requestForSessionV2(input));
      } else {
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "named-fork",
            method: "sessions.github.publish",
            params: {
              sessionKey: input.sessionKey,
              idempotencyKey: input.idempotencyKey,
              title: input.title,
              pullRequestUrl: input.pullRequestUrl,
            },
          },
          context: {
            ...createDirectChatContext(),
            ...f.guestSource.context,
            githubPublicationService: f.coordinator,
          },
          client: f.guestSource.client,
          isWebchatConnect: () => false,
          respond,
        });
        expect(respond.mock.calls, JSON.stringify(respond.mock.calls)).toEqual([
          [
            true,
            expect.objectContaining({
              status: "published",
              url: f.pr.html_url,
              branch: f.pr.head.ref,
            }),
          ],
        ]);
      }
      expect(f.binding()).toMatchObject({
        url: f.pr.html_url,
        origin: "external-pr",
        head: { repository: "contributor/openclaw", branch: f.pr.head.ref },
      });
      expect(await f.local.git("symbolic-ref", "HEAD")).toBe(branch);
      expect(await f.local.git("remote", "get-url", "origin")).toBe(origin);
      expect(await fs.readFile(path.join(f.local.cwd, "continued.txt"), "utf8")).toBe(
        "Guest continuation\n",
      );
      expect(await f.local.git("show", f.pr.head.sha + ":original.txt")).toBe(
        "Original contribution",
      );
      expect(await f.local.git("show", f.pr.head.sha + ":continued.txt")).toBe(
        "Guest continuation",
      );
      f.expectWrites(1);
    },
  );

  it("queues a named worker PR before its source reaches the Gateway", async () => {
    const f = await queueNamedWorkerPublication();
    expect(f.requested.status).toBe("requested");
    expect(f.readReceipt(f.requested.requestId)).toMatchObject({
      claim_id: f.claim.claimId,
      branch: f.pr.head.ref,
    });
    expect(await readPublicationWorktreeState(f.local)).toEqual(f.before);
    await f.coordinator.resumeSessionRequests();
    expect(await f.coordinator.readAsync(f.requested.requestId)).toMatchObject({
      status: "requested",
    });
    expect(f.pushes).toEqual([]);
    expect(f.mutations).toEqual([]);
  });

  it.each([true, false])(
    "publishes a queued named worker PR only when accepted source includes its head: %s",
    async (includesHead) => {
      const f = await queueNamedWorkerPublication();
      await f.placements.markWorkspaceResultPending(f.claim);
      if (includesHead) {
        await f.local.git("reset", "--hard", f.originalHead);
      }
      await f.coordinator.prepareClaimWorkspace(f.claim);
      await f.placements.acceptWorkspaceResult(f.claim);
      await f.coordinator.deferOrphanedRequestsAsync();
      await f.coordinator.resumeSessionRequests();
      expect(await f.coordinator.readAsync(f.requested.requestId)).toMatchObject({
        status: "requested",
      });
      expect(f.pushes).toEqual([]);
      await f.placements.completeWorkspaceResultAndReleaseTurn(f.claim);
      await f.coordinator.deferOrphanedRequestsAsync();
      await f.coordinator.resumeSessionRequests();
      const result = await f.coordinator.readAsync(f.requested.requestId);
      if (includesHead) {
        f.expectPublished(result);
        expect(f.pushes).not.toEqual([]);
        expect(await f.local.git("merge-base", f.originalHead, f.pr.head.sha)).toBe(f.originalHead);
      } else {
        expect(result).toMatchObject({
          status: "failed",
          code: "push_rejected",
          nextAction: expect.stringContaining("doesn’t include the pull request’s current commit"),
        });
        expect(f.pushes).toEqual([]);
        expect(await readPublicationWorktreeState(f.local)).toEqual(f.before);
      }
      expect(f.mutations).toEqual([]);
    },
  );

  it.each(["owner", "foreign full-write", "missing", "forged", "wrong URL", "missing requester"])(
    "verifies the original requester before named publisher-PR binding: %s",
    async (scenario) => {
      const f = await fixture(true);
      f.pr.user = { id: 42, login: "roboclaw-bot" };
      const published = await f.publish("original");
      f.expectPublished(published);
      await f.local.git("reset", "--hard", f.pr.head.sha);
      await fs.writeFile(path.join(f.local.cwd, "continued.txt"), "Next contribution\n");
      if (scenario === "missing requester") {
        f.removeRequesterSnapshot(published.requestId);
      }
      f.contributors.length = 0;
      Object.assign(f.pr.head.repo.owner, { id: 101 });
      const pushes = [...f.pushes];
      f.pr.body =
        scenario === "missing"
          ? ""
          : `<!-- openclaw-publication:${scenario === "forged" ? "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" : published.requestId} -->`;
      if (scenario === "wrong URL") {
        f.pr.number = 8;
        f.pr.html_url = "https://github.com/openclaw/openclaw/pull/8";
      }
      await f.unbind();
      await useRealSessionReads();
      const before = await readPublicationWorktreeState(f.local);
      const requester = scenario === "foreign full-write" ? f.maintainer : f.guest;
      const input = { ...f.request("named-bot", requester), pullRequestUrl: f.pr.html_url };
      if (scenario === "owner") {
        f.expectPublished(await f.coordinator.requestForSessionV2(input));
        expect(f.binding()?.url).toBe(f.pr.html_url);
      } else {
        await expect(f.coordinator.requestForSessionV2(input)).rejects.toThrow(
          "no verified publication by your profile",
        );
        expect(f.binding()).toBeUndefined();
        expect(f.pushes).toEqual(pushes);
        expect(await readPublicationWorktreeState(f.local)).toEqual(before);
      }
      expect(f.mutations).toEqual([]);
    },
  );

  it("requires a linked contribution even with full write access to a CLI-created PR", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    await f.unbind();
    await useRealSessionReads();
    await syncCanonicalGitHubIdentity({
      identity: { accountId: 202, login: "maintainer" },
      authenticationAlias: { kind: "email", email: "publication-maintainer@example.test" },
    });
    const input = { ...f.request("named-cli", f.maintainer), pullRequestUrl: f.pr.html_url };
    const before = await readPublicationWorktreeState(f.local);
    await expect(f.coordinator.requestForSessionV2(input)).rejects.toThrow(
      "no verified publication by your profile",
    );
    expect(f.binding()).toBeUndefined();
    expect(await readPublicationWorktreeState(f.local)).toEqual(before);
    f.expectWrites(0);

    f.contributors.push(202);
    const result = await f.coordinator.requestForSessionV2(input);
    f.expectPublished(result, f.pr.head.sha);
    expect(await f.restart().requestForSessionV2(input)).toEqual(result);
    f.expectWrites(1);
  });

  it("treats rate-limited contribution lookup as retryable and confirmed non-credit as terminal", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "roboclaw-bot" };
    await f.unbind();
    await useRealSessionReads();
    await syncCanonicalGitHubIdentity({
      identity: { accountId: 202, login: "maintainer" },
      authenticationAlias: { kind: "email", email: "publication-maintainer@example.test" },
    });
    const input = {
      ...f.request("named-contribution-retry", f.maintainer),
      pullRequestUrl: f.pr.html_url,
    };
    const before = await readPublicationWorktreeState(f.local);
    let rateLimited = true;
    overrideCommands((argv) => {
      if (!argv.includes("graphql")) {
        return undefined;
      }
      return rateLimited
        ? {
            ...commandResult("", 1),
            stderr: Buffer.from("gh: API rate limit exceeded (HTTP 429)\n"),
          }
        : publicationContributors(f.pr.head.sha, f.contributors);
    });

    const limitedError = await f.coordinator
      .requestForSessionV2(input)
      .catch((error: unknown) => error);
    expect(limitedError).toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((limitedError as Error).message).toContain(
      "The PR could not be verified as yours right now",
    );
    f.expectWrites(0);
    expect(f.binding()).toBeUndefined();
    expect(await readPublicationWorktreeState(f.local)).toEqual(before);

    rateLimited = false;
    f.contributors.length = 0;
    f.contributors.push(999);
    const terminalError = await f.coordinator
      .requestForSessionV2(input)
      .catch((error: unknown) => error);
    expect(terminalError).toBeInstanceOf(Error);
    expect(terminalError).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((terminalError as Error).message).toContain("no verified publication by your profile");
    f.expectWrites(0);
    expect(f.binding()).toBeUndefined();
    expect(await readPublicationWorktreeState(f.local)).toEqual(before);
  });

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

  it.each(["account", "collaborator"] as const)(
    "fails unavailable before the first push on %s HTTP 429 and updates the bound PR after recovery",
    async (limitedEndpoint) => {
      const f = await fixture(false, true, false);
      f.pr.base.repo.private = true;
      let rateLimited = true;
      overrideCommands((argv) => {
        if (argv[0] !== "gh" || !argv.includes("GET")) {
          return undefined;
        }
        const endpoint = argv[argv.indexOf("GET") + 1]!;
        if (endpoint === "user/101") {
          return rateLimited && limitedEndpoint === "account"
            ? {
                ...commandResult("", 1),
                stderr: Buffer.from("gh: API rate limit exceeded (HTTP 429)\n"),
              }
            : commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "repos/openclaw/openclaw/collaborators/contributor/permission") {
          return rateLimited && limitedEndpoint === "collaborator"
            ? {
                ...commandResult("", 1),
                stderr: Buffer.from("gh: API rate limit exceeded (HTTP 429)\n"),
              }
            : commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        return undefined;
      });

      const limited = await f.publish("pre-push-rate-limit");
      expect(limited).toMatchObject({
        status: "failed",
        code: "unavailable",
        nextAction: expect.stringContaining("Retry the publication."),
      });
      await expect(f.coordinator.readAsync(limited.requestId)).resolves.toMatchObject({
        status: "failed",
        code: "unavailable",
      });
      f.expectWrites(0);
      expect(f.pr.head.sha).toBe(f.originalHead);

      rateLimited = false;
      const recovered = await f.publish("pre-push-rate-limit-retry");
      f.expectPublished(recovered);
      expect(f.pushes).toHaveLength(1);
      expect(f.mutations).toEqual([]);
      expect(await f.local.git("merge-base", f.originalHead, f.pr.head.sha)).toBe(f.originalHead);
    },
  );

  it.each(["404", "none"] as const)(
    "keeps confirmed pre-push %s denial on a bound private PR as identity_changed",
    async (denial) => {
      const f = await fixture(false, true, false);
      f.pr.base.repo.private = true;
      overrideCommands((argv) => {
        if (argv[0] !== "gh" || !argv.includes("GET")) {
          return undefined;
        }
        const endpoint = argv[argv.indexOf("GET") + 1]!;
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "repos/openclaw/openclaw/collaborators/contributor/permission") {
          return denial === "404"
            ? { ...commandResult("", 1), stderr: Buffer.from("gh: Not Found (HTTP 404)\n") }
            : commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }));
        }
        return undefined;
      });

      const result = await f.publish("pre-push-confirmed-denial");
      expect(result).toMatchObject({ status: "failed", code: "identity_changed" });
      await expect(f.coordinator.readAsync(result.requestId)).resolves.toMatchObject({
        status: "failed",
        code: "identity_changed",
      });
      f.expectWrites(0);
      expect(f.pr.head.sha).toBe(f.originalHead);
    },
  );
});
