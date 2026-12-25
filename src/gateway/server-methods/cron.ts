import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateCronGetParams,
  validateCronRemoveParams,
  validateCronStatusParams,
  validateCronUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { captureCronStreamSandboxTarget } from "../../agents/sandbox/stream-context.js";
import { bindCronSelfRemovalCommitGuard } from "../../cron/active-jobs.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../../cron/agent-id.js";
import {
  CronJobConfigRevisionConflictError,
  resolveCronJobConfigRevision,
} from "../../cron/config-revision.js";
import { resolveCronDeliveryFailurePreview } from "../../cron/delivery-preview.js";
import { resolveScheduledPrincipal } from "../../cron/execution-context.js";
import {
  assertCronOwnerAccountReplacementSupported,
  clearCronOwnerAccountPins,
  replaceCronOwnerAccountAuthority,
} from "../../cron/human-owner.js";
import { resolveCronRunSessionKeys } from "../../cron/isolated-agent/session-key.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import {
  cronOperatorSnapshotMatchesOwner,
  cronPersonalProfileMatchesOwner,
} from "../../cron/operator-source-retention.js";
import {
  canRetainCronRecipientSource,
  clearCronInferenceBinding,
  cronPendingAssignmentChangesExecution,
  cronJobUsesCurrentOwnerAccount,
  isCronReceivingOwnerSource,
  reconcileRuntimeAuthority,
  resolveCronExecutionChanges,
  cronOwnerDeviceSource,
  resolveCronOperatorExecutionRevision,
} from "../../cron/service/jobs-tool-policy.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import type { CronUpdateOptions } from "../../cron/service/state.js";
import { CronStoreSelectionRequiredError } from "../../cron/store/selection-error.js";
import { CronStreamApprovalEndedError } from "../../cron/stream-approval-outcome.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronDeliveryPreview, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../cron-creator-authority-grant.js";
import {
  cronDeviceSignInEnded,
  cronGatewaySecretChanged,
  retainCronControlSource,
} from "../cron-operator-source.js";
import {
  AutomationEditError,
  CronPermissionRefusal,
  operatorRefusalText,
} from "../operator-refusal.js";
import { cronAcknowledgeFailureHandler } from "./cron-acknowledge-failure.js";
import { cronAddHandler } from "./cron-add.js";
import { cronBindHandler } from "./cron-bind.js";
import {
  assertCronModelJobAllowed,
  cronCreateMatchesCallerScope,
  cronJobMatchesCallerScope,
  cronPersonalJobMatches,
  readCronCallerScope,
  resolveCronCreatorAuthorityCapture,
  resolveCronStreamExecPolicy,
  resolveCronMutationCommitGuard,
  resolveCronRequesterProvenanceForJob,
  resolveCronScheduledToolPolicyForCaller,
} from "./cron-caller-scope.js";
import { isDirectGatewayUserClient } from "./cron-creator-authority-admission.js";
import { prepareCronCreatorSession } from "./cron-creator-session.js";
import { isCronInvalidRequestError } from "./cron-error-classification.js";
import { cronHistoryHandler } from "./cron-history.js";
import {
  assertHumanCronJobAccess,
  assertSharedOwnerAssignment,
  assertHumanCronExecutionAccess,
  assertHumanCronTargetAccess,
  captureHumanCronAccess,
  cronViewerAccess,
  humanCronUpdatePatch,
  prepareCronOwnerChange,
} from "./cron-human-owner.js";
import {
  assertValidCronUpdatePatch,
  captureCronCreatorSession,
  normalizeCronUpdateRequest,
  prepareCronModelSelectionGuard,
} from "./cron-input-validation.js";
import {
  assertCronReadCurrent,
  assertTrustedJobNarrowingOwner,
  cronUpdateNarrowsTrustedJob,
  resolveCronJobId,
  respondInvalidCronParams,
  respondMissingCronJobId,
  respondCronJobNotFound,
  respondCronPatchOutsideCallerScope,
  respondRefusedCronAgent,
  resolveCronScopedToolEditRefusal,
  scopedCronJobHandler,
} from "./cron-job-access.js";
import { cronListHandler } from "./cron-list.js";
import { cronListSuspendedHandler, cronReauthorizeHandler } from "./cron-reauthorize.js";
import { respondCronJobConfigRevisionConflict } from "./cron-revision-error.js";
import { cronRunHandler } from "./cron-run.js";
import { cronRunsHandler } from "./cron-runs.js";
import { cronScratchHandlers } from "./cron-scratch.js";
import { withCronStreamExecApproval } from "./cron-stream-approval.js";
import { cronWakeHandler } from "./cron-wake.js";
import type { GatewayReadErrorHandler } from "./prepared-read.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const cronHandlers: GatewayRequestHandlers = {
  wake: cronWakeHandler,
  "cron.list": cronListHandler,
  "cron.listSuspended": cronListSuspendedHandler,
  "cron.reauthorize": cronReauthorizeHandler,
  "cron.status": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateCronStatusParams, "cron.status", respond)) {
      return;
    }
    respond(true, await context.cron.status(), undefined);
  },
  "cron.get": scopedCronJobHandler(
    "cron.get",
    validateCronGetParams,
    ({ respond, client, context }, { human, job, accountViewer }) => {
      const view = cronJobReadView(job);
      if (isDirectGatewayUserClient(client)) {
        const current =
          job.pendingOwnerProfileId || job.ownerTransferPending ? context.cron.getJob(job.id) : job;
        Object.assign(view, cronViewerAccess(human, view, current, accountViewer));
      }
      respond(true, view, undefined);
    },
    {
      allowCurrentJob: true,
      checkVisibility: true,
      preserveCronGetWireMessage: true,
    },
  ),
  "cron.acknowledgeFailure": cronAcknowledgeFailureHandler,
  ...cronScratchHandlers,
  "cron.add": cronAddHandler,
  "cron.bind": cronBindHandler,
  "cron.update": async (request) => {
    const { params, respond, context, client, signal, hasCurrentClientAuthority } = request;
    const { assertCurrent: sessionMutationCommitGuard } =
      readGatewayRequestMutationAuthority(request);
    sessionMutationCommitGuard();
    const respondUpdateError = (error: unknown) => {
      if (error instanceof CronJobConfigRevisionConflictError) {
        respondCronJobConfigRevisionConflict(respond, error);
        return;
      }
      if (error instanceof CronPermissionRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, error.message));
        return;
      }
      if (error instanceof AutomationEditError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      respondInvalidCronParams(respond, "cron.update", formatErrorMessage(error));
    };
    let candidate: unknown;
    let normalizedPatch: CronJobPatch | null;
    try {
      ({ candidate, normalizedPatch } = normalizeCronUpdateRequest(params));
    } catch (err) {
      respondUpdateError(err);
      return;
    }
    if (!assertValidParams(candidate, validateCronUpdateParams, "cron.update", respond)) {
      return;
    }
    if (!normalizedPatch) {
      respondInvalidCronParams(respond, "cron.update", "patch did not normalize");
      return;
    }
    const human = captureHumanCronAccess(client);
    const callerScope = readCronCallerScope(client);
    const useOwnAccount = candidate.executionAccount === "self";
    const authorizeOwnerExecution = candidate.authorizeOwnerExecution === true;
    if (
      authorizeOwnerExecution &&
      (callerScope ||
        useOwnAccount ||
        !candidate.expectedConfigRevision ||
        Object.keys(normalizedPatch).length)
    ) {
      respondInvalidCronParams(
        respond,
        "cron.update",
        "Authorize future runs from the owner’s signed-in account after reviewing the current settings. Save any edits separately.",
      );
      return;
    }
    if (useOwnAccount) {
      if (callerScope || !human.canSupplyAccount || !human.profileId) {
        respondInvalidCronParams(
          respond,
          "cron.update",
          "Sign in with your own profile to use your account. Shared owner requires administrator access.",
        );
        return;
      }
      if (!candidate.expectedConfigRevision) {
        respondInvalidCronParams(
          respond,
          "cron.update",
          "Refresh the automation and review its current settings before using your account.",
        );
        return;
      }
      if (
        normalizedPatch.ownerProfileId !== undefined &&
        normalizedPatch.ownerProfileId !== human.profileId
      ) {
        respondInvalidCronParams(
          respond,
          "cron.update",
          "Using your account cannot assign this automation to another owner.",
        );
        return;
      }
      normalizedPatch = { ...normalizedPatch, ownerProfileId: human.profileId };
    }
    const jobId = resolveCronJobId(candidate);
    if (!jobId) {
      respondMissingCronJobId(respond, "cron.update");
      return;
    }
    const cfg = context.getRuntimeConfig();
    const currentJob = await context.cron.readJob(jobId);
    const personalEdit =
      !callerScope?.manageAll &&
      Boolean(currentJob && cronPersonalJobMatches(currentJob, callerScope));
    if (
      !currentJob ||
      (!personalEdit &&
        !cronJobMatchesCallerScope({
          job: currentJob,
          callerScope,
          defaultAgentId: context.cron.getDefaultAgentId(),
        }))
    ) {
      respondCronJobNotFound(respond, jobId);
      return;
    }
    const { patch, passiveHost } = humanCronUpdatePatch(human, currentJob, normalizedPatch);
    const singleField = Object.keys(normalizedPatch).length === 1;
    const acceptingOwner =
      !useOwnAccount &&
      candidate.expectedConfigRevision &&
      singleField &&
      patch.ownerProfileId &&
      patch.ownerProfileId === human.transferRecipient(currentJob)
        ? patch.ownerProfileId
        : undefined;
    if (!human.canManage(currentJob, acceptingOwner)) {
      respondCronJobNotFound(respond, jobId);
      return;
    }
    if (currentJob.openClawIdSuspension) {
      respondInvalidCronParams(
        respond,
        "cron.update",
        "Reauthorize the suspended automation from the OpenClaw ID reset review.",
      );
      return;
    }
    const accountModel =
      currentJob.payload.kind === "systemEvent" &&
      patch.payload?.kind === "agentTurn" &&
      typeof patch.payload.model === "string" &&
      singleField &&
      Object.keys(patch.payload).length === 2
        ? patch.payload.model
        : undefined;
    const accountOnly = accountModel !== undefined;
    const clearsInferenceBinding =
      accountOnly ||
      (patch.payload?.kind === "agentTurn" &&
        Object.hasOwn(patch.payload, "model") &&
        client?.connect.client.id === GATEWAY_CLIENT_NAMES.CLI &&
        client.connect.client.mode === GATEWAY_CLIENT_MODES.CLI);
    if (accountOnly && splitTrailingAuthProfile(accountModel).profile) {
      respondInvalidCronParams(
        respond,
        "cron.update",
        "A system event uses its main session’s model and account. Choose the account in that session with /model <provider/model>@<account>.",
      );
      return;
    }
    const transferredCreator =
      personalEdit &&
      Boolean(
        currentJob.ownerProfileId &&
        currentJob.ownerProfileId !== callerScope?.personalProfileId &&
        !cronPersonalProfileMatchesOwner(
          callerScope?.personalProfileId,
          currentJob.ownerProfileId,
          readResidentUserProfileId,
        ),
      );
    let needsOwnerConsent = false;
    let keepExecutionSource = passiveHost;
    let renewSignIn: boolean;
    let editorProfileId =
      callerScope?.personalProfileId ??
      client?.internal?.operatorRunAuthority?.recoverySnapshot?.profileId ??
      client?.authenticatedUserProfile?.profileId;
    const definitionPatch: CronJobPatch = accountOnly ? {} : { ...patch };
    if (authorizeOwnerExecution && currentJob.enabled) {
      definitionPatch.enabled = false;
    }
    let expectedRevision =
      candidate.expectedConfigRevision ??
      (personalEdit || accountOnly ? resolveCronJobConfigRevision(currentJob) : undefined);
    let assertOwnerSelectionCurrent: (() => void) | undefined;
    try {
      assertOwnerSelectionCurrent = await prepareCronOwnerChange(client, patch);
    } catch (error) {
      respondUpdateError(error);
      return;
    }
    let offerOwnerProfileId: string | null | undefined;
    const transferTo = patch.ownerProfileId;
    const changingOwner = Boolean(transferTo && transferTo !== currentJob.ownerProfileId);
    const assigningSelf = changingOwner && !callerScope && human.profileId === transferTo;
    const assigningSharedOwner = assigningSelf && transferTo === GATEWAY_OWNER_PROFILE_ID;
    const takingOwnership = Boolean(
      useOwnAccount ||
      acceptingOwner ||
      (assigningSelf && (assigningSharedOwner ? !currentJob.enabled : currentJob.enabled)),
    );
    if (transferTo) {
      definitionPatch.ownerProfileId = transferTo;
      if (transferTo === GATEWAY_OWNER_PROFILE_ID) {
        expectedRevision ??= resolveCronJobConfigRevision(currentJob);
      }
      if (changingOwner && !useOwnAccount) {
        delete definitionPatch.enabled;
      }
      if (
        changingOwner &&
        currentJob.enabled &&
        !takingOwnership &&
        !(singleField && canRetainCronRecipientSource(currentJob, transferTo))
      ) {
        offerOwnerProfileId = transferTo;
        delete definitionPatch.ownerProfileId;
      } else if (currentJob.pendingOwnerProfileId) {
        offerOwnerProfileId = null;
      }
    }
    const sharedOffer = offerOwnerProfileId === GATEWAY_OWNER_PROFILE_ID;
    const creatorScope =
      callerScope?.manageAll &&
      (!callerScope.sessionKey ||
        currentJob.owner?.sessionKey !== callerScope.sessionKey ||
        normalizeAccountId(currentJob.owner?.accountId) !== callerScope.accountId)
        ? undefined
        : callerScope && { ...callerScope, manageAll: undefined };
    let capture: ReturnType<typeof resolveCronCreatorAuthorityCapture>;
    let assertPersonalModelSelectionCurrent: (() => void) | undefined;
    let operatorCapture:
      | (Awaited<ReturnType<typeof captureCronCreatorSession>> & {
          assertOperatorSourceCurrent?: () => void;
          usesStandingAuthority?: true;
        })
      | undefined;
    let sourceConversation: CronStoredJob["sourceConversation"];
    let processSource: CronStoredJob["streamOperatorSource"];
    let operatorSourceExecutionRevision: string | undefined;
    let ownerDeviceAction: "control" | "replace" | undefined;
    let streamExecPolicy: ReturnType<typeof resolveCronStreamExecPolicy>;
    const requiresStreamExec = cronUpdateRequiresStreamExecAuthority(patch, currentJob);
    let captureNativeStreamSource: boolean;
    let creatorSessionId: string | undefined;
    if (respondCronPatchOutsideCallerScope(patch, callerScope, respond)) {
      return;
    }
    if (
      ("agentId" in patch || "sessionTarget" in patch || "sessionKey" in patch) &&
      respondRefusedCronAgent(
        tryResolveCronJobEffectiveAgentId(
          { ...currentJob, ...patch },
          context.cron.getDefaultAgentId(),
        ),
        respond,
      )
    ) {
      return;
    }
    if (patch.schedule) {
      const timestampValidation = validateScheduleTimestamp(patch.schedule);
      if (!timestampValidation.ok) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, timestampValidation.message),
        );
        return;
      }
    }
    const toolsAllow = patch.payload?.toolsAllow;
    const touchesToolRuntime = patch.payload !== undefined || Object.hasOwn(patch, "trigger");
    const narrowsTrustedJob = cronUpdateNarrowsTrustedJob(currentJob, patch, callerScope);
    let adoptPersonalOwner: CronUpdateOptions["adoptPersonalOwner"];
    if (
      personalEdit &&
      callerScope?.sessionKey &&
      (narrowsTrustedJob || (!currentJob.scheduledToolPolicy && toolsAllow !== undefined)) &&
      (currentJob.owner?.sessionKey !== callerScope.sessionKey ||
        currentJob.owner.accountId !== callerScope.accountId)
    ) {
      const agentId = resolveCronJobEffectiveAgentId(currentJob, context.cron.getDefaultAgentId());
      adoptPersonalOwner = {
        agentId,
        accountId: callerScope.accountId,
        sessionKey:
          currentJob.owner?.sessionKey ??
          currentJob.sourceConversation?.sessionKey ??
          resolveCronRunSessionKeys({ job: currentJob, agentId, cfg }).agentSessionKey,
      };
    }
    let toolOptions:
      | Pick<CronUpdateOptions, "scheduledToolPolicy" | "toolsAllowExecTarget">
      | undefined;
    let deliveryPreview: CronDeliveryPreview | undefined;
    let acceptingPendingOwner = false;
    let preservingOwnAccount = false;
    const applyCallerToolPolicyAfterAccess =
      callerScope !== undefined && !callerScope.manageAll && !personalEdit;
    const validateUpdate = async (jobToUpdate: CronStoredJob) => {
      assertHumanCronJobAccess(human, jobToUpdate, acceptingOwner);
      if (useOwnAccount && !human.canReplaceAccount(jobToUpdate)) {
        throw new TypeError(
          "Only the automation’s personal owner or an administrator can use their own account.",
        );
      }
      if (
        !useOwnAccount &&
        changingOwner &&
        !acceptingOwner &&
        transferTo === GATEWAY_OWNER_PROFILE_ID
      ) {
        await assertSharedOwnerAssignment(
          human,
          jobToUpdate,
          patch,
          cfg,
          assigningSharedOwner && singleField ? candidate.expectedConfigRevision : undefined,
        );
      }
      assertHumanCronExecutionAccess(
        human,
        jobToUpdate,
        takingOwnership || authorizeOwnerExecution ? undefined : normalizedPatch,
        definitionPatch,
      );
      if (authorizeOwnerExecution && !human.canAuthorizeOwnerExecution(jobToUpdate)) {
        throw new TypeError(
          "Only the automation’s assigned owner can authorize its pending execution.",
        );
      }
      assertOwnerSelectionCurrent?.();
      assertCronModelJobAllowed(client, cfg, jobToUpdate, patch);
      const nextJob = await assertValidCronUpdatePatch({
        cfg,
        defaultAgentId: context.cron.getDefaultAgentId(),
        currentJob: jobToUpdate,
        patch: definitionPatch,
        lastChannel: await context.cron.resolveLastDeliveryChannel?.(jobToUpdate, definitionPatch),
        adoptPersonalOwner,
        toolOptions: useOwnAccount || applyCallerToolPolicyAfterAccess ? undefined : toolOptions,
      });
      if (useOwnAccount) {
        assertCronOwnerAccountReplacementSupported(jobToUpdate);
        assertCronOwnerAccountReplacementSupported(nextJob);
        operatorCapture ??= await captureCronCreatorSession(
          nextJob,
          creatorScope,
          {
            client,
            context,
            signal,
            hasCurrentClientAuthority,
            captureIndependentOperatorSource: true,
          },
          cfg,
        );
        preservingOwnAccount =
          cronJobUsesCurrentOwnerAccount(jobToUpdate, operatorCapture.operatorSource) &&
          !resolveCronExecutionChanges(jobToUpdate, nextJob, context.cron.getDefaultAgentId())
            .executionChanged;
        if (!preservingOwnAccount) {
          replaceCronOwnerAccountAuthority(nextJob);
        }
      }
      await assertHumanCronTargetAccess(
        client,
        human,
        cfg,
        jobToUpdate,
        nextJob,
        context.cron.getDefaultAgentId(),
        takingOwnership || authorizeOwnerExecution || acceptingPendingOwner,
      );
      if (
        !callerScope &&
        nextJob.payload.kind === "agentTurn" &&
        operatorCapture?.operatorSource &&
        !operatorCapture.usesStandingAuthority
      ) {
        const source = operatorCapture.operatorSource.snapshot;
        if (!operatorScopeSatisfied("operator.write", source.scopes)) {
          throw new TypeError(operatorRefusalText("role-denies", "authorize this automation"));
        }
        if (
          nextJob.ownerProfileId &&
          source.profileId !== nextJob.ownerProfileId &&
          !cronOperatorSnapshotMatchesOwner(
            source,
            nextJob.ownerProfileId,
            readResidentUserProfileId,
          ) &&
          (takingOwnership ||
            nextJob.enabled ||
            jobToUpdate.ownerProfileId === nextJob.ownerProfileId)
        ) {
          throw new TypeError(
            "Only the automation’s signed-in owner can authorize its execution source.",
          );
        }
      }
      if (
        callerScope?.manageAll &&
        creatorScope &&
        toolsAllow?.length &&
        ((!capture && jobToUpdate.runtimeAuthority !== undefined) ||
          jobToUpdate.owner?.sessionKey !== creatorScope.sessionKey ||
          !cronJobMatchesCallerScope({ job: jobToUpdate, callerScope: creatorScope }) ||
          !cronCreateMatchesCallerScope({ job: nextJob, callerScope: creatorScope }))
      ) {
        throw new TypeError(
          `Cannot authorize toolsAllow: ${toolsAllow.join(", ")}. Recreate the automation from a fresh authenticated owner turn to capture app authority.`,
        );
      }
      if (cronUpdateNarrowsTrustedJob(jobToUpdate, patch, callerScope) !== narrowsTrustedJob) {
        throw new TypeError(
          "This automation changed while the update was pending. Read it again and retry.",
        );
      }
      if (narrowsTrustedJob && !adoptPersonalOwner) {
        assertTrustedJobNarrowingOwner(jobToUpdate, callerScope);
      }
      const refusal = touchesToolRuntime
        ? resolveCronScopedToolEditRefusal({ job: jobToUpdate, nextJob, patch, callerScope })
        : undefined;
      if (refusal) {
        throw new TypeError(refusal);
      }
      if (applyCallerToolPolicyAfterAccess && toolOptions) {
        applyJobPatch(nextJob, definitionPatch, {
          ...toolOptions,
          defaultAgentId: context.cron.getDefaultAgentId(),
          cronConfig: cfg.cron,
        });
      }
      if (
        !useOwnAccount &&
        jobToUpdate.ownerProfileId !== nextJob.ownerProfileId &&
        !canRetainCronRecipientSource(jobToUpdate, nextJob.ownerProfileId, nextJob)
      ) {
        clearCronOwnerAccountPins(nextJob);
      }
      clearCronInferenceBinding(
        jobToUpdate,
        nextJob,
        definitionPatch,
        context.cron.getDefaultAgentId(),
        clearsInferenceBinding,
      );
      return nextJob;
    };
    try {
      if (
        !useOwnAccount &&
        (takingOwnership || Boolean(offerOwnerProfileId)) &&
        (currentJob.requiresOperatorSource ||
          currentJob.runtimeAuthority ||
          currentJob.streamOperatorSource ||
          currentJob.streamSandbox ||
          currentJob.payload.kind === "command" ||
          currentJob.schedule.kind === "stream" ||
          currentJob.schedule.kind === "on-exit")
      ) {
        throw new TypeError(
          "This automation has a separate script, app, or process authorization. The current owner and schedule have not changed.",
        );
      }
      streamExecPolicy = resolveCronStreamExecPolicy(client, requiresStreamExec);
      capture = currentJob.requiresOperatorSource
        ? undefined
        : resolveCronCreatorAuthorityCapture(creatorScope);
      const runtimeAuthority = capture?.captureRuntimeAuthority();
      capture &&= { ...capture, captureRuntimeAuthority: () => runtimeAuthority };
      if (
        !sharedOffer &&
        (useOwnAccount || (touchesToolRuntime && !accountOnly) || narrowsTrustedJob)
      ) {
        toolOptions = {
          scheduledToolPolicy:
            callerScope?.manageAll && !capture
              ? null
              : resolveCronScheduledToolPolicyForCaller(
                  adoptPersonalOwner && callerScope
                    ? { ...callerScope, ...adoptPersonalOwner }
                    : callerScope,
                ),
          toolsAllowExecTarget: callerScope?.toolsAllowExecTarget,
        };
      }
      const nextJob = await validateUpdate(currentJob);
      reconcileRuntimeAuthority({
        job: nextJob,
        previousJob: currentJob,
        captured: capture !== undefined,
        runtimeAuthority,
        explicitlyMutatesToolsAllow:
          patch.payload !== undefined && Object.hasOwn(patch.payload, "toolsAllow"),
        defaultAgentId: context.cron.getDefaultAgentId(),
      });
      const { scriptExecutionChanged, executionChanged } = resolveCronExecutionChanges(
        currentJob,
        nextJob,
        context.cron.getDefaultAgentId(),
      );
      const retiresOwnerAuthority =
        !takingOwnership &&
        !nextJob.enabled &&
        currentJob.ownerProfileId !== nextJob.ownerProfileId &&
        !canRetainCronRecipientSource(currentJob, nextJob.ownerProfileId, nextJob);
      if (
        retiresOwnerAuthority &&
        !capture &&
        !cronPendingAssignmentChangesExecution(
          currentJob,
          nextJob,
          context.cron.getDefaultAgentId(),
        )
      ) {
        keepExecutionSource = true;
        expectedRevision ??= resolveCronJobConfigRevision(currentJob);
      }
      const editorIsAssignedOwner =
        currentJob.ownerTransferPending === true &&
        editorProfileId !== undefined &&
        (editorProfileId === currentJob.ownerProfileId ||
          cronPersonalProfileMatchesOwner(
            editorProfileId,
            currentJob.ownerProfileId,
            readResidentUserProfileId,
          ));
      acceptingPendingOwner =
        editorIsAssignedOwner &&
        !changingOwner &&
        !transferredCreator &&
        (authorizeOwnerExecution ||
          patch.enabled === true ||
          executionChanged ||
          accountOnly ||
          runtimeAuthority !== undefined);
      if (transferredCreator || callerScope?.personalEditsOnly) {
        const changesExecution =
          accountOnly ||
          (currentJob.ownerTransferPending === true && patch.enabled === true) ||
          executionChanged;
        const savesPendingTransfer =
          !transferredCreator &&
          currentJob.ownerTransferPending === true &&
          !currentJob.operatorSource &&
          !nextJob.enabled &&
          !accountOnly &&
          !(patch.payload && "model" in patch.payload);
        keepExecutionSource = !changesExecution || savesPendingTransfer;
        needsOwnerConsent = transferredCreator && changesExecution;
        if (needsOwnerConsent) {
          definitionPatch.enabled = false;
          nextJob.enabled = false;
        }
      }
      if (acceptingPendingOwner) {
        keepExecutionSource = false;
      } else if (editorIsAssignedOwner && !changingOwner && !useOwnAccount) {
        keepExecutionSource = true;
      }
      operatorSourceExecutionRevision = resolveCronOperatorExecutionRevision(nextJob);
      if (
        sharedOffer &&
        (patch.state !== undefined ||
          operatorSourceExecutionRevision !== resolveCronOperatorExecutionRevision(currentJob))
      ) {
        throw new TypeError(
          "Save execution changes separately before offering this automation to Shared owner.",
        );
      }
      const sealed = currentJob.operatorSource;
      if (
        sealed &&
        !changingOwner &&
        !acceptingPendingOwner &&
        !executionChanged &&
        sealed.executionRevision !== resolveCronOperatorExecutionRevision(currentJob)
      ) {
        if (!singleField || patch.enabled !== false) {
          throw new AutomationEditError("changed");
        }
        keepExecutionSource = true;
      }
      if (passiveHost && sealed) {
        if (
          sealed.executionRevision !== resolveCronOperatorExecutionRevision(currentJob) &&
          !(singleField && patch.enabled === false)
        ) {
          throw new AutomationEditError("changed");
        }
        const revision = resolveCronJobConfigRevision(currentJob);
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw new CronJobConfigRevisionConflictError(expectedRevision, revision);
        }
        expectedRevision = revision;
      }
      const ownerDevice = !useOwnAccount && !changingOwner && cronOwnerDeviceSource(currentJob);
      if (ownerDevice && !executionChanged) {
        ownerDeviceAction = "control";
        expectedRevision ??= resolveCronJobConfigRevision(currentJob);
        const canReviewHere =
          isDirectGatewayUserClient(client) &&
          client?.internal?.authenticatedControlUi === true &&
          client.internal.openclawIdPrincipal?.authority &&
          currentJob.ownerProfileId === client.authenticatedUserProfile?.profileId;
        const reviewed =
          !nextJob.enabled &&
          !currentJob.pendingOwnerProfileId &&
          canReviewHere &&
          patch.payload?.kind === "agentTurn" &&
          patch.payload.message !== undefined &&
          candidate.expectedConfigRevision === resolveCronJobConfigRevision(nextJob);
        if (!currentJob.enabled && (nextJob.enabled || reviewed)) {
          const removed = await cronDeviceSignInEnded({
            snapshot: ownerDevice.source.snapshot,
            context,
            assertCurrent: sessionMutationCommitGuard,
          });
          if (removed && !reviewed) {
            if (currentJob.pendingOwnerProfileId) {
              throw new AutomationEditError("transfer");
            }
            throw new AutomationEditError(canReviewHere ? "reviewHere" : "askOwner");
          }
          if (removed) {
            ownerDeviceAction = "replace";
            keepExecutionSource = false;
          }
        }
      }
      const principalOrParticipant = Boolean(
        client?.internal?.openclawIdPrincipal ||
        sealed?.source.snapshot.openclawIdPrincipal ||
        sealed?.source.snapshot.participationCeiling,
      );
      const sourceBound = Boolean(
        principalOrParticipant ||
        sealed?.source.kind === "gateway" ||
        currentJob.streamOperatorSource,
      );
      const inheritedSignIn = callerScope
        ? client?.internal?.operatorRunAuthority?.recoverySnapshot
        : undefined;
      const sharedGeneration = callerScope
        ? !callerScope.personalEditsOnly &&
          sealed &&
          inheritedSignIn?.profileId === sealed.source.snapshot.profileId &&
          (sealed.source.kind === "gateway" ||
            (sealed.source.agentId === callerScope.agentId &&
              sealed.source.sessionKey === callerScope.sessionKey))
          ? inheritedSignIn.sharedGeneration
          : undefined
        : isDirectGatewayUserClient(client) &&
            human.profileId === sealed?.source.snapshot.profileId &&
            client?.usesSharedGatewayAuth === true &&
            !client.internal?.agentToolCaller &&
            !client.internal?.remoteIngressPrincipal
          ? client.sharedGatewaySessionGeneration
          : undefined;
      renewSignIn =
        sharedGeneration !== undefined &&
        !principalOrParticipant &&
        !changingOwner &&
        !takingOwnership &&
        !currentJob.ownerTransferPending &&
        !currentJob.requiresOperatorSource &&
        !executionChanged &&
        patch.enabled === true &&
        (!currentJob.enabled || singleField) &&
        sealed !== undefined &&
        (!currentJob.streamOperatorSource || sealed.source.kind === "gateway") &&
        sealed.source.snapshot.sharedGeneration !== undefined &&
        sealed.source.snapshot.sharedGeneration !== sharedGeneration &&
        (await cronGatewaySecretChanged({
          snapshot: sealed.source.snapshot,
          context,
          assertCurrent: sessionMutationCommitGuard,
        }));
      if (renewSignIn) {
        expectedRevision ??= resolveCronJobConfigRevision(currentJob);
      }
      const ownerSaving =
        !sealed &&
        !changingOwner &&
        !currentJob.requiresOperatorSource &&
        nextJob.payload.kind === "agentTurn" &&
        patch.enabled !== false &&
        client?.internal?.authenticatedOperator === true &&
        human.directWriter &&
        human.owns(currentJob);
      const captureSource =
        acceptingPendingOwner ||
        ownerSaving ||
        renewSignIn ||
        ownerDeviceAction === "replace" ||
        requiresStreamExec ||
        takingOwnership ||
        (sealed && executionChanged) ||
        (currentJob.requiresOperatorSource
          ? scriptExecutionChanged
          : creatorScope ||
            (!sealed && (patch.enabled === true || executionChanged)) ||
            (sealed && sealed.executionRevision !== operatorSourceExecutionRevision) ||
            (sourceBound &&
              (patch.enabled === true ||
                sealed?.executionRevision !== operatorSourceExecutionRevision ||
                accountOnly)));
      captureNativeStreamSource =
        requiresStreamExec && !currentJob.streamSandbox && !streamExecPolicy?.sandboxContext;
      if (
        captureSource &&
        !sharedOffer &&
        !transferredCreator &&
        (!keepExecutionSource || captureNativeStreamSource)
      ) {
        const ownerEditPrincipal =
          !sealed &&
          (executionChanged || patch.enabled === true) &&
          callerScope?.manageAll &&
          !creatorScope &&
          cronOperatorSnapshotMatchesOwner(
            inheritedSignIn,
            currentJob.ownerProfileId,
            readResidentUserProfileId,
          )
            ? resolveScheduledPrincipal(currentJob, {
                trigger: "cron",
                agentId: callerScope.agentId,
              })
            : undefined;
        operatorCapture ??= await captureCronCreatorSession(
          nextJob,
          creatorScope,
          {
            client,
            context,
            signal,
            hasCurrentClientAuthority,
            captureNativeStreamSource: captureNativeStreamSource ? true : undefined,
            retainExecutionSource: keepExecutionSource ? true : undefined,
            scriptExecutionUnchanged:
              currentJob.operatorSource &&
              !takingOwnership &&
              !acceptingPendingOwner &&
              !scriptExecutionChanged
                ? true
                : undefined,
            executionParent: personalEdit ? (currentJob.owner ?? adoptPersonalOwner) : undefined,
            captureIndependentOperatorSource:
              takingOwnership ||
              acceptingPendingOwner ||
              (ownerEditPrincipal &&
                "kind" in ownerEditPrincipal &&
                ownerEditPrincipal.kind === "operator") ||
              (personalEdit &&
                !currentJob.owner?.sessionKey &&
                client?.internal?.operatorRunAuthority?.recoverySnapshot)
                ? true
                : undefined,
          },
          cfg,
        );
        editorProfileId ??= operatorCapture.operatorSource?.snapshot.profileId;
        processSource = operatorCapture.streamOperatorSource;
        if (takingOwnership || acceptingPendingOwner) {
          if (
            !isCronReceivingOwnerSource(
              operatorCapture.operatorSource,
              takingOwnership ? transferTo : currentJob.ownerProfileId,
              nextJob,
              undefined,
              readResidentUserProfileId,
            )
          ) {
            throw new TypeError("Accept the transfer from the new owner’s signed-in account.");
          }
        } else {
          operatorCapture = retainCronControlSource({
            job: currentJob,
            executionChanged,
            ownerDeviceAction,
            renewSignIn,
            capture: operatorCapture,
            context,
          });
        }
        if (
          !ownerDeviceAction &&
          !preservingOwnAccount &&
          !operatorCapture.usesStandingAuthority &&
          (operatorCapture.operatorSource || creatorScope) &&
          operatorCapture.sourceConversation
        ) {
          sourceConversation = operatorCapture.sourceConversation;
          nextJob.sourceConversation = sourceConversation;
          operatorSourceExecutionRevision = resolveCronOperatorExecutionRevision(nextJob);
        }
      }
      assertPersonalModelSelectionCurrent = await prepareCronModelSelectionGuard(
        { client, context, signal },
        (retiresOwnerAuthority || useOwnAccount) && patch.payload?.kind === "agentTurn"
          ? nextJob.payload
          : patch.payload,
      );
    } catch (err) {
      operatorCapture?.disposeOperatorSource?.();
      if (isOperatorAuthorityUnavailable(err)) {
        throw err;
      }
      respondUpdateError(err);
      return;
    }
    const commitGuard = resolveCronMutationCommitGuard(
      request,
      { human, callerScope, jobId, allowPersonalEdit: true, acceptingOwner },
      {
        assertCurrent: () => {
          assertOwnerSelectionCurrent?.();
          capture?.assertCurrent();
          assertPersonalModelSelectionCurrent?.();
          operatorCapture?.assertOperatorSourceCurrent?.();
        },
        modelJobPolicy: { config: cfg, jobId, patch: normalizedPatch, applied: definitionPatch },
      },
    );
    const operatorSource = keepExecutionSource
      ? currentJob.operatorSource?.source
      : operatorCapture?.operatorSource;
    const operatorSourceCaptured =
      operatorCapture?.operatorSource !== undefined &&
      operatorCapture.operatorSource !== currentJob.operatorSource?.source;
    const updateOptions: CronUpdateOptions = {
      editorProfileId,
      ...(useOwnAccount ? { executionAccount: "self" } : {}),
      ...(offerOwnerProfileId !== undefined ? { offerOwnerProfileId } : {}),
      ...(acceptingOwner ? { expectedOfferedOwner: acceptingOwner } : {}),
      ...(needsOwnerConsent ? { requireOwnerReauthorization: true } : {}),
      ...(adoptPersonalOwner ? { adoptPersonalOwner } : {}),
      ...(operatorSource ? { operatorSource, operatorSourceExecutionRevision } : {}),
      ...(ownerDeviceAction === "replace" ? { ownerDeviceAction } : {}),
      ...(renewSignIn && operatorSourceCaptured ? { renewSignIn: true } : {}),
      ...(sourceConversation ? { sourceConversation } : {}),
      ...(operatorSourceCaptured
        ? {
            operatorSourceCaptured: true,
            operatorSourceCaller: operatorCapture?.operatorSourceCaller,
            directGatewayCapture: operatorCapture?.directGatewayCapture,
          }
        : {}),
      ...toolOptions,
      ...(clearsInferenceBinding ? { inferenceBinding: null } : {}),
      commitGuard,
      ...(capture ? { captureRuntimeAuthority: capture.captureRuntimeAuthority } : {}),
    };
    let job: Awaited<ReturnType<typeof context.cron.update>>;
    try {
      if (captureNativeStreamSource) {
        if (!processSource) {
          throw new TypeError(
            "Reauthorize this stream from a current authenticated Gateway operator.",
          );
        }
        updateOptions.streamOperatorSource = processSource;
      }
      if (currentJob.streamSandbox && streamExecPolicy && !streamExecPolicy.sandboxContext) {
        throw new TypeError("Change this sandbox stream from its original sandbox session.");
      }
      if (streamExecPolicy) {
        const creator = await prepareCronCreatorSession({
          context,
          client,
          callerScope,
          sessionMutationCommitGuard,
          retainExecutionPolicy: true,
        });
        if (streamExecPolicy.sandboxContext) {
          if (!creator.session) {
            throw new TypeError("A sandbox stream requires its current creator session.");
          }
          const streamSandbox = captureCronStreamSandboxTarget({
            sandbox: streamExecPolicy.sandboxContext,
            ...creator.session,
          });
          if (
            currentJob.streamSandbox &&
            (currentJob.streamSandbox.scopeKey !== streamSandbox.scopeKey ||
              currentJob.streamSandbox.sessionId !== streamSandbox.sessionId)
          ) {
            throw new TypeError("Change this sandbox stream from its original sandbox session.");
          }
          updateOptions.streamSandbox = streamSandbox;
        }
        updateOptions.sessionEntryCurrent = creator.sessionEntryCurrent;
        creatorSessionId = creator.session?.entry.sessionId;
        updateOptions.commitGuard = () => {
          commitGuard();
          creator.assertCurrent();
          streamExecPolicy?.assertCurrentSource?.();
        };
      }
      job = await withCronStreamExecApproval({
        context,
        client,
        creatorSessionId,
        sandboxContext: streamExecPolicy?.sandboxContext,
        assertCurrent: () => updateOptions.commitGuard?.(),
        onApprovalCommitted: (receipt) => streamExecPolicy?.onApprovalCommitted?.(receipt),
        mutate: (streamExecApproval) => {
          if (streamExecApproval) {
            updateOptions.streamExecApproval = streamExecApproval;
          }
          return context.cron.updateWithPrecondition(
            jobId,
            sharedOffer
              ? {
                  ...("description" in patch ? { description: patch.description } : {}),
                  ...("displayName" in patch ? { displayName: patch.displayName } : {}),
                }
              : definitionPatch,
            async (lockedJob) => {
              if (
                !cronPersonalJobMatches(lockedJob, callerScope) &&
                !cronJobMatchesCallerScope({
                  job: lockedJob,
                  callerScope,
                  defaultAgentId: context.cron.getDefaultAgentId(),
                })
              ) {
                throw new Error(`unknown cron job id: ${jobId}`);
              }
              if (expectedRevision !== undefined) {
                const actualConfigRevision = resolveCronJobConfigRevision(lockedJob);
                if (actualConfigRevision !== expectedRevision) {
                  throw new CronJobConfigRevisionConflictError(
                    expectedRevision,
                    actualConfigRevision,
                  );
                }
              }
              if (ownerDeviceAction === "replace" && lockedJob.pendingOwnerProfileId) {
                throw new AutomationEditError("transfer");
              }
              const lockedRequiresStreamExec = cronUpdateRequiresStreamExecAuthority(
                patch,
                lockedJob,
              );
              if (lockedRequiresStreamExec && !streamExecPolicy) {
                streamExecPolicy = resolveCronStreamExecPolicy(client, true);
              }
              const execPolicy = lockedRequiresStreamExec ? streamExecPolicy : undefined;
              const nextJob = await validateUpdate(lockedJob);
              deliveryPreview = await resolveCronDeliveryFailurePreview({
                cfg,
                defaultAgentId: context.cron.getDefaultAgentId(),
                job: nextJob,
              });
              updateOptions.execPolicy = execPolicy;
              updateOptions.toolsAllowProvenance = currentJob.requiresOperatorSource
                ? undefined
                : keepExecutionSource
                  ? currentJob.toolsAllowProvenance
                  : resolveCronRequesterProvenanceForJob(lockedJob, callerScope);
            },
            updateOptions,
          );
        },
      });
    } catch (err) {
      if (err instanceof CronStreamApprovalEndedError) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.FORBIDDEN, err.message, {
            details: err.details,
            retryable: false,
          }),
        );
        return;
      }
      if (
        !(err instanceof TypeError) &&
        !(err instanceof CronJobConfigRevisionConflictError) &&
        !(err instanceof CronPermissionRefusal) &&
        !(err instanceof RangeError) &&
        !isCronInvalidRequestError(err)
      ) {
        throw err;
      }
      respondUpdateError(err);
      return;
    } finally {
      operatorCapture?.disposeOperatorSource?.();
    }
    context.logGateway.info("cron: job updated", { jobId });
    const { warning, ...updatedJob } = job;
    respond(
      true,
      {
        ...cronJobReadView(updatedJob),
        ...(deliveryPreview ? { deliveryPreview } : {}),
        ...(warning ? { warning } : {}),
      },
      undefined,
    );
  },
  "cron.remove": scopedCronJobHandler(
    "cron.remove",
    validateCronRemoveParams,
    async (request, { human, jobId, callerScope, job }) => {
      const { params, respond, context, client } = request;
      const defaultAgentId = context.cron.getDefaultAgentId();
      const usesCurrentJobCapability = !cronJobMatchesCallerScope({
        job,
        callerScope,
        defaultAgentId,
      });
      const expectedConfigRevision = usesCurrentJobCapability
        ? resolveCronJobConfigRevision(job)
        : undefined;
      const removalRevision = params.expectedConfigRevision ?? expectedConfigRevision;
      let result: Awaited<ReturnType<typeof context.cron.remove>>;
      try {
        let commitGuard = resolveCronMutationCommitGuard(request, {
          human,
          callerScope,
          jobId,
          allowCurrentJob: usesCurrentJobCapability,
          expectedConfigRevision,
        });
        const identity = client?.internal?.agentRuntimeIdentity;
        if (identity && callerScope?.currentJobId === jobId) {
          commitGuard = bindCronSelfRemovalCommitGuard(
            jobId,
            identity.operationalRunInstance,
            commitGuard,
            () => {
              if (readCronCallerScope(client)?.currentJobId !== jobId) {
                throw new TypeError(
                  "This cron run no longer owns the job; remove it from the Cron page.",
                );
              }
            },
          );
        }
        result = await context.cron.remove(jobId, {
          commitGuard,
          ...(removalRevision !== undefined ? { expectedConfigRevision: removalRevision } : {}),
        });
      } catch (error) {
        if (error instanceof CronJobConfigRevisionConflictError) {
          respondCronJobConfigRevisionConflict(respond, error);
          return;
        }
        if (error instanceof TypeError || isCronInvalidRequestError(error)) {
          respondInvalidCronParams(respond, "cron.remove", formatErrorMessage(error));
          return;
        }
        throw error;
      }
      if (!result.removed) {
        respondCronJobNotFound(respond, jobId);
        return;
      }
      context.logGateway.info("cron: job removed", { jobId });
      respond(true, result, undefined);
    },
    { allowCurrentJob: true },
  ),
  "cron.run": cronRunHandler,
  "cron.history": cronHistoryHandler,
  "cron.runs": cronRunsHandler,
};

