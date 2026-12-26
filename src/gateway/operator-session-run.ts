import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { intersectParticipationCeilings } from "../agents/participation-ceiling.js";
import { ToolAuthorizationError } from "../agents/tool-input-error.js";
import { createSessionWorkStartChangedError } from "../config/sessions/lifecycle.js";
import { isSessionParticipationSourceTarget } from "../config/sessions/session-participation-source.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "./operator-role-policy.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { resolveOperatorSessionCreation } from "./session-creation-provenance.js";
import { readSessionDelegatedParticipation } from "./session-principal-run-authority.js";
import {
  authorizeIncognitoSessionTarget,
  authorizeSessionMutationTargetPolicy,
  authorizeSessionAgentRun,
} from "./session-sharing-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";
import {
  prepareSessionSharingProfiles,
  prepareProjectedSessionSharing,
} from "./session-sharing-read.js";

export function resolveSandboxedSessionCreation(
  client: Parameters<typeof resolveOperatorSessionCreation>[0],
  cfg: OpenClawConfig,
): ReturnType<typeof resolveOperatorSessionCreation> | undefined {
  const creation = resolveOperatorSessionCreation(client);
  return resolveCreatorSandbox(cfg, creation) === "required"
    ? { ...creation, sandbox: "required" }
    : undefined;
}

export async function prepareQueuedSessionWrite(params: {
  authority: AdmittedRunOperatorAuthority;
  getConfig: () => OpenClawConfig;
  agentId: string;
  sessionKey: string;
}) {
  const { authority, agentId, sessionKey, getConfig } = params;
  assertAdmittedRunOperatorAuthority(authority);
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: { kind: "operator", profileId: authority.profileId },
    operatorRunAuthority: authority,
    scopes: [...authority.scopes],
  });
  const profiles = await prepareSessionSharingProfiles(client);
  const facts = await prepareSessionMutationFacts({
    cfg: getConfig(),
    agentId,
    sessionKey,
    sessionAccessOnly: true,
  });
  return {
    release: facts.release,
    assertCurrent() {
      const cfg = getConfig();
      const current = facts.readCurrent(cfg);
      const { target } = current;
      const sharing = prepareProjectedSessionSharing({
        cfg,
        client,
        profiles,
        isMember: (_, id) => current.membership.has(id),
        memberAccess: (_, id) => current.memberAccess?.[id],
      });
      if (
        !target?.entry ||
        target.entry.archivedAt !== undefined ||
        authorizeIncognitoSessionTarget({ client, sessionKey, target }) ||
        sharing.authorizeRun(target, Boolean(authority.participationCeiling)) ||
        authorizeSessionMutationTargetPolicy({
          method: "chat.send",
          cfg,
          client,
          target,
          policy: sharing,
        })
      ) {
        throw new ToolAuthorizationError(
          "The requester no longer has write access to this session.",
        );
      }
    },
  };
}

export function prepareGatewayOperatorSessionRun(params: {
  authority: AdmittedRunOperatorAuthority;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  currentSource: () => {
    abortSignal?: AbortSignal;
    assertSourceCurrent?: SessionSourceAssertion;
  };
}) {
  assertAdmittedRunOperatorAuthority(params.authority);
  const source = createDynamicSessionSourceAssertion(
    () => params.currentSource().assertSourceCurrent,
    () => {
      throw createSessionWorkStartChangedError(params.sessionKey, "session source changed");
    },
  );
  const assertCurrent = composeSessionSourceAssertion([source], (assertSources) => {
    params.currentSource().abortSignal?.throwIfAborted();
    assertSources();
  });
  assertCurrent();
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: { kind: "operator", profileId: params.authority.profileId },
    operatorRunAuthority: params.authority,
    scopes: [...params.authority.scopes],
  });
  const creation = resolveSandboxedSessionCreation(
    { ...client, authenticatedUserProfile: { profileId: params.authority.profileId } },
    params.cfg,
  );
  return {
    creation: creation ? { ...creation, via: "run" as const } : undefined,
    assertCurrent,
    assertAuthorized: (entry: SessionEntry | undefined) => {
      assertCurrent();
      const child = readSessionDelegatedParticipation(entry);
      if (child) {
        const admitted = params.authority.participationCeiling;
        if (!admitted?.source || admitted.source.agentId !== params.agentId) {
          throw new ToolAuthorizationError("Participant child has no original-source authority.");
        }
        intersectParticipationCeilings(child, admitted);
        return;
      }
      const error = entry
        ? authorizeSessionAgentRun({
            cfg: params.cfg,
            client,
            target: { agentId: params.agentId, canonicalKey: params.sessionKey, entry },
            invitedSession: Boolean(
              params.authority.participationCeiling &&
              isSessionParticipationSourceTarget(params.authority.participationCeiling, {
                agentId: params.agentId,
                canonicalKey: params.sessionKey,
                entry,
              }),
            ),
          })
        : authorizeGatewaySessionCreation({ cfg: params.cfg, client, agentId: params.agentId });
      if (error) {
        throw new ToolAuthorizationError(error.message);
      }
    },
  };
}
