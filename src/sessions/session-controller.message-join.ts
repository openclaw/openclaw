import {
  captureReplyToolAuthorityCallerBinding,
  recordPreparedToolAuthorityRead,
  type ReplyToolAuthorityContinuation,
} from "../agents/harness/host-private-capabilities.js";
import { resolveRequesterPrincipalKey } from "../agents/requester-origin.js";
import { resolveModelSelectionFallbackPolicy } from "../auto-reply/reply/agent-runner-run-params.js";
import {
  MessageInjectionPolicyMismatchError,
  MessageInjectionTargetUnavailableError,
} from "../auto-reply/reply/message-injection-authority.js";
import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
import { prepareFollowupRunToolAuthorityFingerprint } from "../auto-reply/reply/reply-tool-authority.js";
import type { prepareSteeringDelivery } from "../auto-reply/reply/steering-delivery-preparation.js";
import { isPersonInputProvenance, isTalkConsultInputProvenance } from "./input-provenance.js";
import {
  replyMessageInjectionTargetOwner,
  type ReplyMessageInjectionTarget,
  type ReplyOperation,
  type ReplyToolAuthorityOverlay,
} from "./session-controller.contracts.js";
import {
  captureReplySessionExecutionSelection,
  isSameReplyExecutionSelection,
} from "./session-controller.execution-selection.js";

export async function prepareReplyMessageContinuation(params: {
  target: ReplyMessageInjectionTarget;
  input: ReplyToolAuthorityContinuation;
  delivery: ReturnType<typeof prepareSteeringDelivery>;
  assertCurrent: () => void;
}) {
  const owner = params.target[replyMessageInjectionTargetOwner];
  const provenance = params.input.caller.inputProvenance;
  if (
    !isPersonInputProvenance(provenance) ||
    (isTalkConsultInputProvenance(provenance) && params.input.caller.toolsAllow)
  ) {
    return { kind: "unsupported" as const };
  }
  const principal = resolveRequesterPrincipalKey({
    ...params.input.caller,
    messageChannel: params.input.caller.originatingChannel,
  });
  const fingerprint = owner.toolAuthorityFingerprint;
  if (!fingerprint) {
    return { kind: "unsupported" as const };
  }
  const assertOwner = () => {
    params.assertCurrent();
    if (!fingerprint || owner.toolAuthorityFingerprint !== fingerprint) {
      throw new MessageInjectionTargetUnavailableError(
        "The reply target changed. Start a new turn to retry.",
      );
    }
  };
  assertOwner();
  try {
    const selected = captureReplyToolAuthorityCallerBinding(
      owner.projectToolAuthorityFingerprintAsync,
      params.input,
      fingerprint,
      undefined,
      assertOwner,
    );
    const observation = selected?.joinObservation;
    if (
      !selected ||
      !observation ||
      ((!selected.continuationKind || isTalkConsultInputProvenance(provenance)) &&
        (!principal || principal !== owner.requesterPrincipalKey))
    ) {
      return { kind: "unsupported" as const };
    }
    params.delivery.bindAdmission({
      matchesExecutionSettings: (entry, agentId) =>
        isSameReplyExecutionSelection(
          observation.executionSelection,
          captureReplySessionExecutionSelection({
            config: params.input.config,
            agentId,
            sessionEntry: entry,
          }),
        ),
    });
    await params.delivery.prepareCurrent();
    selected.assertCurrent();
    if (
      !isSameReplyExecutionSelection(
        observation.executionSelection,
        params.input.executionSelection,
      )
    ) {
      throw new MessageInjectionPolicyMismatchError(
        "execution-settings-changed",
        "The execution settings changed before steering",
      );
    }
    const caller = await selected.prepare();
    selected.assertCurrent();
    if (!caller) {
      return { kind: "unsupported" as const };
    }
    await caller.prepareCurrent();
    selected.assertCurrent();
    params.delivery.assertCurrent();
    const retained = caller.retainCurrent();
    const assertCurrent = () => {
      selected.assertCurrent();
      retained.assertCurrent();
      params.delivery.assertCurrent();
    };
    return {
      kind: "prepared" as const,
      fingerprint,
      continuationKind: selected.continuationKind,
      allowPendingUserInputAnswer: selected.allowPendingUserInputAnswer,
      read: () => {
        assertCurrent();
        return fingerprint;
      },
      prepareCurrent: async () => {
        assertCurrent();
        await caller.prepareCurrent();
        await params.delivery.prepareCurrent();
        assertCurrent();
        recordPreparedToolAuthorityRead({
          ...caller,
          assertLegacyCurrent: assertCurrent,
        });
      },
      release: () => retained.release(),
    };
  } catch (error) {
    params.assertCurrent();
    if (error instanceof MessageInjectionTargetUnavailableError) {
      return {
        kind: "deferred" as const,
        reason:
          error.runtimeReason === "availability_check_failed"
            ? ("injection_unavailable" as const)
            : ("reply-owner-ended" as const),
        errorMessage: error.message,
      };
    }
    assertOwner();
    if (error instanceof MessageInjectionPolicyMismatchError) {
      return { kind: "deferred" as const, reason: error.reason, errorMessage: error.message };
    }
    throw error;
  }
}

