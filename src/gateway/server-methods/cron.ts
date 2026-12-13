import {
  ErrorCodes,
  errorShape,
  validateCronGetParams,
  validateCronRemoveParams,
  validateCronStatusParams,
  validateCronUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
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
import { clearCronOwnerAccountPins } from "../../cron/human-owner.js";
import { resolveCronRunSessionKeys } from "../../cron/isolated-agent/session-key.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import {
  cronUpdateRetainsExecutionAuthority,
  isCronDisableOnlyPatch,
} from "../../cron/service/jobs-mutation.js";
import {
  canRetainCronRecipientSource,
  cronJobControlInputsEqual,
  resolveCronOperatorExecutionRevision,
  resolveCronScriptCopyEditRevision,
} from "../../cron/service/jobs-tool-policy.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import type { CronUpdateOptions } from "../../cron/service/state.js";
import { CronStoreSelectionRequiredError } from "../../cron/store/selection-error.js";
import { CronStreamApprovalEndedError } from "../../cron/stream-approval-outcome.js";
import { cronUpdateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import type { CronDeliveryPreview, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import {
  getCronManagementAuthority,
  withCronManagementGrant,
} from "../cron-creator-authority-grant.js";
import {
  assertCronOperatorSourceCanResume,
  retainCronControlSource,
} from "../cron-operator-source.js";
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
  assertHumanCronExecutionAccess,
  assertHumanCronTargetAccess,
  canHumanManageCronJob,
  cronTransferRecipient,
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
  "cron.status": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateCronStatusParams, "cron.status", respond)) {
      return;
    }
    respond(true, await context.cron.status(), undefined);
  },
  "cron.get": scopedCronJobHandler(
    "cron.get",
    validateCronGetParams,
    ({ respond }, { job }) => respond(true, cronJobReadView(job), undefined),
    {
      allowCurrentJob: true,
      checkVisibility: true,
      // Shipped CLI matchers parse this wording for name lookup fallback.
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
    let candidate: unknown;
    let normalizedPatch: CronJobPatch | null;
    try {
      ({ candidate, normalizedPatch } = normalizeCronUpdateRequest(params));
    } catch (err) {
      respondInvalidCronParams(respond, "cron.update", formatErrorMessage(err));
      return;
    }
    if (!assertValidParams(candidate, validateCronUpdateParams, "cron.update", respond)) {
      return;
    }
    if (!normalizedPatch) {
      respondInvalidCronParams(respond, "cron.update", "patch did not normalize");
      return;
    }
    const p = candidate as {
      id?: string;
      jobId?: string;
      patch: Record<string, unknown>;
      expectedConfigRevision?: string;
    };
    const callerScope = readCronCallerScope(client);
    const jobId = resolveCronJobId(p);
    if (!jobId) {
      respondMissingCronJobId(respond, "cron.update");
      return;
    }
    const patch: CronJobPatch = normalizedPatch;
    const pauseOnly = isCronDisableOnlyPatch(patch);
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
    // Acceptance is one explicit, revision-bound operation by the offered person. An
    // invitation alone must never authorize a different patch, tool call, or manual run.
    const acceptingOwner =
      p.expectedConfigRevision &&
      Object.keys(patch).length === 1 &&
      patch.ownerProfileId &&
      patch.ownerProfileId === cronTransferRecipient(client, currentJob)
        ? patch.ownerProfileId
        : undefined;
    if (!canHumanManageCronJob(client, currentJob, acceptingOwner)) {
      respondCronJobNotFound(respond, jobId);
      return;
    }
    // Released clients choose a reminder's account with a model-only agent-turn patch. A system
    // event uses its main session's model and account, so that patch only removes an older pin.
    const accountOnly =
      currentJob.payload.kind === "systemEvent" &&
      patch.payload?.kind === "agentTurn" &&
      typeof patch.payload.model === "string" &&
      Object.keys(patch).length === 1 &&
      Object.keys(patch.payload).length === 2;
    if (
      accountOnly &&
      patch.payload?.kind === "agentTurn" &&
      splitTrailingAuthProfile(patch.payload.model ?? "").profile
    ) {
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
        currentJob.ownerProfileId && currentJob.ownerProfileId !== callerScope?.personalProfileId,
      );
    let needsOwnerConsent = false;
    let keepExecutionSource = cronUpdateRetainsExecutionAuthority(currentJob, patch);
    const definitionPatch: CronJobPatch = accountOnly ? {} : { ...patch };
    const expectedRevision =
      p.expectedConfigRevision ??
      (personalEdit || accountOnly ? resolveCronJobConfigRevision(currentJob) : undefined);
    let assertOwnerSelectionCurrent: (() => void) | undefined;
    try {
      assertOwnerSelectionCurrent = await prepareCronOwnerChange(
        client,
        currentJob,
        patch,
        acceptingOwner,
      );
    } catch (error) {
      respondInvalidCronParams(respond, "cron.update", formatErrorMessage(error));
      return;
    }
    let offerOwnerProfileId: string | null | undefined;
    const transferTo = patch.ownerProfileId;
    const takingOwnership = Boolean(
      transferTo &&
      transferTo !== currentJob.ownerProfileId &&
      (currentJob.enabled || Boolean(acceptingOwner)) &&
      (acceptingOwner ||
        (client?.authenticatedUserProfile?.profileId === transferTo && !callerScope)),
    );
    if (transferTo) {
      definitionPatch.ownerProfileId = transferTo;
      if (transferTo !== currentJob.ownerProfileId) {
        delete definitionPatch.enabled;
      }
      if (
        !takingOwnership &&
        currentJob.enabled &&
        transferTo !== currentJob.ownerProfileId &&
        !(Object.keys(patch).length === 1 && canRetainCronRecipientSource(currentJob, transferTo))
      ) {
        // Keep the existing owner, credentials and schedule until a runnable handoff can commit.
        offerOwnerProfileId = transferTo;
        delete definitionPatch.ownerProfileId;
      } else if (currentJob.pendingOwnerProfileId) {
        offerOwnerProfileId = null;
      }
    }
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
        })
      | undefined;
    // The native process is authorized by whoever approves it now; the payload keeps its requester.
    let processSource: CronStoredJob["streamOperatorSource"];
    const sealed = currentJob.operatorSource;
    let operatorSourceExecutionRevision: string | undefined;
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
    const touchesToolRuntime = patch.payload !== undefined || Object.hasOwn(patch, "trigger");
    const replacesToolCap =
      patch.payload !== undefined && Object.hasOwn(patch.payload, "toolsAllow");
    const narrowsTrustedJob = cronUpdateNarrowsTrustedJob(currentJob, patch, callerScope);
    let adoptPersonalOwner: CronUpdateOptions["adoptPersonalOwner"];
    if (
      personalEdit &&
      callerScope?.sessionKey &&
      (narrowsTrustedJob ||
        (!currentJob.scheduledToolPolicy && patch.payload?.toolsAllow !== undefined)) &&
      (currentJob.owner?.sessionKey !== callerScope.sessionKey ||
        currentJob.owner.accountId !== callerScope.accountId)
    ) {
      const agentId = resolveCronJobEffectiveAgentId(currentJob, context.cron.getDefaultAgentId());
      // Narrow a legacy job to its own durable route, not to the shared or private chat editing it.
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
    const validateUpdate = async (jobToUpdate: CronStoredJob) => {
      assertHumanCronJobAccess(client, jobToUpdate, acceptingOwner);
      assertHumanCronExecutionAccess(client, jobToUpdate, takingOwnership ? undefined : patch);
      assertOwnerSelectionCurrent?.();
      assertCronModelJobAllowed(client, cfg, jobToUpdate, patch);
      const nextJob = await assertValidCronUpdatePatch({
        cfg,
        defaultAgentId: context.cron.getDefaultAgentId(),
        currentJob: jobToUpdate,
        patch: definitionPatch,
        adoptPersonalOwner,
        toolOptions: personalEdit ? toolOptions : undefined,
      });
      if (
        jobToUpdate.ownerProfileId !== nextJob.ownerProfileId &&
        !canRetainCronRecipientSource(jobToUpdate, nextJob.ownerProfileId, nextJob)
      ) {
        clearCronOwnerAccountPins(nextJob);
      }
      await assertHumanCronTargetAccess(
        client,
        cfg,
        jobToUpdate,
        nextJob,
        context.cron.getDefaultAgentId(),
        takingOwnership,
      );
      if (
        callerScope?.manageAll &&
        creatorScope &&
        patch.payload?.toolsAllow?.length &&
        // Without a fresh capture, only a job holding app authority would lose it.
        ((!capture && jobToUpdate.runtimeAuthority !== undefined) ||
          jobToUpdate.owner?.sessionKey !== creatorScope.sessionKey ||
          !cronJobMatchesCallerScope({ job: jobToUpdate, callerScope: creatorScope }) ||
          !cronCreateMatchesCallerScope({ job: nextJob, callerScope: creatorScope }))
      ) {
        throw new TypeError(
          `Cannot authorize toolsAllow: ${patch.payload?.toolsAllow?.join(", ") ?? ""}. Recreate the automation from a fresh authenticated owner turn to capture app authority.`,
        );
      }
      // The locked definition decides; a job that became trusted (or stopped being) while this
      // update waited would otherwise keep a narrowing decision made for a different authority.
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
      capture =
        currentJob.requiresOperatorSource || keepExecutionSource
          ? undefined
          : resolveCronCreatorAuthorityCapture(creatorScope);
      if ((touchesToolRuntime && !accountOnly) || narrowsTrustedJob) {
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
      if (
        sealed &&
        !currentJob.ownerTransferPending &&
        currentJob.ownerProfileId === nextJob.ownerProfileId &&
        !replacesToolCap &&
        cronJobControlInputsEqual(currentJob, nextJob)
      ) {
        capture = undefined;
      }
      const runtimeAuthority = capture?.captureRuntimeAuthority();
      capture &&= { ...capture, captureRuntimeAuthority: () => runtimeAuthority };
      if (transferredCreator || callerScope?.personalEditsOnly) {
        // Editing a schedule from a guest or private chat must not replace the authority
        // already running it. A creator changing a transferee’s executable still needs consent.
        const changesExecution =
          accountOnly ||
          (currentJob.ownerTransferPending === true && patch.enabled === true) ||
          (nextJob.payload.kind === "agentTurn" && nextJob.name !== currentJob.name) ||
          resolveCronScriptCopyEditRevision(currentJob, nextJob) !==
            resolveCronOperatorExecutionRevision(currentJob);
        // A paused transfer without an execution source can still be edited as data.
        // Do not attach the guest/private chat as a source just to save the new prompt.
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
      operatorSourceExecutionRevision = resolveCronOperatorExecutionRevision(nextJob);
      const sourceBound = Boolean(
        client?.internal?.openclawIdPrincipal ||
        sealed?.source.kind === "gateway" ||
        sealed?.source.snapshot.openclawIdPrincipal ||
        sealed?.source.snapshot.participationCeiling ||
        currentJob.streamOperatorSource,
      );
      const scriptCopyResave =
        currentJob.requiresOperatorSource &&
        Object.keys(patch).some(
          (key) =>
            ![
              "name",
              "description",
              "displayName",
              "schedule",
              "enabled",
              "deleteAfterRun",
              "pacing",
              "activeHours",
              "idleOnly",
              "ownerProfileId",
            ].includes(key),
        );
      const authenticatedSave =
        !creatorScope &&
        isDirectGatewayUserClient(client) &&
        client?.internal?.authenticatedControlUi === true &&
        (touchesToolRuntime || "name" in patch || "description" in patch || "displayName" in patch);
      if (
        sealed &&
        !authenticatedSave &&
        !takingOwnership &&
        currentJob.ownerProfileId === nextJob.ownerProfileId &&
        sealed.executionRevision !== resolveCronOperatorExecutionRevision(currentJob) &&
        cronJobControlInputsEqual(currentJob, nextJob)
      ) {
        keepExecutionSource = true;
      }
      const renewScriptCopy =
        authenticatedSave &&
        currentJob.requiresOperatorSource &&
        (scriptCopyResave ||
          sealed?.executionRevision === resolveCronOperatorExecutionRevision(currentJob)) &&
        currentJob.createdActor?.type === "human" &&
        currentJob.createdActor.source === "profile" &&
        currentJob.createdActor.id === client?.authenticatedUserProfile?.profileId &&
        currentJob.ownerProfileId === client?.authenticatedUserProfile?.profileId;
      const receivingOwnerSave =
        authenticatedSave &&
        currentJob.ownerTransferPending &&
        currentJob.ownerProfileId !== undefined &&
        currentJob.ownerProfileId === client?.authenticatedUserProfile?.profileId;
      const captureSource =
        requiresStreamExec ||
        takingOwnership ||
        (currentJob.requiresOperatorSource
          ? renewScriptCopy ||
            (authenticatedSave &&
              scriptCopyResave &&
              sealed?.executionRevision !== resolveCronOperatorExecutionRevision(currentJob)) ||
            resolveCronScriptCopyEditRevision(currentJob, nextJob) !==
              resolveCronOperatorExecutionRevision(currentJob)
          : receivingOwnerSave ||
            (sealed && (authenticatedSave || creatorScope)) ||
            (!sealed &&
              (patch.enabled === true ||
                (nextJob.payload.kind === "script" || nextJob.trigger !== undefined
                  ? resolveCronScriptCopyEditRevision(currentJob, nextJob)
                  : operatorSourceExecutionRevision) !==
                  resolveCronOperatorExecutionRevision(currentJob))) ||
            (sealed &&
              sourceBound &&
              (requiresStreamExec ||
                patch.enabled === true ||
                sealed?.executionRevision !== operatorSourceExecutionRevision ||
                accountOnly)));
      const captureNativeStreamSource =
        requiresStreamExec && !currentJob.streamSandbox && !streamExecPolicy?.sandboxContext;
      if (
        !pauseOnly &&
        captureSource &&
        !transferredCreator &&
        (!keepExecutionSource || captureNativeStreamSource)
      ) {
        const editor = client?.internal?.operatorRunAuthority;
        const cannotRefresh =
          !takingOwnership &&
          sealed?.source.kind === "gateway" &&
          editor &&
          !editor.recoverySnapshot;
        operatorCapture = await captureCronCreatorSession(
          nextJob,
          creatorScope,
          {
            client,
            context,
            signal,
            hasCurrentClientAuthority,
            captureNativeStreamSource: captureNativeStreamSource ? true : undefined,
            retainExecutionSource: keepExecutionSource || cannotRefresh ? true : undefined,
            scriptExecutionUnchanged:
              currentJob.operatorSource &&
              !takingOwnership &&
              resolveCronScriptCopyEditRevision(currentJob, nextJob) ===
                resolveCronOperatorExecutionRevision(currentJob)
                ? true
                : undefined,
            executionParent:
              currentJob.sourceConversation &&
              currentJob.agentId === nextJob.agentId &&
              currentJob.sessionKey === nextJob.sessionKey &&
              currentJob.sessionTarget === nextJob.sessionTarget
                ? currentJob
                : personalEdit
                  ? (currentJob.owner ?? adoptPersonalOwner)
                  : undefined,
            // A legacy dashboard job need not borrow the editor’s conversation to retain
            // the verified human’s own bounded Gateway source.
            captureIndependentOperatorSource:
              takingOwnership ||
              (personalEdit && !currentJob.owner?.sessionKey && editor?.recoverySnapshot)
                ? true
                : undefined,
          },
          cfg,
        );
        processSource = operatorCapture.streamOperatorSource;
        if (takingOwnership) {
          if (
            operatorCapture.operatorSource?.kind !== "gateway" ||
            operatorCapture.operatorSource.snapshot.profileId !== transferTo
          ) {
            throw new TypeError("Accept the transfer from the new owner’s signed-in account.");
          }
        } else {
          operatorCapture = retainCronControlSource({
            job: currentJob,
            nextJob,
            capture: operatorCapture,
            context,
          });
        }
        if (
          (operatorCapture.operatorSource || creatorScope) &&
          operatorCapture.sourceConversation
        ) {
          nextJob.sourceConversation = operatorCapture.sourceConversation;
          operatorSourceExecutionRevision = resolveCronOperatorExecutionRevision(nextJob);
        }
      }
      assertPersonalModelSelectionCurrent = await prepareCronModelSelectionGuard(
        { client, context, signal },
        patch.payload,
      );
    } catch (err) {
      operatorCapture?.disposeOperatorSource?.();
      respondInvalidCronParams(respond, "cron.update", err);
      return;
    }
    const commitGuard = resolveCronMutationCommitGuard(
      request,
      { callerScope, jobId, allowPersonalEdit: true, acceptingOwner },
      {
        assertCurrent: () => {
          assertOwnerSelectionCurrent?.();
          capture?.assertCurrent();
          assertPersonalModelSelectionCurrent?.();
          operatorCapture?.assertOperatorSourceCurrent?.();
        },
        modelJobPolicy: { config: cfg, jobId, patch },
      },
    );
    const operatorSource = keepExecutionSource ? sealed?.source : operatorCapture?.operatorSource;
    const operatorSourceCaptured =
      operatorSource !== undefined && operatorSource !== sealed?.source;
    const updateOptions: CronUpdateOptions = {
      ...(offerOwnerProfileId !== undefined ? { offerOwnerProfileId } : {}),
      ...(acceptingOwner ? { expectedOfferedOwner: acceptingOwner } : {}),
      ...(needsOwnerConsent ? { requireOwnerReauthorization: true } : {}),
      ...(adoptPersonalOwner ? { adoptPersonalOwner } : {}),
      ...(operatorSourceCaptured
        ? { operatorSource, operatorSourceExecutionRevision, operatorSourceCaptured: true }
        : {}),
      ...((operatorSource || creatorScope) && operatorCapture?.sourceConversation
        ? { sourceConversation: operatorCapture.sourceConversation }
        : {}),
      ...toolOptions,
      ...(accountOnly ? { inferenceBinding: null } : {}),
      commitGuard,
      ...(capture ? { captureRuntimeAuthority: capture.captureRuntimeAuthority } : {}),
    };
    let job: Awaited<ReturnType<typeof context.cron.update>>;
    try {
      if (requiresStreamExec && !currentJob.streamSandbox && !streamExecPolicy?.sandboxContext) {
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
        if (!updateOptions) {
          throw new TypeError("A stream change requires its current creator authority.");
        }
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
        assertCurrent: () => updateOptions?.commitGuard?.(),
        onApprovalCommitted: (receipt) => streamExecPolicy?.onApprovalCommitted?.(receipt),
        mutate: (streamExecApproval) => {
          if (updateOptions && streamExecApproval) {
            updateOptions.streamExecApproval = streamExecApproval;
          }
          return context.cron.updateWithPrecondition(
            jobId,
            definitionPatch,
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
              if (definitionPatch.enabled === true && sealed && !operatorSourceCaptured) {
                await assertCronOperatorSourceCanResume({
                  job: lockedJob,
                  context,
                  signal,
                  sourceGuard: updateOptions.commitGuard,
                });
              }
              if (updateOptions) {
                updateOptions.execPolicy = execPolicy;
                // Approval resumes in the resolver's async context. Keep the
                // admitted requester's provenance; commitGuard still checks liveness.
                updateOptions.toolsAllowProvenance = currentJob.requiresOperatorSource
                  ? undefined
                  : keepExecutionSource
                    ? currentJob.toolsAllowProvenance
                    : resolveCronRequesterProvenanceForJob(lockedJob, callerScope);
              }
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
      if (err instanceof CronJobConfigRevisionConflictError) {
        respondCronJobConfigRevisionConflict(respond, err);
        return;
      }
      if (
        !(err instanceof TypeError) &&
        !(err instanceof RangeError) &&
        !isCronInvalidRequestError(err)
      ) {
        throw err;
      }
      respondInvalidCronParams(respond, "cron.update", err);
      return;
    } finally {
      operatorCapture?.disposeOperatorSource?.();
    }
    context.logGateway.info("cron: job updated", { jobId });
    respond(
      true,
      { ...cronJobReadView(job), ...(deliveryPreview ? { deliveryPreview } : {}) },
      undefined,
    );
  },
  "cron.remove": scopedCronJobHandler(
    "cron.remove",
    validateCronRemoveParams,
    async (request, { jobId, callerScope, job }) => {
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

// The existing one-use management grant remains request-scoped.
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
          // Reads release data here; mutations already checked at commit. A late
          // acknowledgement must not turn a committed effect into a retryable denial.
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
