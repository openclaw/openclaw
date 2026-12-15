import { isAcpRuntimeSpawnAvailable } from "../../acp/runtime/availability.js";
import { getRuntimeConfig } from "../../config/config.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import {
  captureExecRequestOwners,
  withExecRequestOwners,
} from "../../infra/exec-request-context.js";
import { resolveSnakeCaseParamKey } from "../../param-key.js";
import {
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import {
  mergeAcceptedSessionSpawnsForRun,
  normalizeAcceptedSessionSpawnResult,
} from "../accepted-session-spawn.js";
import { resolveAgentConfig } from "../agent-scope.js";
import { canDelegateToolAllowlist } from "../delegated-tool-policy.js";
import {
  findAcpUnsupportedInheritedToolAllow,
  findAcpUnsupportedInheritedToolDeny,
  formatAcpInheritedToolAllowError,
  formatAcpInheritedToolDenyError,
} from "../inherited-tool-deny.js";
import { resolveSenderRestrictedSpawnError } from "../spawn-requester-policy.js";
import { withParentExecutionIdentity } from "../subagents/spawn/execution-identity-spawn-context.js";
import { resolveAcpSessionsSpawnImageAttachments } from "../subagents/spawn/subagent-attachments.js";
import type { SpawnSubagentParams } from "../subagents/spawn/subagent-spawn-contract.js";
import { resolveParticipationSpawnError } from "../subagents/spawn/subagent-spawn-participation.js";
import { normalizeSubagentTaskName } from "../subagents/spawn/subagent-task-name.js";
import {
  SWARM_CODE_MODE_IDEMPOTENCY_KEY,
  SWARM_CODE_MODE_REQUEST_FINGERPRINT,
} from "../subagents/swarm/swarm-code-mode.js";
import {
  bindCollectorSpawnTool,
  captureCollectorSpawnGuard,
  captureCollectorPluginContext,
  hasCallableRunCollector,
} from "../subagents/swarm/swarm-collector-capability.js";
import { resolveSwarmConfig } from "../subagents/swarm/swarm-config.js";
import {
  describeSessionsSpawnTool,
  SESSIONS_SPAWN_SUBAGENT_TOOL_DISPLAY_SUMMARY,
  SESSIONS_SPAWN_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import { withToolEffectBoundary } from "../tool-effect-receipt.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  normalizeToolModelOverride,
  readNonNegativeIntegerParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  wrapGatewayPersonalToolExecution,
} from "./gateway-caller-context.js";
import { runWithScopedSessionAccess } from "./scoped-session-access.js";
import {
  recordSessionToolActionFact,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxedSessionToolContext,
} from "./sessions-helpers.js";
import {
  PlacedSessionsSpawnSchema,
  PLACED_SESSIONS_SPAWN_DESCRIPTION,
} from "./sessions-placement-tool-contract.js";
import { readSessionsSpawnCyberAccessProgram } from "./sessions-spawn-access-program.js";
import { resolveSessionsSpawnAcpUnavailableMessage } from "./sessions-spawn-acp-availability.js";
import { describeSessionsSpawnAgentId } from "./sessions-spawn-agent-id.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";
import { resolveSessionsSpawnThreadAvailability } from "./sessions-spawn-thread-availability.js";
import { createSessionsSpawnToolSchema } from "./sessions-spawn-tool.schema.js";

const UNSUPPORTED_SESSIONS_SPAWN_PARAM_KEYS = [
  "target",
  "transport",
  "channel",
  "to",
  "threadId",
  "thread_id",
  "replyTo",
  "reply_to",
] as const;
const RUN_COLLECTS_SPAWN_ERROR =
  'This run ends when it answers, so it can only start hidden runtime="subagent" children in mode="run" whose results it collects before it ends (requires tools.swarm.enabled and the sessions_yield tool). Thread, visible, session-mode, ACP and completionTarget children need a later turn: start that work from a chat session or a cron job instead.';
const RUN_COLLECTS_SPAWN_NOTE =
  "This run ends when it answers: call sessions_yield to wait for this subagent's result in this turn. Subagents still running when the run ends are cancelled.";
const loadAcpSpawnModule = createLazyPromise(() => import("../subagents/spawn/acp-spawn.js"));
const loadSubagentSpawnModule = createLazyPromise(
  () => import("../subagents/spawn/subagent-spawn.js"),
);
const loadVisibleSpawnModule = createLazyPromise(() => import("./sessions-spawn-visible.js"));

function assertSpawnSource(signal: AbortSignal | undefined, assertSource: () => void): void {
  signal?.throwIfAborted();
  assertSource();
}

function recordAcceptedSessionSpawn(
  result: Record<string, unknown>,
  context: "fork" | "isolated" | undefined,
  collector = false,
  collectedByRun = false,
): void {
  const instance = getGatewayToolCallerIdentity()?.operationalRunInstance;
  const accepted = normalizeAcceptedSessionSpawnResult({ details: result });
  if (instance && accepted) {
    const receipt = collector ? { ...accepted, collector, collectedByRun } : accepted;
    mergeAcceptedSessionSpawnsForRun(instance, [receipt]);
  }
  const childSessionKey =
    typeof result.childSessionKey === "string" ? result.childSessionKey.trim() : "";
  const targetAgentId = childSessionKey
    ? parseAgentSessionKey(childSessionKey)?.agentId
    : undefined;
  if (result.status !== "accepted" || !childSessionKey || !targetAgentId || !context) {
    return;
  }
  recordSessionToolActionFact({
    operation: context === "fork" ? "fork" : "create",
    fact: "committed",
    targetAgentId,
    targetSessionKey: childSessionKey,
  });
}

export function createSessionsSpawnTool(
  opts?: SessionsSpawnToolOptions & { workerPlacement?: boolean },
): AnyAgentTool {
  const requesterThinkingExplicit =
    // SAFETY: The host forwards this optional runtime bit; public callers can omit it.
    (opts as (typeof opts & { requesterThinkingExplicit?: boolean }) | undefined)
      ?.requesterThinkingExplicit;
  const requestOwners = captureExecRequestOwners({
    runId: opts?.requesterTurnRunId,
    sessionId: opts?.expectedParentSessionId,
  });
  const effectiveConfig = opts?.config ?? getRuntimeConfig();
  const acpAvailable = isAcpRuntimeSpawnAvailable({
    config: effectiveConfig,
    sandboxed: opts?.sandboxed,
  });
  const threadAvailability = resolveSessionsSpawnThreadAvailability({
    ...opts,
    config: effectiveConfig,
  });
  const threadAvailable = threadAvailability.subagent || threadAvailability.acp;
  const requesterAgentId =
    opts?.requesterAgentIdOverride ?? parseAgentSessionKey(opts?.agentSessionKey)?.agentId;
  const swarmConfig = resolveSwarmConfig(effectiveConfig, requesterAgentId);
  const sessionToolsVisibility = resolveEffectiveSessionToolsVisibility({
    cfg: effectiveConfig,
    sandboxed: opts?.sandboxed === true,
  });
  const { restrictToSpawned } = resolveSandboxedSessionToolContext({
    cfg: effectiveConfig,
    agentSessionKey: opts?.agentSessionKey,
    requesterAgentId,
    sandboxed: opts?.sandboxed,
  });
  const agentIdGuidance = describeSessionsSpawnAgentId({
    cfg: effectiveConfig,
    requesterAgentId,
    requesterIsSubagent: opts?.requesterIsSubagent ?? isSubagentSessionKey(opts?.agentSessionKey),
    acpAvailable,
    collectDefaultAgentId: swarmConfig.enabled ? swarmConfig.defaultAgentId : undefined,
    spawnContext: opts,
  });
  const parameters = opts?.workerPlacement
    ? PlacedSessionsSpawnSchema
    : createSessionsSpawnToolSchema({
        acpAvailable,
        threadAvailable,
        subagentThreadAvailable: threadAvailability.subagent,
        swarmEnabled: swarmConfig.enabled,
      });
  const tool: AnyAgentTool = {
    label: "Sessions",
    name: "sessions_spawn",
    displaySummary: acpAvailable
      ? SESSIONS_SPAWN_TOOL_DISPLAY_SUMMARY
      : SESSIONS_SPAWN_SUBAGENT_TOOL_DISPLAY_SUMMARY,
    description: opts?.workerPlacement
      ? PLACED_SESSIONS_SPAWN_DESCRIPTION
      : describeSessionsSpawnTool({
          independent: opts?.independent,
          delegateToolAllowlist: canDelegateToolAllowlist(
            requesterAgentId
              ? resolveAgentConfig(effectiveConfig, requesterAgentId)?.subagents
              : undefined,
          ),
          acpAvailable,
          threadAvailable,
          subagentThreadAvailable: threadAvailability.subagent,
          swarmEnabled: swarmConfig.enabled,
          sessionToolsVisibility,
          spawnRestricted: restrictToSpawned,
          agentIdGuidance,
        }),
    parameters,
    execute: wrapGatewayPersonalToolExecution(async (_toolCallId, args, signal) =>
      withToolEffectBoundary(async (onSpawnEffectsStart) => {
        const operatorSelection = resolveGatewayToolOperatorSelection();
        const executionSignal =
          signal && opts?.signal
            ? AbortSignal.any([signal, opts.signal])
            : (signal ?? opts?.signal);
        const senderIsOwner = opts?.senderIsOwner;
        const assertSourceActive = composeSessionSourceAssertion(
          [operatorSelection.assertCurrent, opts?.assertActive],
          assertSpawnSource.bind(undefined, executionSignal),
        );
        const params = args as Record<PropertyKey, unknown>;
        if (opts?.swarmCollector && params.collect !== true) {
          throw new ToolInputError(
            "sessions_spawn from a collector requires collect=true so approvals stay non-interactive.",
          );
        }
        const swarmParam = ["collect", "outputSchema", "fastMode", "groupId"].find((key) =>
          Object.hasOwn(params, key),
        );
        if (swarmParam && !swarmConfig.enabled) {
          throw new ToolInputError(
            `sessions_spawn parameter "${swarmParam}" requires tools.swarm.enabled=true.`,
          );
        }
        const hasCollectParam = Object.hasOwn(params, "collect");
        const runCollects = opts?.runHasNoLaterTurn === true && opts.independent !== true;
        const collectedByRun = runCollects && params.collect !== true;
        if (
          runCollects &&
          (params.thread === true ||
            params.visible === true ||
            params.mode === "session" ||
            params.runtime === "acp" ||
            params.completionTarget !== undefined ||
            !swarmConfig.enabled ||
            (collectedByRun && !hasCallableRunCollector(tool)))
        ) {
          return jsonResult({ status: "forbidden", error: RUN_COLLECTS_SPAWN_ERROR });
        }
        const collect = params.collect === true || runCollects;
        const assertActive =
          params.collect === true
            ? captureCollectorSpawnGuard(tool, _toolCallId, assertSourceActive)
            : assertSourceActive;
        assertActive();
        const participationError = resolveParticipationSpawnError(params, opts, requesterAgentId);
        if (participationError) {
          return jsonResult({ status: "forbidden", error: participationError });
        }
        if (params.outputSchema !== undefined && !collect) {
          throw new ToolInputError('sessions_spawn "outputSchema" requires collect=true.');
        }
        if (params.groupId !== undefined && !collect) {
          throw new ToolInputError('sessions_spawn "groupId" requires collect=true.');
        }
        if (
          collect &&
          (params.thread === true || params.visible === true || params.mode === "session")
        ) {
          throw new ToolInputError(
            "sessions_spawn collect=true does not support thread, visible, or session mode.",
          );
        }
        const unsupportedParam = UNSUPPORTED_SESSIONS_SPAWN_PARAM_KEYS.find((key) =>
          Object.hasOwn(params, key),
        );
        if (unsupportedParam) {
          throw new ToolInputError(
            `sessions_spawn does not support "${unsupportedParam}"; remove channel-delivery parameters.`,
          );
        }
        const unsupportedTimeoutParam = resolveSnakeCaseParamKey(params, "timeoutSeconds");
        if (unsupportedTimeoutParam) {
          throw new ToolInputError(
            `sessions_spawn does not support "${unsupportedTimeoutParam}". Use "runTimeoutSeconds" for a per-run timeout.`,
          );
        }
        const task =
          readToolStringParam(params, "task", {
            required: !opts?.independent,
            trim: !opts?.independent,
          }) ?? "";
        const runTimeoutSeconds = readNonNegativeIntegerParam(params, "runTimeoutSeconds");
        const taskNameResult = normalizeSubagentTaskName(params.taskName);
        if (taskNameResult.error) {
          return jsonResult({
            status: "error",
            error: taskNameResult.error,
          });
        }
        const taskName = taskNameResult.taskName;
        const label = readToolStringParam(params, "label") ?? "";
        const runtime = params.runtime === "acp" ? "acp" : "subagent";
        if (runtime === "subagent" && opts?.delegatedToolPolicyUnavailable) {
          throw new ToolInputError(
            "This mediated tool surface cannot preserve the active delegated execution grant. Start the helper from a Gateway-side native tool surface.",
          );
        }
        const completionTarget = params.completionTarget;
        if (completionTarget !== undefined && completionTarget !== "parent") {
          throw new ToolInputError('sessions_spawn completionTarget must be "parent" or omitted.');
        }
        if (completionTarget === "parent" && (runtime === "acp" || params.visible === true)) {
          throw new ToolInputError(
            'sessions_spawn completionTarget="parent" requires a hidden native subagent run.',
          );
        }
        if (collect && runtime === "acp") {
          throw new ToolInputError('sessions_spawn collect=true supports runtime="subagent" only.');
        }
        if (params.blind === true && (runtime === "acp" || params.visible === true)) {
          throw new ToolInputError('blind=true requires a hidden runtime="subagent" child.');
        }
        const requestedAgentId = readToolStringParam(params, "agentId");
        const requesterPolicyError = resolveSenderRestrictedSpawnError({
          inheritedToolPolicySource: opts?.inheritedToolPolicySource,
          requesterAgentId,
          targetAgentId: requestedAgentId ? normalizeAgentId(requestedAgentId) : undefined,
          visible: params.visible === true,
        });
        if (requesterPolicyError) {
          return jsonResult({ status: "forbidden", error: requesterPolicyError });
        }
        const resumeSessionId = readToolStringParam(params, "resumeSessionId");
        const modelOverride = normalizeToolModelOverride(readToolStringParam(params, "model"));
        const thinkingOverrideRaw = readToolStringParam(params, "thinking");
        const cyberAccessProgram = readSessionsSpawnCyberAccessProgram(params, runtime);
        const cwd = readToolStringParam(params, "cwd");
        const mode = params.mode === "run" || params.mode === "session" ? params.mode : undefined;
        const cleanup = params.cleanup === "delete" ? "delete" : "keep";
        const expectsCompletionMessage = !collect && params.expectsCompletionMessage !== false;
        const sandbox = params.sandbox === "require" ? "require" : "inherit";
        const context =
          params.context === "fork" || params.context === "isolated" ? params.context : undefined;
        const streamTo = runtime === "acp" && params.streamTo === "parent" ? "parent" : undefined;
        const lightContext = params.lightContext === true;
        const spawnResult = <T extends { status: string }>(result: T) =>
          jsonResult(
            requestedAgentId && (result.status === "error" || result.status === "forbidden")
              ? { ...result, role: requestedAgentId }
              : result,
          );
        const expectedParentSessionKey = opts?.agentSessionKey?.trim();
        if (opts?.expectedParentSessionId && !expectedParentSessionKey) {
          throw new Error("Exact parent session access requires a session key");
        }
        const spawnVisible = async () => {
          const { maybeSpawnVisibleSession } = await loadVisibleSpawnModule();
          assertActive();
          return maybeSpawnVisibleSession({
            raw: params,
            task,
            taskName,
            label,
            runtime,
            requestedAgentId,
            runTimeoutSeconds,
            sandbox,
            expectsCompletionMessage,
            cyberAccessProgram,
            options: withExecRequestOwners(
              {
                ...opts,
                senderIsOwner,
                onSpawnEffectsStart,
                assertActive,
                signal: executionSignal,
              },
              requestOwners,
            ),
          });
        };
        const visibleResult =
          params.visible === true && opts?.expectedParentSessionId
            ? await runWithScopedSessionAccess({
                cfg: effectiveConfig,
                expectedSessionId: opts.expectedParentSessionId,
                ...(opts.signal ? { signal: opts.signal } : {}),
                targetSessionKey: expectedParentSessionKey!,
                run: spawnVisible,
              })
            : await spawnVisible();
        if (visibleResult) {
          recordAcceptedSessionSpawn(visibleResult, context ?? "isolated");
          return spawnResult(visibleResult as { status: string });
        }
        if (runtime === "acp" && !acpAvailable) {
          return spawnResult({
            status: "error",
            error: resolveSessionsSpawnAcpUnavailableMessage({
              config: effectiveConfig,
              sandboxed: opts?.sandboxed,
            }),
          });
        }
        const acpUnsupportedInheritedTool =
          runtime === "acp"
            ? findAcpUnsupportedInheritedToolDeny(opts?.inheritedToolDenylist)
            : undefined;
        if (acpUnsupportedInheritedTool) {
          return spawnResult({
            status: "forbidden",
            error: formatAcpInheritedToolDenyError(acpUnsupportedInheritedTool),
          });
        }
        const acpUnsupportedInheritedAllow =
          runtime === "acp"
            ? findAcpUnsupportedInheritedToolAllow(opts?.inheritedToolAllowlist)
            : undefined;
        if (acpUnsupportedInheritedAllow) {
          return spawnResult({
            status: "forbidden",
            error: formatAcpInheritedToolAllowError(acpUnsupportedInheritedAllow),
          });
        }
        if (runtime === "acp" && lightContext) {
          throw new Error("lightContext is only supported for runtime='subagent'.");
        }
        if (runtime === "acp" && context === "fork") {
          throw new Error('context="fork" is only supported for runtime="subagent".');
        }
        const thread = params.thread === true;
        const attachments = Array.isArray(params.attachments)
          ? (params.attachments as SpawnSubagentParams["attachments"])
          : undefined;
        const parentExecutionIdentityToken = getGatewayToolCallerIdentity()?.executionIdentityToken;
        const spawnParams = {
          task,
          taskName,
          label: label || undefined,
          agentId: requestedAgentId,
          model: modelOverride,
          thinking: thinkingOverrideRaw,
          ...(runTimeoutSeconds !== undefined ? { runTimeoutSeconds } : {}),
          cwd,
          mode,
          thread,
          sandbox,
          cleanup,
          expectsCompletionMessage,
        } as const;
        const inheritedSpawnContext = () => ({
          assertActive,
          onSpawnEffectsStart,
          agentSessionKey: opts?.agentSessionKey,
          senderIsOwner,
          gitContributorProfileId: opts?.gitContributorProfileId,
          expectedParentSessionId: opts?.expectedParentSessionId,
          requesterTurnRunId: opts?.requesterTurnRunId,
          completionOwnerKey: opts?.completionOwnerKey,
          requesterAgentIdOverride: opts?.requesterAgentIdOverride,
          agentChannel: opts?.agentChannel,
          agentAccountId: opts?.agentAccountId,
          agentTo: opts?.agentTo,
          agentThreadId: opts?.agentThreadId,
          currentChannelId: opts?.currentChannelId,
          currentThreadTs: opts?.currentThreadTs,
          currentConversationOrigin: opts?.currentConversationOrigin,
          currentMessageId: opts?.currentMessageId,
          agentGroupSpace: opts?.agentGroupSpace,
          agentMemberRoleIds: opts?.agentMemberRoleIds,
          sandboxed: opts?.sandboxed,
          inheritedToolAllowlist: opts?.inheritedToolAllowlist,
          inheritedToolDenylist: opts?.inheritedToolDenylist,
          ...(runtime === "subagent"
            ? {
                delegatedToolDenyFloor: opts?.delegatedToolDenyFloor,
                requesterToolDenylist: opts?.requesterToolDenylist,
                readDelegationConfig: opts?.readDelegationConfig,
              }
            : {}),
          inheritedToolPolicySource: opts?.inheritedToolPolicySource,
          workspaceDir: opts?.workspaceDir,
          sessionPermissionPolicy: opts?.sessionPermissionPolicy,
        });

        if (runtime === "acp") {
          const { spawnAcpDirect } = await loadAcpSpawnModule();
          const acpAttachments = resolveAcpSessionsSpawnImageAttachments({
            config: opts?.config ?? getRuntimeConfig(),
            attachments,
          });
          if (acpAttachments?.status === "forbidden" || acpAttachments?.status === "error") {
            return spawnResult({
              status: acpAttachments.status,
              error: acpAttachments.error,
            });
          }
          const result = await spawnAcpDirect(
            {
              ...spawnParams,
              resumeSessionId,
              streamTo,
              attachments: acpAttachments?.attachments,
            },
            withParentExecutionIdentity(
              {
                ...inheritedSpawnContext(),
                currentMessagingTarget: opts?.currentMessagingTarget,
                agentGroupId: opts?.agentGroupId ?? undefined,
              },
              parentExecutionIdentityToken,
            ),
          );
          recordAcceptedSessionSpawn(result, "isolated");
          return spawnResult(result);
        }

        const { spawnSubagentDirect } = await loadSubagentSpawnModule();
        assertActive();
        const checkoutParams = params.worktree === true ? params : {};
        const result = await spawnSubagentDirect(
          {
            ...spawnParams,
            projectId: readToolStringParam(checkoutParams, "projectId"),
            worktree: params.worktree === true,
            worktreeName: readToolStringParam(checkoutParams, "worktreeName"),
            worktreeBaseRef: readToolStringParam(checkoutParams, "worktreeBaseRef"),
            collect: hasCollectParam || runCollects ? collect : undefined,
            collectedByRun: collectedByRun || undefined,
            outputSchema:
              params.outputSchema && typeof params.outputSchema === "object"
                ? (params.outputSchema as Record<string, unknown>)
                : undefined,
            fastMode:
              params.fastMode === true ||
              params.fastMode === false ||
              params.fastMode === "auto" ||
              params.fastMode === "ultrafast"
                ? params.fastMode
                : undefined,
            cyberAccessProgram,
            groupId: readToolStringParam(params, "groupId"),
            swarmLaunchReplayKey:
              typeof params[SWARM_CODE_MODE_IDEMPOTENCY_KEY] === "string"
                ? params[SWARM_CODE_MODE_IDEMPOTENCY_KEY]
                : undefined,
            swarmLaunchRequestFingerprint:
              typeof params[SWARM_CODE_MODE_REQUEST_FINGERPRINT] === "string"
                ? params[SWARM_CODE_MODE_REQUEST_FINGERPRINT]
                : undefined,
            context,
            lightContext,
            ...(params.blind === true ? { blind: true } : {}),
            completionTarget,
            attachments,
            attachMountPath:
              params.attachAs && typeof params.attachAs === "object"
                ? readToolStringParam(params.attachAs as Record<string, unknown>, "mountPath")
                : undefined,
          },
          withParentExecutionIdentity(
            withExecRequestOwners(
              {
                ...inheritedSpawnContext(),
                signal: executionSignal,
                requesterThinkingLevel: opts?.requesterThinkingLevel,
                ...(collect ? captureCollectorPluginContext(tool, _toolCallId) : {}),
                requesterThinkingExplicit,
                requesterModel: opts?.requesterModel,
                currentMessagingTarget: opts?.currentMessagingTarget ?? opts?.currentChannelId,
                agentGroupId: opts?.agentGroupId,
                agentGroupChannel: opts?.agentGroupChannel,
                requesterRunId: opts?.requesterRunId,
              },
              requestOwners,
            ),
            parentExecutionIdentityToken,
          ),
        );

        recordAcceptedSessionSpawn(result, result.context, collect, collectedByRun);
        return spawnResult(
          collectedByRun && result.status === "accepted"
            ? { ...result, note: [result.note, RUN_COLLECTS_SPAWN_NOTE].filter(Boolean).join(" ") }
            : result,
        );
      }),
    ),
  };
  return opts?.workerPlacement
    ? tool
    : bindCollectorSpawnTool(tool, parameters.properties, opts?.signal);
}