for (const [method, handler] of Object.entries(cronHandlers)) {
  const invoke: GatewayRequestHandler = async (args) => {
    const identity = args.client?.internal?.agentRuntimeIdentity;
    if (!identity) {
      return await handler(args);
    }
    const grant = identity.cronManagementGrant;
    let succeeded = false;
    const run = async () => {
      await handler({
        ...args,
        respond: (...response) => {
          if (
            method === "cron.list" ||
            method === "cron.get" ||
            method === "cron.runs" ||
            method === "cron.history"
          ) {
            getCronManagementAuthority(identity)?.();
          }
          succeeded = response[0];
          args.respond(...response);
        },
      });
    };
    try {
      await (grant ? withCronManagementGrant(grant, identity, method, run) : run());
    } catch (error) {
      if (!(error instanceof TypeError)) {
        throw error;
      }
      respondInvalidCronParams(args.respond, method, error.message);
    } finally {
      if (grant) {
        args.context.logGateway.info("cron: admin management", {
          method,
          runId: identity.operationalRunInstance.runId,
          instanceId: identity.operationalRunInstance.instanceId,
          ok: succeeded,
        });
      }
    }
  };
  const respondError: GatewayReadErrorHandler = (error, args) => {
    if (!(error instanceof CronStoreSelectionRequiredError)) {
      if (handler.onReadError) {
        handler.onReadError(error, args);
        return;
      }
      throw error;
    }
    assertCronReadCurrent(args);
    args.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, error.message, {
        retryable: false,
        details: { code: error.code, selection: error.selection },
      }),
    );
  };
  const wrapped: GatewayRequestHandler = async (args) => {
    try {
      await invoke(args);
    } catch (error) {
      respondError(error, args);
    }
  };
  if (handler.prepareRead) {
    const prepareRead = handler.prepareRead;
    wrapped.prepareRead = (args) =>
      args.client?.internal?.agentRuntimeIdentity
        ? { run: (respond) => wrapped({ ...args, respond }) }
        : prepareRead(args);
    wrapped.onReadError = respondError;
  }
  cronHandlers[method] = wrapped;
}
