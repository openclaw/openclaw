// Exercise registered actions through session/requester owners; only GitHub I/O is synthetic.
// oxfmt-ignore
import { createPublicationActionFixture, createPublicationActionInvoker, publicationCheckpoint as checkpoint } from "./github-publication-actions.test-support.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { SessionGitHubActionResultSchema } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "../agents/tools/github-publish-tool.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { syncCanonicalGitHubIdentity } from "../state/user-profile-writes.js";
import { createRequesterPublicationFixture } from "./github-publication-requester.test-support.js";
import {
  commandResult,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  SESSION_ID,
  SESSION_KEY,
} from "./github-publication.test-support.js";
import { prepareAdmission } from "./mcp-http-request.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";

const mocks = githubPublicationTestMocks();
const headCommit = "a".repeat(40);
const url = "https://github.com/example/repository/pull/7";
const repository = (id: number, full_name: string, type: string, push: boolean) => ({
  id,
  full_name,
  private: false,
  archived: false,
  default_branch: "main",
  owner: { type },
  permissions: { push },
});

async function fixture(previousPublication = false, prepared = true, bound = true) {
  const original = previousPublication ? await createPublicationActionFixture() : undefined;
  const f =
    original ??
    (await createRequesterPublicationFixture(checkpoint, "local", {
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
    }));
  await syncCanonicalGitHubIdentity({
    identity: { accountId: 101, login: "contributor" },
    authenticationAlias: { kind: "email", email: "publication-guest@example.test" },
  });
  const base = repository(10, "example/repository", "Organization", true);
  const head = repository(20, "contributor/repository", "User", false);
  const scope = {
    agentId: "main",
    sessionKey: !bound && !previousPublication ? "agent:main:explicit-metadata" : SESSION_KEY,
  };
  if (scope.sessionKey !== SESSION_KEY) {
    await upsertSessionEntryCore(scope, {
      sessionId: randomUUID(),
      lifecycleRevision: randomUUID(),
      updatedAt: 1,
      sandbox: "required",
      createdActor: { type: "human", source: "profile", id: f.guestProfile },
    });
  }
  const entry = loadSessionEntryReadOnly(scope)!;
  if (scope.sessionKey !== SESSION_KEY) {
    expect(entry.worktree).toBeUndefined();
    expect(entry.repositoryWorkspaceId).toBeUndefined();
  }
  const binding = {
    url,
    host: "github.com",
    number: 7,
    base: {
      repository: base.full_name,
      repositoryId: base.id,
      branch: "main",
      commit: "b".repeat(40),
    },
    head: {
      repository: head.full_name,
      repositoryId: head.id,
      branch: "topic",
      commit: headCommit,
    },
    preparedHeadCommit: prepared ? headCommit : undefined,
  };
  if (bound) {
    await upsertSessionEntryCore(scope, {
      worktree: { ...entry.worktree!, githubPullRequest: binding },
    });
  }
  const headRef: { repo: typeof head | null; ref: string; sha: string } = {
    repo: head,
    ref: "topic",
    sha: headCommit,
  };
  const state = {
    html_url: url,
    number: 7,
    node_id: "PR_original",
    user: { id: 101, login: "contributor" },
    maintainer_can_modify: true,
    head: headRef,
    base: { repo: base, ref: "main", sha: "b".repeat(40) },
    state: "open",
    draft: true,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: null as string | null,
    title: "Original title",
    body: "Original contributor description",
    assignees: [{ login: "existing" }],
  };
  const writes: { endpoint: string; input: Record<string, unknown> }[] = [];
  const previous = mocks.runCommand.getMockImplementation()!;
  let onRead: ((endpoint: string) => Promise<void>) | undefined;
  let permission = "write";
  let protectedHead = false;
  let loseEditResponse = false;
  let loseReviewResponse = false;
  let assignmentIgnored = false;
  mocks.runCommand.mockImplementation(async (argv: string[], options) => {
    if (argv[0] !== "gh" || !argv.includes("--method")) {
      return await previous(argv, options);
    }
    const endpoint = argv.find(
      (arg) => arg === "graphql" || arg.startsWith("repos/") || arg.startsWith("user/"),
    )!;
    if (argv.includes("GET")) {
      await onRead?.(endpoint);
      const data =
        endpoint === `repos/${base.full_name}`
          ? base
          : endpoint === `repos/${head.full_name}`
            ? head
            : endpoint.endsWith("/branches/" + encodeURIComponent(state.head.ref))
              ? { name: state.head.ref, commit: { sha: state.head.sha }, protected: protectedHead }
              : endpoint.endsWith("/pulls/" + state.number)
                ? state
                : endpoint === "user/101"
                  ? { id: 101, login: "contributor" }
                  : endpoint.endsWith("/collaborators/contributor/permission")
                    ? { user: { id: 101 }, permission }
                    : undefined;
      return data ? commandResult(JSON.stringify(data)) : commandResult("", 1);
    }
    const input = JSON.parse(options!.input!);
    writes.push({ endpoint, input });
    if (endpoint === "graphql" && String(input.query).includes("updatePullRequestBranch")) {
      return commandResult(
        JSON.stringify({
          data: { updatePullRequestBranch: { pullRequest: { id: state.node_id } } },
        }),
      );
    }
    if (endpoint === "graphql") {
      state.draft = false;
    } else if (endpoint.endsWith("/merge")) {
      state.merged = true;
      state.state = "closed";
      state.merge_commit_sha = "e".repeat(40);
    } else if (endpoint.endsWith("/comments")) {
      if (loseReviewResponse) {
        throw new Error("Connection lost after GitHub accepted the review request");
      }
      return commandResult(
        JSON.stringify({
          id: 123,
          html_url: `${url}#issuecomment-123`,
          body: "@clawsweeper re-review",
          user: { id: 42 },
        }),
      );
    } else if (endpoint.endsWith("/assignees")) {
      if (!assignmentIgnored) {
        state.assignees.push({ login: "Contributor" });
        throw new Error("Connection lost after GitHub accepted the assignment");
      }
    } else if (endpoint.endsWith("/pulls/" + state.number)) {
      Object.assign(state, input);
      if (loseEditResponse) {
        throw new Error("Connection lost after GitHub accepted the metadata edit");
      }
    } else {
      throw new Error(`Unexpected fixture GitHub write: ${endpoint}`);
    }
    return commandResult("{}");
  });
  const invokeFrom = createPublicationActionInvoker(f);
  const invoke: ReturnType<typeof createPublicationActionInvoker> = (
    actor,
    input,
    source,
    invocation,
  ) => invokeFrom(actor, input, source ?? scope.sessionKey, invocation);
  return {
    ...f,
    original,
    invoke,
    act: (action: string, input: Record<string, unknown> = {}) =>
      invoke("guest", { action, expectedHeadCommit: headCommit, ...input }),
    state,
    base,
    head,
    scope,
    binding,
    writes,
    onRead(callback: (endpoint: string) => Promise<void>) {
      onRead = callback;
    },
    loseEditResponse() {
      loseEditResponse = true;
    },
    loseReviewResponse() {
      loseReviewResponse = true;
    },
    ignoreAssignment() {
      assignmentIgnored = true;
    },
    protectHead() {
      protectedHead = true;
    },
    setPermission(value: string) {
      permission = value;
    },
  };
}

