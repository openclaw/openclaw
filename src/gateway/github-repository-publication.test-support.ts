import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, vi, type Mock } from "vitest";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { GitHubPublicationRecoveryPendingError } from "./github-publication-failure.js";
import {
  SESSION_ID,
  SESSION_KEY,
  commandResult,
  createTestGitHubPublicationCoordinator,
  githubPublicationTestMocks,
  persistPublicationTestSession,
  root,
} from "./github-publication.test-support.js";
import { REMOTE_GITHUB_PUBLICATION_SNAPSHOT_JS } from "./github-repository-publication-snapshot.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { stageSessionRepositoryCheckpoint } from "./worker-environments/session-repository-checkpoints.js";
import type { SessionRepositoryCheckpointPayload } from "./worker-environments/session-repository-checkpoints.js";
import { captureWorkspaceManifest } from "./worker-environments/workspace-manifest-worker.js";
import { serializeWorkerWorkspaceManifest } from "./worker-environments/workspace-manifest.js";

const mocks = githubPublicationTestMocks();
export const repositoryPublicationTestUrl = "https://github.com/owner/repository/pull/1";
export function observeRepositoryCommands(observe: (args: string[]) => void | Promise<void>) {
  const transport = mocks.runCommand.getMockImplementation()!;
  mocks.runCommand.mockImplementation(async (args: string[], options) => {
    const result = await transport(args, options);
    await observe(args);
    return result;
  });
}
const jsonResult = (value: unknown, code = 0) => commandResult(JSON.stringify(value), code);
type PullRequest = Record<"url" | "state" | "body" | "headSha" | "headRef" | "baseRef", string> & {
  userId: number;
};

export type RepositoryPublicationSourceHistory = (
  baseCommit: string,
  baseTree: string,
  git: (args: string[], input?: string | Buffer) => string,
) => string;

const { runCommandBuffered: realRunCommand } =
  await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");

/**
 * A repository-workspace session whose GitHub repository is a local bare remote. Publication runs
 * real Git against it; only the GitHub REST API is simulated.
 */
