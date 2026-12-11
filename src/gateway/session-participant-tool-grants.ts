import {
  participationAllowsTool,
  resolveParticipationToolRefusal,
  resolveParticipationTools,
  type ParticipationCeiling,
} from "../agents/participation-ceiling.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import {
  listSessionParticipantGrantedTools,
  participantToolGrantPerson,
  updateSessionParticipantToolGrants,
} from "../config/sessions/session-participant-tool-grant-owner.js";
import { readSessionMembersInWorker } from "../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  GATEWAY_OWNER_ONLY_CORE_TOOLS,
  resolveOperatorScopedToolDenylist,
} from "../security/dangerous-tools.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { resolveOperatorRolePolicyForProfile } from "./operator-role-policy.js";
import { emitSessionsChanged } from "./server-methods/session-change-event.js";
import {
  runExclusiveSharingMutation,
  sharingStopTarget,
} from "./server-methods/sessions-sharing-authority.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import type { SessionSharingTarget } from "./session-sharing-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";

const ceilingAuthorityTools = new Set<string>([
  ...GATEWAY_OWNER_ONLY_CORE_TOOLS,
  ...resolveOperatorScopedToolDenylist(false, undefined),
  AUTOMATIONS_TOOL_NAME,
  "github_publish",
]);

export function canGrantParticipantToolForSession(ceiling: ParticipationCeiling, tool: string) {
  return (
    !ceilingAuthorityTools.has(tool) &&
    resolveParticipationToolRefusal(ceiling, tool).status === "requestable"
  );
}

export function withSessionToolGrants(
  invited: readonly string[],
  entry: SessionSharingTarget["entry"],
  profileId: string,
  sessionKey: string,
): string[] {
  const granted = listSessionParticipantGrantedTools(entry, profileId).filter((tool) =>
    canGrantParticipantToolForSession({ kind: "send", profileId, sessionKey }, tool),
  );
  return [...new Set([...invited, ...granted])];
}

function grantScope(target: SessionSharingTarget) {
  return { agentId: target.agentId, sessionKey: target.storeKey, storePath: target.storePath };
}

export async function hasParticipantSessionToolGrant(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  profileId: string;
  tool: string;
}): Promise<boolean> {
  const read = await prepareSessionMutationFacts(params);
  try {
    const target = read.readCurrent(params.cfg).target;
    if (!target || target.entry.sessionId !== params.sessionId) {
      throw new Error("The session changed before access could be requested.");
    }
    return listSessionParticipantGrantedTools(target.entry, params.profileId).includes(params.tool);
  } finally {
    read.release();
  }
}

export async function recordParticipantSessionToolGrant(params: {
  context: GatewayRequestContext;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  profileId: string;
  tool: string;
  grantedBy: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { context } = params;
  const cfg = context.getRuntimeConfig();
  const read = await prepareSessionMutationFacts({
    cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  try {
    const readTarget = () => {
      params.assertCurrent();
      const target = read.readCurrent(context.getRuntimeConfig()).target;
      if (!target || target.entry.sessionId !== params.sessionId) {
        throw new Error("The session changed before access could be allowed for it.");
      }
      return target;
    };
    const selected = readTarget();
    const person = participantToolGrantPerson(params.profileId);
    await runExclusiveSharingMutation(selected, read.storageTarget.storePath, async () => {
      const target = readTarget();
      const scope = grantScope(target);
      const { members } = await readSessionMembersInWorker(scope);
      if (
        !members.some(
          (member) =>
            participantToolGrantPerson(member.identityId) === person &&
            (member.access === undefined || member.access === "send"),
        )
      ) {
        throw new Error(
          "This person is no longer a participant who can send in this session; access was not allowed.",
        );
      }
      const { changed } = await updateSessionParticipantToolGrants(scope, {
        expectedSessionId: params.sessionId,
        change: {
          kind: "add",
          grant: {
            profileId: person,
            tool: params.tool,
            grantedBy: params.grantedBy,
            grantedAt: Date.now(),
          },
        },
        assertCurrent: () => {
          readTarget();
        },
      });
      if (changed) {
        emitSessionsChanged(context, {
          reason: "sharing",
          sessionKey: target.canonicalKey,
          agentId: target.agentId,
        });
      }
    });
  } finally {
    read.release();
  }
}

export async function clearParticipantSessionToolGrants(
  target: SessionSharingTarget,
  person: string,
  assertCurrent: () => void,
): Promise<boolean> {
  const { changed } = await updateSessionParticipantToolGrants(grantScope(target), {
    expectedSessionId: target.entry.sessionId,
    change: { kind: "remove", person },
    assertCurrent,
  });
  return changed;
}

export async function revokeParticipantSessionToolGrant(params: {
  context: GatewayRequestContext;
  target: SessionSharingTarget;
  person: string;
  tool: string;
  assertCurrent: () => void;
}): Promise<{ changed: boolean; stop?: ReturnType<typeof stopWorkStartedBy> }> {
  const { context, target, person, tool } = params;
  const { changed } = await updateSessionParticipantToolGrants(grantScope(target), {
    expectedSessionId: target.entry.sessionId,
    change: { kind: "remove", person, tool },
    assertCurrent: params.assertCurrent,
  });
  if (!changed) {
    return { changed };
  }
  emitSessionsChanged(context, {
    reason: "sharing",
    sessionKey: target.canonicalKey,
    agentId: target.agentId,
  });
  const cfg = context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig();
  const roleTools = resolveParticipationTools(
    resolveOperatorRolePolicyForProfile(person, cfg)?.sessions,
  );
  if (
    participationAllowsTool(
      { kind: "send", profileId: person, sessionKey: target.canonicalKey, tools: roleTools },
      tool,
    )
  ) {
    return { changed };
  }
  return {
    changed,
    stop: stopWorkStartedBy(context, {
      profileId: person,
      session: sharingStopTarget(target),
      stopReason: "access-reduced",
      lostWriteAccess: (initiator) => {
        const ceiling = initiator.participationCeiling;
        return Boolean(
          ceiling &&
          ceiling.sessionKey === target.canonicalKey &&
          participationAllowsTool(ceiling, tool),
        );
      },
      lostWorkerWriteAccess: () => false,
    }),
  };
}