async function ownedRebaseFixture() {
  const f = await fixture(true, false, false);
  const { publication, state } = f.original!;
  f.setPermission("read");
  Object.assign(f.base, { full_name: publication.repository });
  Object.assign(f.state, {
    html_url: publication.url,
    number: Number(publication.url.split("/").at(-1)),
    user: { id: 42, login: "publisher" },
    body: state.body,
  });
  Object.assign(f.state.head, {
    repo: f.base,
    ref: publication.branch,
    sha: publication.headCommit,
  });
  const args = {
    action: "rebase",
    pullRequestUrl: publication.url,
    expectedHeadCommit: publication.headCommit,
  };
  const grant = (
    repositoryId: number,
    attestedCreationRequests?: { requestId: string; pullRequestNodeId: string }[],
  ) =>
    setRuntimeConfigSnapshot({
      ...f.config,
      gateway: {
        ...f.config.gateway,
        github: {
          ...f.config.gateway?.github,
          requesterRebaseRepositories: [
            { host: "github.com", repositoryId, attestedCreationRequests },
          ],
        },
      },
    });
  return { f, publication, args, grant };
}

describe("actions on the imported original PR", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });

  it("rebases a shared PR branch only for a linked writer and the expected head", async () => {
    const f = await fixture(false, false, false);
    const args = { action: "rebase", pullRequestUrl: url, expectedHeadCommit: headCommit };
    await expect(
      f.invoke("guest", { ...args, expectedHeadCommit: "d".repeat(40) }),
    ).rejects.toThrow(/head changed/i);
    f.state.user = { id: 999, login: "unrelated" };
    f.setPermission("read");
    await expect(f.invoke("guest", args)).rejects.toThrow(/write access/i);
    expect(f.writes).toEqual([]);
    f.setPermission("write");
    f.state.head.ref = "release/2026.12.7";
    await expect(f.invoke("guest", args)).rejects.toThrow(/release branch/i);
    f.state.head.ref = "release-notes";
    expect(
      (await f.invoke("guest", { action: "rebase", pullRequestUrl: url })).details,
    ).toMatchObject({ status: "inspected", headCommit, baseCommit: f.state.base.sha, url });
    expect(f.writes).toEqual([]);
    expect((await f.invoke("guest", args)).details).toMatchObject({ status: "requested", url });
    expect(f.writes).toEqual([
      {
        endpoint: "graphql",
        input: {
          query: expect.stringContaining("updateMethod: REBASE"),
          variables: { id: "PR_original", head: headCommit },
        },
      },
    ]);
  });

  it("requires a repository grant for the original requester to rebase their session-created PR", async () => {
    const { f, publication, args, grant } = await ownedRebaseFixture();
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    await expect(
      f.invoke("guest", {
        ...args,
        expectedBaseCommit: f.state.base.sha,
        resolvedHeadCommit: "c".repeat(40),
      }),
    ).rejects.toThrow(/receipt does not grant/i);
    expect(f.writes).toHaveLength(0);
    grant(11);
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    expect(f.readReceipt(publication.requestId)).toMatchObject({
      created_pr_node_id: f.state.node_id,
      repository: publication.repository,
      branch: publication.branch,
      base_branch: f.state.base.ref,
    });
    expect(f.readRequester(publication.requestId)?.actor).toMatchObject({
      kind: "operator",
      profileId: f.guestProfile,
    });
    grant(f.base.id);
    const originalId = f.state.node_id;
    f.state.node_id = "PR_other";
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    f.state.node_id = originalId;
    f.state.head.ref = "other-topic";
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    f.state.head.ref = publication.branch;
    await expect(f.invoke("guest", args)).resolves.toMatchObject({
      details: { status: "requested" },
    });
    expect(f.writes).toHaveLength(1);
    const requester = f.readRequester(publication.requestId)!;
    f.replaceRequesterSnapshot(
      publication.requestId,
      JSON.stringify({ ...requester, actor: { kind: "operator", profileId: f.maintainerProfile } }),
    );
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    f.replaceRequesterSnapshot(publication.requestId, JSON.stringify(requester));
    runOpenClawStateWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE github_publication_requests SET created_pr_node_id = NULL WHERE request_id = ?",
      ).run(publication.requestId);
    });
    grant(f.base.id, [{ requestId: publication.requestId, pullRequestNodeId: "PR_other" }]);
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
    grant(f.base.id, [{ requestId: publication.requestId, pullRequestNodeId: originalId }]);
    await expect(f.invoke("guest", args)).resolves.toMatchObject({
      details: { status: "requested" },
    });
    f.protectHead();
    await expect(f.invoke("guest", args)).rejects.toThrow(/protected/i);
    setRuntimeConfigSnapshot(f.config);
    await expect(f.invoke("guest", args)).rejects.toThrow(/receipt does not grant/i);
  });

  it("publishes a resolved conflict to the original requester's session-created PR without repository write", async () => {
    const { f, publication, args, grant } = await ownedRebaseFixture();
    grant(f.base.id);
    const { git, cwd, local } = f.local!;
    const branch = await git("branch", "--show-current");
    const old = await git("rev-parse", "HEAD");
    expect(old).toBe(publication.headCommit);
    const remote = path.join(path.dirname(cwd), "owned-remote.git");
    await git("init", "--bare", remote);
    const ref = "refs/heads/" + branch;
    await git("push", remote, old + ":" + ref);
    await git("checkout", "main");
    await fs.writeFile(path.join(cwd, "artifact.txt"), "upstream change\n");
    await git("commit", "-am", "base changes the same line");
    const base = await git("rev-parse", "HEAD");
    await git("checkout", branch);
    expect((await local(["git", "rebase", "main"])).code).toBe(1);
    await fs.writeFile(path.join(cwd, "artifact.txt"), "integrated change\n");
    await git("add", "artifact.txt");
    await git("-c", "core.editor=true", "rebase", "--continue");
    const resolved = await git("rev-parse", "HEAD");
    f.state.base.sha = base;
    const prev = mocks.runCommand.getMockImplementation()!;
    let pushes = 0;
    mocks.runCommand.mockImplementation(async (argv, opts) => {
      if (argv[0] !== "git" || !argv.includes("push")) {
        return await prev(argv, opts);
      }
      expect(argv.at(-2)).toBe("https://github.com/" + publication.repository + ".git");
      expect(argv).toContain("--force-with-lease=" + ref + ":" + old);
      pushes++;
      const result = await local([...argv.slice(0, -2), remote, argv.at(-1)!], opts);
      f.state.head.sha = await git("--git-dir=" + remote, "rev-parse", ref);
      return result;
    });
    f.state.head.sha = "d".repeat(40);
    await expect(
      f.invoke("guest", {
        ...args,
        expectedHeadCommit: f.state.head.sha,
        expectedBaseCommit: base,
        resolvedHeadCommit: resolved,
      }),
    ).rejects.toThrow(/prepare the current PR head/i);
    expect(pushes).toBe(0);
    f.state.head.sha = old;
    await expect(
      f.invoke("guest", { ...args, expectedBaseCommit: base, resolvedHeadCommit: resolved }),
    ).resolves.toMatchObject({
      details: {
        status: "published",
        url: publication.url,
        baseCommit: base,
        headCommit: resolved,
      },
    });
    expect(pushes).toBe(1);
    expect(await git("--git-dir=" + remote, "show", ref + ":artifact.txt")).toBe(
      "integrated change",
    );
  });

  it.each([false, true])(
    "publishes the tested conflict resolution only if its source lease holds (concurrent writer: %s)",
    async (race) => {
      const f = await fixture();
      const { git, cwd, local } = f.local!;
      const branch = await git("branch", "--show-current");
      await git("commit", "-am", "topic edits");
      const old = await git("rev-parse", "HEAD");
      const remote = path.join(path.dirname(cwd), "remote.git");
      await git("init", "--bare", remote);
      await git("push", remote, old + ":refs/heads/topic");
      await git("checkout", "main");
      await fs.writeFile(path.join(cwd, "artifact.txt"), "base change\n");
      await git("commit", "-am", "base edits");
      const base = await git("rev-parse", "HEAD");
      await git("checkout", branch);
      expect((await local(["git", "rebase", "main"])).code).toBe(1);
      await fs.writeFile(path.join(cwd, "artifact.txt"), "base and topic resolution\n");
      await git("add", "artifact.txt");
      await git("-c", "core.editor=true", "rebase", "--continue");
      const resolved = await git("rev-parse", "HEAD");
      Object.assign(f.state.head, { sha: old });
      Object.assign(f.state.base, { sha: base });
      const entry = loadSessionEntryReadOnly(f.scope)!;
      const binding = {
        ...f.binding,
        head: { ...f.binding.head, commit: old },
        base: { ...f.binding.base, commit: base },
        preparedHeadCommit: old,
      };
      await upsertSessionEntryCore(f.scope, {
        worktree: { ...entry.worktree!, githubPullRequest: binding },
      });
      const prev = mocks.runCommand.getMockImplementation()!;
      let pushes = 0;
      mocks.runCommand.mockImplementation(async (argv, opts) => {
        if (argv[0] !== "git" || !argv.includes("push")) {
          return await prev(argv, opts);
        }
        pushes++;
        expect(opts?.cwd).not.toBe(cwd);
        expect(argv.at(-2)).toBe("https://github.com/contributor/repository.git");
        expect(argv).toContain("--force-with-lease=refs/heads/topic:" + old);
        if (race) {
          await git(
            "push",
            "--force-with-lease=refs/heads/topic:" + old,
            remote,
            base + ":refs/heads/topic",
          );
        }
        const result = await local([...argv.slice(0, -2), remote, argv.at(-1)!], opts);
        f.state.head.sha = await git("--git-dir=" + remote, "rev-parse", "refs/heads/topic");
        return result;
      });
      const args = {
        action: "rebase",
        pullRequestUrl: url,
        expectedHeadCommit: old,
        expectedBaseCommit: base,
        resolvedHeadCommit: resolved,
      };
      expect(Value.Check(createGitHubPublishTool().parameters, args)).toBe(true);
      await expect(f.invoke("guest", { ...args, resolvedHeadCommit: undefined })).rejects.toThrow(
        /together/i,
      );
      if (!race) {
        f.state.base.ref = "different-base";
        await expect(f.invoke("guest", args)).rejects.toThrow(/target changed/i);
        f.state.base.ref = binding.base.branch;
        f.head.default_branch = binding.head.branch;
        await expect(f.invoke("guest", args)).rejects.toThrow(/verified topic branch/i);
        f.head.default_branch = "main";
        await git("checkout", "-B", branch, old);
        await expect(f.invoke("guest", { ...args, resolvedHeadCommit: old })).rejects.toThrow(
          /pinned base/i,
        );
        await git("checkout", "-B", branch, base);
        await expect(f.invoke("guest", { ...args, resolvedHeadCommit: base })).rejects.toThrow(
          /non-empty/i,
        );
        await git("checkout", "-B", branch, resolved);
      }
      await expect(f.invoke("guest", { ...args, expectedBaseCommit: old })).rejects.toThrow(
        /current base/i,
      );
      await expect(f.invoke("guest", { ...args, resolvedHeadCommit: old })).rejects.toThrow(
        /tested local commit/i,
      );
      if (race) {
        await expect(f.invoke("guest", args)).rejects.toThrow(/not confirmed/i);
      } else {
        expect((await f.invoke("guest", args)).details).toMatchObject({
          status: "published",
          headCommit: resolved,
          url,
        });
      }
      expect(pushes).toBe(1);
      expect(await git("--git-dir=" + remote, "rev-parse", "refs/heads/topic")).toBe(
        race ? base : resolved,
      );
    },
  );

  it("lets the verified personal fork owner rebase with maintainer edits, not just the bot's access", async () => {
    const f = await fixture(false, false, false);
    Object.assign(f.head.owner, { id: 101 });
    f.setPermission("read");
    const args = { action: "rebase", pullRequestUrl: url, expectedHeadCommit: headCommit };
    f.state.maintainer_can_modify = false;
    await expect(f.invoke("guest", args)).rejects.toThrow(
      /publisher has no observed write permission/i,
    );
    expect(f.writes).toEqual([]);
    f.state.maintainer_can_modify = true;
    expect((await f.invoke("guest", args)).details).toMatchObject({ status: "requested", url });
    expect(f.writes).toHaveLength(1);
    f.protectHead();
    await expect(f.invoke("guest", args)).rejects.toThrow(/head branch is protected/i);
    expect(f.writes).toHaveLength(1);
  });

  it("adds a PR assignee without replacing others, even when GitHub loses the write response", async () => {
    const f = await fixture(false, false, false);
    const args = {
      action: "add_assignee",
      pullRequestUrl: url,
      expectedHeadCommit: headCommit,
      assignee: "contributor",
    };
    await expect(f.invoke("guest", args)).rejects.toThrow(/scope|permission/iu);
    expect(f.writes).toEqual([]);
    const first = (await f.invoke("admin", args)).details;
    expect(first).toMatchObject({ assignment: { status: "assigned", login: "Contributor" } });
    expect(Value.Check(SessionGitHubActionResultSchema, first)).toBe(true);
    expect((await f.invoke("admin", args)).details).toMatchObject({
      assignment: { status: "already_assigned", login: "Contributor" },
    });
    expect(f.state.assignees).toEqual([{ login: "existing" }, { login: "Contributor" }]);
    expect(f.writes).toEqual([
      {
        endpoint: "repos/example/repository/issues/7/assignees",
        input: { assignees: ["contributor"] },
      },
    ]);
  });

  it("does not claim assignment when GitHub silently ignores the requested login", async () => {
    const f = await fixture(false, false, false);
    f.ignoreAssignment();
    await expect(
      f.invoke("admin", {
        action: "add_assignee",
        pullRequestUrl: url,
        expectedHeadCommit: headCommit,
        assignee: "not-assignable",
      }),
    ).rejects.toThrow(/GitHub did not confirm that not-assignable was assigned/u);
    expect(f.writes).toHaveLength(1);
  });

  it("refuses native read-only edit of the bound PR without a selected linked account", async () => {
    const f = await fixture();
    const runId = randomUUID();
    const admission = prepareAdmission(runId, "source-less-native-read-control");
    const work = new AsyncWorkScope();
    try {
      const admitted = await admission.admit("gateway", runId);
      const context = createDirectChatContext({
        ...f.maintainerSource.context,
        githubPublicationService: f.coordinator,
        trackExecution: work.track.bind(work),
      });
      bindGatewayContextResolver(admitted, () => context);
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: "main",
        sessionKey: SESSION_KEY,
      });
      expect(caller?.operatorAuthority).toBeUndefined();
      expect(caller?.requesterOrigin).toBeUndefined();
      await expect(
        withGatewayToolCallerIdentity(caller, () =>
          createGitHubPublishTool().execute("native-read-control", { action: "edit" }),
        ),
      ).rejects.toThrow("This channel cannot confirm who you are");
      expect(f.writes).toEqual([]);
      expect(f.externalWrites).toEqual([]);
    } finally {
      admission.close();
      await work.drain();
    }
  });

  it.each(["guest", "admin"] as const)(
    "requests re-review of an explicit verified PR without importing source (%s)",
    async (actor) => {
      const f = await fixture(false, false, false);
      f.base.permissions.push = false;
      f.state.maintainer_can_modify = false;
      if (actor === "admin") {
        f.state.user = { id: 999, login: "other-contributor" };
      }
      const worktree = structuredClone(loadSessionEntryReadOnly(f.scope)?.worktree);
      const checkpoints = checkpoint.mock.calls.length;
      const result = await f.invoke(actor, {
        action: "request_review",
        pullRequestUrl: url,
        expectedHeadCommit: headCommit,
      });
      expect(result.details).toMatchObject({
        pullRequest: { url, repository: "example/repository", branch: "topic" },
        headCommit,
        reviewRequest: { status: "posted", url: `${url}#issuecomment-123` },
      });
      if (actor === "admin") {
        await expect(f.act("request_review", { pullRequestUrl: url })).rejects.toThrow(
          /not authored/,
        );
      }
      expect(f.writes).toEqual([
        {
          endpoint: "repos/example/repository/issues/7/comments",
          input: { body: "@clawsweeper re-review" },
        },
      ]);
      expect(loadSessionEntryReadOnly(f.scope)?.worktree).toEqual(worktree);
      expect(checkpoint.mock.calls.length).toBe(checkpoints);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("does not retry an explicit re-review after a lost response", async () => {
    const f = await fixture(false, false, false);
    f.loseReviewResponse();
    await expect(f.act("request_review", { pullRequestUrl: url })).rejects.toThrow(
      /may already have been posted.*Read the PR comments.*do not retry blindly/u,
    );
    expect(f.writes).toEqual([
      {
        endpoint: "repos/example/repository/issues/7/comments",
        input: { body: "@clawsweeper re-review" },
      },
    ]);
  });

  it.each(["unbound", "publication", "binding"])(
    "edits an explicit verified PR while preserving the session's %s target",
    async (target) => {
      const f = await fixture(target === "publication", false, target === "binding");
      if (target === "binding") {
        await upsertSessionEntryCore(f.scope, {
          worktree: {
            ...loadSessionEntryReadOnly(f.scope)!.worktree!,
            githubPullRequest: {
              ...f.binding,
              number: 8,
              url: "https://github.com/example/repository/pull/8",
            },
          },
        });
      }
      const externalWrites = f.externalWrites.length;
      const worktree = structuredClone(loadSessionEntryReadOnly(f.scope)?.worktree);
      const checkpoints = checkpoint.mock.calls.length;
      const observed = await f.invoke("guest", { action: "edit", pullRequestUrl: url });
      expect(observed.details).toMatchObject({
        pullRequest: { url, repository: "example/repository", branch: "topic" },
        headCommit,
        title: "Original title",
      });
      await f.act("edit", {
        pullRequestUrl: url,
        expectedTitle: "Original title",
        title: "Updated external PR",
      });
      expect(f.writes).toEqual([
        { endpoint: "repos/example/repository/pulls/7", input: { title: "Updated external PR" } },
      ]);
      const current = loadSessionEntryReadOnly(f.scope);
      expect(current?.worktree).toEqual(worktree);
      expect(current?.repositoryWorkspaceId).toBeUndefined();
      expect(checkpoint.mock.calls.length).toBe(checkpoints);
      expect(f.externalWrites).toHaveLength(externalWrites);
    },
  );

  it.each([false, true])(
    "keeps explicit maintainer edits separate from later guest authority (private: %s)",
    async (privateRepository) => {
      const f = await fixture(false, false, false);
      f.base.private = privateRepository;
      f.head.private = privateRepository;
      f.state.user = { id: 999, login: "other-contributor" };
      const result = await f.invoke("admin", {
        action: "edit",
        pullRequestUrl: url,
        expectedHeadCommit: headCommit,
        title: "Maintainer clarification",
        expectedTitle: "Original title",
        body: "Clarified description",
        expectedBody: "Original contributor description",
      });
      expect(result.details).toMatchObject({
        title: "Maintainer clarification",
        body: "Clarified description",
      });
      await expect(
        f.act("edit", {
          pullRequestUrl: url,
          title: "Guest change",
          expectedTitle: "Maintainer clarification",
        }),
      ).rejects.toThrow(privateRepository ? /could not be verified/ : /not authored/);
      expect(f.writes).toEqual([
        {
          endpoint: "repos/example/repository/pulls/7",
          input: { title: "Maintainer clarification", body: "Clarified description" },
        },
      ]);
      const current = loadSessionEntryReadOnly(f.scope);
      expect(current).toMatchObject({
        sandbox: "required",
        createdActor: { id: f.guestProfile },
      });
      expect(current?.worktree).toBeUndefined();
      expect(current?.repositoryWorkspaceId).toBeUndefined();
    },
  );

  it.each([false, true])(
    "edits metadata without source push access (deleted fork: %s)",
    async (deleted) => {
      const f = await fixture(false, false, false);
      f.base.permissions.push = false;
      f.state.maintainer_can_modify = false;
      if (deleted) {
        f.state.head.repo = null;
      }
      await f.act("edit", {
        pullRequestUrl: url,
        title: "Metadata only",
        expectedTitle: f.state.title,
      });
      expect(f.state.title).toBe("Metadata only");
      expect(f.writes).toHaveLength(1);
    },
  );

  it.each(["author", "repository", "private access", "inaccessible", "host", "receipt"])(
    "denies an explicit target with invalid %s without any write",
    async (change) => {
      const f = await fixture(false, false, false);
      let pullRequestUrl = url;
      if (change === "author") {
        f.state.user.id = 999;
      }
      if (change === "repository") {
        f.state.base.repo = { ...f.base, id: 99 };
      }
      if (change === "private access") {
        f.base.private = true;
        f.setPermission("none");
      }
      if (change === "inaccessible") {
        pullRequestUrl = url.replace("/7", "/999");
      }
      if (change === "host") {
        pullRequestUrl = url.replace("github.com", "other.example");
      }
      await expect(
        f.act("edit", {
          pullRequestUrl,
          title: "Unauthorized change",
          expectedTitle: "Original title",
          ...(change === "receipt" ? { requestId: "00000000-0000-4000-8000-000000000001" } : {}),
        }),
      ).rejects.toThrow(
        change === "author"
          ? /not authored/
          : change === "host"
            ? /configured GitHub host/
            : change === "receipt"
              ? /no publication requestId/
              : /could not be verified/,
      );
      expect(f.writes).toEqual([]);
    },
  );

  it.each([
    ["edit", "head"],
    ["edit", "title"],
    ["request_review", "head"],
    ["request_review", "closed"],
    ["request_review", "author"],
  ])("rechecks explicit %s target %s before the write", async (action, change) => {
    const f = await fixture(false, false, false);
    let reads = 0;
    f.onRead(async (endpoint) => {
      if (endpoint.endsWith("/pulls/7") && ++reads === 2) {
        if (change === "head") {
          f.state.head.sha = "f".repeat(40);
        }
        if (change === "title") {
          f.state.title = "New human title";
        }
        if (change === "closed") {
          f.state.state = "closed";
        }
        if (change === "author") {
          f.state.user.id = 999;
        }
      }
    });
    await expect(
      f.act(action, {
        pullRequestUrl: url,
        ...(action === "edit" ? { title: "Requested title", expectedTitle: "Original title" } : {}),
      }),
    ).rejects.toThrow(
      change === "head"
        ? /head changed/
        : change === "closed"
          ? /closed/
          : change === "author"
            ? /not authored/
            : /metadata changed/,
    );
    expect(f.writes).toEqual([]);
  });

  it("reconciles an accepted explicit edit after a lost response without repeating the write", async () => {
    const f = await fixture(false, false, false);
    f.loseEditResponse();
    const input = { pullRequestUrl: url, title: "Accepted title", expectedTitle: "Original title" };
    expect((await f.act("edit", input)).details).toMatchObject({ title: "Accepted title" });
    expect((await f.act("edit", input)).details).toMatchObject({ title: "Accepted title" });
    expect(f.writes).toHaveLength(1);
  });

  it("reads the unprepared bound original PR despite an older publication", async () => {
    const f = await fixture(true, false);
    const checkpoints = checkpoint.mock.calls.length;
    const result = await f.invoke("guest", { action: "edit" });
    expect(result.details).toMatchObject({
      pullRequest: { url, repository: "example/repository", branch: "topic" },
      headCommit,
    });
    expect(result.details).not.toHaveProperty("publication");
    expect(Value.Check(SessionGitHubActionResultSchema, result.details)).toBe(true);
    expect(checkpoint.mock.calls.length).toBe(checkpoints);
    expect(f.writes).toEqual([]);
  });

  it("edits, requests the fixed review and marks ready without pushing source", async () => {
    const f = await fixture();
    const checkpoints = checkpoint.mock.calls.length;
    await f.act("edit", {
      expectedTitle: "Original title",
      title: "Updated title",
    });
    const review = await f.act("request_review");
    expect(review.details).toMatchObject({
      reviewRequest: { status: "posted", url: `${url}#issuecomment-123` },
    });
    expect((await f.act("ready")).details).toMatchObject({ state: "open" });
    expect(f.writes).toEqual([
      { endpoint: "repos/example/repository/pulls/7", input: { title: "Updated title" } },
      {
        endpoint: "repos/example/repository/issues/7/comments",
        input: { body: "@clawsweeper re-review" },
      },
      {
        endpoint: "graphql",
        input: { query: expect.any(String), variables: { id: "PR_original" } },
      },
    ]);
    expect(checkpoint.mock.calls.length).toBe(checkpoints);
    expect(f.externalWrites).toEqual([]);
  });

  it("uses the newly observed remote head for metadata without changing prepared source", async () => {
    const f = await fixture();
    const newerHead = "f".repeat(40);
    f.state.head.sha = newerHead;
    expect((await f.invoke("guest", { action: "edit" })).details).toMatchObject({
      headCommit: newerHead,
    });
    await f.act("edit", {
      expectedHeadCommit: newerHead,
      expectedTitle: "Original title",
      title: "Newer head metadata",
    });
    expect(f.state.title).toBe("Newer head metadata");
    expect(loadSessionEntryReadOnly(f.scope)?.worktree?.githubPullRequest).toEqual(f.binding);
  });

  it.each(["title", "body"] as const)(
    "preserves a human %s edit observed during eligibility preparation",
    async (field) => {
      const f = await fixture();
      let reads = 0;
      f.onRead(async (endpoint) => {
        // Eligibility rereads the PR after inspection and the action's first metadata read.
        if (endpoint.endsWith("/pulls/7") && ++reads === 3) {
          f.state[field] = "New human edit";
        }
      });
      const changes =
        field === "title"
          ? { expectedTitle: "Original title", title: "Requested title" }
          : { expectedBody: "Original contributor description", body: "Requested body" };
      await expect(f.act("edit", changes)).rejects.toThrow("metadata changed");
      expect(f.state[field]).toBe("New human edit");
      expect(f.writes).toEqual([]);
    },
  );

  it("keeps full-write inspect/merge separate from later guest turns", async () => {
    const f = await fixture();
    await expect(
      f.invoke("guest", { action: "inspect" }, SESSION_KEY, { raw: true }),
    ).rejects.toThrow(/scope|permission/iu);
    await f.act("ready");
    const merged = await f.invoke("admin", {
      action: "merge",
      mergeMethod: "squash",
      expectedHeadCommit: headCommit,
    });
    expect(merged.details).toMatchObject({ state: "merged", mergeCommit: "e".repeat(40) });
    expect(f.writes.at(-1)).toMatchObject({
      endpoint: "repos/example/repository/pulls/7/merge",
      input: { sha: headCommit, merge_method: "squash", commit_title: "Original title" },
    });
    expect(loadSessionEntryReadOnly(f.scope)).toMatchObject({
      sandbox: "required",
      createdActor: { id: f.guestProfile },
      worktree: { githubPullRequest: f.binding },
    });
  });

  it("lets a full-write maintainer land an explicit PR from an unbound session", async () => {
    const f = await fixture(false, false, false);
    f.state.user = { id: 999, login: "other-contributor" };
    const worktree = structuredClone(loadSessionEntryReadOnly(f.scope)?.worktree);
    await expect(
      f.invoke("guest", { action: "inspect", pullRequestUrl: url }, undefined, { raw: true }),
    ).rejects.toThrow(/scope|permission/iu);
    await expect(
      f.invoke("admin", {
        action: "merge",
        pullRequestUrl: url,
        publishingSessionKey: SESSION_KEY,
        mergeMethod: "squash",
        expectedHeadCommit: headCommit,
      }),
    ).rejects.toThrow(/not both/);
    const observed = await f.invoke("admin", { action: "inspect", pullRequestUrl: url });
    expect(observed.details).toMatchObject({
      pullRequest: { url, repository: "example/repository", branch: "topic" },
      headCommit,
      state: "draft",
    });
    await f.invoke("admin", {
      action: "ready",
      pullRequestUrl: url,
      expectedHeadCommit: headCommit,
    });
    const merged = await f.invoke("admin", {
      action: "merge",
      pullRequestUrl: url,
      mergeMethod: "squash",
      expectedHeadCommit: headCommit,
    });
    expect(merged.details).toMatchObject({ state: "merged", mergeCommit: "e".repeat(40) });
    expect(f.writes.map((write) => write.endpoint)).toEqual([
      "graphql",
      "repos/example/repository/pulls/7/merge",
    ]);
    expect(loadSessionEntryReadOnly(f.scope)?.worktree).toEqual(worktree);
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const changes: Record<string, (f: Fixture) => void> = {
    author: (f) => {
      f.state.user.id = 999;
    },
    "head repository": (f) => {
      f.head.id = 99;
    },
    "base repository": (f) => {
      f.base.id = 99;
    },
    branch: (f) => {
      f.state.head.ref = "other";
    },
    head: (f) => {
      f.state.head.sha = "f".repeat(40);
    },
    "publisher permission": (f) => {
      f.state.maintainer_can_modify = false;
    },
    "private access": (f) => {
      f.base.private = true;
      f.setPermission("none");
    },
    session: (f) =>
      f.onRead(async () => {
        await upsertSessionEntryCore(f.scope, {
          worktree: {
            ...loadSessionEntryReadOnly(f.scope)!.worktree!,
            githubPullRequest: { ...f.binding, number: 8 },
          },
        });
      }),
  };
  it.each(Object.entries(changes))("denies changed %s before any effect", async (_name, change) => {
    const f = await fixture();
    change(f);
    await expect(f.act("request_review")).rejects.toThrow();
    expect(f.writes).toEqual([]);
  });

  it("refuses stale receipt and missing head preconditions for the imported target", async () => {
    const f = await fixture();
    for (const input of [
      {},
      { requestId: "00000000-0000-4000-8000-000000000001", expectedHeadCommit: headCommit },
    ]) {
      await expect(f.invoke("guest", { action: "ready", ...input })).rejects.toThrow();
    }
    expect(f.writes).toEqual([]);
  });
});