export async function createRepositoryPublicationFixture(
  checkpoint: Mock,
  requestedRef?: string | { kind: "commit" },
  session = { sessionId: SESSION_ID, sessionKey: SESSION_KEY },
  baseFiles: Record<string, string> = {},
  initialCheckpoint = true,
  sourceHistory?: RepositoryPublicationSourceHistory,
  /** Stage checkpoints the way a worker hands them off, from a real cloud checkout. */
  workerHandoff = false,
) {
  // The fixture's own object store builds history and checkpoints; the remote receives only the
  // base branch, so every published object must come from the publication itself.
  const objects = await fs.mkdtemp(path.join(root, "fixture-objects-"));
  const remote = await fs.mkdtemp(path.join(root, "fixture-github-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_CONFIG_COUNT: "0",
    GIT_AUTHOR_NAME: "Publication Fixture",
    GIT_AUTHOR_EMAIL: "publication@example.test",
    GIT_COMMITTER_NAME: "Publication Fixture",
    GIT_COMMITTER_EMAIL: "publication@example.test",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  const gitIn = (cwd: string) => (args: string[], input?: string | Buffer) =>
    execFileSync("git", args, { cwd, input, encoding: "utf8", env }).trim();
  const git = gitIn(objects);
  const remoteGit = gitIn(remote);
  git(["init", "--bare", "--quiet", "--initial-branch=main", "--object-format=sha1"]);
  remoteGit(["init", "--bare", "--quiet", "--initial-branch=main", "--object-format=sha1"]);
  // GitHub serves blob-less clones and fetches by object id.
  remoteGit(["config", "uploadpack.allowFilter", "true"]);
  remoteGit(["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const writeTree = (
    base: string,
    entries: Array<{ path: string; mode: string; sha: string | null }>,
  ) => {
    git(["read-tree", base]);
    git(
      ["update-index", "-z", "--index-info"],
      entries
        .map(
          (entry) =>
            `${entry.sha === null ? "0" : entry.mode} ${entry.sha ?? "0".repeat(40)}\t${entry.path}\0`,
        )
        .join(""),
    );
    return git(["write-tree"]);
  };
  const emptyTree = git(["mktree"], "");
  const initialTree = writeTree(
    emptyTree,
    Object.entries(baseFiles).map(([file, content]) => ({
      path: file,
      mode: "100644",
      sha: git(["hash-object", "-w", "--stdin"], content),
    })),
  );
  const baseParent = Object.keys(baseFiles).length
    ? git(["commit-tree", emptyTree], "fixture prior base\n")
    : undefined;
  const initialCommit = git(
    ["commit-tree", initialTree, ...(baseParent ? ["-p", baseParent] : [])],
    "fixture base\n",
  );
  const baseCommit = sourceHistory?.(initialCommit, initialTree, git) ?? initialCommit;
  const baseTree = git(["rev-parse", baseCommit + "^{tree}"]);
  git(["push", "-q", remote, `${baseCommit}:refs/heads/main`, `${baseCommit}:refs/heads/topic`]);
  const sourceRef = typeof requestedRef === "string" ? requestedRef : requestedRef && baseCommit;
  const store = getSessionRepositoryWorkspaceStore();
  let workspace = await store.create({
    agentId: "main",
    sessionKey: session.sessionKey,
    url: "https://github.com/owner/repository.git",
    requestedRef: sourceRef,
    assertCurrent: () => {},
  });
  const cloud = await fs.mkdtemp(path.join(root, "fixture-cloud-"));
  const baseManifest = workerHandoff
    ? await (async () => {
        gitIn(root)(["clone", "-q", remote, cloud]);
        gitIn(cloud)(["checkout", "-q", "--detach", baseCommit]);
        return await captureWorkspaceManifest({ root: cloud, baseCommit });
      })()
    : undefined;
  workspace = await store.bindBase({
    workspaceId: workspace.workspaceId,
    expectedRevision: workspace.revision,
    baseCommit,
    baseManifestHash: baseManifest?.manifestRef ?? "sha256:" + "1".repeat(64),
    assertCurrent: () => {},
  });
  /** Edits the cloud checkout and stages it with the worker's own snapshot program. */
  const stageWorkerCheckpoint = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(cloud, file)), { recursive: true });
      await fs.writeFile(path.join(cloud, file), content);
    }
    const publication = await fs.mkdtemp(path.join(root, "fixture-handoff-"));
    const digest = execFileSync(
      process.execPath,
      ["-e", REMOTE_GITHUB_PUBLICATION_SNAPSHOT_JS, cloud, baseCommit, publication],
      { env, encoding: "utf8" },
    ).trim();
    const current = await captureWorkspaceManifest({ root: cloud, baseCommit });
    const latest = (await store.get(workspace.workspaceId))!;
    const staged = await stageSessionRepositoryCheckpoint({
      workspaceId: workspace.workspaceId,
      expectedRevision: latest.revision,
      stagingRoot: cloud,
      baseManifestRaw: serializeWorkerWorkspaceManifest(baseManifest!.manifest),
      currentManifestRaw: serializeWorkerWorkspaceManifest(current.manifest),
      baseManifestRef: baseManifest!.manifestRef,
      currentManifestRef: current.manifestRef,
      publicationStagingRoot: publication,
      publicationDigest: digest,
      assertCurrent: () => {},
    });
    workspace = await staged.publish();
    return staged.checkpointRef;
  };
  const original = mocks.loadSession.getMockImplementation()!;
  mocks.loadSession.mockImplementation((key: string) => {
    const loaded = original(key);
    return key === session.sessionKey
      ? {
          ...loaded,
          entry: { sessionId: session.sessionId, repositoryWorkspaceId: workspace.workspaceId },
        }
      : loaded;
  });
  const sessionOwner = await persistPublicationTestSession(session.sessionKey);
  const payloads = new Map<string, { publicationStagingRoot: string; publicationDigest: string }>();
  const capture = async (
    content: string | null,
    suffix: string,
    changes: Record<string, string | null> = {},
    accept = true,
  ) => {
    const bytes = Buffer.from(content ?? "");
    const sha = git(["hash-object", "--stdin"], bytes);
    const publicationStagingRoot = path.join(root, workspace.workspaceId, "checkpoint-" + suffix);
    await fs.mkdir(path.join(publicationStagingRoot, "blobs"), { recursive: true });
    const entries = await Promise.all(
      Object.entries({
        ...(content === null ? {} : { "counter.txt": content }),
        ...changes,
      }).map(async ([file, value]) => {
        const object = value === null ? null : git(["hash-object", "-w", "--stdin"], value);
        if (object) {
          await fs.writeFile(path.join(publicationStagingRoot, "blobs", object), value!);
        }
        return { path: file, mode: "100644", sha: object };
      }),
    );
    const workspaceTree = writeTree(baseTree, entries);
    const raw = JSON.stringify({ version: 1, baseCommit, baseTree, workspaceTree, entries });
    await fs.writeFile(path.join(publicationStagingRoot, "snapshot.json"), raw);
    const publicationDigest = "sha256:" + createHash("sha256").update(raw).digest("hex");
    const ref = "refs/openclaw/worker-results/" + suffix;
    payloads.set(ref, { publicationStagingRoot, publicationDigest });
    if (accept) {
      workspace = await store.acceptCheckpoint({
        workspaceId: workspace.workspaceId,
        expectedRevision: workspace.revision,
        checkpointRef: ref,
        manifestHash: "sha256:" + createHash("sha256").update(suffix).digest("hex"),
        assertCurrent: () => {},
      });
    }
    return { ref, sha, workspaceTree };
  };
  const first = await capture("accepted first\n", "first", {}, initialCheckpoint && !workerHandoff);
  checkpoint.mockReset();
  checkpoint.mockImplementation(
    async (
      request: { workspaceId: string; checkpointRef: string },
      use: (payload: Partial<SessionRepositoryCheckpointPayload>) => Promise<unknown>,
    ) => {
      expect(request.workspaceId).toBe(workspace.workspaceId);
      const payload = payloads.get(request.checkpointRef);
      if (!payload) {
        throw new Error("Unknown checkpoint ref");
      }
      return await use(payload);
    },
  );
  const branchRef = () => "refs/heads/" + workspace.branch;
  const runtime = {
    /** The session branch on the remote, or null when it does not exist. */
    get head(): string | null {
      try {
        return remoteGit(["rev-parse", "--verify", "-q", branchRef()]) || null;
      } catch {
        return null;
      }
    },
    set head(value: string | null) {
      if (value) {
        git(["push", "-q", "-f", remote, `${value}:${branchRef()}`]);
      } else {
        remoteGit(["update-ref", "-d", branchRef()]);
      }
    },
    pr: null as PullRequest | null,
    accountId: 42,
    interruptPush: false,
    /** The push lands but its response is lost. */
    losePushResponse: false,
    closePullRequest: false,
    afterPush: () => {},
    effects: [] as string[],
  };
  const upstream = "https://github.com/owner/repository.git";
  mocks.runCommand.mockImplementation(
    async (args: string[], options: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {}) => {
      if (args[0] === "git") {
        const mapped = args.map((arg) => (arg === upstream ? pathToFileURL(remote).href : arg));
        const result = await realRunCommand(mapped, options as never);
        if (mapped.includes("push") && result.code === 0) {
          runtime.effects.push("push");
          if (runtime.pr) {
            runtime.pr.headSha = runtime.head!;
          }
          runtime.afterPush();
          if (runtime.interruptPush) {
            // The Gateway stops after the push lands; the receipt stays pending for restart.
            runtime.interruptPush = false;
            throw new GitHubPublicationRecoveryPendingError("Synthetic Gateway stop after push");
          }
          if (runtime.losePushResponse) {
            runtime.losePushResponse = false;
            return {
              ...commandResult("", 128),
              stderr: Buffer.from("fatal: the remote end hung up unexpectedly\n"),
            };
          }
        }
        return result;
      }
      if (args[0] === "gh" && args[1] === "auth" && args[2] === "token") {
        return commandResult("synthetic-publication-token");
      }
      if (args[0] !== "gh") {
        throw new Error("Unexpected publication command " + args[0]);
      }
      const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
      const body = options.input ? JSON.parse(String(options.input)) : undefined;
      if (endpoint === "repos/owner/repository") {
        return jsonResult({
          full_name: "owner/repository",
          fork: false,
          default_branch: "main",
          node_id: "repository-node",
        });
      }
      if (endpoint.startsWith("repos/owner/repository/git/ref/heads/")) {
        const branch = decodeURIComponent(endpoint.split("/git/ref/heads/")[1]!);
        return jsonResult({
          ref: "refs/heads/" + branch,
          sha: remoteGit(["rev-parse", "refs/heads/" + branch]),
        });
      }
      if (endpoint.startsWith("repos/owner/repository/pulls?head=")) {
        const head = decodeURIComponent(/head=([^&]+)/u.exec(endpoint)![1]!);
        const open =
          runtime.pr?.state === "open" && head === "owner:" + runtime.pr.headRef
            ? runtime.pr
            : null;
        return jsonResult(open ? [{ html_url: open.url }] : []);
      }
      if (endpoint === "repos/owner/repository/pulls/1" && runtime.pr) {
        return jsonResult({
          html_url: runtime.pr.url,
          number: 1,
          user: { id: runtime.pr.userId },
          state: runtime.pr.state,
          body: runtime.pr.body,
          head: {
            sha: runtime.pr.headSha,
            ref: runtime.pr.headRef,
            repo: { full_name: "owner/repository" },
          },
          base: { ref: runtime.pr.baseRef, repo: { full_name: "owner/repository" } },
        });
      }
      if (endpoint === "repos/owner/repository/pulls" && args.includes("POST")) {
        runtime.effects.push("pull_request");
        runtime.pr = {
          url: repositoryPublicationTestUrl,
          userId: runtime.accountId,
          state: runtime.closePullRequest ? "closed" : "open",
          body: body.body,
          headSha: runtime.head!,
          headRef: workspace.branch,
          baseRef: body.base,
        };
        return jsonResult(
          { html_url: repositoryPublicationTestUrl },
          runtime.closePullRequest ? 1 : 0,
        );
      }
      throw new Error("Unexpected GitHub endpoint " + endpoint);
    },
  );
  const placements = createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() });
  const coordinator = createTestGitHubPublicationCoordinator({ placements });
  return {
    remote,
    git,
    remoteGit,
    stageWorkerCheckpoint,
    baseCommit,
    baseTree,
    runtime,
    capture,
    first,
    workspace,
    placements,
    closeSession: async (kind: "archive" | "reset" | "move") => {
      if (kind === "reset") {
        await sessionOwner.reset(placements);
      } else {
        await patchSessionEntryCore(
          {
            agentId: "main",
            sessionKey: session.sessionKey,
            storePath: sessionOwner.storePath,
          },
          kind === "archive"
            ? () => ({ archivedAt: Date.now() })
            : (current) => ({ ...current, repositoryWorkspaceId: undefined }),
          { replaceEntry: kind === "move" },
        );
      }
    },
    coordinator,
    publish(
      idempotencyKey: string,
      options: Partial<Parameters<typeof coordinator.requestForSessionV2>[0]> = {},
    ) {
      return coordinator.requestForSessionV2({
        agentId: "main",
        sessionKey: session.sessionKey,
        idempotencyKey,
        ...options,
      });
    },
  };
}
