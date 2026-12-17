import type {
  SessionGitHubActionParams,
  SessionGitHubPullRequestContinueResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  canContinueGitHubPullRequest,
  canPrepareGitHubPullRequest,
  canRefreshGitHubPublicationBase,
} from "../agents/sandbox/github-publication.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { runGit } from "../agents/worktrees/git.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  prepareWorkspacePullRequest,
  refreshWorkspaceBase,
  writeBinding,
  type PreparationParams,
} from "./github-pr-workspace-integration.js";
import {
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationRepositoryIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import {
  inspectOwnGitHubPullRequest,
  withOwnGitHubContinuation,
} from "./github-publication-inspect.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import {
  captureGitHubPublicationActionAuthority,
  admitGitHubPublicationRequester,
} from "./github-publication-requester.js";
import { prepareGitHubPublicationTarget } from "./github-publication-target.js";
import { parseGitHubRemoteUrl } from "./github-remote.js";
import { projectRequesterForProfile } from "./project-access.js";
import { readGatewayRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { isSessionOwnRequester } from "./session-sharing-policy.js";
import { resolveLocalWorkspaceOwner } from "./worker-environments/local-workspace-projection.js";

export async function performSessionGitHubPreparation(
  options: Omit<GatewayRequestHandlerOptions, "params"> & { params: PreparationParams },
): Promise<void> {
  const { params, context, signal } = options;
  const action = params.action;
  const caller = getGatewayToolCallerIdentity();
  let sandbox = caller?.workspaceBaseRefreshSandbox;
  const adopting = sandbox?.workspaceSource !== "managed-worktree";
  if (action === "refresh_base" && !canRefreshGitHubPublicationBase(sandbox)) {
    throw new Error(
      "refresh_base needs this session's writable managed sandbox workspace. Sessions that run directly on the host merge the base with git in their workspace, then publish.",
    );
  }
  if (
    !caller ||
    !canPrepareGitHubPullRequest(sandbox) ||
    (adopting && !caller.workspacePrAdoptionSessionId)
  ) {
    throw new Error(
      sandbox?.workspaceAccess === "ro"
        ? "The workspace is read-only; prepare_pr requires a writable sandbox."
        : "Run prepare_pr from this conversation's sandboxed agent in a managed workspace.",
    );
  }
  if (
    params.sessionKey !== caller.sessionKey ||
    (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId))
  ) {
    throw new Error(`${action} must use the current conversation's workspace.`);
  }
  using selected = await prepareGitHubPublicationSession(params.sessionKey, {
    agentId: caller.agentId ?? params.agentId,
    projection: ["skillsSnapshot"],
  });
  const loaded = selected.readCurrent();
  const entry = loaded.entry;
  if (!entry?.sessionId || (adopting && caller.workspacePrAdoptionSessionId !== entry.sessionId)) {
    throw new Error(
      "The conversation changed before PR preparation; retry in its current workspace.",
    );
  }
  const session = { agentId: loaded.agentId, sessionKey: loaded.canonicalKey };
  const binding = entry.worktree?.githubPullRequest;
  const pullRequestUrl = action === "prepare_pr" ? params.pullRequestUrl : binding?.url;
  const admitted = await admitGitHubPublicationRequester(session, { request: options });
  using _ = { [Symbol.dispose]: admitted.release };
  const authority = captureGitHubPublicationActionAuthority(admitted.requester);
  const { actor } = admitted.requester.snapshot;
  if (
    pullRequestUrl &&
    !authority.operatorWrite &&
    !isSessionOwnRequester(
      { cfg: context.getRuntimeConfig(), client: options.client },
      { canonicalKey: loaded.canonicalKey, entry },
      actor.kind === "operator" && actor.profileId !== GATEWAY_OWNER_PROFILE_ID
        ? actor.profileId
        : undefined,
    )
  ) {
    throw new Error(
      "Only the person who started this conversation can prepare a PR in it without full operator write permission. Assigning a new owner does not transfer this.",
    );
  }
  const placements = context.workerSessionPlacementService;
  if (
    !placements?.withWorkspaceExclusion ||
    (adopting && !placements.withLocalWorkspaceReservation)
  ) {
    throw new Error("Workspace coordination is unavailable; retry after Gateway startup.");
  }
  const checkSignal = () => signal?.throwIfAborted();
  const prepare = async () => {
    const inspected = pullRequestUrl
      ? await inspectOwnGitHubPullRequest({
          pullRequestUrl,
          session: { ...session, sessionId: entry.sessionId },
          requester: admitted.requester,
          assertCurrent: checkSignal,
        })
      : undefined;
    const identity =
      inspected?.identity ?? (await prepareCurrentGitHubPublicationIdentity(session.agentId));
    if (inspected) {
      await assertExistingPullRequestWriteAccess({
        pullRequest: inspected.result,
        identity,
        assertCurrent: checkSignal,
        requirePublicRepositories: inspected.requirePublicRepositories,
      });
    }
    const projectRequester = projectRequesterForProfile(
      context.getRuntimeConfig(),
      authority.operatorWrite ? ["operator.write"] : [],
      actor.kind === "operator" ? actor.profileId : undefined,
      admitted.requester.snapshot.openclawIdPrincipal,
    );
    using resources = new DisposableStack();
    if (adopting) {
      const pr = inspected!.result;
      const [{ adoptUnboundPullRequestWorkspace }, { resolveSandboxContext }] = await Promise.all([
        import("./session-pr-workspace-adoption.js"),
        import("../agents/sandbox/context.js"),
      ]);
      const adopted = await adoptUnboundPullRequestWorkspace({
        context,
        target: { ...session, storePath: loaded.storePath },
        entry,
        sandbox: sandbox!,
        projectSource: {
          host: pr.host,
          repository: pr.base.repository,
          requester: projectRequester,
        },
        assertCurrent: checkSignal,
        signal,
      });
      const prepared = await resolveSandboxContext({
        config: context.getRuntimeConfig(),
        ...session,
        workspaceDir: adopted.spawnedCwd,
        skillsSnapshot: adopted.skillsSnapshot,
        assertCurrent: checkSignal,
      });
      if (!prepared?.enabled || prepared.workspaceSource !== "managed-worktree") {
        prepared?.[Symbol.dispose]?.();
        throw new Error(
          "The PR workspace was saved, but its sandbox is not ready. Retry prepare_pr in this conversation.",
        );
      }
      sandbox = prepared;
      resources.defer(() => prepared[Symbol.dispose]?.());
    }
    using owner = await resolveLocalWorkspaceOwner({
      ...session,
      cfg: context.getRuntimeConfig(),
      assertCurrent: checkSignal,
    });
    if (!owner) {
      throw new Error(`${action} requires this conversation's existing local managed workspace.`);
    }
    const workspace = { owner, identity, sandbox: sandbox!, storePath: loaded.storePath, signal };
    if (!inspected) {
      const target = await prepareGitHubPublicationTarget({ worktree: owner.worktree, identity });
      return await refreshWorkspaceBase(workspace, params, {
        repository: target.repository,
        branch: target.baseBranch,
        host: target.githubHost,
      });
    }
    const pr = inspected.result;
    if (!pr.head) {
      throw new Error("The original PR head is unavailable; saved work was preserved.");
    }
    if (
      binding &&
      (binding.host !== pr.host ||
        binding.number !== pr.number ||
        binding.base.repositoryId !== pr.base.repositoryId ||
        binding.head.repositoryId !== pr.head.repositoryId ||
        binding.head.branch !== pr.head.branch)
    ) {
      throw new Error(
        "This workspace already continues another PR or head branch. Its original association and saved work were preserved.",
      );
    }
    if (action === "refresh_base") {
      if (!binding || binding.preparedHeadCommit !== binding.head.commit) {
        throw new Error(
          "Finish prepare_pr for the accepted PR head before refreshing its base; saved work was preserved.",
        );
      }
      return await refreshWorkspaceBase(
        workspace,
        params,
        { repository: pr.base.repository, branch: pr.base.branch, host: pr.host },
        (commit) => writeBinding(workspace, { ...binding, base: { ...pr.base, commit } }),
      );
    }
    return await prepareWorkspacePullRequest(workspace, params, {
      pr: { ...pr, head: pr.head },
      binding,
      origin: binding
        ? binding.origin
        : inspected.ownPublication
          ? "session-publication"
          : "external-pr",
      publishedHeadCommit: inspected.publishedHeadCommit,
      requester: projectRequester,
    });
  };
  const result = adopting
    ? await placements.withLocalWorkspaceReservation!(
        { ...session, sessionId: entry.sessionId },
        prepare,
      )
    : await placements.withWorkspaceExclusion(entry.sessionId, prepare);
  options.respond(true, result);
}

