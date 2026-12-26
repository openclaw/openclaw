import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRegistryWorktrees } from "../agents/worktrees/registry-read.js";
import { deleteRegistryWorktree } from "../agents/worktrees/registry.js";
import { buildGroupDisplayName } from "../config/sessions/group-display.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createRealPublicationWorkspace,
  publicationPullRequestResponse,
} from "./github-publication-git.test-support.js";
import {
  SESSION_KEY,
  commandResult,
  createTestGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  overrideCommands,
  persistPublicationTestSession,
  publicationWorktree,
  root,
} from "./github-publication.test-support.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const mocks = githubPublicationTestMocks();
const WORKTREE_ID = "8a82bd5e-7c41-4f0e-9d2a-3b6f1c0e9a11";
const FALLBACK = "openclaw/crisp-shrimp-8a82bd";
const TITLE = "Fix the Publish button for renamed branches";
const READABLE = "openclaw/fix-the-publish-button-for-renamed-8a82bd";

async function fallbackSession(entry: Partial<SessionEntry>) {
  let persisted: () => SessionEntry | undefined = () => undefined;
  let repoRoot = "/repo";
  const worktree = { ...publicationWorktree(), id: WORKTREE_ID, branch: FALLBACK };
  mocks.findWorktree.mockImplementation(() => worktree);
  const loadSession = mocks.loadSession.getMockImplementation()!;
  mocks.loadSession.mockImplementation((key: string, options?: { agentId?: string }) => {
    const loaded = loadSession(key, options);
    return {
      ...loaded,
      entry: {
        ...loaded.entry,
        ...entry,
        worktree: {
          id: WORKTREE_ID,
          branch: FALLBACK,
          repoRoot,
          githubPullRequest: persisted()?.worktree?.githubPullRequest,
        },
      },
    };
  });
  await deleteRegistryWorktree(process.env, "worktree-1");
  const workspace = await createRealPublicationWorkspace({
    root,
    branch: FALLBACK,
    sessionKey: SESSION_KEY,
    realWorktree: false,
    mocks,
    commandResult,
  });
  repoRoot = workspace.cwd;
  const session = await persistPublicationTestSession();
  persisted = () => session.read();
  const registryRead = await vi.importActual<typeof import("../agents/worktrees/registry-read.js")>(
    "../agents/worktrees/registry-read.js",
  );
  mocks.readWorktree.mockImplementation(registryRead.readLiveRegistryWorktreeByOwner);

  const remote = path.join(root, "remote.git");
  await workspace.git("init", "--bare", remote);
  const remoteRefs = async () =>
    (await workspace.git("-C", remote, "for-each-ref", "--format=%(refname)", "refs/heads/"))
      .split("\n")
      .filter(Boolean);
  const pulls: Array<{ head: string; url: string }> = [];
  const titles: string[] = [];
  const bodies: string[] = [];
  const github = { stopBeforeCreate: false, refuseCreate: false, merged: new Set<string>() };
  overrideCommands(async (argv, input) => {
    if (argv.includes("ls-remote")) {
      return commandResult(await workspace.git("ls-remote", "--refs", remote, argv.at(-1)!));
    }
    if (argv.includes("push")) {
      const at = argv.indexOf("--") + 1;
      const pushed = await workspace.local(argv.map((arg, index) => (index === at ? remote : arg)));
      return {
        ...commandResult(pushed.stdout.toString("utf8"), pushed.code ?? 1),
        stderr: Buffer.from(pushed.stderr),
      };
    }
    const refPath = "repos/openclaw/openclaw/git/ref/heads/";
    const branch = argv.find((arg) => arg.startsWith(refPath))?.slice(refPath.length);
    if (branch && branch !== "main") {
      return (await remoteRefs()).includes(`refs/heads/${branch}`)
        ? commandResult(`refs/heads/${branch}\n`)
        : { ...commandResult("", 1), stderr: Buffer.from("gh: Not Found (HTTP 404)") };
    }
    const repository = { id: 1, full_name: "openclaw/openclaw", private: false };
    if (
      argv.includes("GET") &&
      argv.includes("repos/openclaw/openclaw") &&
      !argv.includes("--jq")
    ) {
      return commandResult(
        JSON.stringify({
          ...repository,
          archived: false,
          owner: { type: "Organization" },
          permissions: { push: true },
        }),
      );
    }
    const branchPath = "repos/openclaw/openclaw/branches/";
    const branchArg = argv.find((arg) => arg.startsWith(branchPath));
    if (branchArg) {
      const name = decodeURIComponent(branchArg.slice(branchPath.length));
      const sha = (await workspace.git("ls-remote", remote, name)).split(/\s/u)[0]!;
      return commandResult(JSON.stringify({ name, commit: { sha }, protected: false }));
    }
    const pullPath = "repos/openclaw/openclaw/pulls/";
    const number = Number(argv.find((arg) => arg.startsWith(pullPath))?.slice(pullPath.length));
    if (argv.includes("GET") && pulls[number - 1]) {
      const headRef = pulls[number - 1]!.head.split(":")[1]!;
      const headSha = (await workspace.git("ls-remote", remote, headRef)).split(/\s/u)[0]!;
      const merged = github.merged.has(pulls[number - 1]!.url);
      const pr = publicationPullRequestResponse({
        url: pulls[number - 1]!.url,
        userId: 42,
        state: merged ? "closed" : "open",
        body: bodies[number - 1]!,
        headSha,
        headRef,
        baseRef: "main",
      });
      return commandResult(
        JSON.stringify({
          ...pr,
          user: { id: 42, login: "fixture-bot" },
          draft: false,
          merged,
          maintainer_can_modify: false,
          head: { ...pr.head, repo: repository },
          base: { ...pr.base, sha: headSha, repo: repository },
        }),
      );
    }
    const lookup = argv.find((arg) => arg.includes("pulls?head="));
    if (lookup) {
      const head = decodeURIComponent(/head=([^&]+)/u.exec(lookup)![1]!);
      const workspaceHead = (await workspace.git("ls-remote", remote, head.split(":")[1]!)).split(
        /\s/u,
      )[0];
      return commandResult(
        JSON.stringify(
          pulls
            .filter(
              (pull) =>
                pull.head === head &&
                !(lookup.includes("state=open") && github.merged.has(pull.url)),
            )
            .map((pull) => ({
              html_url: pull.url,
              head: { ref: head.split(":")[1], sha: workspaceHead, repo: repository },
              base: { ref: "main", repo: repository },
            })),
        ),
      );
    }
    if (argv.includes("POST") && argv.some((arg) => arg.endsWith("/pulls"))) {
      if (github.stopBeforeCreate) {
        github.stopBeforeCreate = false;
        throw Object.assign(new Error("Gateway stopping"), { name: "AbortError" });
      }
      if (github.refuseCreate) {
        return { ...commandResult("", 1), stderr: Buffer.from("gh: Validation Failed (HTTP 422)") };
      }
      const url = `https://github.com/openclaw/openclaw/pull/${pulls.length + 1}`;
      const created = JSON.parse(input!) as { head: string; title: string; body: string };
      titles.push(created.title);
      bodies.push(created.body);
      pulls.push({ head: created.head, url });
      return commandResult(JSON.stringify({ html_url: url }));
    }
    return undefined;
  });
  const start = () =>
    createTestGitHubPublicationCoordinator({
      placements: createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
    });
  const coordinator = start();
  const recorded = async () => ({
    registry: (await readRegistryWorktrees(process.env)).find((row) => row.id === WORKTREE_ID)
      ?.branch,
    session: session.read().worktree?.branch,
    local: await workspace.git("symbolic-ref", "--short", "HEAD"),
  });
  const shown = async () => {
    const { readSharedGitHubPublication } = await import("./github-publication-shared-read.js");
    return (
      await readSharedGitHubPublication(
        { agentId: "main", sessionKey: SESSION_KEY, sessionId: session.read().sessionId },
        {},
      )
    )?.status;
  };
  return {
    ...workspace,
    remote,
    remoteRefs,
    pulls,
    titles,
    github,
    start,
    recorded,
    shown,
    session,
    publish: (idempotencyKey: string) =>
      coordinator.requestForSessionV2({ agentId: "main", sessionKey: SESSION_KEY, idempotencyKey }),
    write: (text: string) => fs.writeFile(path.join(workspace.cwd, "artifact.txt"), text),
  };
}

