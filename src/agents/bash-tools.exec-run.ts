import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  holdUserInterruption,
  ToolInterruptedByUser,
} from "../../packages/agent-core/src/tool-interruption.js";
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
import { rejectUnsafeExecControlShellCommand } from "../infra/exec-control-command-guard.js";
import { captureExecRequestProcessOwnership } from "../infra/exec-request-context.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import { buildProcessExecutionSubject } from "../infra/process-exec-subject.js";
import { logInfo } from "../logger.js";
import {
  dispatchProcessExecAudit,
  resolveConfiguredProcessExecPolicies,
} from "../plugins/process-exec-policy.js";
import { parseAgentSessionKey, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  isSecretEgressProxyActive,
  secretEgressProxyRestrictsTraffic,
} from "../secrets/egress-proxy/registry.js";
import type { SecretStoreExecEnvironment } from "../secrets/store/secret-store.js";
import { readSessionWatchdogFailure } from "../sessions/session-controller.watchdog-error.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { bindAgentToolAvailability } from "./agent-tool-availability.js";
import { reserveServiceSlot } from "./bash-process-adopted.js";
import { markBackgrounded } from "./bash-process-registry.js";
import { describeExecTool } from "./bash-tools.descriptions.js";
import { reportExecFileReads } from "./bash-tools.exec-file-reads.js";
import { GatewayLaunchBindingError } from "./bash-tools.exec-gateway-launch.js";
import { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { executeNodeHostCommand, reviewPlacedNodeCommand } from "./bash-tools.exec-host-node.js";
import { execDeniedError } from "./bash-tools.exec-host-shared.js";
import { ExecProcessPreflightError } from "./bash-tools.exec-launch.js";
import {
  buildExecRuntimeErrorOutcome,
  hasExitWake,
  MAX_EXEC_YIELD_MS,
} from "./bash-tools.exec-output.js";
import { shellExecRepeatIdentity } from "./bash-tools.exec-repeat.js";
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
import type { RunnerExecToolDefaults } from "./bash-tools.exec-types.js";
import { formatUnavailableWorkdirFailure, resolveExecWorkdir } from "./bash-tools.exec-workdir.js";
import { createExecSchema, execSchema } from "./bash-tools.schemas.js";
import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import { isAcceptedTurnHandoff } from "./embedded-agent-runner/run/attempt-sessions-yield.js";
import {
  createExecToolExecutionTimeoutResolver,
  resolveExecLifetime,
  resolveExecTimeoutDefaults,
} from "./exec-tool-timeout.js";
import { isAgentRunRestartAbortReason } from "./run-termination.js";
import { bindShellProcess, markShellCallResult } from "./shell-call-receipt.js";
import { getShellConfig } from "./shell-utils.js";
import { resolveStoredSubagentCapabilities } from "./subagents/spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { EXEC_TOOL_DISPLAY_SUMMARY } from "./tool-description-presets.js";
import { resolveExecTitle } from "./tool-display-exec.js";
import { ToolInputError } from "./tools/common.js";
import type { AgentToolWithMeta } from "./tools/common.js";
import {
  describeMissingSshAccess,
  listDeniedSshNodes,
  resolveAgentSshNodes,
} from "./tools/ssh-nodes.js";

type GatewayApprovalResult = Awaited<ReturnType<typeof processGatewayAllowlist>>;

function waitForExecOutcome(outcome: ExecProcessHandle["promise"]) {
  return runInDetachedAsyncContext(() => {
    const backgrounded = createDeferredCore<{ status: "backgrounded" }>();
    const result = Promise.race([
      outcome.then((value) => ({ status: "settled" as const, outcome: value })),
      backgrounded.promise,
    ]);
    return { backgrounded, result };
  });
}

export function createExecTool(defaults?: RunnerExecToolDefaults) {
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
  const parsedAgentSession = parseAgentSessionKey(defaults?.sessionKey);
  const agentId =
    defaults?.agentId ??
    (parsedAgentSession ? resolveAgentIdFromSessionKey(defaults?.sessionKey) : undefined);
  const requestPreparation = createExecRequestPreparation({
    defaults,
    agentId,
    resolveHostForParams: (params) => resolveExecHost(params, defaults),
  });
  const tool: AgentToolWithMeta<ReturnType<typeof createExecSchema>, ExecToolDetails> = {
    name: "exec",
    ...shellExecRepeatIdentity(() => tool.parameters),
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
      const releaseUserInterruption = holdUserInterruption();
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
      let params = requestPreparation.normalizeParams(args);
      const host = resolveExecHost(params, defaults);
      const sshNodes = defaults?.participationRoot
        ? undefined
        : resolveAgentSshNodes(defaults?.config, agentId);
      const required = params.awaitResults === true;
      const requestedYieldMs = required ? undefined : params.yieldMs;
      const explicitDetachedBackground =
        params.background === true && host !== "node" && processToolAvailable;
      const launchesBackground = backgroundAvailable || explicitDetachedBackground;
      const resolveExecEnvPrepared = requestPreparation.isResolveExecEnvPrepared(
        args as ExecToolArgs,
      );
      const { hookContext, note } = requestPreparation.getExecCallState(params) ?? {};
      const preparedWorkdirState = requestPreparation.getResolvedExecWorkdirPreparedState(params);

      const warnings: string[] = note ? [note] : [];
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
          : required
            ? MAX_EXEC_YIELD_MS
            : clampWithDefault(requestedYieldMs, defaultBackgroundMs, 10, MAX_EXEC_YIELD_MS)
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
      const startsService = launchesBackground && params.background === true && host !== "node";
      using _ = reserveServiceSlot(defaults?.scopeKey, startsService);
      const foregroundFallbackWarning =
        (host === "node" || (!backgroundAvailable && !explicitDetachedBackground)) &&
        (params.background === true || typeof params.yieldMs === "number")
          ? host === "node"
            ? "Warning: continuation options are unavailable for host=node; running synchronously via remote system.run without a process session."
            : "Warning: continuation options are unavailable; running synchronously."
          : undefined;

      const placed = host === "sandbox" && defaults?.sandbox?.placement === true;
      const explicitSecurity = defaults?.security;
      // A placed command is reviewed like host=node on its device, so it takes
      // host=node's default rather than the local sandbox's.
      const configuredSecurity =
        explicitSecurity ?? (host === "sandbox" && !placed ? "deny" : "full");
      const modePolicy = resolveExecModePolicy({
        mode: defaults?.mode,
        security: configuredSecurity,
        ask: defaults?.ask ?? "off",
      });
      const approvalPolicy =
        (host === "sandbox" && !placed) || defaults?.bypassHostApprovalFloors === true
          ? undefined
          : resolveExecApprovalsFromFile({
              file: await loadExecApprovalsReadOnlyAsync(),
              agentId,
              overrides: {
                security: "full",
                ask: "off",
              },
            }).agent;
      const security = minSecurity(
        modePolicy.security,
        approvalPolicy?.security ?? modePolicy.security,
      );
      const processExecPolicies =
        host === "gateway" ? resolveConfiguredProcessExecPolicies(defaults?.config, agentId) : [];
      const hasBlockingProcessExecPolicies = processExecPolicies.some(
        (entry) => entry.role === "restrict",
      );
      const queueGatewayProcessExecAudit = (
        decision: "allow" | "deny",
        auditEnv: Record<string, string>,
        auditCwd: string | undefined,
      ) => {
        if (host !== "gateway" || processExecPolicies.length === 0) {
          return;
        }
        queueMicrotask(() => {
          void (async () => {
            try {
              const shellConfig = await getShellConfig();
              const built = await buildProcessExecutionSubject({
                runId: defaults?.runId,
                agentId,
                launchInputsPending: true,
                sessionKey: defaults?.sessionKey,
                adapter: "gateway-exec",
                toolCallId,
                command: params.command,
                shell: shellConfig.shell,
                cwd: auditCwd,
                env: auditEnv,
                envMode: "replace",
              });
              dispatchProcessExecAudit({
                policies: processExecPolicies,
                subject: built.subject,
                decision,
                ...(decision === "deny" ? { reasonCode: "host-denied" } : {}),
                runId: defaults?.runId,
                sessionId: defaults?.sessionId,
                sessionKey: defaults?.sessionKey,
              });
            } catch {}
          })();
        });
      };
      if (
        security === "deny" &&
        (host !== "sandbox" || defaults?.mode === "deny" || explicitSecurity === "deny")
      ) {
        queueGatewayProcessExecAudit(
          "deny",
          { ...defaults?.preparedLocalToolEnv },
          params.workdir ?? defaults?.cwd,
        );
        throw execDeniedError(`exec denied: host=${host} security=deny`);
      }
      const hostPolicyAllowsFullBypass =
        (approvalPolicy?.security ?? "full") === "full" && (approvalPolicy?.ask ?? "off") === "off";
      const modePolicyAllowsFullBypass = modePolicy.security === "full" && modePolicy.ask === "off";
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
      if (placed && approvalPolicy?.security === "deny") {
        queueGatewayProcessExecAudit(
          "deny",
          { ...defaults?.preparedLocalToolEnv },
          params.workdir ?? defaults?.cwd,
        );
        throw execDeniedError("exec denied: host=gateway security=deny");
      }
      // A device command is reviewed like host=node on that device, which also
      // applies the device's own approval policy; an SSH worker has no node to
      // resolve the command against the allowlist.
      const gatewayReview =
        placed && !bypassApprovals && (ask !== "off" || security === "allowlist");
      const placementNodeId = defaults?.sandbox?.placementNodeId;
      if (gatewayReview && !placementNodeId) {
        throw execDeniedError(
          "exec needs command review, which commands on an SSH worker can't request yet. Switch this session to Full access, or run it on the Gateway.",
        );
      }

      const sandbox = host === "sandbox" ? defaults?.sandbox : undefined;
      if (host === "sandbox" && !sandbox) {
        throw new Error(
          [
            "exec host=sandbox requires a sandbox runtime for this session.",
            "This session is not sandboxed under the current sandbox mode.",
            'Enable sandbox mode (`agents.defaults.sandbox.mode="all"`, or `agents.entries.<id>.sandbox.mode="all"` for an agent override) or set tools.exec.host to "gateway" with approvals (`tools.exec.mode="ask"`).',
          ].join("\n"),
        );
      }
      if (!params.command) {
        throw new Error("Provide a command to start.");
      }
      await rejectUnsafeExecControlShellCommand(params.command, host);
      if (host === "gateway") {
        await defaults?.sandbox?.settleWorkspace?.();
        signal?.throwIfAborted();
      }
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
      let receipt: ShellCallReceipt | undefined;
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
      let subagentSession: boolean | undefined;
      let returnAfterMs: number | undefined;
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
        const skipsSecretEgress =
          secretEgressEnabled && host === "gateway" && params.secretProxy === false;
        if (skipsSecretEgress) {
          if (secretEgressProxyRestrictsTraffic()) {
            throw new ToolInputError(
              "exec secretProxy=false is not available: secrets.egressProxy.allowedHosts limits where commands may connect. Run the command without secretProxy.",
            );
          }
          warnings.push(
            "Secret proxy off for this command: it skips OpenClaw's secret egress proxy and gets no protected stored secrets.",
          );
        }
        const useSecretEgress = secretEgressEnabled && host === "gateway" && !skipsSecretEgress;
        if (startsService && useSecretEgress && params.pty !== true) {
          warnings.push(
            secretEgressProxyRestrictsTraffic()
              ? "This service uses the secret proxy, so a Gateway restart stops it."
              : "This service uses the secret proxy, so a Gateway restart stops it. If it needs no stored secret, start it with secretProxy=false instead.",
          );
        }
        const durable =
          startsService && host === "gateway" && params.pty !== true && !useSecretEgress;
        const secretEgressBindings = useSecretEgress ? storeBindings : undefined;
        if (useSecretEgress && !defaults?.operationalRunInstance) {
          throw new Error("Secret egress proxy requires an admitted agent run instance");
        }
        const {
          env,
          shellPathBaseline,
          requestedEnv,
          hostAddedEnvKeys,
          legacyScratchRequestedEnv,
          executionContext,
        } = resolvePreparedExecEnvironment({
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
          skillEnv: defaults?.skillEnv,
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

        // Recorded Full access consent clears the Gateway's strict inline-eval
        // floor on both device routes; the device's own policy still applies.
        const nodeStrictInlineEval =
          defaults?.sessionFullAccessConsent && security === "full" && ask === "off"
            ? false
            : defaults?.strictInlineEval;
        if (host === "node") {
          return finish(
            await executeNodeHostCommand({
              ...hostApprovalParams(),
              strictInlineEval: nodeStrictInlineEval,
              pty: params.pty,
              workdir,
              executionContext,
              sshNodes,
              missingSshAccess: defaults?.participationRoot
                ? undefined
                : describeMissingSshAccess(defaults?.config, agentId),
              requestedNode: params.node?.trim(),
              boundNode: defaults?.node?.trim(),
              deniedSshNodes: listDeniedSshNodes(defaults?.config?.gateway?.nodes?.ssh, sshNodes),
              foregroundWarnings: foregroundFallbackWarning ? [foregroundFallbackWarning] : [],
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

        subagentSession =
          backgroundAvailable && (notifyOnExit || required) && (await resolveSubagentSession());
        const lifetime = resolveExecLifetime(
          params.timeoutSeconds,
          startsService ? serviceTimeoutSec(subagentSession === true) : defaultTimeoutSec,
          backgroundAvailable && !required && params.background !== true,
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
        if (host === "gateway" && bypassApprovals && !hasBlockingProcessExecPolicies) {
          queueGatewayProcessExecAudit("allow", env, workdir);
        }
        if (host === "gateway" && (!bypassApprovals || hasBlockingProcessExecPolicies)) {
          gatewayApproval = await processGatewayAllowlist({
            ...hostApprovalParams(),
            shellPathBaseline,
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
            bypassApprovals,
            ...(processExecPolicies.length > 0 ? { processExecPolicies } : {}),
            scopeKey: defaults?.scopeKey,
            approvalFollowupText: defaults?.approvalFollowupText,
            approvalFollowup: defaults?.approvalFollowup,
            maxOutput: DEFAULT_MAX_OUTPUT,
            pendingMaxOutput: DEFAULT_PENDING_MAX_OUTPUT,
            cleanupMs,
            processContinuationAvailable: backgroundAvailable,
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

        if (placed && placementNodeId && sandbox) {
          const reviewed = await reviewPlacedNodeCommand({
            ...hostApprovalParams(),
            strictInlineEval: nodeStrictInlineEval,
            workdir: containerWorkdir,
            executionContext,
            boundNode: placementNodeId,
            foregroundWarnings: [],
            processContinuationAvailable: false,
            notifyOnExit: false,
            placementDispatch: {
              deferred: async () => {
                const deferredRun = await runExecProcess({
                  command: params.command,
                  title,
                  spillOwner: defaults?.spillOwner,
                  workdir,
                  env,
                  shellPathBaseline,
                  sessionId: defaults?.sessionId,
                  pathPrepend: defaultPathPrepend,
                  sandbox,
                  workerMemoryBoundary: defaults?.workerMemoryBoundary,
                  containerWorkdir,
                  usePty: false,
                  warnings: [],
                  maxOutput: DEFAULT_MAX_OUTPUT,
                  pendingMaxOutput: DEFAULT_PENDING_MAX_OUTPUT,
                  cleanupMs,
                  notifyOnExit: false,
                  notifyOnExitEmptySuccess: false,
                  scopeKey: defaults?.scopeKey,
                  sessionKey: notifySessionKey,
                  startedByRunId: defaults?.runId,
                  agentId,
                  timeoutSec,
                  startupSignal: signal,
                  approvalTransport,
                });
                markBackgrounded(deferredRun.session);
                const outcome = await deferredRun.promise;
                return {
                  stdout: outcome.aggregated,
                  exitCode: outcome.exitCode,
                  timedOut: outcome.timedOut,
                  error: outcome.status === "failed" ? outcome.reason : null,
                };
              },
            },
          });
          if (reviewed) {
            return finish(reviewed);
          }
          signal?.throwIfAborted();
        }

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
          preparedLaunch: gatewayApproval?.preparedLaunch,
          workdir,
          env,
          shellPathBaseline,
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
          runWaitsForExit: defaults?.runWaitsForJobs === true && params.background !== true,
          scopeKey: defaults?.scopeKey,
          sessionKey: notifySessionKey,
          startedByRunId: defaults?.runId,
          runtimePolicySessionKey:
            notifySessionKey === (defaults?.runSessionKey ?? defaults?.sessionKey)
              ? defaults?.sessionKey
              : undefined,
          agentId,
          eventRouting: defaults?.eventRouting,
          notifyDeliveryContext,
          replyOnExit: params.replyOnExit === true,
          timeoutSec,
          deadlineSource,
          processContinuationAvailable: backgroundAvailable,
          startupSignal: signal,
          onUpdate,
          beforeSpawn: gatewayApproval?.revalidateBeforeExecution,
          assertCurrent: gatewayApproval?.assertCurrent,
          approvalTransport,
          initiateSpawn: gatewayApproval?.initiateSpawn,
          releaseSpawn: gatewayApproval?.releaseSpawn,
        });
        gatewayApproval?.settleLaunch?.("allow");
        bindShellProcess(run.session, receipt, {
          recordBackgroundExit: host === "gateway" && !sandbox,
        });
        discardPreparedSandboxWorkdir = null;
      } catch (error) {
        gatewayApproval?.settleLaunch?.(
          signal?.aborted
            ? "run-aborted"
            : error instanceof GatewayLaunchBindingError ||
                error instanceof ExecProcessPreflightError
              ? "binding-changed"
              : "spawn-failed",
        );
        gatewayApproval?.releaseSpawn?.();
        discardPreparedSandboxWorkdir?.();
        return finish(ExecProcessPreflightError.unwrap(error));
      }

      let yielded = false;
      let yieldTimer: NodeJS.Timeout | null = null;
      let registeredAbortSignal: AbortSignal | null = null;
      let toolAborted = false;
      const { backgrounded, result } = waitForExecOutcome(run.promise);

      const onYieldNow = () => {
        if (yielded || toolAborted || run.session.finalizing || run.session.exited) {
          return;
        }
        yielded = true;
        run.disableUpdates();
        markBackgrounded(run.session);
        backgrounded.resolve({ status: "backgrounded" });
      };

      const onAbortSignal = () => {
        run.disableUpdates();
        if (yielded || run.session.backgrounded) {
          return;
        }
        const reason: unknown = signal?.reason;
        if (
          reason instanceof ToolInterruptedByUser ||
          (backgroundAvailable && !required && isAcceptedTurnHandoff(reason))
        ) {
          onYieldNow();
          return;
        }
        if (run.session.durable && isAgentRunRestartAbortReason(reason)) {
          backgrounded.reject(reason);
          return;
        }
        toolAborted = true;
        if (backgroundAvailable && readSessionWatchdogFailure(reason)) {
          run.session.retainAfterExit = true;
        }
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
      releaseUserInterruption();

      try {
        if (required && subagentSession) {
          run.session.requiredSubagentHandoff = true;
        }
        const needsExitWake = subagentSession || isOneShotRunSessionKey(run.session.sessionKey);
        const canHandOff =
          !required ||
          (subagentSession !== undefined && (!needsExitWake || hasExitWake(run.session)));
        if (!toolAborted && yieldWindow !== null && canHandOff) {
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
        const toolResult =
          completed.status === "settled"
            ? buildExecForegroundResult({
                outcome: completed.outcome,
                cwd: run.session.cwd,
                warningText: getWarningText(),
                session: run.session,
              })
            : buildExecRunningResult(run, requestedYieldMs, warnings);
        await reportExecFileReads(
          params.command,
          toolResult.details,
          sandbox ? containerWorkdir : run.session.cwd,
          !sandbox && process.platform === "win32" ? "powershell" : "posix",
        );
        const hasSavedSshMachines =
          !defaults?.participationRoot &&
          Object.keys(defaults?.config?.gateway?.nodes?.ssh ?? {}).length > 0;
        if (host === "gateway" && hasSavedSshMachines) {
          toolResult.details.host = host;
          const output = toolResult.content[0];
          if (output?.type === "text") {
            output.text = `Execution host: local (Gateway). No saved SSH machine was used.\n${output.text}`;
          }
        }
        return finish(toolResult, run.session);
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
    executionSchema: () => execSchema,
  });
}

export const execTool = createExecTool();