export async function performSessionGitHubContinuation(
  options: Omit<GatewayRequestHandlerOptions, "params"> & {
    params: Extract<SessionGitHubActionParams, { action: "continue_pr" }>;
  },
): Promise<void> {
  const { params, context, signal } = options;
  const caller = getGatewayToolCallerIdentity();
  const sandbox = caller?.workspaceBaseRefreshSandbox;
  if (!caller || !canContinueGitHubPullRequest(sandbox)) {
    throw new Error(
      "continue_pr requires this conversation's host workspace or writable managed sandbox.",
    );
  }
  if (
    params.sessionKey !== caller.sessionKey ||
    (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId))
  ) {
    throw new Error("continue_pr must use the current conversation's workspace.");
  }
  const mutation = readGatewayRequestMutationAuthority(options);
  using selected = await prepareGitHubPublicationSession(params.sessionKey, {
    agentId: caller.agentId ?? params.agentId,
    assertCurrent: () => signal?.throwIfAborted(),
  });
  const loaded = selected.readCurrent();
  const entry = loaded.entry;
  if (!entry?.sessionId) {
    throw new Error("The conversation changed; retry in its current workspace.");
  }
  const session = {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    sessionId: entry.sessionId,
  };
  const admitted = await admitGitHubPublicationRequester(session, { request: options });
  using _ = { [Symbol.dispose]: admitted.release };
  const assertCurrent = () => {
    signal?.throwIfAborted();
    admitted.requester.assertCurrent();
    selected.readCurrent();
  };
  const placements = context.workerSessionPlacementService;
  if (!placements?.withWorkspaceExclusion) {
    throw new Error("Workspace coordination is unavailable; retry after Gateway startup.");
  }
  const result = await placements.withWorkspaceExclusion(entry.sessionId, async () => {
    using owner = await resolveLocalWorkspaceOwner({
      ...session,
      storePath: loaded.storePath,
      cfg: context.getRuntimeConfig(),
      assertCurrent,
    });
    if (!owner) {
      throw new Error("continue_pr requires this conversation's existing local managed workspace.");
    }
    return await withOwnGitHubContinuation(
      {
        ...params,
        session,
        requester: admitted.requester,
        assertCurrent,
        sourceSessionOnly: entry.worktree?.githubPullRequest?.origin === "session-publication",
      },
      async (inspected, sameSource): Promise<SessionGitHubPullRequestContinueResult> => {
        const pr = inspected.result;
        const readBinding = () => {
          const binding = selected.readCurrent().entry?.worktree?.githubPullRequest;
          if (
            binding &&
            (binding.url !== pr.url ||
              binding.host !== pr.host ||
              binding.number !== pr.number ||
              binding.base.repositoryId !== pr.base.repositoryId ||
              binding.head.repositoryId !== pr.head?.repositoryId ||
              binding.head.branch !== pr.head?.branch)
          ) {
            throw new Error(
              "This workspace already continues another PR or head branch. Its association and saved work were preserved.",
            );
          }
          return binding;
        };
        const check = () => {
          inspected.assertCurrent();
          owner.assertCurrent();
          readBinding();
        };
        await assertExistingPullRequestWriteAccess({
          pullRequest: pr,
          identity: inspected.identity,
          requirePublicRepositories: inspected.requirePublicRepositories,
          assertCurrent: check,
        });
        const head = pr.head;
        if (!head) {
          throw new Error("The original PR head is unavailable; saved work was preserved.");
        }
        const repository = await prepareGitHubPublicationRepositoryIdentity({
          worktree: owner.worktree,
          assertCurrent: check,
        });
        const remote = parseGitHubRemoteUrl(repository.originUrl, pr.host);
        if (
          !remote ||
          ![pr.base.repository, head.repository].some(
            (name) => name.toLowerCase() === `${remote.owner}/${remote.repo}`.toLowerCase(),
          )
        ) {
          throw new Error(
            "This workspace belongs to another repository; saved work was preserved.",
          );
        }
        const readHead = sandbox
          ? await sandbox.backend!.runShellCommand({
              script:
                'export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_ALLOW_PROTOCOL=""; cd -- "$1" && git -c core.fsmonitor=false merge-base --is-ancestor "$2" HEAD',
              args: [sandbox.containerWorkdir, head.commit],
              signal,
            })
          : await runGit(
              owner.worktree.path,
              ["merge-base", "--is-ancestor", head.commit, "HEAD"],
              {
                env: {
                  ...owner.env,
                  GIT_NO_LAZY_FETCH: "1",
                  GIT_NO_REPLACE_OBJECTS: "1",
                  GIT_OPTIONAL_LOCKS: "0",
                  GIT_ALLOW_PROTOCOL: "",
                },
                signal,
                beforeRun: check,
              },
            );
        if (readHead.code !== 0) {
          throw new Error(
            "This workspace does not contain the PR's current head. Bring those commits into this workspace before continuing; saved work was preserved.",
          );
        }
        check();
        const binding = readBinding();
        mutation.assertCurrent();
        await writeBinding(
          { owner, storePath: loaded.storePath },
          {
            url: pr.url,
            host: pr.host,
            number: pr.number,
            base: structuredClone(pr.base),
            head: structuredClone(head),
            preparedHeadCommit: head.commit,
            origin: sameSource ? (binding?.origin ?? "session-publication") : "external-pr",
          },
        );
        return {
          status: "bound",
          url: pr.url,
          repository: pr.base.repository,
          branch: head.branch,
          headCommit: head.commit,
        };
      },
    );
  });
  options.respond(true, result);
}
