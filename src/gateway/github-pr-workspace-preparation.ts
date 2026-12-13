import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  canPrepareGitHubPullRequest,
  canRefreshGitHubPublicationBase,
} from "../agents/sandbox/github-publication.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  prepareWorkspacePullRequest,
  refreshWorkspaceBase,
  writeBinding,
  type PreparationParams,
} from "./github-pr-workspace-integration.js";
import {
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import { inspectOwnGitHubPullRequest } from "./github-publication-inspect.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import {
  captureGitHubPublicationActionAuthority,
  admitGitHubPublicationRequester,
} from "./github-publication-requester.js";
import { prepareGitHubPublicationTarget } from "./github-publication-target.js";
import { projectRequesterForProfile } from "./project-access.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { isSessionOwnRequester } from "./session-sharing-policy.js";
import { resolveLocalWorkspaceOwner } from "./worker-environments/local-workspace-projection.js";

/**
 * prepare_pr and refresh_base for a sandboxed conversation's managed workspace. Authority
 * (caller, session, requester, PR ownership, publisher write access) is checked once, when
 * the request starts; the integration module then does the host-side Git work.
 */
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
    // Adoption selects skill libraries from the full entry.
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
  // Guests prepare their own conversation; a current full-write maintainer may assist.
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
      // An unbound workspace refreshes onto its project's target branch.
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
      // The current destination, including a base branch changed outside the conversation.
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
