import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import {
  findPreparedSharingTarget,
  sessionMutationTargetChanged,
  type SessionMutationAuthorizationParams,
  type AuthorizedSessionMutationTarget,
} from "./session-sharing-authorization.js";
import { isSessionOwnRequester, sharingIdentity } from "./session-sharing-policy.js";
import {
  SessionMutationFactsUnavailableError,
  type PreparedSessionSourceFacts,
  type SessionFactsRead,
} from "./session-sharing-preparation.js";

export type AdoptedSessionEntryAssertion = (
  entry: Pick<SessionEntry, "permissionMode" | "toolOverrides">,
) => void;

type CreatedChatTargetAdoption = (assertAdoptedEntry: AdoptedSessionEntryAssertion) => void;

export type ChatSendSessionAdoption = (target: {
  sessionKey: string;
  agentId: string;
  assertAdoptedEntry: AdoptedSessionEntryAssertion;
}) => Promise<void>;

const chatSendSessionAdoption = Symbol("openclaw.gateway.chatSendSessionAdoption");

type AdoptionCarrier = object & { [chatSendSessionAdoption]?: ChatSendSessionAdoption };

export function bindChatSendSessionAdoption<T extends object>(
  authorization: T,
  adopt: ChatSendSessionAdoption,
): T {
  return Object.assign(authorization, { [chatSendSessionAdoption]: adopt });
}

export function readChatSendSessionAdoption(
  authorization: AdoptionCarrier | undefined,
): ChatSendSessionAdoption | undefined {
  return authorization?.[chatSendSessionAdoption];
}

export function readPreparedTargetFacts(
  params: SessionMutationAuthorizationParams,
  retained: SessionFactsRead<PreparedSessionSourceFacts>,
  readSource: PreparedSessionSourceFacts["readSource"],
  sessionKey: string,
) {
  const readCurrent = () => {
    try {
      return retained.readCurrent(params.context.getRuntimeConfig());
    } catch (error) {
      if (error instanceof SessionMutationFactsUnavailableError) {
        throw sessionMutationTargetChanged(params.method, sessionKey);
      }
      throw error;
    }
  };
  let previousFacts: ReturnType<typeof readCurrent> | undefined;
  let preparedRead: import("./session-sharing-read.js").PreparedMutationSharing;
  return {
    storageTarget: retained.storageTarget,
    readSource,
    bindCreation: retained.bindCreation,
    followRegistration: retained.followRegistration,
    prepareRead: retained.prepareRead,
    read: () => {
      const facts = readCurrent();
      if (facts === previousFacts) {
        return preparedRead;
      }
      previousFacts = facts;
      return (preparedRead = {
        target: facts.target && { ...facts.target, readSource },
        storageTarget: retained.storageTarget,
        members: [],
        isMember: (identityId: string) => facts.membership.has(identityId),
        assertCurrent: () => {
          readCurrent();
        },
      });
    },
  };
}

/** Validate the newly retained reader, then bind only after the ordinary target checks pass. */
export function chatAdoption(
  params: SessionMutationAuthorizationParams,
  expected: AuthorizedSessionMutationTarget | undefined,
  withStorage: (run: () => void) => void,
  assertTargetCurrent: (
    target: AuthorizedSessionMutationTarget,
    checked: AuthorizedSessionMutationTarget,
    cfg: OpenClawConfig,
  ) => void,
): CreatedChatTargetAdoption | undefined {
  if (!expected?.absentTarget || expected.created || expected.resolved !== null) {
    return undefined;
  }
  const absent = expected.absentTarget;
  return (assertAdoptedEntry) => {
    const currentCfg = params.context.getRuntimeConfig();
    withStorage(() => {
      const current = findPreparedSharingTarget(params, expected)?.read().target;
      if (
        !current ||
        expected.created ||
        expected.resolved !== null ||
        current.agentId !== absent.agentId ||
        current.canonicalKey !== absent.canonicalKey ||
        current.storePath !== absent.storePath
      ) {
        throw sessionMutationTargetChanged(params.method, expected.sessionKey);
      }
      params.assertPrincipalTargetCurrent?.(current);
      const senderActor = resolveGatewayOperatorRoleActor(params.client);
      const sender = sharingIdentity(params.client, senderActor);
      const creatorId = sessionCreatorProfileId(current.entry.createdActor);
      if (
        !(sender
          ? prepareSessionCreatorProfile(
              sender.id,
              params.client?.preparedSessionProfile?.aliases ?? new Set(),
            )(current.entry.createdActor)
          : isSessionOwnRequester({ cfg: currentCfg, client: params.client }, current) &&
            (creatorId === undefined || creatorId === GATEWAY_OWNER_PROFILE_ID))
      ) {
        throw sessionMutationTargetChanged(params.method, expected.sessionKey);
      }
      assertAdoptedEntry(current.entry);
      const adopted: AuthorizedSessionMutationTarget = {
        ...expected,
        resolved: {
          agentId: current.agentId,
          canonicalKey: current.canonicalKey,
          storeKey: current.storeKey,
          storePath: current.storePath,
          readSource: current.readSource,
        },
        sessionId: current.entry.sessionId?.trim() || null,
        lifecycleRevision: current.entry.lifecycleRevision,
      };
      assertTargetCurrent(expected, adopted, currentCfg);
      Object.assign(expected, adopted);
    });
  };
}
