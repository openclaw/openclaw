import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRegistryWorktrees } from "../agents/worktrees/registry-read.js";
import { deleteRegistryWorktree } from "../agents/worktrees/registry.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createRealPublicationWorkspace } from "./github-publication-git.test-support.js";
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
import { recordPublishedSessionBranch } from "./session-worktree-binding.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

// Real Git against a local bare remote; only the GitHub REST API is simulated.
const mocks = githubPublicationTestMocks();
const WORKTREE_ID = "8a82bd5e-7c41-4f0e-9d2a-3b6f1c0e9a11";
const FALLBACK = "openclaw/crisp-shrimp-8a82bd";
const TITLE = "Fix the Publish button for renamed branches";
const READABLE = "openclaw/fix-the-publish-button-for-renamed-8a82bd";

async function fallbackSession(entry: { displayName?: string; incognito?: true }) {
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
        worktree: { id: WORKTREE_ID, branch: FALLBACK, repoRoot: "/repo" },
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
  const session = await persistPublicationTestSession();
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
  const github = { stopBeforeCreate: false, refuseCreate: false };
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
    const lookup = argv.find((arg) => arg.includes("pulls?head="));
    if (lookup) {
      const head = decodeURIComponent(/head=([^&]+)/u.exec(lookup)![1]!);
      return commandResult(
        JSON.stringify(
          pulls
            .filter((pull) => pull.head === head)
            .map((pull) => ({ html_url: pull.url, base: { ref: "main" } })),
        ),
      );
    }
    if (argv.includes("POST") && argv.some((arg) => arg.endsWith("/pulls"))) {
      if (github.stopBeforeCreate) {
        // The Gateway stops after the push, before GitHub sees the create request.
        github.stopBeforeCreate = false;
        throw Object.assign(new Error("Gateway stopping"), { name: "AbortError" });
      }
      if (github.refuseCreate) {
        return { ...commandResult("", 1), stderr: Buffer.from("gh: Validation Failed (HTTP 422)") };
      }
      const url = `https://github.com/openclaw/openclaw/pull/${pulls.length + 1}`;
      pulls.push({ head: (JSON.parse(input!) as { head: string }).head, url });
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
  });
  return {
    ...workspace,
    remote,
    remoteRefs,
    pulls,
    github,
    start,
    recorded,
    session,
    publish: (idempotencyKey: string) =>
      coordinator.requestForSessionV2({ agentId: "main", sessionKey: SESSION_KEY, idempotencyKey }),
    write: (text: string) => fs.writeFile(path.join(workspace.cwd, "artifact.txt"), text),
  };
}

describe("first publication of a generated fallback branch", () => {
  installGitHubPublicationTestHarness();

  it("publishes to the titled branch, records it, and keeps it on the next publication", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    // The Gateway method holds the session across the request and checks it afterwards.
    const { prepareGitHubPublicationSession } =
      await import("./github-publication-availability.js");
    using held = await prepareGitHubPublicationSession(SESSION_KEY, { agentId: "main" });

    expect(await f.publish("first")).toMatchObject({ status: "published", branch: READABLE });
    expect(() => held.readCurrent()).not.toThrow();
    expect(await f.remoteRefs()).toEqual([`refs/heads/${READABLE}`]);
    expect(await f.recorded()).toEqual({ registry: READABLE, session: READABLE });
    // Retirement and restore read refs/heads/<recorded branch>, so the checkout follows the name.
    expect(await f.git("symbolic-ref", "--short", "HEAD")).toBe(READABLE);
    expect(await f.git("branch", "--list", FALLBACK)).toBe("");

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
    expect(await f.recorded()).toEqual({ registry: READABLE, session: READABLE });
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
    expect(await f.recorded()).toEqual({ registry: READABLE, session: READABLE });
  });

  it("replays a failed first publication with its key", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    f.github.refuseCreate = true;
    const failed = await f.publish("refused");
    expect(failed).toMatchObject({ status: "failed" });
    await patchSessionEntryCore(
      { agentId: "main", sessionKey: SESSION_KEY, storePath: f.session.storePath },
      () => ({ displayName: "A later title" }),
    );

    expect(await f.publish("refused")).toEqual(failed);
    expect(await f.recorded()).toEqual({ registry: FALLBACK, session: FALLBACK });
  });

  it("leaves the registry name alone when the session binding cannot record it", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    const scope = { agentId: "main", sessionKey: SESSION_KEY, storePath: f.session.storePath };
    await patchSessionEntryCore(scope, (entry) => ({
      worktree: { ...entry.worktree!, branch: "openclaw/elsewhere" },
    }));
    const record = (await readRegistryWorktrees(process.env)).find(
      (row) => row.id === WORKTREE_ID,
    )!;

    await recordPublishedSessionBranch(scope, record, READABLE);

    expect(await f.recorded()).toEqual({ registry: FALLBACK, session: "openclaw/elsewhere" });
    expect(await f.git("symbolic-ref", "--short", "HEAD")).toBe(FALLBACK);
  });

  it("keeps a fallback branch that was already published", async () => {
    const f = await fallbackSession({ displayName: TITLE });
    const base = await f.git("rev-parse", "HEAD");
    await f.git("push", f.remote, `${base}:refs/heads/${FALLBACK}`);

    expect(await f.publish("existing")).toMatchObject({ status: "published", branch: FALLBACK });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${FALLBACK}`]);
    expect(await f.recorded()).toEqual({ registry: FALLBACK, session: FALLBACK });
  });

  it("keeps the fallback for an incognito session", async () => {
    const f = await fallbackSession({ displayName: TITLE, incognito: true });

    expect(await f.publish("incognito")).toMatchObject({ status: "published", branch: FALLBACK });
    expect(await f.remoteRefs()).toEqual([`refs/heads/${FALLBACK}`]);
    expect(await f.recorded()).toEqual({ registry: FALLBACK, session: FALLBACK });
  });
});