export async function prepareReplyMessageJoin(params: {
  followupRun: FollowupRun;
  operation: ReplyOperation;
  target: ReplyMessageInjectionTarget;
  assertCurrent: () => void;
  continuation?: ReplyToolAuthorityContinuation;
  delivery: ReturnType<typeof prepareSteeringDelivery>;
  collaborativeCaller?: ReplyToolAuthorityOverlay;
}) {
  const { followupRun, operation, target, assertCurrent } = params;
  const requesterMismatch = hasReplySteeringRequesterMismatch(followupRun, operation);
  if (params.continuation) {
    const joined = await prepareReplyMessageContinuation({
      target,
      input: params.continuation,
      delivery: params.delivery,
      assertCurrent,
    });
    if (joined.kind === "deferred") {
      return joined;
    }
    if (joined.kind === "prepared") {
      return {
        kind: "prepared" as const,
        toolAuthority: joined,
        toolAuthorityFingerprint: joined.fingerprint,
        automaticFallbackRoute: undefined,
        pendingInputAuthorityFingerprint: undefined,
        collaborativeCaller: undefined,
        continuationKind: joined.continuationKind,
        allowPendingUserInputAnswer: joined.allowPendingUserInputAnswer,
        prepareCurrent: joined.prepareCurrent,
      };
    }
  }
  if (requesterMismatch && !params.collaborativeCaller) {
    return {
      kind: "deferred" as const,
      reason: "requester-mismatch" as const,
      errorMessage: undefined,
    };
  }
  const legacy = await prepareLegacyReplySteeringAuthority(
    followupRun,
    operation,
    assertCurrent,
    params.collaborativeCaller,
  );
  if (legacy.shouldQueueAuthorityMismatch) {
    legacy.toolAuthority.release();
    return {
      kind: "deferred" as const,
      reason: legacy.requesterMismatch
        ? ("requester-mismatch" as const)
        : ("tool_authority_mismatch" as const),
      errorMessage: undefined,
    };
  }
  return {
    kind: "prepared" as const,
    toolAuthority: legacy.toolAuthority,
    toolAuthorityFingerprint: legacy.toolAuthorityFingerprint,
    automaticFallbackRoute: legacy.automaticFallbackRoute,
    pendingInputAuthorityFingerprint: legacy.pendingInputAuthorityFingerprint,
    collaborativeCaller: legacy.collaborativeCaller,
    continuationKind: undefined,
    allowPendingUserInputAnswer: undefined,
    prepareCurrent: async () => {
      legacy.toolAuthority.read();
    },
  };
}

