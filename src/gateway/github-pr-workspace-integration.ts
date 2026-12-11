import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeTextAtomic } from "@openclaw/fs-safe/atomic";
import type {
  SessionGitHubActionParams,
  SessionGitHubPullRequestInspectResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { resolveGitCoauthorAttribution } from "../agents/git-coauthor-attribution.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import {
  withWorktreeGitConfig,
  type WorktreeGitPolicy,
} from "../agents/worktrees/checkout-git-config.js";
import { isEmptyWorktreeSource } from "../agents/worktrees/empty-source.js";
import { resolveGitMetadataPath, runGit } from "../agents/worktrees/git.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import { gitNullConfigPath } from "../infra/git-exec.js";
import {
  currentGitHubPublicationConfig,
  prepareGitHubPublicationRepositoryIdentity,
} from "./github-publication-availability.js";
import { parseGitHubPublicationBaseBranch } from "./github-publication-base.js";
import {
  assertSafeGitPublicationWorkspace,
  captureSettledGitHubPublicationWorkspaceSnapshot,
  createGitHubPublicationCommandRunner,
  readGitHubPublicationBaseSha,
  requireGitHubPublicationCommit,
} from "./github-publication-git-transport.js";
import { parseGitHubRemoteUrl } from "./github-remote.js";
import type { ProjectRequester } from "./project-access.js";
import { resolvePullRequestProjectSource } from "./session-project-source.js";
import { withLocalWorkspaceProjection } from "./worker-environments/local-workspace-projection.js";
import type { LocalWorkspaceOwner } from "./worker-environments/local-workspace-types.js";
import { prepareWorkerWorkspaceGitPack } from "./worker-environments/workspace-git-base.js";
import { prepareWorkspaceBaseRefresh } from "./worker-environments/workspace-manifest-worker.js";
import { MAX_RECONCILIATION_PACK_BYTES } from "./worker-environments/workspace-manifest.js";
import { localWorkspaceBaseRefreshRef } from "./worker-environments/workspace-result-inventory.js";
import {
  deleteStagedWorkerWorkspaceResult,
  workerWorkspaceResultStaging,
} from "./worker-environments/workspace-result-staging.js";

/**
 * Host-side source integration for a sandboxed managed workspace.
 *
 * The Gateway fetches the selected commit into the host repository with the publisher's
 * credentials (they never enter the sandbox), merges with object-level Git under a trusted
 * config view (no repository hooks, fsmonitor or workspace config), and hands the resulting
 * files to the workspace owner, which applies them to the host worktree and the sandbox.
 * Conflicts stay in the files for the agent; the host's MERGE_HEAD records the pending
 * integration, and its files were applied once the workspace base commit matches it.
 */

export type PreparationParams = Extract<
  SessionGitHubActionParams,
  { action: "prepare_pr" | "refresh_base" }
>;
type PullRequest = SessionGitHubPullRequestInspectResult;
type ProjectionState = Parameters<Parameters<typeof withLocalWorkspaceProjection>[1]>[0];
export type PreparationWorkspace = {
  owner: LocalWorkspaceOwner;
  identity: PreparedGitHubPublicationIdentity;
  sandbox: SandboxContext;
  storePath: string;
  signal?: AbortSignal;
};

const PRISTINE_ERROR =
  "This workspace has existing dirty, untracked, or unpublished work. Keep or finish that work separately before preparing this PR; no PR source was applied.";
const STAGED_ERROR =
  "Commit the staged changes in files that also have unstaged changes before refreshing this PR; its existing files and index were preserved.";

export async function refreshWorkspaceBase(
  workspace: PreparationWorkspace,
  params: PreparationParams,
  target: { repository: string; branch: string; host: string },
  record?: (baseCommit: string) => Promise<void>,
) {
  // A retry finishes its already accepted base, even after the target advances.
  const baseCommit =
    (await readPendingIntegration(workspace.owner)) ??
    (await readGitHubPublicationBaseSha(
      createGitHubPublicationCommandRunner().run,
      target.repository,
      target.branch,
      target.host,
      workspace.identity.env,
    ));
  await fetchCommits(workspace, target.repository, target.host, baseCommit, true);
  const integration = await integrate(workspace, {
    action: "refresh_base",
    source: baseCommit,
    conflictsResolved: params.conflictsResolved,
    expected: params.action === "refresh_base" ? params.baseCommit : undefined,
    message: `Merge selected base ${target.branch}`,
    beforeApply: record && (() => record(baseCommit)),
  });
  const result = {
    status: integration.status,
    repository: target.repository,
    baseBranch: target.branch,
    baseCommit,
    changedPaths: integration.changedPaths,
    conflictPaths: integration.conflictPaths,
  };
  if (integration.status === "conflicts") {
    return result;
  }
  await record?.(baseCommit);
  return {
    ...result,
    review: await installReviewBase(workspace, baseCommit, integration.status !== "current"),
  };
}

