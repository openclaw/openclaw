import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { readSessionMembersInWorker } from "../../config/sessions/session-sharing-store.js";
import type { ProviderReviewAcknowledgment } from "../../sessions/provider-review.js";
import { readChatSendSessionAdoption } from "../chat-send-session-adoption.js";
import { readSessionMemberProfile } from "../session-member-profile.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { isHumanAddressedChatMessage } from "./chat-human-mentions.js";
import { respondChatSendAdmissionError } from "./chat-send-admission-errors.js";
import { admitChatSend } from "./chat-send-admission.js";
import type { ChatSendDiagnostics } from "./chat-send-diagnostics.js";
import { runChatSendPreAdmission } from "./chat-send-pre-admission.js";
import {
  applyChatSendParticipation,
  normalizeChatSendRequest,
  type NormalizedChatSendRequest,
} from "./chat-send-request.js";
import {
  prepareChatSendNativeRuntimeRestriction,
  prepareChatSendSession,
  qualifyChatSendSession,
  type PreparedChatSendSession,
} from "./chat-send-session.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type ChatSendSetupOptions = {
  sessionCreate?: boolean;
  trustedSystemInput?: boolean;
  activeSteer?: { runId: string; profileId: string };
  isDirectExternalUser?: boolean;
  goalContinuation?: true;
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
};

type ConcurrentSessionAdoption = {
  target?: { sessionKey: string; agentId: string };
  adopt: (error: unknown) => Promise<boolean>;
};

export async function prepareAndAdmitChatSend(
  handler: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  options?: ChatSendSetupOptions,
  diagnostics?: ChatSendDiagnostics,
  releaseSessionStorage?: () => void,
) {
  const adoptSession = readChatSendSessionAdoption(handler.sessionMutationAuthorization);
  let adopted: Promise<boolean> | undefined;
  const adoption: ConcurrentSessionAdoption = {
    adopt: async (error) => {
      const { target } = adoption;
      if (
        !adoptSession ||
        !target ||
        !(error instanceof SessionMutationAuthorizationChangedError)
      ) {
        return false;
      }
      adopted ??= adoptSession({ ...target, assertAdoptedEntry: () => {} }).then(
        () => true,
        () => false,
      );
      return adopted;
    },
  };
  const attempt = (concurrent?: ConcurrentSessionAdoption) =>
    attemptChatSendAdmission(
      handler,
      onAdmissionOwned,
      options,
      diagnostics,
      releaseSessionStorage,
      concurrent,
    );
  try {
    return await attempt(adoption);
  } catch (error) {
    if (!(await adoption.adopt(error))) {
      throw error;
    }
  }
  return attempt();
}

