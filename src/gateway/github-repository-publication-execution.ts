import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveGitHubHost } from "../agents/github-host-runtime.js";
import { githubRepositoryUrl } from "../agents/github-host.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import { gitNullConfigPath } from "../infra/git-exec.js";
import type { RepositoryGitHubPublicationRow } from "../state/github-publication-read.types.js";
import { encodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import {
  bindPersonalGitHubPublicationSelection,
  preparePersonalGitHubPublicationSelection,
  type PersonalGitHubSessionActionV2,
} from "./github-personal-publication.js";
import { prepareCurrentGitHubPublicationIdentity } from "./github-publication-availability.js";
import { publicationParticipantDisplayName } from "./github-publication-content.js";
import {
  GitHubPublicationKnownFailure,
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
  GitHubPublicationWorkspaceChangedError,
  resolveGitHubPublicationFailure,
} from "./github-publication-failure.js";
import {
  GITHUB_CREDENTIAL_ARGS,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import { assertParticipantPullRequestReuse } from "./github-publication-inspect.js";
import { publishGitHubWorktree } from "./github-publication-publish.js";
import {
  matchesGitHubPublicationIdentityRow,
  projectGitHubPublicationResult,
} from "./github-publication-receipt.js";
import {
  isGitHubPublicationRequesterV2,
  restoreGitHubPublicationRequester,
  type GitHubPublicationRequesterPolicyV2,
} from "./github-publication-requester.js";
import {
  bindRepositoryGitHubPublicationCheckpointAsync,
  claimRepositoryGitHubPublicationAsync,
  type GitHubPublicationTransitionAuthority,
  type RepositoryGitHubPublicationExecutionAsync,
} from "./github-publication-store-async.js";
import { assertGitHubPublicationWorkflowChangesAllowed } from "./github-publication-workflows.js";
import {
  readGitHubRepositoryPublicationBlob,
  type GitHubRepositoryPublicationSnapshot,
} from "./github-repository-publication-snapshot.js";
import { terminalRepositoryGitHubPublication } from "./github-repository-publication-store.js";
import {
  assertReceiptOwner,
  captureCheckpoint,
  prepareReceiptOwner,
  type RepositoryDiskPublicationSource,
} from "./github-repository-publication-workspace.js";
import { GatewayOperatorAccessUnavailableError } from "./operator-access-policy.js";

/**
 * Rebuild an accepted repository checkpoint in a temporary blob-less clone: the base history and
 * trees come from GitHub, the changed blobs from the checkpoint. HEAD is the commit to build on.
 */
async function materializeRepositoryCheckpoint(params: {
  dir: string;
  row: RepositoryGitHubPublicationRow;
  snapshot: GitHubRepositoryPublicationSnapshot;
  snapshotRoot: string;
  identity: PreparedGitHubPublicationIdentity;
  host: string;
}) {
  const { dir, row, snapshot } = params;
  const env = {
    ...params.identity.env,
    GIT_CONFIG_GLOBAL: gitNullConfigPath(),
    GIT_CONFIG_SYSTEM: gitNullConfigPath(),
    GIT_TERMINAL_PROMPT: "0",
    // Only the throwaway checkpoint commit used as a merge input needs an identity.
    GIT_AUTHOR_NAME: "OpenClaw",
    GIT_AUTHOR_EMAIL: "openclaw@users.noreply.github.com",
    GIT_COMMITTER_NAME: "OpenClaw",
    GIT_COMMITTER_EMAIL: "openclaw@users.noreply.github.com",
  };
  const git = async (args: string[], options: { input?: Buffer | string; index?: string } = {}) => {
    const result = await runPublicationCommand([...GITHUB_CREDENTIAL_ARGS, ...args], {
      cwd: dir,
      env: options.index ? { ...env, GIT_INDEX_FILE: options.index } : env,
      input: options.input,
      timeoutMs: 180_000,
    });
    if (result.code !== 0) {
      throw new Error(`git ${args[0]} failed while preparing the repository checkpoint.`);
    }
    return result.stdout.toString("utf8").trim();
  };
  await git(["init", "-q"]);
  // A promisor remote lets push and the workflow check read any omitted object on demand.
  await git(["config", "remote.origin.url", githubRepositoryUrl(row.repository!, params.host)]);
  await git(["config", "remote.origin.promisor", "true"]);
  await git(["config", "remote.origin.partialclonefilter", "blob:none"]);
  await git([
    "fetch",
    "-q",
    "--no-tags",
    "--filter=blob:none",
    "origin",
    snapshot.baseCommit,
    `refs/heads/${row.base_branch}`,
  ]);
  // The session branch carries the previous publication (or this one, after a crash).
  const pushRemote = githubRepositoryUrl(row.push_repository!, params.host);
  const published = (
    await git(["ls-remote", "--refs", "--", pushRemote, `refs/heads/${row.branch}`])
  ).split(/\s/u, 1)[0];
  if (published) {
    await git(["fetch", "-q", "--no-tags", "--filter=blob:none", pushRemote, published]);
  }
  for (const entry of snapshot.entries) {
    if (entry.sha !== null && entry.mode !== "160000") {
      const written = await git(["hash-object", "-w", "--stdin"], {
        input: await readGitHubRepositoryPublicationBlob(params.snapshotRoot, entry.sha),
      });
      if (written !== entry.sha) {
        throw new GitHubPublicationWorkspaceChangedError(
          "GitHub publication checkpoint content changed.",
        );
      }
    }
  }
  const index = path.join(dir, ".git", "openclaw-publication-index");
  await git(["read-tree", snapshot.baseTree], { index });
  await git(["update-index", "-z", "--index-info"], {
    index,
    input: snapshot.entries
      .map((entry) =>
        entry.sha === null
          ? `0 ${"0".repeat(40)}\t${entry.path}\0`
          : `${entry.mode} ${entry.sha}\t${entry.path}\0`,
      )
      .join(""),
  });
  const workspaceTree = await git(["write-tree"], { index });
  if (workspaceTree !== snapshot.workspaceTree) {
    throw new GitHubPublicationWorkspaceChangedError("GitHub publication checkpoint tree changed.");
  }
  // Continue this branch's own head (this request's, after a crash, or the previous publication's).
  // A deleted or foreign branch head starts from the base; the push lease refuses foreign heads.
  const parent =
    published && (published === row.head_commit || published === row.previous_head_commit)
      ? published
      : snapshot.baseCommit;
  await git(["update-ref", "HEAD", parent]);
  // Earlier publishers merged a moved base into the branch: merge(accepted checkpoint, base).
  // Worker checkpoints never contain that upstream content, so every later publication on this
  // branch reapplies what the newest such merge added on top of its accepted checkpoint.
  const integrated =
    parent === snapshot.baseCommit
      ? ""
      : await git([
          "rev-list",
          "--first-parent",
          "--merges",
          "-n",
          "1",
          parent,
          `^${snapshot.baseCommit}`,
        ]);
  if (!integrated) {
    return { sourceHeadCommit: parent, workspaceTree };
  }
  const accepted = await git(["rev-parse", `${integrated}^1`]);
  const checkpoint = await git(["commit-tree", workspaceTree, "-p", accepted], {
    input: "OpenClaw checkpoint\n",
  });
  const merged = await runPublicationCommand(
    [
      ...GITHUB_CREDENTIAL_ARGS,
      "merge-tree",
      "--write-tree",
      `--merge-base=${accepted}`,
      integrated,
      checkpoint,
    ],
    { cwd: dir, env, timeoutMs: 180_000 },
  );
  if (merged.code !== 0) {
    throw new GitHubPublicationKnownFailure(
      "The session branch has base changes that conflict with this checkpoint. Refresh the base, then retry the publication.",
      { code: "workspace_changed" },
    );
  }
  return {
    sourceHeadCommit: parent,
    workspaceTree: merged.stdout.toString("utf8").split("\n", 1)[0]!,
  };
}

export function createRepositoryGitHubPublicationExecution(params: {
  instanceId: string;
  disk?: RepositoryDiskPublicationSource;
  active: Map<string, string>;
  getCommittedRuntimeConfig: () => OpenClawConfig;
  assertCurrent: () => void;
  prepareSource: (
    requester: Pick<GitHubPublicationRequesterPolicyV2, "prepareSource">,
    selector: Parameters<GitHubPublicationRequesterPolicyV2["prepareSource"]>[0],
  ) => ReturnType<GitHubPublicationRequesterPolicyV2["prepareSource"]>;
}) {
  const { instanceId, active, getCommittedRuntimeConfig, prepareSource } = params;
  return async (
    initial: RepositoryGitHubPublicationRow,
    context: {
      assertCustody: () => void;
      assertCurrent?: () => void;
      action?: PersonalGitHubSessionActionV2;
      requester?: GitHubPublicationRequesterPolicyV2;
      captureOnly?: boolean;
      captureRequestIds?: readonly string[];
    },
  ) => {
    let row = initial;
    if (terminalRepositoryGitHubPublication(row)) {
      return projectGitHubPublicationResult(row);
    }
    const { assertCustody, action } = context;
    assertCustody();
    const preparedOwner = await prepareReceiptOwner(row);
    using _ = { [Symbol.dispose]: () => preparedOwner.release() };
    assertCustody();
    context.assertCurrent?.();
    const { loaded } = assertReceiptOwner(row, preparedOwner);
    const bound =
      action && row.connection_generation
        ? await bindPersonalGitHubPublicationSelection(action, {
            generation: row.connection_generation,
            account: { accountId: row.identity_account_id, login: row.identity_login },
          })
        : undefined;
    if (
      (row.owner_profile_id !== null) !== Boolean(bound) ||
      (bound && bound.profileId !== row.identity_profile_id)
    ) {
      throw new Error("My GitHub publication owner changed.");
    }
    let requester: GitHubPublicationRequesterPolicyV2 | undefined;
    let releaseRequester: (() => void) | undefined;
    const getRequester = () => {
      if (!requester) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      return requester;
    };
    const assertExecution = () => {
      assertReceiptOwner(row, preparedOwner);
      assertCustody();
      if (row.owner_profile_id === null) {
        getRequester().assertCurrent();
      }
      context.assertCurrent?.();
      bound?.assertCurrent();
    };
    const authority: GitHubPublicationTransitionAuthority = {
      assertAction: assertExecution,
      assertCustody: params.assertCurrent,
      prepareSource: () =>
        prepareSource(action ?? getRequester(), {
          agentId: row.agent_id,
          sessionKey: row.session_key,
          sessionId: row.session_id,
          lifecycleRevision: row.session_lifecycle_revision,
          repositoryWorkspaceId: row.workspace_id,
          repositoryBranch: row.branch,
          ...(action ? { personalOwnerProfileId: action.owner } : {}),
        }),
    };
    let execution: RepositoryGitHubPublicationExecutionAsync | undefined;
    const claimExecution = async () => {
      if (!execution) {
        execution = await claimRepositoryGitHubPublicationAsync(row, instanceId, authority);
        active.set(row.request_id, execution.row.execution_id!);
      }
      return execution;
    };
    try {
      if (row.owner_profile_id === null) {
        if (
          context.requester &&
          isGitHubPublicationRequesterV2(context.requester) &&
          encodeGitHubPublicationRequester(context.requester.snapshot) ===
            row.requester_authority_json
        ) {
          requester = context.requester;
        } else {
          const restored = await restoreGitHubPublicationRequester(
            row.requester_authority_json,
            { sessionKey: row.session_key, agentId: row.agent_id },
            getCommittedRuntimeConfig,
          );
          requester = restored;
          releaseRequester = restored.release;
        }
      }
      // Authority is checked once, here; a started publication may finish.
      assertExecution();
      if (
        !row.checkpoint_ref &&
        row.owner_profile_id === null &&
        !assertReceiptOwner(row, preparedOwner).workspace.diskAuthority &&
        !assertReceiptOwner(row, preparedOwner).workspace.checkpointRef
      ) {
        return projectGitHubPublicationResult(row);
      }
      return await captureCheckpoint(
        row,
        assertExecution,
        async (facts, prepared) => {
          if (!row.checkpoint_ref) {
            row = await bindRepositoryGitHubPublicationCheckpointAsync(
              row,
              facts,
              prepared.authority,
            );
          }
          if (context.captureOnly) {
            return projectGitHubPublicationResult(row);
          }
          const owned = await claimExecution();
          const identity = bound
            ? await preparePersonalGitHubPublicationSelection(bound, assertExecution)
            : await prepareCurrentGitHubPublicationIdentity(row.agent_id);
          // Identity preparation can wait; a request cancelled meanwhile writes nothing.
          assertExecution();
          if (!matchesGitHubPublicationIdentityRow(row, identity)) {
            throw new GitHubPublicationKnownFailure(
              "The GitHub publisher changed. Retry the publication.",
              { code: "identity_changed" },
            );
          }
          const host = identity.host ?? resolveGitHubHost();
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publication-"));
          try {
            const materialized = await materializeRepositoryCheckpoint({
              dir,
              row,
              snapshot: prepared.snapshot,
              snapshotRoot: prepared.snapshotRoot,
              identity,
              host,
            });
            const actor = action ? undefined : getRequester().snapshot.actor;
            const published = await publishGitHubWorktree({
              row,
              cwd: dir,
              materialized,
              storePath: loaded.storePath,
              readCurrentEntry: () => assertReceiptOwner(row, preparedOwner).loaded.entry,
              identity,
              target: {
                pushRepository: row.push_repository!,
                repository: row.repository!,
                branch: row.branch,
                baseBranch: row.base_branch!,
                pushOwner: row.push_repository!.split("/")[0]!,
                githubHost: host,
              },
              lastPublishedHead: row.head_commit ?? row.previous_head_commit,
              requesterProfileId:
                action?.owner ?? (actor?.kind === "operator" ? actor.profileId : undefined),
              participantDisplayName: action
                ? undefined
                : publicationParticipantDisplayName(getRequester()),
              assertWorkflowChangesAllowed: bound
                ? assertExecution
                : () => assertGitHubPublicationWorkflowChangesAllowed(getRequester()),
              assertCurrent: assertExecution,
              assertPullRequestReuse: action
                ? undefined
                : (url) => assertParticipantPullRequestReuse(getRequester(), url, assertExecution),
              recordHead: ({ headCommit }) => owned.updateHead(headCommit),
              // The pushed head chains the next publication, even when the PR step then fails.
              recordPush: (headCommit) => owned.recordEffect("push", { headCommit }),
            });
            return projectGitHubPublicationResult(
              await owned.complete({
                requestId: row.request_id,
                status: "published",
                url: published.url,
                repository: row.repository!,
                branch: row.branch,
                headCommit: published.headCommit,
              }),
            );
          } finally {
            await fs.rm(dir, { recursive: true, force: true });
          }
        },
        authority,
        params.disk && { ...params.disk, captureRequestIds: context.captureRequestIds },
      );
    } catch (error) {
      // A stop or a temporarily unreadable access policy leaves the request for the next sweep.
      if (
        isAbortError(error) ||
        error instanceof GitHubPublicationRecoveryPendingError ||
        error instanceof GatewayOperatorAccessUnavailableError
      ) {
        if (execution?.ownsExecution()) {
          await execution.interrupt();
        }
        throw error;
      }
      const failure = resolveGitHubPublicationFailure(error);
      return projectGitHubPublicationResult(
        await (
          await claimExecution()
        ).complete({
          requestId: row.request_id,
          status: "failed",
          ...failure,
          message:
            error instanceof GitHubPublicationRequesterUnavailableError
              ? error.message
              : "GitHub publication failed.",
        }),
      );
    } finally {
      releaseRequester?.();
      if (execution) {
        active.delete(row.request_id);
      }
    }
  };
}