export async function prepareWorkspacePullRequest(
  workspace: PreparationWorkspace,
  params: PreparationParams,
  input: {
    pr: PullRequest & { head: NonNullable<PullRequest["head"]> };
    binding?: SessionGitHubPullRequestBinding;
    origin?: SessionGitHubPullRequestBinding["origin"];
    publishedHeadCommit?: string;
    requester: ProjectRequester;
  },
) {
  const { owner, identity, signal } = workspace;
  const { pr, binding } = input;
  const cwd = owner.worktree.path;
  const pending = await readPendingIntegration(owner);
  const pendingImport = binding !== undefined && binding.preparedHeadCommit !== binding.head.commit;
  if (pending && !pendingImport) {
    throw new Error(
      "Workspace base integration is pending. Finish refresh_base before preparing a PR; saved work was preserved.",
    );
  }
  // A PR this conversation published continues from its published head, so commits
  // another writer appended merge into the saved work like any advanced PR head.
  const preparedHead = binding ? binding.preparedHeadCommit : input.publishedHeadCommit;
  // Finish an accepted head before admitting a newer one, including after a restart.
  const head = pendingImport ? binding.head : pr.head;
  let baseCommit = pr.base.commit;
  if (binding && binding.base.branch === pr.base.branch && binding.base.commit !== baseCommit) {
    // GitHub can serve a stale base after refresh_base advanced the binding; read the live branch.
    baseCommit = await readGitHubPublicationBaseSha(
      createGitHubPublicationCommandRunner().run,
      pr.base.repository,
      pr.base.branch,
      pr.host,
      identity.env,
    );
  }
  const next: SessionGitHubPullRequestBinding = {
    url: pr.url,
    host: pr.host,
    number: pr.number,
    base: { ...structuredClone(pr.base), commit: baseCommit },
    head: structuredClone(head),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(preparedHead ? { preparedHeadCommit: preparedHead } : {}),
  };
  const initial = preparedHead === undefined;
  const emptySource = await isEmptyWorktreeSource({
    env: owner.env ?? process.env,
    ownerId: owner.sessionKey,
    repoRoot: owner.worktree.repoRoot,
    signal,
    commitGuard: () => signal?.throwIfAborted(),
  });
  const origin = emptySource
    ? undefined
    : parseGitHubRemoteUrl(
        (
          await prepareGitHubPublicationRepositoryIdentity({
            worktree: owner.worktree,
            assertCurrent: () => {},
          })
        ).originUrl,
        pr.host,
      );
  const originRepository = origin && `${origin.owner}/${origin.repo}`;
  if (
    !emptySource &&
    ![pr.base.repository, pr.head.repository].some(
      (name) => name.toLowerCase() === originRepository?.toLowerCase(),
    )
  ) {
    throw new Error(
      "This workspace belongs to another repository. Its existing files and history were preserved.",
    );
  }
  if (emptySource && initial && !pending) {
    // A cold full-history fetch into an empty workspace can exceed the execution limit.
    const project = await resolvePullRequestProjectSource(currentGitHubPublicationConfig(), {
      host: pr.host,
      repository: pr.base.repository,
      requester: input.requester,
    });
    const history = await runGit(
      cwd,
      [
        "for-each-ref",
        "--count=1",
        "--format=%(objectname)",
        "refs/openclaw/fetched/",
        "refs/remotes/",
      ],
      { env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } },
    );
    if (project && (history.code !== 0 || !history.stdout.trim())) {
      throw new Error(
        `This empty workspace has no history for ${pr.base.repository}. Start a new session using project ${project.id} and retry prepare_pr there to reuse its shared history. Existing files were preserved; repeating this cold fetch can exceed the execution limit.`,
      );
    }
  }
  await fetchCommits(workspace, head.repository, pr.host, head.commit, true);
  await fetchCommits(workspace, pr.base.repository, pr.host, baseCommit, false);
  if (initial && !pending) {
    // The initial import replaces the files; only published or empty history is disposable.
    const current = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    const publishedIn = async (...candidates: string[]) => {
      for (const candidate of candidates) {
        if ((await runGit(cwd, ["merge-base", "--is-ancestor", current, candidate])).code === 0) {
          return true;
        }
      }
      return false;
    };
    // HEAD at the PR head is an import interrupted before recording completion.
    let disposable =
      current === head.commit ||
      (emptySource
        ? current === (await runGit(cwd, ["rev-parse", "refs/heads/main"])).stdout.trim()
        : await publishedIn(baseCommit, head.commit));
    const projectBranch = parseGitHubPublicationBaseBranch(owner.worktree.baseRef, "");
    if (!disposable && originRepository && projectBranch) {
      // The selected project can be newer than the PR base; verify its recorded branch.
      const published = await readGitHubPublicationBaseSha(
        createGitHubPublicationCommandRunner().run,
        originRepository,
        projectBranch,
        pr.host,
        identity.env,
      );
      await fetchCommits(workspace, originRepository, pr.host, published, false);
      disposable = await publishedIn(published);
    }
    if (!disposable) {
      throw new Error(PRISTINE_ERROR);
    }
  }
  const unchanged = !initial && !pending && preparedHead === head.commit;
  const integration = unchanged
    ? { status: "current" as const, changedPaths: [], conflictPaths: [] }
    : await integrate(workspace, {
        action: "prepare_pr",
        source: head.commit,
        initial,
        conflictsResolved: params.conflictsResolved,
        expected: params.action === "prepare_pr" ? params.expectedHeadCommit : undefined,
        message: `Merge PR head ${head.branch}`,
        beforeApply: () => writeBinding(workspace, next),
      });
  const result = {
    status: integration.status === "conflicts" ? ("conflicts" as const) : ("prepared" as const),
    url: pr.url,
    headCommit: head.commit,
    headChanged: head.commit !== pr.head.commit,
    changedPaths: integration.changedPaths,
    conflictPaths: integration.conflictPaths,
  };
  if (integration.status === "conflicts") {
    return result;
  }
  const prepared = { ...next, preparedHeadCommit: head.commit };
  // A retry cannot repeat an initial import's pristine check, so it records completion first;
  // its missing review base restages on retry. A later head records completion after the
  // review install, so a retry restages through an already integrated ("current") head.
  if (initial) {
    await writeBinding(workspace, prepared);
  }
  // Review from the common ancestor, so an older PR head does not show newer base work as deleted.
  const reviewBase = (await runGit(cwd, ["merge-base", "HEAD", baseCommit])).stdout.trim();
  await fetchCommits(workspace, pr.base.repository, pr.host, reviewBase, true);
  const review = await installReviewBase(workspace, reviewBase, !unchanged);
  if (!initial) {
    await writeBinding(workspace, prepared);
  }
  return { ...result, review };
}

