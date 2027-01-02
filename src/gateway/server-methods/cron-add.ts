import { randomUUID } from "node:crypto";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  validateCronAddParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureCronStreamSandboxTarget } from "../../agents/sandbox/stream-context.js";
import { sessionCreatorProfileId } from "../../config/sessions/session-entry-provenance.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../../cron/agent-id.js";
import { CronJobConfigRevisionConflictError } from "../../cron/config-revision.js";
import { assertValidCronCreateDelivery } from "../../cron/delivery-channel-validation.js";
import { resolveCronDeliveryPreview } from "../../cron/delivery-preview.js";
import type { CronDeliveryChannelRead } from "../../cron/delivery-target-validation.js";
import { cronAddResultReadView } from "../../cron/job-read-view.js";
import { readPluginCommandCreation } from "../../cron/plugin-command-creation.js";
import { assertStandaloneCronDefinition } from "../../cron/standalone.js";
import { CronStreamApprovalEndedError } from "../../cron/stream-approval-outcome.js";
import { cronCreateRequiresStreamExecAuthority } from "../../cron/stream-exec-authority.js";
import { cronJobUsesToolRuntime } from "../../cron/tools-allow.js";
import type { CronDeliveryPreview, CronJobCreate } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { monotonicDeadlineAfter } from "../../shared/monotonic-time.js";
import {
  AutomationEditError,
  OperatorRefusalError,
  operatorRefusalText,
} from "../operator-refusal.js";
import { assertScheduledAutomationHostAllowed } from "../operator-run-recovery.js";
import {
  applyCronCreateCallerScopeDefault,
  assertCronModelJobAllowed,
  cronCreateMatchesCallerScope,
  cronJobMatchesDeclarationScope,
  readCronCallerScope,
  resolveCronCreatorAuthorityCapture,
  resolveCronStreamExecPolicy,
  resolveCronMutationCommitGuard,
  resolveCronScheduledToolPolicyForCaller,
} from "./cron-caller-scope.js";
import { prepareCronCreatorSession } from "./cron-creator-session.js";
import { isCronInvalidRequestError } from "./cron-error-classification.js";
import {
  canTakeCronJobOwnership,
  captureHumanCronAccess,
  isAnotherPersonsCronJob,
} from "./cron-human-owner.js";
import {
  captureCronCreatorSession,
  requiresExplicitAgentRuntimeToolsAllow,
  normalizeCronAddRequest,
  prepareCronModelSelectionGuard,
  assertValidCronSessionTarget,
} from "./cron-input-validation.js";
import {
  readCommittedCronCreatorChannels,
  respondInvalidCronParams,
  respondRefusedCronAgent,
} from "./cron-job-access.js";
import { respondCronJobConfigRevisionConflict } from "./cron-revision-error.js";
import { withCronStreamExecApproval } from "./cron-stream-approval.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler, RespondFn } from "./types.js";
import { assertValidParams } from "./validation.js";