const UNCHANGED = { registry: FALLBACK, session: FALLBACK, local: FALLBACK };

describe("first publication of a generated fallback branch", () => {
  installGitHubPublicationTestHarness();

  it("publishes to the titled branch and reuses it on the next publication", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    const { prepareGitHubPublicationSession } =
      await import("./github-publication-availability.js");
    using held = await prepareGitHubPublicationSession(SESSION_KEY, { agentId: "main" });

    expect(await f.publish("first")).toMatchObject({ status: "published", branch: READABLE });
    expect(() => held.readCurrent()).not.toThrow();
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    expect(await f.recorded()).toEqual(UNCHANGED);
    expect(f.titles).toEqual([`Publish ${READABLE}`]);
    expect(f.session.read().worktree?.githubPullRequest).toMatchObject({
      url: f.pulls[0]!.url,
      head: { branch: READABLE },
      origin: "session-publication",
    });
    expect(await f.shown()).toBe("published");

    const firstHead = (await f.git("ls-remote", f.remote, READABLE)).split(/\s/u)[0];
    await patchSessionEntryCore(
      { agentId: "main", sessionKey: SESSION_KEY, storePath: f.session.storePath },
      () => ({ displayName: "A later title" }),
    );
    await f.write("second edit\n");
    expect(await f.publish("second")).toMatchObject({ status: "published", branch: READABLE });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    expect(await f.git("-C", f.remote, "merge-base", "--is-ancestor", firstHead!, READABLE)).toBe(
      "",
    );
    expect(f.pulls).toEqual([{ head: `openclaw:${READABLE}`, url: expect.any(String) }]);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });

  it("resumes an interrupted first publication on the branch it already pushed", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    f.github.stopBeforeCreate = true;
    await expect(f.publish("interrupted")).rejects.toThrow("Gateway stopping");
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    await patchSessionEntryCore(
      { agentId: "main", sessionKey: SESSION_KEY, storePath: f.session.storePath },
      () => ({ displayName: "A later title" }),
    );

    const restarted = f.start();
    await restarted.deferOrphanedRequestsAsync();
    await restarted.resumeSessionRequests();

    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    expect(f.pulls).toEqual([{ head: `openclaw:${READABLE}`, url: expect.any(String) }]);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });

  it.each(["first", "post-merge", "access denied"])(
    "checks lost create recovery: %s",
    async (scenario) => {
      const f = await fallbackSession({ displayName: TITLE });
      if (scenario !== "first") {
        expect(await f.publish("previous")).toMatchObject({ status: "published" });
        f.github.merged.add(f.pulls[0]!.url);
        await f.write("next change\n");
      }
      const previous = f.pulls.length;
      const transport = mocks.runCommand.getMockImplementation()!;
      let offline = true;
      mocks.runCommand.mockImplementation(async (args: string[], options) => {
        const result = await transport(args, options);
        if (offline && f.pulls.length > previous && args[0] === "gh") {
          if (scenario === "access denied" && args.includes("repos/openclaw/openclaw")) {
            return { ...commandResult("", 1), stderr: Buffer.from("gh: Forbidden (HTTP 403)") };
          }
          const reason = args.includes("POST")
            ? "Gateway Timeout (HTTP 504)"
            : "API rate limit exceeded (HTTP 403)";
          return { ...commandResult("", 1), stderr: Buffer.from(reason) };
        }
        return result;
      });
      const first = await f.publish("lost-create");
      const headCommit = await f.git("rev-parse", "HEAD");
      expect(first.status).toBe("publishing");
      const restarted = f.start();
      await restarted.resumeSessionRequests();
      if (scenario === "access denied") {
        expect(await restarted.readAsync(first.requestId)).toMatchObject({
          status: "failed",
          code: "identity_changed",
        });
        expect(f.pulls).toHaveLength(previous + 1);
        return;
      }
      expect(await restarted.readAsync(first.requestId)).toMatchObject({ status: "publishing" });
      await f.write("new unrequested changes\n");
      offline = false;
      await restarted.resumeSessionRequests();
      expect(await restarted.readAsync(first.requestId)).toMatchObject({
        status: "published",
        branch: READABLE,
        headCommit,
        url: f.pulls[previous]!.url,
      });
      expect(f.pulls).toHaveLength(previous + 1);
      expect(mocks.runCommand.mock.calls.filter(([args]) => args.includes("push"))).toHaveLength(
        previous + 1,
      );
    },
  );

  it("keeps a rejected create terminal even when the follow-up lookup fails", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    f.github.refuseCreate = true;
    let sent = false;
    overrideCommands((args) => {
      if (sent && args.some((arg) => arg.includes("pulls?head="))) {
        return commandResult("", 1);
      }
      sent ||= args.includes("POST");
      return undefined;
    });
    expect(await f.publish("rejected")).toMatchObject({
      status: "failed",
      code: "github_rejected",
      nextAction: expect.stringContaining("HTTP 422"),
    });
    expect(f.pulls).toHaveLength(0);
  });

  it("classifies a 504 create with an empty lookup as unavailable", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    overrideCommands((args) =>
      args.includes("POST")
        ? { ...commandResult("", 1), stderr: Buffer.from("Gateway Timeout (HTTP 504)") }
        : undefined,
    );
    const result = await f.publish("timed-out-create-empty-lookup");
    const side = process.env.PROOF_SIDE === "base" ? "base" : "candidate";
    const code = result.status === "failed" ? result.code : null;
    if (process.env.OPENCLAW_PUBLICATION_PROOF === "1") {
      process.stdout.write(
        `PUBLICATION_PROOF_RESULT=${JSON.stringify({ side, status: result.status, code })}\n`,
      );
    }
    expect(f.pulls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "failed",
      code: side === "base" ? "github_rejected" : "unavailable",
      nextAction: expect.stringContaining("HTTP 504"),
    });
  });

  it("keeps a malformed create response pending when reconciliation is unavailable", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    let sentCreate = false;
    overrideCommands((args) => {
      if (sentCreate && args.some((arg) => arg.includes("pulls?head="))) {
        return {
          ...commandResult("", 1),
          stderr: Buffer.from("API rate limit exceeded (HTTP 403)"),
        };
      }
      if (args.includes("POST")) {
        sentCreate = true;
        return commandResult("{}");
      }
      return undefined;
    });
    expect(await f.publish("malformed-create-unavailable-lookup")).toMatchObject({
      status: "publishing",
    });
    expect(f.pulls).toHaveLength(0);
  });

  it("replays a failed first publication", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    f.github.refuseCreate = true;
    const failed = await f.publish("refused");
    expect(failed).toMatchObject({ status: "failed" });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    await patchSessionEntryCore(
      { agentId: "main", sessionKey: SESSION_KEY, storePath: f.session.storePath },
      () => ({ displayName: "A later title" }),
    );

    expect(await f.publish("refused")).toEqual(failed);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });

  it("never names a branch from a chat subject, channel or space", async () => {
    const group = { subject: "Private deal room", space: "acme-internal" };
    const f = await fallbackSession({
      ...group,
      chatType: "group",
      groupId: "deal-room",
      displayName: buildGroupDisplayName({
        provider: "slack",
        ...group,
        id: "deal-room",
        key: SESSION_KEY,
      }),
    });

    expect(await f.publish("unnamed")).toMatchObject({ status: "published", branch: FALLBACK });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${FALLBACK}`]);
  });

  it("opens a new PR on the same branch after the session's PR merged", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    expect(await f.publish("first")).toMatchObject({ status: "published", branch: READABLE });
    const first = f.pulls[0]!.url;
    f.github.merged.add(first);

    await f.write("after merge\n");
    const next = await f.publish("after-merge");
    expect(next).toMatchObject({ status: "published", branch: READABLE });
    expect(f.pulls).toEqual([
      { head: `openclaw:${READABLE}`, url: first },
      { head: `openclaw:${READABLE}`, url: expect.not.stringMatching(`^${first}$`) },
    ]);
    expect(f.session.read().worktree?.githubPullRequest).toMatchObject({
      url: f.pulls[1]!.url,
      head: { branch: READABLE },
      origin: "session-publication",
    });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });

  it("keeps a fallback branch that was already published", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    const base = await f.git("rev-parse", "HEAD");
    await f.git("push", f.remote, `${base}:refs/heads/${FALLBACK}`);

    expect(await f.publish("existing")).toMatchObject({ status: "published", branch: FALLBACK });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${FALLBACK}`]);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });

  it("keeps the fallback for an incognito session", async () => {
    const f = await fallbackSession({ displayName: TITLE, incognito: true });

    expect(await f.publish("incognito")).toMatchObject({ status: "published", branch: FALLBACK });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${FALLBACK}`]);
    expect(await f.recorded()).toEqual(UNCHANGED);
  });
});
