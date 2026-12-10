import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { resolveStateDir } from "../config/paths.js";
import type { ShellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import { createAbortError } from "../infra/abort-signal.js";
import { captureDiagnosticToolExecutionAwaiting } from "../infra/diagnostic-tool-execution-liveness.js";
import {
  loadExecApprovalsReadOnlyAsync,
  maxAsk,
  minSecurity,
  normalizeExecAsk,
  resolveExecApprovalsFromFile,
  resolveExecModePolicy,
} from "../infra/exec-approvals.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import {
  rejectUnsafeExecControlShellCommand,
  rejectUnsafeExecLiveStateSqliteShellCommand,
} from "../infra/exec-control-command-guard.js";
import { captureExecRequestProcessOwnership } from "../infra/exec-request-context.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import { logInfo } from "../logger.js";
import { parseAgentSessionKey, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isSecretEgressProxyActive } from "../secrets/egress-proxy/registry.js";
import type { SecretStoreExecEnvironment } from "../secrets/store/secret-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { bindAgentToolAvailability } from "./agent-tool-availability.js";
import { reserveServiceSlot } from "./bash-process-adopted.js";
import { markBackgrounded } from "./bash-process-registry.js";
import { describeExecTool } from "./bash-tools.descriptions.js";
import { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import { execDeniedError } from "./bash-tools.exec-host-shared.js";
import { ExecProcessPreflightError } from "./bash-tools.exec-launch.js";
import { buildExecRuntimeErrorOutcome, MAX_EXEC_YIELD_MS } from "./bash-tools.exec-output.js";
import {
  assertSupportedExecParams,
  createExecRequestPreparation,
  type ExecToolArgs,
  resolveExecPreparedRunEnvironment,
  resolveExecNotificationDefaults,
  resolvePreparedExecEnvironment,
} from "./bash-tools.exec-request-preparation.js";
import type { ExecToolApprovalReview, ExecToolDetails } from "./bash-tools.exec-result.types.js";
import {
  DEFAULT_MAX_OUTPUT,
  DEFAULT_PENDING_MAX_OUTPUT,
  type ExecProcessHandle,
  normalizePathPrepend,
  resolveApprovalRunningNoticeMs,
  runExecProcess,
} from "./bash-tools.exec-runtime.js";
import {
  attachExecApprovalReview,
  buildExecForegroundResult,
  buildExecRunningResult,
  resolveExecReviewerDefaults,
} from "./bash-tools.exec-support.js";
import {
  canInterruptExec,
  resolveExecElevatedMode,
  resolveExecHost,
} from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { formatUnavailableWorkdirFailure, resolveExecWorkdir } from "./bash-tools.exec-workdir.js";
import { createExecSchema, execSchema } from "./bash-tools.schemas.js";
import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import {
  createExecToolExecutionTimeoutResolver,
  resolveExecLifetime,
  resolveExecTimeoutDefaults,
} from "./exec-tool-timeout.js";
import { isAgentRunRestartAbortReason } from "./run-termination.js";
import { bindShellProcess, markShellCallResult } from "./shell-call-receipt.js";
import { resolveStoredSubagentCapabilities } from "./subagents/spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { EXEC_TOOL_DISPLAY_SUMMARY } from "./tool-description-presets.js";
import { resolveExecTitle } from "./tool-display-exec.js";
import type { AgentToolWithMeta } from "./tools/common.js";
import { withoutGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type GatewayApprovalResult = Awaited<ReturnType<typeof processGatewayAllowlist>>;

export function createExecTool(defaults?: ExecToolDefaults) {
  const secretEgressEnabled = isSecretEgressProxyActive();
  const cleanupMs = defaults?.cleanupMs;
  const processOwnership = captureExecRequestProcessOwnership(defaults);
  const preparedRunEnvironment = resolveExecPreparedRunEnvironment(defaults);
  let subagentExecutionPromise: Promise<boolean> | undefined;
  const resolveSubagentExecution = () =>
    defaults?.preparedSubagentExecution ??
    (subagentExecutionPromise ??= withPreparedSessionCapabilityRead(
      () =>
        resolveStoredSubagentCapabilities(defaults?.runSessionKey ?? defaults?.sessionKey, {
          cfg: defaults?.config,
        }).depth > 0,
    ));
  // Agent runs own one tool instance; unprepared store snapshots are read on first exec.
  // A new run constructs a new instance and observes later store mutations.
  let storeEnvPromise: Promise<Readonly<SecretStoreExecEnvironment>> | undefined =
    defaults?.preparedStoreEnvironment === undefined
      ? undefined
      : Promise.resolve(defaults.preparedStoreEnvironment);
  const resolveStoreEnv = () => {
    if (storeEnvPromise === undefined) {
      const context = captureOpenClawStateReadWorkerContext();
      storeEnvPromise = import("../secrets/store/secret-store.js").then((store) =>
        store.readSecretStoreExecEnvironment({
          includeSecretSentinels: secretEgressEnabled,
          excludeNames: preparedRunEnvironment.excludedStoreNames,
          context,
        }),
      );
    }
    return storeEnvPromise;
  };
  const defaultBackgroundMs = clampWithDefault(
    defaults?.backgroundMs ?? readEnvInt("OPENCLAW_BASH_YIELD_MS", "PI_BASH_YIELD_MS"),
    10_000,
    10,
    MAX_EXEC_YIELD_MS,
  );
  // An owner that has no later turn to collect a handle turns continuation off for good.
  const processToolAvailable = defaults?.processToolAvailabilityRef?.value ?? true;
  const backgroundAvailable = defaults?.allowBackground !== false && processToolAvailable;
  const [defaultTimeoutSec, serviceTimeoutSec] = resolveExecTimeoutDefaults(defaults);
  const defaultPathPrepend = normalizePathPrepend(defaults?.pathPrepend);
  let safeBinPolicy: ReturnType<typeof resolveExecSafeBinRuntimePolicy> | undefined;
  const {
    notifyOnExit,
    notifyOnExitEmptySuccess,
    notifySessionKey,
    resolveSubagentSession,
    notifyDeliveryContext,
  } = resolveExecNotificationDefaults(defaults);
  const durableNotifications = { notifyOnExit, notifyOnExitEmptySuccess };
  const approvalRunningNoticeMs = resolveApprovalRunningNoticeMs(defaults?.approvalRunningNoticeMs);
  // Derive agentId only when sessionKey is an agent session key.
  const parsedAgentSession = parseAgentSessionKey(defaults?.sessionKey);
  const agentId =
    defaults?.agentId ??
    (parsedAgentSession ? resolveAgentIdFromSessionKey(defaults?.sessionKey) : undefined);
  const requestPreparation = createExecRequestPreparation({
    defaults,
    agentId,
    resolveHostForParams: (params) => resolveExecHost(params, defaults),
  });
  const tool: AgentToolWithMeta<typeof execSchema, ExecToolDetails> = {
    name: "exec",
    label: "exec",
    displaySummary: EXEC_TOOL_DISPLAY_SUMMARY,
    get description() {
      return describeExecTool({
        hasCronTool: defaults?.hasCronTool === true,
        autoReview: defaults?.mode === "auto",
      });
    },
    parameters: createExecSchema(defaults),
    interruptible: (args) => canInterruptExec(args, defaults),
    getExecutionTimeoutMs: createExecToolExecutionTimeoutResolver(defaults),
    prepareBeforeToolCallParams: requestPreparation.prepareBeforeToolCallParams,
    finalizeBeforeToolCallParams: requestPreparation.finalizeBeforeToolCallParams,
    execute: async (toolCallId, args, signal, onUpdate) => {
      signal?.throwIfAborted();
      const approvalTransport = defaults?.createApprovalTransport?.(toolCallId, signal);
      assertSupportedExecParams(args);
      const { safeBins, safeBinProfiles, trustedSafeBinDirs } = await (safeBinPolicy ??=
        resolveExecSafeBinRuntimePolicy({
          local: {
            safeBins: defaults?.safeBins,
            safeBinTrustedDirs: defaults?.safeBinTrustedDirs,
            safeBinProfiles: defaults?.safeBinProfiles,
          },
          onWarning: logInfo,
        }).then((policy) => {
          if (policy.unprofiledSafeBins.length > 0) {
            logInfo(
              `exec: ignoring unprofiled safeBins entries (${policy.unprofiledSafeBins.join(", ")}); use allowlist or define tools.exec.safeBinProfiles.<bin>`,
            );
          }
          if (policy.unprofiledInterpreterSafeBins.length > 0) {
            logInfo(
              `exec: interpreter/runtime binaries in safeBins (${policy.unprofiledInterpreterSafeBins.join(", ")}) are unsafe without explicit hardened profiles; prefer allowlist entries`,
            );
          }
          return policy;
        }));
      signal?.throwIfAborted();
      // Capture settings and cancellation per execution; unused reviewers must not load model runtime.
      let autoReviewer: ExecAutoReviewer | undefined = defaults?.autoReviewer;
      if (!autoReviewer) {
        const reviewerParams = {
          cfg: defaults?.config,
          agentId,
          reviewer: resolveExecReviewerDefaults({ defaults, agentId }),
          participation: defaults?.participation,
          signal,
        };
        autoReviewer = async (input) => {
          const { createModelExecAutoReviewer } = await import("./exec-auto-reviewer.js");
          return createModelExecAutoReviewer(reviewerParams)(input);
        };
      }
      const reviewCommand = autoReviewer;
      autoReviewer = (input) => {
        const transcript = defaults?.reviewTranscript?.();
        return reviewCommand(transcript ? { ...input, transcript } : input);
      };
      let params = requestPreparation.normalizeParams(args);
      const host = resolveExecHost(params, defaults);
      // A required command remains an owned tool call until its terminal result is collected.
      // Continuation (yield, approval and timeout guidance) follows this owner: one with no
      // later turn gets none. An explicit background: true still launches a detached process
      // on gateway and sandbox that survives that owner's abort, when the process tool can
      // poll or stop it. host=node stays synchronous.
      const allowBackground = backgroundAvailable && params.awaitResults !== true;
      const explicitDetachedBackground =
        params.background === true && host !== "node" && processToolAvailable;
      const launchesBackground = allowBackground || explicitDetachedBackground;
      const resolveExecEnvPrepared = requestPreparation.isResolveExecEnvPrepared(
        args as ExecToolArgs,
      );
      const hookContext = requestPreparation.getExecHookContext(params);
      const preparedWorkdirState = requestPreparation.getResolvedExecWorkdirPreparedState(params);

      const warnings: string[] = [];
      const getWarningText = () => (warnings.length ? `${warnings.join("\n")}\n\n` : "");
      const approvalWarningText = normalizeOptionalString(defaults?.approvalWarningText);
      if (approvalWarningText) {
        warnings.push(approvalWarningText);
      }
      const startedAt = Date.now();
      let execCommandOverride: string | undefined;
      let gatewayApproval: GatewayApprovalResult | undefined;
      let approvalReview: ExecToolApprovalReview | undefined;
      const yieldWindow = launchesBackground
        ? params.background === true
          ? 0
          : clampWithDefault(
              params.yieldMs ?? defaultBackgroundMs,
              defaultBackgroundMs,
              10,
              MAX_EXEC_YIELD_MS,
            )
        : null;
      const elevatedDefaults = defaults?.elevated;
      const elevatedMode = resolveExecElevatedMode(defaults, params.elevated);
      const elevatedRequested = elevatedMode !== "off";
      if (elevatedRequested && (!elevatedDefaults?.enabled || !elevatedDefaults.allowed)) {
        const runtime = defaults?.sandbox ? "sandboxed" : "direct";
        const contextParts: string[] = [];
        const provider = normalizeOptionalString(defaults?.messageProvider);
        const sessionKey = normalizeOptionalString(defaults?.sessionKey);
        if (provider) {
          contextParts.push(`provider=${provider}`);
        }
        if (sessionKey) {
          contextParts.push(`session=${sessionKey}`);
        }
        const gate = !elevatedDefaults?.enabled
          ? "enabled (tools.elevated.enabled / agents.entries.*.tools.elevated.enabled)"
          : "allowFrom (tools.elevated.allowFrom.<provider> / agents.entries.*.tools.elevated.allowFrom.<provider>)";
        throw new Error(
          [
            `elevated is not available right now (runtime=${runtime}).`,
            `Failing gates: ${gate}`,
            contextParts.length > 0 ? `Context: ${contextParts.join(" ")}` : undefined,
            "Fix-it keys:",
            "- tools.elevated.enabled",
            "- tools.elevated.allowFrom.<provider>",
            "- agents.entries.*.tools.elevated.enabled",
            "- agents.entries.*.tools.elevated.allowFrom.<provider>",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
      // host=node ignores background and runs synchronously: it keeps ordinary timeouts.
      const startsService = launchesBackground && params.background === true && host !== "node";
      // Hold a service slot through approval and startup; a running session then counts itself.
      using _ = reserveServiceSlot(defaults?.scopeKey, startsService);
      const foregroundFallbackWarning =
        (host === "node" || (!backgroundAvailable && !explicitDetachedBackground)) &&
        (params.background === true || typeof params.yieldMs === "number")
          ? host === "node"
            ? "Warning: continuation options are unavailable for host=node; running synchronously via remote system.run without a process session."
            : "Warning: continuation options are unavailable; running synchronously."
          : undefined;

      const explicitSecurity = defaults?.security;
      const configuredSecurity = explicitSecurity ?? (host === "sandbox" ? "deny" : "full");
      const modePolicy = resolveExecModePolicy({
        mode: defaults?.mode,
        security: configuredSecurity,
        ask: defaults?.ask ?? "off",
      });
      const resolvedHostApprovals =
        host === "sandbox"
          ? undefined
          : resolveExecApprovalsFromFile({
              file: await loadExecApprovalsReadOnlyAsync({ requireAvailable: true }),
              agentId,
              overrides: {
                security: "full",
                ask: "off",
              },
            });
      const approvalPolicy =
        defaults?.bypassHostApprovalFloors === true ? undefined : resolvedHostApprovals?.agent;
      const commandRulesEnabled = (resolvedHostApprovals?.commandRules?.length ?? 0) > 0;
      const security = minSecurity(
        modePolicy.security,
        approvalPolicy?.security ?? modePolicy.security,
      );
      if (
        security === "deny" &&
        (host !== "sandbox" || defaults?.mode === "deny" || explicitSecurity === "deny")
      ) {
        throw execDeniedError(`exec denied: host=${host} security=deny`);
      }
      const hostPolicyAllowsFullBypass =
        (approvalPolicy?.security ?? "full") === "full" && (approvalPolicy?.ask ?? "off") === "off";
      const modePolicyAllowsFullBypass = modePolicy.security === "full" && modePolicy.ask === "off";
      // Explicit full-session authority is the sole exception to host approval floors.
      const requestedAsk = normalizeExecAsk(params.ask);
      const hostAsk = maxAsk(modePolicy.ask, approvalPolicy?.ask ?? modePolicy.ask);
      const trustedAsk = defaults?.messageProvider && hostAsk === "off" ? undefined : requestedAsk;
      let ask = maxAsk(hostAsk, trustedAsk ?? hostAsk);
      const bypassApprovals =
        (defaults?.bypassHostApprovalFloors === true && modePolicy.ask === "off") ||
        (elevatedRequested &&
          elevatedMode === "full" &&
          modePolicyAllowsFullBypass &&
          hostPolicyAllowsFullBypass);
      if (bypassApprovals) {
        ask = "off";
      }
      const autoReview = modePolicy.autoReview && ask === modePolicy.ask && !bypassApprovals;

      const sandbox = host === "sandbox" ? defaults?.sandbox : undefined;
      if (host === "sandbox" && !sandbox) {
        throw new Error(
          [
            "exec host=sandbox requires a sandbox runtime for this session.",
            'Enable sandbox mode (`agents.defaults.sandbox.mode="non-main"` or `"all"`) or use host=auto/gateway/node.',
          ].join("\n"),
        );
      }
      if (!params.command) {
        throw new Error("Provide a command to start.");
      }
      await rejectUnsafeExecControlShellCommand(params.command, host);
      let workdir: string | undefined;
      let containerWorkdir = sandbox?.containerWorkdir;
      let discardPreparedSandboxWorkdir: (() => void) | null = null;
      const workdirResolution =
        preparedWorkdirState?.host === host
          ? preparedWorkdirState.resolution
          : await resolveExecWorkdir({
              host,
              workdir: params.workdir,
              defaultCwd: defaults?.cwd,
              participationRoot: defaults?.participationRoot,
              nodeCwd: defaults?.nodeCwd,
              sandbox,
            });
      if (workdirResolution.kind === "unavailable") {
        return buildExecForegroundResult({
          outcome: buildExecRuntimeErrorOutcome({
            error: formatUnavailableWorkdirFailure(workdirResolution.requestedCwd),
            aggregated: "",
            durationMs: Date.now() - startedAt,
          }),
          cwd: workdirResolution.requestedCwd,
          warningText: warnings.join("\n"),
        });
      }
      if (workdirResolution.kind === "sandbox") {
        workdir = workdirResolution.hostCwd;
        containerWorkdir = workdirResolution.containerCwd;
        if (sandbox?.discardPreparedWorkdir && sandbox.workdirValidation === "backend") {
          const preparedContainerWorkdir = containerWorkdir;
          discardPreparedSandboxWorkdir = () => {
            sandbox.discardPreparedWorkdir?.(preparedContainerWorkdir);
          };
        }
      } else if (workdirResolution.kind === "local") {
        workdir = workdirResolution.hostCwd;
      } else {
        workdir = workdirResolution.remoteCwd;
      }
      if (host === "gateway" && workdir) {
        await rejectUnsafeExecLiveStateSqliteShellCommand(params.command, {
          stateDir: resolveStateDir(),
          workdir,
        });
      }
      let receipt: ShellCallReceipt | undefined;
      // A deferred approval can dispatch after this tool returns. Admit its owner
      // before handing it work, or admit the synchronous dispatch after preflight.
      const admitShellDispatch = defaults?.admitShellCall
        ? async () => {
            signal?.throwIfAborted();
            receipt ??= await defaults.admitShellCall!(toolCallId);
            return receipt.recordDeferredOutcome;
          }
        : undefined;
      const finish = (
        result: Parameters<typeof attachExecApprovalReview>[0],
        session?: ExecProcessHandle["session"],
      ) => markShellCallResult(attachExecApprovalReview(result, approvalReview), receipt, session);
      let run: ExecProcessHandle;
      // A model timeout below the default returns a handle then; the command keeps running.
      let returnAfterMs: number | undefined;
      let settled = false;
      try {
        if (elevatedRequested) {
          logInfo("exec: elevated command");
        }
        if (!resolveExecEnvPrepared) {
          params = await requestPreparation.prepareParamsWithResolvedExecEnv(params, {
            hookContext,
          });
        }

        const resolvedExecEnvState = requestPreparation.getResolvedExecEnvPreparedState(params);
        const storeEnv = await resolveStoreEnv();
        const subagentExecution = await resolveSubagentExecution();
        signal?.throwIfAborted();
        const storeBindings = storeEnv.secretEgressBindings ?? [];
        // A service survives Gateway restarts when the host service manager can run it
        // (bash-process-durable decides). Secret-egress grants end with the Gateway, so with
        // the proxy enabled a service stays ordinary and keeps it; so does interactive input.
        const durable =
          startsService && host === "gateway" && params.pty !== true && !secretEgressEnabled;
        const useSecretEgress = secretEgressEnabled && host === "gateway";
        const secretEgressBindings = useSecretEgress ? storeBindings : undefined;
        if (useSecretEgress && !defaults?.operationalRunInstance) {
          throw new Error("Secret egress proxy requires an admitted agent run instance");
        }
        const { env, requestedEnv, hostAddedEnvKeys, legacyScratchRequestedEnv, executionContext } =
          resolvePreparedExecEnvironment({
            execParams: params,
            host,
            sandbox,
            channelContext: defaults?.channelContext,
            subagentExecution,
            defaultPathPrepend,
            pluginEnv: resolvedExecEnvState?.pluginEnv,
            storeEnv: host === "gateway" ? storeEnv.env : undefined,
            storeSecretEnv: useSecretEgress ? storeEnv.secretSentinels : undefined,
            ...preparedRunEnvironment,
            scratchEnv: await requestPreparation.prepareScratchEnv(host),
            warnings,
          });

        const hostApprovalParams = () => ({
          admitShellDispatch,
          spillOwner: defaults?.spillOwner,
          approvalTransport,
          command: params.command,
          runId: defaults?.runId,
          toolCallId,
          onApprovalReview: (review: ExecToolApprovalReview) => (approvalReview = review),
          env,
          requestedEnv,
          sessionKey: defaults?.sessionKey,
          sessionId: defaults?.sessionId,
          sessionStore: defaults?.sessionStore,
          bashElevated: elevatedDefaults,
          approvalReviewerDeviceId: defaults?.approvalReviewerDeviceId,
          nonInteractiveApproval: defaults?.nonInteractiveApproval,
          approvalFollowupMode: defaults?.approvalFollowupMode,
          turnSourceChannel: defaults?.messageProvider,
          turnSourceTo: defaults?.currentMessagingTarget ?? defaults?.currentChannelId,
          turnSourceAccountId: defaults?.accountId,
          turnSourceThreadId: defaults?.currentThreadTs,
          agentId,
          security,
          ask,
          bypassHostApprovalFloors: defaults?.bypassHostApprovalFloors,
          participationDenyMisses: defaults?.participationDenyMisses,
          autoReview,
          autoReviewer,
          signal,
          strictInlineEval: defaults?.strictInlineEval,
          commandHighlighting: defaults?.commandHighlighting,
          trigger: defaults?.trigger,
          timeoutSec: params.timeoutSeconds,
          defaultTimeoutSec: startsService ? (serviceTimeoutSec(false) ?? 0) : defaultTimeoutSec,
          approvalRunningNoticeMs,
          warnings,
          notifySessionKey,
          trustedSafeBinDirs,
        });

        if (host === "node") {
          return finish(
            await executeNodeHostCommand({
              ...hostApprovalParams(),
              // Suppress only the source's extra review. The node still prepares
              // the command and enforces its own policy; no approval is forged.
              strictInlineEval:
                defaults?.sessionFullAccessConsent && security === "full" && ask === "off"
                  ? false
                  : defaults?.strictInlineEval,
              pty: params.pty,
              workdir,
              executionContext,
              requestedNode: params.node?.trim(),
              boundNode: defaults?.node?.trim(),
              foregroundWarnings: foregroundFallbackWarning ? [foregroundFallbackWarning] : [],
              // Remote system.run has no process-session owner.
              processContinuationAvailable: false,
              notifyOnExit,
            }),
          );
        }

        if (!workdir) {
          throw new Error("exec internal error: local execution requires a resolved workdir");
        }

        const githubProfileDir =
          host === "gateway" && preparedRunEnvironment.managedLocalIdentity
            ? preparedRunEnvironment.localIdentityEnv.GH_CONFIG_DIR
            : undefined;

        const subagentSession =
          notifyOnExit && allowBackground ? await resolveSubagentSession() : false;
        // A service returns at once, so its timeout can only be its lifetime.
        const lifetime = resolveExecLifetime(
          params.timeoutSeconds,
          startsService ? serviceTimeoutSec(subagentSession) : defaultTimeoutSec,
          allowBackground && params.background !== true,
        );
        const timeoutSec = lifetime.killAfterSec;
        returnAfterMs = lifetime.returnAfterMs;
        const deadlineSource =
          params.timeoutSeconds === undefined || returnAfterMs !== undefined
            ? "default"
            : "explicit";
        captureDiagnosticToolExecutionAwaiting()(() => [
          {
            kind: "exec",
            phase: "preparing",
            deadlineSource: timeoutSec === null || timeoutSec <= 0 ? "none" : deadlineSource,
          },
        ]);

        const title = resolveExecTitle(params);
        if (host === "gateway" && (!bypassApprovals || commandRulesEnabled)) {
          gatewayApproval = await processGatewayAllowlist({
            ...hostApprovalParams(),
            ...(bypassApprovals ? { strictInlineEval: false } : {}),
            title,
            legacyScratchRequestedEnv,
            hostAddedEnvKeys,
            workdir,
            secretEgressBindings,
            durable: durable ? durableNotifications : undefined,
            githubProfileDir,
            pathPrepend: defaultPathPrepend,
            pty: params.pty === true && !sandbox,
            safeBins,
            safeBinProfiles,
            scopeKey: defaults?.scopeKey,
            approvalFollowupText: defaults?.approvalFollowupText,
            approvalFollowup: defaults?.approvalFollowup,
            maxOutput: DEFAULT_MAX_OUTPUT,
            pendingMaxOutput: DEFAULT_PENDING_MAX_OUTPUT,
            cleanupMs,
            processContinuationAvailable: allowBackground,
          });
          const immediateResult = gatewayApproval.pendingResult ?? gatewayApproval.deniedResult;
          if (immediateResult) {
            return finish(immediateResult);
          }
          signal?.throwIfAborted();
          execCommandOverride = gatewayApproval.allowWithoutEnforcedCommand
            ? undefined
            : gatewayApproval.execCommandOverride;
        }

        // Pending approvals have not started the command. Add fallback warnings only
        // after approval routing proves this call will execute in the foreground.
        if (foregroundFallbackWarning) {
          warnings.push(foregroundFallbackWarning);
        }

        const usePty = params.pty === true && !sandbox;
        if (params.pty === true && sandbox) {
          warnings.push(
            "Warning: PTY is unavailable in sandbox mode; running without a PTY. Use a noninteractive command.",
          );
        }

        signal?.throwIfAborted();
        await admitShellDispatch?.();
        run = await runExecProcess({
          command: params.command,
          title,
          spillOwner: defaults?.spillOwner,
          execCommand: execCommandOverride,
          workdir,
          env,
          secretEgressBindings,
          durable: durable ? durableNotifications : undefined,
          sessionId: defaults?.sessionId,
          githubProfileDir,
          pathPrepend: defaultPathPrepend,
          sandbox,
          workerMemoryBoundary: defaults?.workerMemoryBoundary,
          containerWorkdir,
          usePty,
          warnings,
          maxOutput: DEFAULT_MAX_OUTPUT,
          pendingMaxOutput: DEFAULT_PENDING_MAX_OUTPUT,
          cleanupMs,
          notifyOnExit,
          subagentSession,
          sessionsYieldAvailable: defaults?.sessionsYieldAvailabilityRef?.value === true,
          notifyOnExitEmptySuccess,
          ...processOwnership(params.background === true),
          scopeKey: defaults?.scopeKey,
          sessionKey: notifySessionKey,
          startedByRunId: defaults?.runId,
          // The producing turn's policy key applies only when the notice returns to its own session.
          runtimePolicySessionKey:
            notifySessionKey === (defaults?.runSessionKey ?? defaults?.sessionKey)
              ? defaults?.sessionKey
              : undefined,
          agentId,
          eventRouting: defaults?.eventRouting,
          notifyDeliveryContext,
          timeoutSec,
          deadlineSource,
          processContinuationAvailable: allowBackground,
          startupSignal: signal,
          onUpdate,
          beforeSpawn: gatewayApproval?.revalidateBeforeExecution,
          assertCurrent: gatewayApproval?.assertCurrent,
          approvalTransport,
          initiateSpawn: gatewayApproval?.initiateSpawn,
          releaseSpawn: gatewayApproval?.releaseSpawn,
          onSettledBeforeNotify: () => {
            settled = true;
          },
        });
        bindShellProcess(run.session, receipt);
        discardPreparedSandboxWorkdir = null;
      } catch (error) {
        gatewayApproval?.releaseSpawn?.();
        discardPreparedSandboxWorkdir?.();
        return finish(ExecProcessPreflightError.unwrap(error));
      }

      let yielded = false;
      let yieldTimer: NodeJS.Timeout | null = null;
      let registeredAbortSignal: AbortSignal | null = null;
      let toolAborted = false;
      // Neither the race nor its losing process promise may retain this turn's
      // caller context after a background result has returned.
      const backgrounded = withoutGatewayToolCallerIdentity(() =>
        createDeferredCore<{ status: "backgrounded" }>(),
      );
      const result = withoutGatewayToolCallerIdentity(() =>
        Promise.race([
          run.promise.then((outcome) => ({ status: "settled" as const, outcome })),
          backgrounded.promise,
        ]),
      );

      const onYieldNow = () => {
        if (yielded || toolAborted || run.session.finalizing || settled) {
          return;
        }
        yielded = true;
        run.disableUpdates();
        markBackgrounded(run.session);
        backgrounded.resolve({ status: "backgrounded" });
      };

      // Invocation disposal stops foreground work. The request owner separately
      // retains cancellation of ordinary commands after this invocation yields.
      const onAbortSignal = () => {
        // Immediately suppress onUpdate calls so that any late stdout/stderr
        // from the still-running process cannot push a rejected Promise into
        // agent runtime's updateEvents after the agent run has ended.
        // Intentionally placed *before* the yielded/backgrounded guard: the
        // agent run is ending regardless, so no consumer exists for further
        // tool_execution_update events even for backgrounded sessions (which
        // retrieve output via process poll/log instead of onUpdate callbacks).
        run.disableUpdates();
        if (yielded || run.session.backgrounded) {
          return;
        }
        // A new message ends the wait, not the command: it keeps running and wakes on exit.
        if (signal?.reason instanceof ToolInterruptedByUser) {
          onYieldNow();
          return;
        }
        const reason: unknown = signal?.reason;
        if (run.session.durable && isAgentRunRestartAbortReason(reason)) {
          // The launch already has a saved owner. End the invocation even before it yields.
          backgrounded.reject(reason);
          return;
        }
        // Cancellation must win over foreground-to-background promotion while
        // the child settles; detached background sessions keep their owner.
        toolAborted = true;
        if (yieldTimer) {
          clearTimeout(yieldTimer);
          yieldTimer = null;
        }
        if (!run.session.requestCancelled) {
          run.kill();
        }
      };

      const cleanupToolRunListeners = () => {
        run.disableUpdates();
        registeredAbortSignal?.removeEventListener("abort", onAbortSignal);
        registeredAbortSignal = null;
        if (yieldTimer) {
          clearTimeout(yieldTimer);
          yieldTimer = null;
        }
      };

      if (signal?.aborted) {
        onAbortSignal();
      } else if (signal) {
        signal.addEventListener("abort", onAbortSignal, { once: true });
        registeredAbortSignal = signal;
      }

      try {
        if (!toolAborted && launchesBackground && yieldWindow !== null) {
          if (yieldWindow === 0) {
            onYieldNow();
          } else {
            yieldTimer = setTimeout(
              onYieldNow,
              Math.min(yieldWindow, returnAfterMs ?? yieldWindow),
            );
          }
        }
        const completed = await result;
        if (toolAborted) {
          throw createAbortError("Tool execution was aborted", { cause: signal?.reason });
        }
        return finish(
          completed.status === "settled"
            ? buildExecForegroundResult({
                outcome: completed.outcome,
                cwd: run.session.cwd,
                warningText: getWarningText(),
                session: run.session,
              })
            : buildExecRunningResult(run, params.yieldMs, warnings),
          run.session,
        );
      } catch (error) {
        if (toolAborted) {
          throw createAbortError("Tool execution was aborted", { cause: signal?.reason });
        }
        throw error;
      } finally {
        cleanupToolRunListeners();
      }
    },
  };
  return bindAgentToolAvailability(tool, {
    prepare: () => undefined,
    // Explicit host requests still reach the runtime's authoritative rejection.
    executionSchema: () => execSchema,
  });
}

export const execTool = createExecTool();
