import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  intersectParticipationCeilings,
  type BoundParticipationCeiling,
} from "../agents/participation-ceiling.js";
import { followSessionParticipationMove } from "../config/sessions/session-participation-source.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

/** The recovery owner supplies already-authenticated custody, avoiding a recorded-source restore cycle. */
export async function prepareRecoveredParticipation(params: {
  context: GatewayRequestContext;
  authority: AdmittedRunOperatorAuthority;
  ceiling: BoundParticipationCeiling;
}) {
  const { authority } = params;
  const [{ prepareSessionPrincipalRunAuthority }, { loadGatewaySessionEntryReadOnlyInWorker }] =
    await Promise.all([
      import("./session-sharing-authorization-async.js"),
      import("./session-utils-store-worker.js"),
    ]);
  if (authority.profileId !== params.ceiling.profileId) {
    throw new OperatorRefusalError("sign-in-ended");
  }
  const cfg = params.context.getRuntimeConfig();
  const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    agentId: params.ceiling.source.agentId,
    key: params.ceiling.sessionKey,
  });
  const retained: BoundParticipationCeiling = loaded.entry
    ? {
        ...params.ceiling,
        source: followSessionParticipationMove(
          params.ceiling,
          { agentId: loaded.agentId, canonicalKey: loaded.canonicalKey, entry: loaded.entry },
          resolveAgentWorkspaceDir(cfg, loaded.agentId),
        ),
      }
    : params.ceiling;
  const access = await prepareSessionPrincipalRunAuthority({
    context: params.context,
    profileId: retained.profileId,
    agentId: retained.source.agentId,
    sessionKey: retained.sessionKey,
    sessionId: retained.source.sessionId,
    participationCeiling: retained,
    restored: {
      authority,
      release: authority.retain?.() ?? (() => {}),
    },
    assertCurrent: () => authority.signal?.throwIfAborted(),
  });
  try {
    if (!access.participationCeiling) {
      throw new OperatorRefusalError("invitation-ended");
    }
    const ceiling = intersectParticipationCeilings(retained, access.participationCeiling);
    access.assertCurrent();
    return { ceiling, assertCurrent: access.assertCurrent, release: access.release };
  } catch (error) {
    access.release();
    throw error;
  }
}
