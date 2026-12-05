import type { SessionGitHubActionParams } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { canRefreshGitHubPublicationBase } from "../agents/sandbox/github-publication.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { performSessionGitHubPreparation } from "./github-pr-workspace-preparation.js";
import {
  matchesCurrentGitHubPublicationIdentity,
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import { beginBaseRefreshObservation } from "./github-publication-base-refresh-observation.js";
import { refreshManagedWorkspaceBase } from "./github-publication-base-refresh.js";
import { prepareGitHubPublicationRequesterV2 } from "./github-publication-requester.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { resolveLocalWorkspaceOwner } from "./worker-environments/local-workspace-projection.js";

export async function performSessionGitHubBaseRefresh(
  options: Omit<GatewayRequestHandlerOptions, "params"> & {
    params: Extract<SessionGitHubActionParams, { action: "refresh_base" }>;
  },
): Promise<void> {
  const { params, context } = options;
  const caller = getGatewayToolCallerIdentity();
  const sandbox = caller?.workspaceBaseRefreshSandbox;
  if (!canRefreshGitHubPublicationBase(sandbox)) {
    throw new Error(
      "refresh_base needs this session's writable managed sandbox workspace. Sessions that run directly on the host merge the base with git in their workspace, then publish.",
    );
  }
  if (
    caller &&
    (params.sessionKey !== caller.sessionKey ||
      (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId)))
  ) {
    throw new Error("Base refresh must use the current conversation's workspace.");
  }
  using selected = await prepareGitHubPublicationSession(params.sessionKey, {
    agentId: caller?.agentId ?? params.agentId,
    assertCurrent: () => options.sessionMutationAuthorization?.assertCurrent(),
  });
  const loaded = selected.readCurrent();
  if (!loaded.entry?.sessionId) {
    throw new Error("The base refresh session is unavailable.");
  }
  if (loaded.entry.worktree?.githubPullRequest) {
    await performSessionGitHubPreparation(options);
    return;
  }
  const session = { agentId: loaded.agentId, sessionKey: loaded.canonicalKey };
  const admitted = await prepareGitHubPublicationRequesterV2(options, session);
  using _ = { [Symbol.dispose]: admitted.release };
  const identity = await prepareCurrentGitHubPublicationIdentity(session.agentId);
  const assertCurrent = () => {
    selected.readCurrent();
    admitted.requester.assertCurrent();
    if (!matchesCurrentGitHubPublicationIdentity({ agentId: session.agentId, identity })) {
      throw new Error("The GitHub identity changed; retry refresh_base.");
    }
  };
  assertCurrent();
  using owner = await resolveLocalWorkspaceOwner({
    ...session,
    cfg: context.getRuntimeConfig(),
    assertCurrent,
  });
  if (!owner) {
    throw new Error("Base refresh requires this session's existing local managed workspace.");
  }
  const placements = context.workerSessionPlacementService;
  if (!placements?.withWorkspaceExclusion) {
    throw new Error("Workspace coordination is unavailable; retry after Gateway startup.");
  }
  const result = await placements.withWorkspaceExclusion(
    loaded.entry.sessionId,
    async (assertOwned) => {
      using refreshObservation = beginBaseRefreshObservation(placements, owner);
      return await refreshManagedWorkspaceBase({
        owner,
        identity,
        sandbox,
        signal: options.signal,
        assertCurrent: assertOwned,
        conflictsResolved: params.conflictsResolved,
        baseCommit: params.baseCommit,
        refreshObservation,
      });
    },
  );
  assertCurrent();
  options.respond(true, result);
}