export const cronAddHandler: GatewayRequestHandler = async (request) => {
  const {
    params: rawParams,
    respond: send,
    context,
    client,
    signal,
    hasCurrentClientAuthority,
  } = request;
  const { assertCurrent: sessionMutationCommitGuard } =
    readGatewayRequestMutationAuthority(request);
  let beforeMutation = true;
  const respond: RespondFn = (...args) => {
    const error = args[2];
    if (beforeMutation && error?.code === ErrorCodes.INVALID_REQUEST) {
      args[2] = {
        ...error,
        details: { ...asOptionalObjectRecord(error.details), mutationAccepted: false },
      };
    }
    send(...args);
  };
  sessionMutationCommitGuard();
  const commandCreation = readPluginCommandCreation(rawParams);
  const params = commandCreation.params;
  const rawName = asOptionalObjectRecord(params)?.name;
  const nameProvided = typeof rawName === "string" && rawName.trim().length > 0;
  let candidate: unknown;
  let enabledExplicit: boolean;
  try {
    ({ candidate, enabledExplicit } = normalizeCronAddRequest(params));
  } catch (err) {
    respondInvalidCronParams(respond, "cron.add", formatErrorMessage(err));
    return;
  }
  if (!assertValidParams(candidate, validateCronAddParams, "cron.add", respond)) {
    return;
  }
  const callerScope = readCronCallerScope(client);
  const { standalone, ...definition } = candidate;
  // SAFETY: cron.add validates this shape; createJob normalizes its nullable selectors.
  const jobCreate = applyCronCreateCallerScopeDefault(definition as CronJobCreate, callerScope);
  const cfg = context.getRuntimeConfig();
  if (standalone) {
    if (
      callerScope ||
      !client?.internal?.authenticatedOperator ||
      !captureHumanCronAccess(client).directWriter
    ) {
      respondInvalidCronParams(
        respond,
        "cron.add",
        "Sign in directly to create a standalone automation.",
      );
      return;
    }
    if (
      jobCreate.sessionTarget !== "isolated" ||
      jobCreate.sessionKey ||
      jobCreate.owner ||
      jobCreate.declarationKey ||
      jobCreate.activationPending ||
      commandCreation.creation
    ) {
      respondInvalidCronParams(
        respond,
        "cron.add",
        "Use an isolated job without a conversation, owner override, or declaration key.",
      );
      return;
    }
  }
  const creator = await prepareCronCreatorSession({
    context,
    client,
    callerScope,
    sessionMutationCommitGuard,
    retainExecutionPolicy: cronCreateRequiresStreamExecAuthority(candidate),
  });
  if (commandCreation.creation) {
    const envelope = commandCreation.creation.envelope;
    const identity = client?.internal?.agentRuntimeIdentity;
    const parent = creator.session;
    if (
      !identity ||
      identity.agentId !== envelope.parent.agentId ||
      identity.sessionKey !== envelope.parent.sessionKey ||
      identity.operationalRunInstance.runId !== envelope.sourceRunId ||
      parent?.agentId !== envelope.parent.agentId ||
      parent.sessionKey !== envelope.parent.sessionKey ||
      parent.entry.sessionId !== envelope.parent.sessionId ||
      parent.entry.lifecycleRevision !== envelope.parent.lifecycleRevision
    ) {
      throw new Error("Scheduled command creator does not match its admitted parent incarnation.");
    }
  }
  let execPolicy: ReturnType<typeof resolveCronStreamExecPolicy>;
  let capture: ReturnType<typeof resolveCronCreatorAuthorityCapture>;
  try {
    assertCronModelJobAllowed(client, cfg, jobCreate);
    capture = resolveCronCreatorAuthorityCapture(callerScope);
    execPolicy = resolveCronStreamExecPolicy(
      client,
      cronCreateRequiresStreamExecAuthority(candidate),
    );
    if (execPolicy && !jobCreate.id) {
      jobCreate.id = randomUUID();
    }
  } catch (err) {
    respondInvalidCronParams(respond, "cron.add", formatErrorMessage(err));
    return;
  }
  const assertMutationCurrent = resolveCronMutationCommitGuard(request);
  const defaultAgentId = context.cron.getDefaultAgentId();
  if (!cronCreateMatchesCallerScope({ job: jobCreate, callerScope, defaultAgentId })) {
    if (resolveCronJobEffectiveAgentId(jobCreate, defaultAgentId) !== callerScope?.agentId) {
      const refusal = operatorRefusalText(
        "automation-create-agent-scope",
        "create this automation",
      );
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, refusal));
    } else {
      respondInvalidCronParams(respond, "cron.add", "session target outside caller scope");
    }
    return;
  }
  if (requiresExplicitAgentRuntimeToolsAllow({ job: jobCreate, callerScope })) {
    respondInvalidCronParams(
      respond,
      "cron.add",
      "agent-runtime tool jobs require an explicit payload.toolsAllow cap",
    );
    return;
  }
  const timestampValidation = validateScheduleTimestamp(jobCreate.schedule);
  if (!timestampValidation.ok) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, timestampValidation.message));
    return;
  }
  if (
    respondRefusedCronAgent(
      tryResolveCronJobEffectiveAgentId(jobCreate, context.cron.getDefaultAgentId()),
      respond,
    )
  ) {
    return;
  }
  let creatorOptions: Awaited<ReturnType<typeof captureCronCreatorSession>> | undefined;
  let assertPersonalModelSelectionCurrent: (() => void) | undefined;
  const commitGuard = () => {
    commandCreation.creation?.assertCurrent();
    assertMutationCurrent();
    capture?.assertCurrent();
    assertPersonalModelSelectionCurrent?.();
    assertCronModelJobAllowed(client, cfg, jobCreate);
    creator.assertCurrent();
    execPolicy?.assertCurrentSource?.();
  };
  try {
    assertPersonalModelSelectionCurrent = await prepareCronModelSelectionGuard(
      { client, context, signal },
      jobCreate.payload,
    );
    const runtimeAuthority = capture?.captureRuntimeAuthority();
    capture &&= { ...capture, captureRuntimeAuthority: () => runtimeAuthority };
    creatorOptions = await captureCronCreatorSession(
      jobCreate,
      callerScope,
      {
        client,
        context,
        hasCurrentClientAuthority,
      },
      cfg,
    );
    if (
      standalone &&
      (!creatorOptions.saver ||
        creatorOptions.saver.unsigned !== false ||
        creatorOptions.saver.guestLimit ||
        creatorOptions.saver.profileId !== sessionCreatorProfileId(creatorOptions.createdActor))
    ) {
      throw new TypeError("Authorize this automation from your signed-in account.");
    }
    if (standalone) {
      assertStandaloneCronDefinition(
        { ...jobCreate, createdActor: creatorOptions.createdActor },
        {
          cronConfig: cfg.cron,
          defaultAgentId,
        },
      );
    }
    await assertValidCronSessionTarget(jobCreate, cfg);
    if (!jobCreate.declarationKey) {
      await assertValidCronCreateDelivery(
        cfg,
        {
          ...jobCreate,
          createdActor: creatorOptions.createdActor,
          sourceConversation: creatorOptions.sourceConversation,
        },
        context.cron.getDefaultAgentId(),
      );
    }
  } catch (err) {
    creatorOptions?.release?.();
    respondInvalidCronParams(respond, "cron.add", formatErrorMessage(err));
    return;
  }
  const {
    operatorAuthority: creatorAuthority,
    release,
    admin: _admin,
    ...jobOptions
  } = creatorOptions;
  const namingAgentId = tryResolveCronJobEffectiveAgentId(
    jobCreate,
    context.cron.getDefaultAgentId(),
  );
  const namingSource =
    jobCreate.payload.kind === "agentTurn"
      ? jobCreate.payload.message
      : jobCreate.payload.kind === "systemEvent"
        ? jobCreate.payload.text
        : undefined;
  if (
    !nameProvided &&
    client?.internal?.authenticatedControlUi &&
    !callerScope &&
    !jobCreate.declarationKey &&
    namingAgentId &&
    namingSource &&
    creatorAuthority
  ) {
    const operatorAuthority = creatorAuthority;
    const timeout = new AbortController();
    const timeoutMs = resolveTimeoutMs("gateway.cron-add-naming", 5_000, cfg);
    const deadline = monotonicDeadlineAfter(timeoutMs);
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const namingSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      const name = await racePromiseWithAbortSignal(async () => {
        const { generateAutomationName } = await import("../dashboard-session-title.js");
        namingSignal.throwIfAborted();
        return generateAutomationName({
          cfg,
          agentId: namingAgentId,
          message: namingSource,
          deadline,
          abortSignal: namingSignal,
          operatorAuthority,
        });
      }, namingSignal);
      if (name) {
        jobCreate.name = name;
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
  const previewContext = { cfg, defaultAgentId: context.cron.getDefaultAgentId() };
  const setupSession = creator.session;
  const creatorProfileId = sessionCreatorProfileId(creatorOptions.createdActor);
  const keepDeclarationFor =
    !commandCreation.creation &&
    setupSession &&
    callerScope &&
    setupSession.entry.templateSetup?.requiredAutomationIds?.some(
      (id) => jobCreate.declarationKey?.trim() === `template:${setupSession.agentId}:${id}`,
    )
      ? {
          agentId: setupSession.agentId,
          sessionKey: setupSession.sessionKey,
          accountId: callerScope.accountId,
        }
      : undefined;
  let deliveryPreview: CronDeliveryPreview | undefined;
  let deliveryChannel: CronDeliveryChannelRead | undefined;
  let result: Awaited<ReturnType<typeof context.cron.add>>;
  try {
    const requestedJob = {
      ...jobCreate,
      sourceConversation: creatorOptions.sourceConversation,
      createdActor: creatorOptions.createdActor,
    };
    deliveryPreview = await resolveCronDeliveryPreview({
      ...previewContext,
      onChannelResolved: (read) => {
        deliveryChannel = read;
      },
      job: requestedJob,
    });
    const streamSandbox = execPolicy?.sandboxContext
      ? (() => {
          if (!creator.session) {
            throw new TypeError("A sandbox stream requires its current creator session.");
          }
          return captureCronStreamSandboxTarget({
            sandbox: execPolicy.sandboxContext,
            ...creator.session,
          });
        })()
      : undefined;
    beforeMutation = false;
    result = await withCronStreamExecApproval({
      context,
      client,
      creatorSessionId: creator.session?.entry.sessionId,
      sandboxContext: execPolicy?.sandboxContext,
      assertCurrent: commitGuard,
      onApprovalCommitted: execPolicy?.onApprovalCommitted,
      mutate: (streamExecApproval) =>
        context.cron.add(jobCreate, {
          deliveryChannel,
          streamExecApproval,
          checkDeclarationMatch:
            callerScope || !creatorProfileId
              ? undefined
              : (existing) => {
                  if (isAnotherPersonsCronJob(existing, creatorProfileId)) {
                    throw new AutomationEditError(
                      canTakeCronJobOwnership(existing) ? "takeOwnership" : "ownAuthorization",
                    );
                  }
                },
          validateJob: (job, configuredChannels, retainedFrom, replayedFailureChannel) => {
            if (job.enabled && job.payload.kind === "command" && creatorAuthority) {
              assertScheduledAutomationHostAllowed(creatorAuthority, "create this automation");
            }
            if (keepDeclarationFor && retainedFrom) {
              return assertValidCronCreateDelivery(
                cfg,
                requestedJob,
                defaultAgentId,
                configuredChannels,
              );
            }
            return jobCreate.declarationKey
              ? assertValidCronCreateDelivery(cfg, job, defaultAgentId, configuredChannels, {
                  retainedFrom,
                  replayedFailureChannel,
                  requestedFailureAlert: jobCreate.failureAlert,
                })
              : undefined;
          },
          onPlanRejected: () => {
            beforeMutation = !streamExecApproval;
          },
          streamSandbox,
          execPolicy,
          sessionEntryCurrent: creator.sessionEntryCurrent,

          enabledExplicit,
          keepDeclarationFor,
          ...jobOptions,
          ...(commandCreation.creation
            ? {
                pluginCommand: commandCreation.creation.envelope,
                pluginCommandSourceDigest: commandCreation.creation.sourceDigest,
              }
            : {}),
          commitGuard,
          ...(capture ? { captureRuntimeAuthority: capture.captureRuntimeAuthority } : {}),
          matchesExisting: (job) =>
            cronJobMatchesDeclarationScope({
              job,
              input: jobCreate,
              callerScope,
              creatorProfileId,
              defaultAgentId: context.cron.getDefaultAgentId(),
            }),
          ...(cronJobUsesToolRuntime(jobCreate)
            ? {
                scheduledToolPolicy: resolveCronScheduledToolPolicyForCaller(callerScope),
                ...(callerScope?.toolsAllowProvenance
                  ? { toolsAllowProvenance: callerScope.toolsAllowProvenance }
                  : {}),
                ...(callerScope?.toolsAllowExecTarget
                  ? { toolsAllowExecTarget: callerScope.toolsAllowExecTarget }
                  : {}),
              }
            : {}),
        }),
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
    if (err instanceof AutomationEditError) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, err.message));
      return;
    }
    if (err instanceof CronJobConfigRevisionConflictError) {
      respondCronJobConfigRevisionConflict(respond, err);
      return;
    }
    if (
      !(err instanceof TypeError) &&
      !(err instanceof RangeError) &&
      !(err instanceof OperatorRefusalError) &&
      !isCronInvalidRequestError(err)
    ) {
      throw err;
    }
    respondInvalidCronParams(respond, "cron.add", formatErrorMessage(err));
    return;
  } finally {
    release?.();
  }
  const job = "job" in result ? result.job : result;
  commandCreation.creation?.record(job);
  context.logGateway.info("cron: job added", {
    jobId: job.id,
    declarationKey: job.declarationKey,
    schedule: jobCreate.schedule,
  });
  respond(
    true,
    {
      ...cronAddResultReadView({
        result,
        confirmedChannels: await readCommittedCronCreatorChannels(context, job),
        deliveryPreview:
          "job" in result && !result.created
            ? await resolveCronDeliveryPreview({ ...previewContext, job })
            : deliveryPreview,
      }),
    },
    undefined,
  );
};