async function attemptChatSendAdmission(
  handler: GatewayRequestHandlerOptions,
  onAdmissionOwned: (() => Promise<boolean>) | undefined,
  options: ChatSendSetupOptions | undefined,
  diagnostics: ChatSendDiagnostics | undefined,
  releaseSessionStorage: (() => void) | undefined,
  adoption: ConcurrentSessionAdoption | undefined,
) {
  const {
    params,
    respond,
    context,
    client,
    hasCurrentClientAuthority,
    sessionMutationAuthorization,
  } = handler;
  const phase = diagnostics?.scope("admission");
  const assertCurrent = sessionMutationAuthorization?.assertCurrent;
  const withCurrent = sessionMutationAuthorization?.withCurrent;
  const assertCurrentAsync = async () =>
    withCurrent ? withCurrent(() => assertCurrent?.()) : assertCurrent?.();
  const normalization = normalizeChatSendRequest({
    params,
    client,
    ...(params.useTalkSettings === true ? { talkSettings: context.getRuntimeConfig().talk } : {}),
    ...(options?.activeSteer ? { activeSteer: options.activeSteer } : {}),
    ...(options?.trustedSystemInput ? { trustedSystemInput: true } : {}),
    ...(options?.goalContinuation ? { goalContinuation: true } : {}),
    ...(options?.providerReviewAcknowledgment
      ? { providerReviewAcknowledgment: options.providerReviewAcknowledgment }
      : {}),
  });
  const normalizedRequest = normalization instanceof Promise ? await normalization : normalization;
  if (!normalizedRequest.ok) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        normalizedRequest.error,
        normalizedRequest.reason ? { details: { reason: normalizedRequest.reason } } : undefined,
      ),
    );
    return undefined;
  }
  if (normalization instanceof Promise || normalizedRequest.value.goalContinuation) {
    try {
      const sibling = readChatSendSessionAdoption(
        sessionMutationAuthorization,
      )?.beforeAdmission?.();
      if (sibling) {
        await sibling;
      }
      assertCurrent?.();
    } catch (error) {
      respondChatSendAdmissionError(error, respond);
      return undefined;
    }
  }
  if (sessionMutationAuthorization?.participationCeiling) {
    const attached = applyChatSendParticipation(normalizedRequest.value);
    if (!attached.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, attached.error));
      return undefined;
    }
  }
  const loadedSession = await prepareChatSendSession({
    request: normalizedRequest.value,
    context,
    client,
    assertCurrent,
    diagnostics,
  });
  if (!loadedSession.ok) {
    respond(
      false,
      undefined,
      typeof loadedSession.error === "string"
        ? errorShape(ErrorCodes.INVALID_REQUEST, loadedSession.error)
        : loadedSession.error,
    );
    return undefined;
  }
  if (adoption) {
    const { sessionKey, agentId } = loadedSession.value;
    adoption.target = { sessionKey, agentId };
  }
  let request: NormalizedChatSendRequest = normalizedRequest.value;
  const admitMentions = async (notifyOnly = false) => {
    const mentions = await context.mentionInbox?.validateRecipientsAsync(
      client,
      loadedSession.value.entry
        ? { sessionKey: loadedSession.value.sessionKey, agentId: loadedSession.value.agentId }
        : { agentId: loadedSession.value.agentId },
      request.mentions?.map((mention) => mention.profileId) ?? [],
      notifyOnly,
    );
    if (!mentions?.ok) {
      respond(
        false,
        undefined,
        mentions?.error ??
          errorShape(
            ErrorCodes.UNAVAILABLE,
            "Human mentions are unavailable; reconnect and retry.",
          ),
      );
      return false;
    }
    return true;
  };
  if (request.mentions) {
    if (!(await admitMentions())) {
      return undefined;
    }
    if (
      isHumanAddressedChatMessage({
        cfg: loadedSession.value.cfg,
        agentId: loadedSession.value.agentId,
        text: request.workContext?.text ?? request.rawMessage,
        mentions: request.mentions,
      })
    ) {
      request = { ...request, humanAddressed: true };
    }
  }
  phase?.mark("authority");
  const preparation = {
    request,
    session: loadedSession.value,
    respond,
    context,
    client,
    assertCurrent,
    sessionMutationAuthorization,
    assertCurrentAsync,
    withCurrent,
  };
  const shouldAdmit = await runChatSendPreAdmission(preparation);
  if (!shouldAdmit) {
    return undefined;
  }
  if (request.mentions && request.p.mentionsNotifyOnly && !(await admitMentions(true))) {
    return undefined;
  }
  let session: PreparedChatSendSession;
  try {
    session = await qualifyChatSendSession(loadedSession.value, releaseSessionStorage);
  } catch (error) {
    respondChatSendAdmissionError(error, respond);
    return undefined;
  }
  if (request.mentions) {
    const { agentId, storeKey, storePath } = session.sessionTarget;
    const { members } = await readSessionMembersInWorker({
      agentId,
      sessionKey: storeKey,
      storePath,
    });
    const memberIds = members.map((member) => member.identityId);
    request = {
      ...request,
      notifyOnlyProfileIds: request.mentions
        .filter(
          ({ profileId, access }) =>
            request.p.mentionsNotifyOnly ||
            (!access && readSessionMemberProfile(profileId, memberIds).present),
        )
        .map((mention) => mention.profileId),
    };
  }
  const nativeRestriction = await prepareChatSendNativeRuntimeRestriction({
    ...preparation,
    request,
    session,
  });
  if (nativeRestriction) {
    respond(false, undefined, nativeRestriction);
    return undefined;
  }
  phase?.mark("runAdmission");
  const admitted = await admitChatSend(
    {
      ...preparation,
      request,
      session,
      sessionCreate: options?.sessionCreate,
      onAdmissionOwned,
      hasCurrentClientAuthority,
      sessionMutationAuthorization,
      withPreparedCurrent: sessionMutationAuthorization?.withPreparedCurrent,
      followRegistration: sessionMutationAuthorization?.followRegistration,
      adoptConcurrentSession: adoption?.adopt,
      diagnostics,
    },
    handler,
  );
  if (!admitted.ok) {
    return undefined;
  }
  phase?.finish();
  return {
    request,
    session,
    admission: admitted.value,
  };
}