async function prepareLegacyReplySteeringAuthority(
  followupRun: FollowupRun,
  operation: ReplyOperation | undefined,
  assertCurrent: () => void = () => {},
  collaborativeCaller?: ReplyToolAuthorityOverlay,
) {
  const requesterMismatch = hasReplySteeringRequesterMismatch(followupRun, operation);
  const activeFingerprint = operation?.toolAuthorityFingerprint;
  const activeRoute = operation?.toolAuthorityRoute;
  const incoming = await prepareFollowupRunToolAuthorityFingerprint(
    followupRun,
    undefined,
    assertCurrent,
  );
  let atActiveRoute: typeof incoming | undefined;
  let retained: typeof incoming | undefined;
  try {
    const incomingFingerprint = incoming.read();
    atActiveRoute = activeRoute
      ? await prepareFollowupRunToolAuthorityFingerprint(followupRun, activeRoute, assertCurrent)
      : undefined;
    const incomingAtActiveRoute = atActiveRoute?.read();
    assertCurrent();
    if (operation?.result || operation?.abortSignal.aborted) {
      retained = incoming;
      return {
        toolAuthority: incoming,
        toolAuthorityFingerprint: incomingFingerprint,
        automaticFallbackRoute: undefined,
        pendingInputAuthorityFingerprint: undefined,
        collaborativeCaller: undefined,
        requesterMismatch,
        shouldQueueAuthorityMismatch: true,
      };
    }
    if (
      operation &&
      (operation.toolAuthorityRoute !== activeRoute ||
        operation.toolAuthorityFingerprint !== activeFingerprint)
    ) {
      throw new Error("The reply target changed during preparation. Start a new turn to retry.");
    }
    const authorityMismatch = operation !== undefined && activeFingerprint !== incomingFingerprint;
    const routeOnlyMismatch =
      !requesterMismatch &&
      authorityMismatch &&
      activeFingerprint !== undefined &&
      incomingAtActiveRoute === activeFingerprint;
    const selectedRoute = operation?.requestedToolAuthorityRoute;
    const selectionChanged =
      selectedRoute !== undefined &&
      (selectedRoute.provider !== followupRun.run.provider ||
        selectedRoute.model !== followupRun.run.model);
    const activeRouteDiffers =
      activeRoute !== undefined &&
      (activeRoute.provider !== followupRun.run.provider ||
        activeRoute.model !== followupRun.run.model);
    const fallbackRoute = operation?.automaticFallbackRoute;
    const fallbackSelection =
      routeOnlyMismatch || (collaborativeCaller && activeRouteDiffers)
        ? resolveModelSelectionFallbackPolicy(followupRun.run)
        : undefined;
    const compatibleFallbackRoute =
      selectedRoute !== undefined &&
      !selectionChanged &&
      fallbackSelection?.kind !== "disabled_by_model_override" &&
      fallbackSelection?.kind !== "disabled_by_model_selection_lock" &&
      fallbackRoute?.provider === activeRoute?.provider &&
      fallbackRoute?.model === activeRoute?.model
        ? fallbackRoute
        : undefined;
    if (
      operation &&
      collaborativeCaller &&
      !selectionChanged &&
      (!activeRouteDiffers || compatibleFallbackRoute !== undefined) &&
      activeFingerprint &&
      (requesterMismatch || authorityMismatch)
    ) {
      const caller = { ...collaborativeCaller, allowCollaborativeSteering: true as const };
      const projected = await operation.projectToolAuthorityFingerprintAsync(caller);
      assertCurrent();
      if (
        operation.toolAuthorityRoute !== activeRoute ||
        operation.toolAuthorityFingerprint !== activeFingerprint
      ) {
        throw new Error("The reply target changed during preparation. Start a new turn to retry.");
      }
      if (projected === activeFingerprint) {
        return {
          toolAuthority: {
            read: () => {
              assertCurrent();
              if (operation.result || operation.abortSignal.aborted) {
                throw new MessageInjectionTargetUnavailableError(
                  "Reply steering target is no longer running",
                );
              }
              return activeFingerprint;
            },
            release() {},
          },
          toolAuthorityFingerprint: activeFingerprint,
          automaticFallbackRoute: compatibleFallbackRoute,
          pendingInputAuthorityFingerprint: undefined,
          collaborativeCaller,
          requesterMismatch,
          shouldQueueAuthorityMismatch: false,
        };
      }
    }
    const automaticFallbackRoute = routeOnlyMismatch ? compatibleFallbackRoute : undefined;
    retained = automaticFallbackRoute && atActiveRoute ? atActiveRoute : incoming;
    return {
      toolAuthority: retained,
      toolAuthorityFingerprint: automaticFallbackRoute
        ? (incomingAtActiveRoute ?? incomingFingerprint)
        : incomingFingerprint,
      automaticFallbackRoute,
      pendingInputAuthorityFingerprint: routeOnlyMismatch ? activeFingerprint : undefined,
      collaborativeCaller: undefined,
      requesterMismatch,
      shouldQueueAuthorityMismatch:
        requesterMismatch || selectionChanged || (authorityMismatch && !routeOnlyMismatch),
    };
  } finally {
    if (retained !== incoming) {
      incoming.release();
    }
    if (atActiveRoute && retained !== atActiveRoute) {
      atActiveRoute.release();
    }
  }
}

export function hasReplySteeringRequesterMismatch(
  followupRun: FollowupRun,
  operation: ReplyOperation | undefined,
): boolean {
  const requesterPrincipalKey = resolveRequesterPrincipalKey({
    ...followupRun.run,
    messageChannel: followupRun.originatingChannel,
    operatorAuthority: followupRun.operatorAuthority,
  });
  return (
    followupRun.currentInboundEventKind !== "room_event" &&
    (!followupRun.run.inputProvenance ||
      followupRun.run.inputProvenance.kind === "external_user") &&
    (!requesterPrincipalKey || requesterPrincipalKey !== operation?.requesterPrincipalKey)
  );
}