/**
 * Merge `source` into the workspace. The pending integration is the host's MERGE_HEAD;
 * its files were applied once the workspace's base commit matches it.
 */
async function integrate(
  workspace: PreparationWorkspace,
  input: {
    action: "prepare_pr" | "refresh_base";
    source: string;
    initial?: boolean;
    conflictsResolved?: boolean;
    expected?: string;
    message: string;
    beforeApply?: () => Promise<void>;
  },
): Promise<{
  status: "current" | "refreshed" | "conflicts";
  changedPaths: string[];
  conflictPaths: string[];
}> {
  const { owner, identity, signal } = workspace;
  const { action, source } = input;
  const cwd = owner.worktree.path;
  // The guest's Git is read inside the sandbox, never by the host, and only to refuse.
  const guest = await readSandboxGitState(workspace);
  const hostHead = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  if (
    input.initial &&
    hostHead !== source &&
    (guest.dirty || guest.head !== hostHead) &&
    !(await readPendingIntegration(owner))
  ) {
    // Refuse before the lease synchronizes guest edits into the host worktree. A host HEAD
    // already at the source is an interrupted import; the lease confirms it below.
    throw new Error(PRISTINE_ERROR);
  }
  const attribution = await resolveGitCoauthorAttribution({
    agentId: owner.agentId,
    sessionId: owner.sessionId,
    sessionKey: owner.sessionKey,
    config: currentGitHubPublicationConfig(),
    excludeAccountId: identity.account.accountId,
  });
  const message = (subject: string) =>
    [subject, ...(attribution?.trailers.length ? ["", ...attribution.trailers] : [])].join("\n");
  const email = `${identity.account.accountId}+${identity.account.login}@users.noreply.github.com`;
  const env = {
    GIT_AUTHOR_NAME: identity.account.login,
    GIT_COMMITTER_NAME: identity.account.login,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_EMAIL: email,
  };
  await assertSafeGitPublicationWorkspace(cwd, createGitHubPublicationCommandRunner().run);
  return await withLocalWorkspaceProjection(owner, async (state) => {
    // Bring guest edits into the host worktree before reading it.
    await state.settle();
    await state.synchronize("canonical");
    return await withWorktreeGitConfig(cwd, true, { signal }, async (policy) => {
      const git = (args: string[]) => policy.require(cwd, args, { env });
      const probe = (args: string[]) => policy.run(cwd, args, { env });
      const snapshot = async () =>
        (
          await captureSettledGitHubPublicationWorkspaceSnapshot(
            { cwd },
            policy,
            await state.canonicalPaths(),
          )
        ).workspaceTree;
      let pending: string | undefined =
        (await probe(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).stdout.trim() ||
        undefined;
      if (pending && pending !== source) {
        throw new Error(
          `Another source integration is pending. Finish it before ${action}; saved work was preserved.`,
        );
      }
      if (pending && state.current().base_commit !== pending) {
        // Interrupted before its files were applied: start this integration again.
        await git(["merge", "--quit"]);
        pending = undefined;
      }
      if (input.conflictsResolved && (!pending || input.expected !== pending)) {
        throw new Error(
          `The pending source integration changed; call ${action} again and resolve its returned conflicts.`,
        );
      }
      if (!pending && input.expected) {
        throw new Error(
          "The expected commit acknowledges an existing conflict; it cannot select a source.",
        );
      }
      let head = await git(["rev-parse", "HEAD"]);
      // The Gateway stages the entries of its last integration commit. A staged entry that
      // differs from them is guest index-only work, which restaging would lose; an uncommitted
      // edit beside it is not.
      const unmatched = async (commit: string, staged: typeof guest.partiallyStaged) => {
        if (!staged.length) {
          return staged;
        }
        const listed = await git([
          "ls-tree",
          "-z",
          commit,
          "--",
          ...staged.map(({ path }) => `:(literal)${path}`),
        ]);
        const entries = new Map<string, string>();
        for (const line of listed.split("\0").filter(Boolean)) {
          const tab = line.indexOf("\t");
          const [mode, , oid] = line.slice(0, tab).split(" ");
          entries.set(line.slice(tab + 1), `${mode} ${oid}`);
        }
        return staged.filter(({ path, entry }) => entries.get(path) !== entry);
      };
      let indexOnly = await unmatched(head, guest.partiallyStaged);
      // A pending HEAD may be the workspace save commit; the guest index holds its parent's entries.
      if (
        pending &&
        indexOnly.length &&
        (await probe(["rev-parse", "--verify", "--quiet", `${head}^`])).code === 0
      ) {
        indexOnly = await unmatched(`${head}^`, indexOnly);
      }
      const indexOnlyWork = indexOnly.length > 0;
      if (!pending) {
        // A restart after an initial import installed the source, but before its completion
        // was recorded, leaves host HEAD and the projection at the source. That import is
        // current; the caller records it and restages, keeping later guest edits.
        const recovered = head === source && state.current().base_commit === source;
        if (input.initial && !recovered) {
          const headTree = await git(["rev-parse", "HEAD^{tree}"]);
          if ((await snapshot()) !== headTree || guest.head !== head || guest.dirty) {
            throw new Error(PRISTINE_ERROR);
          }
        } else {
          if ((await probe(["merge-base", "--is-ancestor", source, "HEAD"])).code === 0) {
            return { status: "current", changedPaths: [], conflictPaths: [] };
          }
          if (indexOnlyWork) {
            throw new Error(STAGED_ERROR);
          }
          const workspaceTree = await snapshot();
          if (workspaceTree !== (await git(["rev-parse", "HEAD^{tree}"]))) {
            // Save the workspace as a commit so the merge includes it; commit-tree runs no hooks.
            const saved = await git([
              "commit-tree",
              workspaceTree,
              "-p",
              head,
              "-m",
              message(`Save workspace before ${action}`),
            ]);
            await git(["update-ref", "HEAD", saved, head]);
            head = saved;
          }
        }
      }
      const merged = input.initial
        ? { code: 0, stdout: await git(["rev-parse", `${source}^{tree}`]) }
        : await probe(["merge-tree", "--write-tree", "--name-only", "-z", head, source]);
      if (merged.code !== 0 && merged.code !== 1) {
        throw new Error(
          `The selected source could not be integrated; retry ${action}. Saved work was preserved.`,
        );
      }
      const [tree = "", ...fields] = merged.stdout.split("\0");
      const conflictPaths = merged.code === 1 ? fields.slice(0, fields.indexOf("")) : [];
      const changedPaths = (
        await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", head, tree])
      )
        .split("\0")
        .filter(Boolean);
      // Completing a pending integration restages the workspace.
      if (pending && indexOnlyWork) {
        throw new Error(STAGED_ERROR);
      }
      if (!pending) {
        await applyTree(owner, state, policy, {
          head,
          tree,
          source,
          action,
          beforeApply: input.beforeApply,
        });
      }
      if (conflictPaths.length && !input.conflictsResolved) {
        return { status: "conflicts", changedPaths, conflictPaths };
      }
      let resolved = tree;
      if (conflictPaths.length) {
        resolved = await snapshot();
        const markers = await probe(["diff", "--check", head, resolved, "--", ...conflictPaths]);
        if (markers.stdout.includes("conflict marker")) {
          throw new Error(
            `Conflict markers remain. Resolve the reported files, then repeat ${action} with conflictsResolved and the same returned commit before tests and Auto Review.`,
          );
        }
      }
      const commit = input.initial
        ? source
        : await git([
            "commit-tree",
            resolved,
            "-p",
            head,
            "-p",
            source,
            "-m",
            message(input.message),
          ]);
      await git(["update-ref", "HEAD", commit, head]);
      await git(["read-tree", "HEAD"]);
      await git(["merge", "--quit"]);
      return { status: "refreshed", changedPaths, conflictPaths: [] };
    });
  });
}

/** Stage the merged tree; the workspace owner applies it to the host worktree and the sandbox. */
async function applyTree(
  owner: LocalWorkspaceOwner,
  state: ProjectionState,
  policy: WorktreeGitPolicy,
  input: {
    head: string;
    tree: string;
    source: string;
    action: PreparationParams["action"];
    beforeApply?: () => Promise<void>;
  },
) {
  const cwd = owner.worktree.path;
  const stagedRef = localWorkspaceBaseRefreshRef(
    createHash("sha256").update(owner.worktree.id).digest("hex"),
  );
  // Settlement finished reserved transfers; this lease owns the one remaining slot.
  await deleteStagedWorkerWorkspaceResult({
    root: cwd,
    stagedResultRef: stagedRef,
    assertCurrent: () => {},
    workerAuthority: state.workerAuthority,
  });
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pr-workspace-"));
  try {
    const baseline = await state.baselineDocument();
    const current = await prepareWorkspaceBaseRefresh({
      root: cwd,
      beforeTree: input.head,
      afterTree: input.tree,
      temporaryRoot: temporary,
      baseCommit: input.source,
      baseRaw: baseline.rawManifest,
      baseRef: baseline.manifestRef,
      buildCacheInputs: await state.buildCacheInputs(),
      action: input.action,
    });
    await workerWorkspaceResultStaging.stageWorkerWorkspaceResult({
      root: cwd,
      stagingRoot: path.join(temporary, "after"),
      stagedResultRef: stagedRef,
      baseManifestRef: baseline.manifestRef,
      baseManifestRaw: baseline.rawManifest,
      currentManifestRef: current.manifestRef,
      currentManifestRaw: current.rawManifest,
      buildCacheInputs: current.buildCacheInputs,
      assertCurrent: () => {},
      workerAuthority: state.workerAuthority,
    });
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
  // Record the accepted source only once its result fits the workspace limits.
  await input.beforeApply?.();
  // ORIG_HEAD keeps the pre-integration commit reachable for manual recovery.
  await policy.require(cwd, ["update-ref", "ORIG_HEAD", input.head]);
  // MERGE_HEAD is a native pseudoref; Git rejects updating it through update-ref.
  await writeTextAtomic(await resolveGitMetadataPath(cwd, "MERGE_HEAD"), input.source, {
    mode: 0o600,
    trailingNewline: true,
  });
  await state.applyBaseRefresh(stagedRef);
  await policy.require(cwd, ["read-tree", input.tree]);
}

async function readPendingIntegration(owner: LocalWorkspaceOwner) {
  const merge = await runGit(owner.worktree.path, [
    "rev-parse",
    "--verify",
    "--quiet",
    "MERGE_HEAD",
  ]);
  if (merge.code !== 0 && merge.code !== 1) {
    throw new Error("Workspace base integration state is unavailable.");
  }
  return merge.stdout.trim() || undefined;
}

/**
 * Fetch a commit with the publisher's credentials into the host repository. With
 * `contents`, also hydrate the commit's merge bases with HEAD (and their own common
 * ancestors), so object-level merges never need a lazy fetch.
 */
async function fetchCommits(
  workspace: PreparationWorkspace,
  repository: string,
  host: string,
  commit: string,
  contents: boolean,
) {
  const cwd = workspace.owner.worktree.path;
  const { run } = createGitHubPublicationCommandRunner(() => workspace.signal?.throwIfAborted());
  const env = {
    ...workspace.identity.env,
    GIT_CONFIG_GLOBAL: gitNullConfigPath(),
    GIT_CONFIG_SYSTEM: gitNullConfigPath(),
  };
  const fetch = (sha: string) =>
    requireGitHubPublicationCommit(
      run,
      repository,
      sha,
      host,
      cwd,
      env,
      `The selected source could not be fetched from ${repository}; retry.`,
      { contents },
    );
  await fetch(commit);
  if (!contents) {
    return;
  }
  const mergeBases = async (left: string, right: string) => {
    const bases = await runGit(cwd, ["merge-base", "--all", left, right]);
    return bases.code === 0 ? bases.stdout.trim().split(/\s+/u) : [];
  };
  const bases = await mergeBases("HEAD", commit);
  for (let index = 0; index < bases.length; index++) {
    for (let previous = 0; previous < index; previous++) {
      for (const ancestor of await mergeBases(bases[index]!, bases[previous]!)) {
        if (!bases.includes(ancestor)) {
          bases.push(ancestor);
        }
      }
    }
  }
  for (const base of bases) {
    if (base !== commit) {
      await fetch(base);
    }
  }
}

export async function writeBinding(
  workspace: PreparationWorkspace,
  binding: SessionGitHubPullRequestBinding,
) {
  const { owner, storePath } = workspace;
  const written = await patchSessionEntryCore(
    { agentId: owner.agentId, sessionKey: owner.sessionKey, storePath },
    // Authority was checked when the request started; a reset during it applies to the next request.
    (entry) => {
      if (!entry.worktree) {
        throw new Error("This conversation has no managed workspace; retry prepare_pr.");
      }
      return { worktree: { ...entry.worktree, githubPullRequest: binding } };
    },
    { requireWriteSuccess: true, skipMaintenance: true, preserveActivity: true },
  );
  if (!written) {
    throw new Error("The conversation disappeared during PR workspace preparation.");
  }
}

async function readSandboxGitState(workspace: PreparationWorkspace) {
  const { sandbox, signal } = workspace;
  const observed = await sandbox.backend!.runShellCommand({
    script: READ_WORKSPACE_HEAD,
    args: [sandbox.containerWorkdir],
    signal,
  });
  const output = observed.stdout.toString();
  const head = output.slice(0, output.indexOf("\n"));
  if (observed.code !== 0 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(head)) {
    throw new Error("The sandbox Git head could not be verified; existing work was preserved.");
  }
  // Porcelain v2 records: "1 XY ...", "2 XY ..." (then a NUL origPath), "u XY ...", "? path".
  const records = output
    .slice(head.length + 1)
    .split("\0")
    .filter(Boolean);
  // Index entries ("<mode> <oid>") that differ from both the guest HEAD and the working file.
  // Unmerged entries carry no single entry and always count as guest work.
  const partiallyStaged: Array<{ path: string; entry: string }> = [];
  for (const record of records) {
    const fields = record.split(" ");
    const [kind, xy] = fields;
    if (kind === "u" || ((kind === "1" || kind === "2") && xy?.[0] !== "." && xy?.[1] !== ".")) {
      partiallyStaged.push({
        path: fields.slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" "),
        entry: kind === "u" ? "" : `${fields[4]} ${fields[7]}`,
      });
    }
  }
  return { head, dirty: records.length > 0, partiallyStaged };
}

/**
 * Install the review base into the guest's Git as refs/openclaw/review-base and stage the
 * workspace, so the guest's diff against it shows the PR. Without `stage`, the guest index
 * is left alone unless no review base exists yet (an initial install failed). The pack
 * holds only the host-selected snapshot; the guest receives no host refs or credentials.
 */
async function installReviewBase(
  workspace: PreparationWorkspace,
  reviewCommit: string,
  restage: boolean,
) {
  const { owner, sandbox, signal } = workspace;
  let stage = restage;
  if (!stage) {
    const read = await sandbox.backend!.runShellCommand({
      script: READ_REVIEW_BASE,
      allowFailure: true,
      args: [sandbox.containerWorkdir],
      signal,
    });
    const installed = read.code === 0 ? read.stdout.toString().trim() : "";
    if (installed === reviewCommit) {
      return { mode: "local" as const, base: reviewCommit };
    }
    stage = !installed;
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-review-base-"));
  try {
    const pack = await withWorktreeGitConfig(owner.worktree.path, true, { signal }, (git) =>
      git.withContentEnvironment((baseEnv) =>
        prepareWorkerWorkspaceGitPack({
          root: owner.worktree.path,
          baseCommit: reviewCommit,
          temporaryRoot: temporary,
          signal: signal ?? new AbortController().signal,
          baseEnv,
        }),
      ),
    );
    if ((await fs.stat(pack)).size > MAX_RECONCILIATION_PACK_BYTES) {
      throw new Error(
        "The selected review base exceeds the sandbox transfer limit; saved integration is retained.",
      );
    }
    const imported = await sandbox.backend!.runShellCommand({
      script: IMPORT_REVIEW_BASE,
      allowFailure: true,
      args: [sandbox.containerWorkdir, reviewCommit, stage ? "stage" : "preserve"],
      stdin: await fs.readFile(pack),
      signal,
    });
    if (imported.code !== 0) {
      throw new Error(
        "Source integration is saved, but sandbox review-base preparation failed. Resolve any pending sandbox Git merge or index lock, then retry before tests and Auto Review.",
      );
    }
    return { mode: "local" as const, base: reviewCommit };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

const SANDBOX_GIT = String.raw`set -eu
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
cd "$1"
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"
if git rev-parse --verify --quiet MERGE_HEAD >/dev/null; then
  exit 1
fi
`;

const READ_WORKSPACE_HEAD =
  SANDBOX_GIT +
  String.raw`
git rev-parse --verify HEAD
git status --porcelain=v2 -z --untracked-files=all
`;

const READ_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
git rev-parse --verify --quiet refs/openclaw/review-base || :
`;

// A full pack of the review commit; its missing parents are marked shallow.
const IMPORT_REVIEW_BASE =
  SANDBOX_GIT +
  String.raw`
base="$2"
git index-pack --stdin --fix-thin >/dev/null
for parent in $(git cat-file -p "$base" | sed -n '/^$/q; s/^parent //p'); do
  if ! git cat-file -e "$parent^{commit}" 2>/dev/null; then
    shallow=$(git rev-parse --git-path shallow)
    grep -Fxqs "$base" "$shallow" || printf '%s\n' "$base" >> "$shallow"
    break
  fi
done
git update-ref refs/openclaw/review-base "$base"
if test "$3" = preserve; then exit 0; fi
filters=$(git config --name-only --get-regexp '^filter\..*\.(clean|smudge|process|required)$' || test "$?" = 1)
set -- -c core.hooksPath=/dev/null -c core.fsmonitor=false
for key in $filters; do set -- "$@" -c "$key="; done
git "$@" add -A -- .
`;
