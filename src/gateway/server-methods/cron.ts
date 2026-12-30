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
import { usesLastCronChannel } from "../../cron/delivery-plan.js";
import {
  resolveCronDeliveryFailurePreview,
  assertStandaloneDeliveryUnchanged,
} from "../../cron/delivery-preview.js";
import { clearCronOwnerAccountPins } from "../../cron/human-owner.js";
import { resolveCronRunSessionKeys } from "../../cron/isolated-agent/session-key.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import {
  cronTaskChanged,
  resolveCronOperatorExecutionRevision,
} from "../../cron/service/jobs-tool-policy.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import type { CronUpdateOptions } from "../../cron/service/state.js";
import { applyStandaloneCronJob } from "../../cron/standalone.js";
import { CronStoreSelectionRequiredError } from "../../cron/store/selection-error.js";
import { CronStreamApprovalEndedError } from "../../cron/stream-approval-outcome.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronDeliveryPreview, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../cron-creator-authority-grant.js";
import { AutomationEditError, CronPermissionRefusal } from "../operator-refusal.js";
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
  canTakeCronJobOwnership,
  captureHumanCronAccess,
  cronViewerAccess,
  humanCronUpdatePatch,
  isAnotherPersonsCronJob,
  keepPromptName,
  prepareCronOwnerChange,
} from "./cron-human-owner.js";
import {
  assertValidCronUpdatePatch,
  captureCronCreatorSession,
  resolveLinkedCronPerson,
  normalizeCronUpdateRequest,
  prepareCronModelSelectionGuard,
} from "./cron-input-validation.js";
import {
  assertCronReadCurrent,
  assertTrustedJobNarrowingOwner,
  readCommittedCronCreatorChannels,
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

function changesWhatCronJobDoes(
  job: CronStoredJob,
  patch: CronJobPatch,
  options: Parameters<typeof applyJobPatch>[2],
): boolean {
  if (patch.state?.triggerState !== undefined) {
    return true;
  }
  const next = structuredClone(job);
  const preview = { ...patch };
  keepPromptName(job, preview);
  try {
    applyJobPatch(next, preview, options);
  } catch {
    return false;
  }
  return cronTaskChanged(job, next);
}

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
    ({ respond, client, context }, { human, job, confirmedChannels }) => {
      const view = cronJobReadView(job, confirmedChannels);
      if (isDirectGatewayUserClient(client)) {
        const current = job.pendingOwnerProfileId ? context.cron.getJob(job.id) : job;
        Object.assign(view, cronViewerAccess(human, view, current));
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
    const standalone =
      candidate.standalone && currentJob.ownerProfileId && human.profileId
        ? { storedOwnerProfileId: currentJob.ownerProfileId, ownerProfileId: human.profileId }
        : undefined;
    if (candidate.standalone) {
      if (
        !standalone ||
        callerScope ||
        !client?.internal?.authenticatedOperator ||
        !human.directWriter ||
        !human.owns(currentJob)
      ) {
        respondInvalidCronParams(
          respond,
          "cron.update",
          "Sign in directly as the automation’s owner to detach it.",
        );
        return;
      }
      if (!candidate.expectedConfigRevision || Object.keys(normalizedPatch).length) {
        respondInvalidCronParams(
          respond,
          "cron.update",
          "Detach the reviewed job revision separately from other edits.",
        );
        return;
      }
    }
    if (currentJob.openClawIdSuspension) {
      respondInvalidCronParams(
        respond,
        "cron.update",
        "This automation is paused because the OpenClaw ID was reset. Open the OpenClaw ID settings, review the paused automations and choose “Turn all back on”.",
      );
      return;
    }
    const editor = await resolveLinkedCronPerson(
      callerScope?.personalProfileId ??
        client?.internal?.operatorRunAuthority?.profileId ??
        client?.authenticatedUserProfile?.profileId ??
        callerScope?.creatorProfileId,
      callerScope,
    );
    const ownerChange =
      patch.ownerProfileId !== undefined && patch.ownerProfileId !== currentJob.ownerProfileId;
    const othersJob =
      !acceptingOwner &&
      callerScope?.currentJobId !== jobId &&
      isAnotherPersonsCronJob(currentJob, editor) &&
      (editor !== undefined || Boolean(callerScope && !callerScope.manageAll));
    if (othersJob && callerScope && !callerScope.manageAll) {
      respondUpdateError(new AutomationEditError("owner"));
      return;
    }
    const adminRewrite =
      othersJob &&
      changesWhatCronJobDoes(currentJob, patch, {
        defaultAgentId: context.cron.getDefaultAgentId(),
        cronConfig: cfg.cron,
      });
    if (adminRewrite) {
      if (!canTakeCronJobOwnership(currentJob)) {
        respondUpdateError(new AutomationEditError("ownAuthorization"));
        return;
      }
      if (ownerChange && patch.ownerProfileId !== human.profileId) {
        respondUpdateError(new AutomationEditError("separately"));
        return;
      }
      if (callerScope || !human.profileId) {
        respondUpdateError(new AutomationEditError("takeOwnership"));
        return;
      }
      if (!currentJob.enabled && patch.enabled === true) {
        respondUpdateError(new AutomationEditError("enableSeparately"));
        return;
      }
      patch.ownerProfileId = human.profileId;
    }
    const keepsOwner =
      othersJob &&
      !adminRewrite &&
      !ownerChange &&
      !cronUpdateRequiresStreamExecAuthority(patch, currentJob);
    const accountModel =
      currentJob.payload.kind === "systemEvent" &&
      patch.payload?.kind === "agentTurn" &&
      typeof patch.payload.model === "string" &&
      singleField &&
      Object.keys(patch.payload).length === 2
        ? patch.payload.model
        : undefined;
    const accountOnly = accountModel !== undefined;
    if (accountOnly && splitTrailingAuthProfile(accountModel).profile) {
      respondInvalidCronParams(
        respond,
        "cron.update",
        "A system event uses its main session’s model and account. Choose the account in that session with /model <provider/model>@<account>.",
      );
      return;
    }
    let keepExecution = passiveHost;
    const definitionPatch: CronJobPatch = accountOnly ? {} : { ...patch };
    let expectedRevision =
      candidate.expectedConfigRevision ??
      (personalEdit || accountOnly ? resolveCronJobConfigRevision(currentJob) : undefined);
    const checkRevision = (job: CronStoredJob, expected: string | undefined) => {
      const revision = resolveCronJobConfigRevision(job);
      if (expected !== undefined && expected !== revision) {
        throw new CronJobConfigRevisionConflictError(expected, revision);
      }
      return revision;
    };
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
      acceptingOwner ||
      (assigningSelf &&
        (adminRewrite || (assigningSharedOwner ? !currentJob.enabled : currentJob.enabled))),
    );
    if (transferTo) {
      definitionPatch.ownerProfileId = transferTo;
      if (transferTo === GATEWAY_OWNER_PROFILE_ID) {
        expectedRevision ??= resolveCronJobConfigRevision(currentJob);
      }
      if (changingOwner) {
        delete definitionPatch.enabled;
      }
      if (changingOwner && currentJob.enabled && !takingOwnership) {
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
    let makeStandalone: CronUpdateOptions["makeStandalone"];
    let creatorCapture: Awaited<ReturnType<typeof captureCronCreatorSession>> | undefined;
    let sourceConversation: CronStoredJob["sourceConversation"];
    let streamExecPolicy: ReturnType<typeof resolveCronStreamExecPolicy>;
    const requiresStreamExec = cronUpdateRequiresStreamExecAuthority(patch, currentJob);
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
    let origin: { revision: string; defaultAgentId?: string; channel?: string } | undefined;
    const validateUpdate = async (jobToUpdate: CronStoredJob) => {
      assertHumanCronJobAccess(human, jobToUpdate, acceptingOwner);
      if (changingOwner && !acceptingOwner && transferTo === GATEWAY_OWNER_PROFILE_ID) {
        await assertSharedOwnerAssignment(human, jobToUpdate, patch, cfg, {
          acceptanceRevision:
            assigningSharedOwner && singleField ? candidate.expectedConfigRevision : undefined,
          implicitAdminRewrite: adminRewrite && !ownerChange,
        });
      }
      assertHumanCronExecutionAccess(
        human,
        jobToUpdate,
        takingOwnership || standalone ? undefined : normalizedPatch,
        definitionPatch,
      );
      assertOwnerSelectionCurrent?.();
      assertCronModelJobAllowed(client, cfg, jobToUpdate, patch);
      if (cronUpdateNarrowsTrustedJob(jobToUpdate, patch, callerScope) !== narrowsTrustedJob) {
        throw new TypeError(
          "This automation changed while the update was pending. Read it again and retry.",
        );
      }
      const defaultAgentId = context.cron.getDefaultAgentId();
      if (origin) {
        checkRevision(jobToUpdate, origin.revision);
      } else if (definitionPatch.delivery && usesLastCronChannel(jobToUpdate)) {
        origin = {
          revision: checkRevision(jobToUpdate, expectedRevision),
          defaultAgentId,
          channel: await context.cron.resolveLastDeliveryChannel?.(jobToUpdate, definitionPatch),
        };
      }
      if (origin && origin.defaultAgentId !== context.cron.getDefaultAgentId()) {
        throw new TypeError("The default agent changed. Read the automation again and retry.");
      }
      const nextJob = await assertValidCronUpdatePatch({
        cfg,
        defaultAgentId,
        currentJob: jobToUpdate,
        patch: definitionPatch,
        lastChannel: origin?.channel,
        adoptPersonalOwner,
        toolOptions: personalEdit ? toolOptions : undefined,
      });
      if (standalone) {
        applyStandaloneCronJob(nextJob, { cronConfig: cfg.cron, defaultAgentId });
        nextJob.ownerProfileId = standalone.ownerProfileId;
        await assertStandaloneDeliveryUnchanged(cfg, jobToUpdate, nextJob, defaultAgentId);
      } else if (jobToUpdate.ownerProfileId !== nextJob.ownerProfileId) {
        clearCronOwnerAccountPins(nextJob);
      }
      await assertHumanCronTargetAccess(
        client,
        human,
        cfg,
        jobToUpdate,
        nextJob,
        context.cron.getDefaultAgentId(),
        takingOwnership || Boolean(standalone),
      );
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
      if (narrowsTrustedJob && !adoptPersonalOwner) {
        assertTrustedJobNarrowingOwner(jobToUpdate, callerScope);
      }
      const refusal = touchesToolRuntime
        ? resolveCronScopedToolEditRefusal({ job: jobToUpdate, nextJob, patch, callerScope })
        : undefined;
      if (refusal) {
        throw new TypeError(refusal);
      }
      if (!personalEdit && toolOptions) {
        applyJobPatch(nextJob, definitionPatch, {
          ...toolOptions,
          defaultAgentId: context.cron.getDefaultAgentId(),
          cronConfig: cfg.cron,
        });
      }
      return nextJob;
    };
    try {
      if (
        (takingOwnership || Boolean(offerOwnerProfileId)) &&
        !canTakeCronJobOwnership(currentJob)
      ) {
        throw new AutomationEditError("notTransferable");
      }
      streamExecPolicy = resolveCronStreamExecPolicy(client, requiresStreamExec);
      capture = keepsOwner ? undefined : resolveCronCreatorAuthorityCapture(creatorScope);
      const runtimeAuthority = capture?.captureRuntimeAuthority();
      capture &&= { ...capture, captureRuntimeAuthority: () => runtimeAuthority };
      if (
        !sharedOffer &&
        !keepsOwner &&
        ((touchesToolRuntime && !accountOnly) || narrowsTrustedJob)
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
      let nextJob = await validateUpdate(currentJob);
      if (keepsOwner) {
        if (patch.name !== undefined) {
          keepPromptName(currentJob, definitionPatch, Boolean(callerScope));
          nextJob = await validateUpdate(currentJob);
        }
        if (cronTaskChanged(currentJob, nextJob)) {
          throw new AutomationEditError("takeOwnership");
        }
        keepExecution = true;
      }
      const taskChanged =
        Boolean(standalone) || accountOnly || cronTaskChanged(currentJob, nextJob);
      keepExecution ||= callerScope?.personalEditsOnly === true && !taskChanged;
      if (
        sharedOffer &&
        (patch.state !== undefined ||
          resolveCronOperatorExecutionRevision(currentJob) !==
            resolveCronOperatorExecutionRevision(nextJob))
      ) {
        throw new TypeError(
          "Save execution changes separately before offering this automation to Shared owner.",
        );
      }
      creatorCapture = await captureCronCreatorSession(
        nextJob,
        creatorScope,
        {
          client,
          context,
          hasCurrentClientAuthority,
          callerScope,
          currentJob,
          unchanged: !taskChanged && !requiresStreamExec,
          executionParent: personalEdit ? (currentJob.owner ?? adoptPersonalOwner) : undefined,
        },
        cfg,
      );
      const { saver, admin } = creatorCapture;
      if (standalone) {
        if (
          saver?.profileId !== standalone.ownerProfileId ||
          saver.unsigned !== false ||
          saver.guestLimit
        ) {
          throw new TypeError("Reauthorize this automation from the owner’s signed-in account.");
        }
        makeStandalone = {
          ...standalone,
          executionRevision: resolveCronOperatorExecutionRevision(nextJob),
        };
      }
      if (
        taskChanged &&
        !keepsOwner &&
        !takingOwnership &&
        currentJob.ownerProfileId &&
        saver?.profileId !== currentJob.ownerProfileId &&
        !admin &&
        !callerScope?.manageAll &&
        (callerScope || !human.canManage(currentJob))
      ) {
        throw new AutomationEditError("owner");
      }
      if (takingOwnership && saver?.profileId !== transferTo) {
        throw new TypeError(
          "Only the new owner can accept this automation. Ask them to open it on the Automations page.",
        );
      }
      if (
        !sharedOffer &&
        !keepExecution &&
        (creatorScope || takingOwnership || (taskChanged && !currentJob.sourceConversation)) &&
        creatorCapture.sourceConversation
      ) {
        sourceConversation = creatorCapture.sourceConversation;
        nextJob.sourceConversation = sourceConversation;
      }
      assertPersonalModelSelectionCurrent = await prepareCronModelSelectionGuard(
        { client, context, signal },
        standalone ? nextJob.payload : patch.payload,
      );
    } catch (err) {
      creatorCapture?.release?.();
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
        },
        modelJobPolicy: { config: cfg, jobId, patch: normalizedPatch, applied: definitionPatch },
      },
    );
    const updateOptions: CronUpdateOptions = {
      editorProfileId: editor,
      makeStandalone,
      ...(offerOwnerProfileId !== undefined ? { offerOwnerProfileId } : {}),
      ...(acceptingOwner ? { expectedOfferedOwner: acceptingOwner } : {}),
      ...(adoptPersonalOwner ? { adoptPersonalOwner } : {}),
      ...(creatorCapture?.saver ? { saver: creatorCapture.saver } : {}),
      ...(sourceConversation ? { sourceConversation } : {}),
      ...toolOptions,
      ...(accountOnly ? { inferenceBinding: null } : {}),
      commitGuard,
      ...(capture ? { captureRuntimeAuthority: capture.captureRuntimeAuthority } : {}),
    };
    let job: Awaited<ReturnType<typeof context.cron.update>>;
    try {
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
            origin = undefined;
          }
          return context.cron.updateWithPrecondition(
            jobId,
            sharedOffer
              ? {
                  ...("description" in patch ? { description: patch.description } : {}),
                  ...("displayName" in patch ? { displayName: patch.displayName } : {}),
                }
              : definitionPatch,
            (lockedJob) => {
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
                checkRevision(lockedJob, expectedRevision);
              }
              const lockedRequiresStreamExec = cronUpdateRequiresStreamExecAuthority(
                patch,
                lockedJob,
              );
              if (lockedRequiresStreamExec && !streamExecPolicy) {
                streamExecPolicy = resolveCronStreamExecPolicy(client, true);
              }
              updateOptions.execPolicy = lockedRequiresStreamExec ? streamExecPolicy : undefined;
              updateOptions.toolsAllowProvenance = keepExecution
                ? currentJob.toolsAllowProvenance
                : resolveCronRequesterProvenanceForJob(lockedJob, callerScope);
              return {
                async readDelivery(onChannelResolved) {
                  const nextJob = await validateUpdate(lockedJob);
                  if (updateOptions.sourceConversation) {
                    nextJob.sourceConversation = updateOptions.sourceConversation;
                  }
                  deliveryPreview = await resolveCronDeliveryFailurePreview({
                    cfg,
                    defaultAgentId: context.cron.getDefaultAgentId(),
                    job: nextJob,
                    onChannelResolved,
                  });
                  return origin?.channel;
                },
              };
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
      creatorCapture?.release?.();
    }
    context.logGateway.info("cron: job updated", { jobId });
    const { warning, ...updatedJob } = job;
    respond(
      true,
      {
        ...cronJobReadView(updatedJob, await readCommittedCronCreatorChannels(context, updatedJob)),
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
      if (
        callerScope &&
        !callerScope.manageAll &&
        callerScope.currentJobId !== jobId &&
        isAnotherPersonsCronJob(
          job,
          callerScope.personalProfileId ?? client?.internal?.operatorRunAuthority?.profileId,
        )
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, new AutomationEditError("owner").message),
        );
        return;
      }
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
