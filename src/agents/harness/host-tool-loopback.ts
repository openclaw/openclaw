import { createHash } from "node:crypto";
import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  activateMcpLoopbackClientGrantCapture,
  bindMcpLoopbackClientGrantAdmission,
} from "../../gateway/mcp-grant-store.js";
import {
  beginMcpLoopbackToolCallCapture,
  clearMcpLoopbackToolCallCapture,
  waitForMcpLoopbackToolCallCaptureIdle,
} from "../../gateway/mcp-http.loopback-runtime.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import { buildMcpToolSchema } from "../../gateway/mcp-http.schema.js";
import { createMcpLoopbackToolSearchSurface } from "../../gateway/mcp-http.tool-search.js";
import { registerTurnObject } from "../../infra/turn-object-census.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import {
  exactToolGrant,
  isExactToolGrant,
  readToolGrant,
  toolGrantNames,
} from "../../shared/tool-grant.js";
import { resolveUserPath } from "../../utils.js";
import {
  normalizeAcceptedSessionSpawnResult,
  type AcceptedSessionSpawn,
} from "../accepted-session-spawn.js";
import { resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { isAgentToolRunPolicyDenied } from "../agent-tool-availability.js";
import { observeToolOutcome } from "../agent-tools.before-tool-call.diagnostics.js";
import { resolveRuntimeAuthProfileAgentDir } from "../auth-profiles/store.js";
import { listYieldAwaitableExecs, type ProcessSession } from "../bash-process-registry.js";
import { CLI_MCP_DELIVERY_DRAIN_GRACE_MS } from "../cli-runner/execute-tool-tracking.js";
import { prepareCliLoopbackBundleMcp } from "../cli-runner/loopback-bundle-mcp.js";
import { mintCliMcpClientGrant } from "../cli-runner/mcp-client-grant.js";
import { buildCliMcpGrantContext } from "../cli-runner/mcp-grant-context.js";
import { resolveCliMcpMemoryAudience } from "../cli-runner/mcp-memory-audience.js";
import {
  prepareCliMcpGrant,
  prepareCliMcpToolProjection,
  resolveCliNativeMcpPolicy,
  startCliMcpLoopbackRuntime,
} from "../cli-runner/prepare-mcp.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import { isCoreCodingSurfaceToolName } from "../core-tool-facts.js";
import { classifyMessagingToolResult } from "../embedded-agent-message-tool-result.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging-extraction.js";
import { isMessagingTool, isMessagingToolDeliveryAction } from "../embedded-agent-messaging.js";
import { applyEmbeddedToolGrant } from "../embedded-agent-runner/run/attempt-tool-grant.js";
import { readMcpConnectAction, type McpConnectAction } from "../mcp-connect-action.js";
import type { OpenClawSharedToolsOptions } from "../openclaw-tools.types.js";
import { intersectRuntimeToolGrants } from "../tool-policy-match.js";
import { copyToolGrant, isToolExecutionAllowed } from "../tool-policy-shared.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import { prepareAgentToolSurfacePresentation } from "../tool-surface-model-plan.js";
import { isAutomationsToolName } from "../tools/automations-tool-name.js";
import type { AgentHarnessHostAttempt } from "./host-capability-internal.types.js";
import type { resolveAgentQuestionAnswerAuthority } from "./host-private-capabilities.js";
import { collectAgentHarnessMessagingMediaUrls } from "./messaging-media.js";
import {
  isCronAddAction,
  readFirstString,
  recordAgentHarnessMessagingDelivery,
  recordAgentHarnessToolResultMedia,
  type AgentHarnessMessagingDeliveryFacts,
  type AgentHarnessToolMediaFacts,
} from "./tool-result-facts.js";

const NULLABLE_RUN_FIELDS = [
  "spawnedBy",
  "senderId",
  "senderName",
  "senderUsername",
  "senderE164",
  "groupId",
  "groupChannel",
  "groupSpace",
] as const;

type HarnessToolLoopbackFacts = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts & {
    latestMcpConnectAction?: McpConnectAction;
    toolTrustedLocalMedia?: true;
    toolCallCount: number;
    acceptedSessionSpawns: AcceptedSessionSpawn[];
    successfulCronAdds: number;
    sourceReplyDelivered?: true;
    didDeliverSourceReplyViaMessageTool?: true;
    yieldDetected?: true;
    yieldAcknowledgment?: string;
    yieldMessageWaitRegistered?: boolean;
  };

export type HarnessToolLoopbackOptions = Readonly<{
  hostOwnedTools?: readonly string[];
  excludedTools?: readonly string[];
  onPause?: () => void;
}>;

/** Narrows the turn's admitted tools to plugin tools or the built-in scheduler tool. */
export type HarnessToolLoopbackSelection = "plugin" | "openclaw";

function isSelectedTool(
  tool: Parameters<typeof getPluginToolMeta>[0],
  selection: HarnessToolLoopbackSelection | undefined,
) {
  if (selection === undefined) {
    return true;
  }
  if (selection === "openclaw") {
    return isAutomationsToolName(tool.name);
  }
  const meta = getPluginToolMeta(tool);
  return meta !== undefined && meta.mcp === undefined;
}

export type HarnessToolLoopback = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  toolNames: readonly string[];
  targetToolNames?: readonly string[];
  finalSourceReplySignal?: AbortSignal;
  close: () => Promise<HarnessToolLoopbackFacts>;
}>;

export async function openHarnessToolLoopback(params: {
  attempt: AgentHarnessHostAttempt & Partial<Pick<RunCliAgentParams, "sessionEntry" | "storePath">>;
  config: OpenClawConfig | undefined;
  selection?: HarnessToolLoopbackSelection;
  assertActive: () => void;
  signal: AbortSignal | undefined;
  questionAnswerAuthority?: ReturnType<typeof resolveAgentQuestionAnswerAuthority>;
  skillsSnapshot?: AgentHarnessHostAttempt["skillsSnapshot"];
  userTurnEntryId?: string;
  getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
  nativeTools?: readonly string[];
  options?: HarnessToolLoopbackOptions;
}): Promise<HarnessToolLoopback | undefined> {
  const { attempt, assertActive } = params;
  const { hostOwnedTools, excludedTools, onPause } = params.options ?? {};
  const agentId = attempt.agentId?.trim();
  if (
    attempt.disableTools === true ||
    attempt.trustedInternalHandoff?.settleBatch ||
    !agentId ||
    !attempt.sessionKey ||
    !params.config
  ) {
    return undefined;
  }
  const config = params.config;
  const runtime = await startCliMcpLoopbackRuntime();
  assertActive();
  const run = {
    ...attempt,
    toolsAllow: copyToolGrant(readToolGrant(attempt)),
    model: attempt.modelId,
    elevatedLevel: attempt.bashElevated?.defaultLevel,
    runtimePolicySessionKey: attempt.sandboxSessionKey,
    traceAuthorized: false,
    ...Object.fromEntries(NULLABLE_RUN_FIELDS.map((key) => [key, attempt[key] ?? undefined])),
    config,
    abortSignal: params.signal,
    assertCurrent: assertActive,
  } as RunCliAgentParams; // SAFETY: the grant helpers never read the CLI-only fields.
  const runtimeToolsAllowPolicy = run.toolsAllow;
  const policySessionKey = run.runtimePolicySessionKey ?? attempt.sessionKey;
  const policyAgentId =
    attempt.sandboxAgentId ??
    resolveSessionAgentIds({
      sessionKey: policySessionKey,
      config,
      fallbackAgentId: agentId,
    }).sessionAgentId;
  const workspaceDir = attempt.workspaceDir?.trim()
    ? resolveUserPath(attempt.workspaceDir)
    : resolveUserPath(resolveAgentWorkspaceDir(config, agentId));
  const agentDir = attempt.agentDir?.trim()
    ? resolveUserPath(attempt.agentDir)
    : resolveAgentDir(config, agentId);
  const cwd = attempt.cwd?.trim() ? resolveUserPath(attempt.cwd) : workspaceDir;
  const storeAdmission = run.sessionManager
    ? undefined
    : (run.admittedRunContext ?? run.preparedRunAdmission)?.operationalRunInstance;
  const resolveCapabilityProfile = () =>
    resolveCliNativeMcpPolicy(run, {
      config,
      policySessionKey,
      policyAgentId,
      modelProvider: attempt.provider ?? "",
      modelId: attempt.modelId ?? "",
      workspaceDir,
      cwd,
      runtimeToolsAllowPolicy,
    });
  const context = buildCliMcpGrantContext({
    run,
    config,
    requireExplicitMessageTarget:
      attempt.requireExplicitMessageTarget ?? isSubagentSessionKey(attempt.sessionKey),
    agentId,
    runtimePolicyAgentId:
      attempt.sandboxAgentId ?? (run.runtimePolicySessionKey ? policyAgentId : undefined),
    explicitToolsAllow: runtimeToolsAllowPolicy,
    forceMessageTool: messageToolOwnsVisibleReply(attempt),
    modelProvider: attempt.provider ?? "",
    modelId: attempt.modelId ?? "",
  });
  const excluded = [...(excludedTools ?? []), ...(attempt.disableMessageTool ? ["message"] : [])];
  if (excluded.length) {
    context.excludedToolNames = excluded;
  }
  const toolSurfacePresentation = prepareAgentToolSurfacePresentation({
    config,
    agentId,
    sessionKey: attempt.sessionKey,
    forceDirectMessageTool: messageToolOwnsVisibleReply(attempt),
    modelProvider: attempt.provider,
    modelId: attempt.modelId,
    codeModeOverride: false,
    toolsEnabled: true,
    isRawModelRun: false,
    toolsAllow: toolGrantNames(runtimeToolsAllowPolicy),
    trigger: attempt.trigger,
  });
  if (toolSurfacePresentation.toolSearch.enabled) {
    context.toolSurfacePresentation = toolSurfacePresentation;
  }
  if (hostOwnedTools === undefined && params.nativeTools) {
    context.nativeSpawnToolAllowlist = applyEmbeddedToolGrant(
      params.nativeTools
        .filter(
          (name) =>
            isCoreCodingSurfaceToolName(name) &&
            (!attempt.toolExecutionAllow ||
              isToolExecutionAllowed(attempt.toolExecutionAllow, name)),
        )
        .map((name) => ({ name })),
      runtimeToolsAllowPolicy,
    ).map((tool) => tool.name);
  }
  const hostOwned = new Set(hostOwnedTools?.map(normalizeToolPolicyName));
  const store = attempt.toolAuthProfileStore ?? attempt.authProfileStore;
  const toolAuth = store && {
    agentDir: resolveRuntimeAuthProfileAgentDir(attempt.agentDir),
    store,
  };
  const sandboxResources = new DisposableStack();
  const releases: Array<() => void> = [() => sandboxResources.dispose()];
  const forGrant = async (sessionKey: string) => {
    const { memoryAudience, release } = await resolveCliMcpMemoryAudience(run, {
      agentId,
      sessionKey,
    });
    releases.push(release);
    return memoryAudience ? { memoryAudience } : {};
  };
  let cleanup: (() => Promise<void>) | undefined;
  const releaseAll = () => releases.splice(0).forEach((release) => release());
  try {
    // A classic selection never serves bundled MCP tools, so it starts none of their servers.
    await using loopbackBundleMcp =
      params.selection === undefined
        ? await prepareCliLoopbackBundleMcp({
            run,
            storeAdmission,
            config,
            workspaceDir,
            agentId,
            agentDir,
            resolveCapabilityProfile,
            runtimeToolsAllow: runtimeToolsAllowPolicy,
          })
        : undefined;
    assertActive();
    const projection = await prepareCliMcpToolProjection(run, {
      agentId,
      context,
      resources: sandboxResources,
      policySessionKey,
      policyAgentId,
      preparedSandbox: attempt.sandbox ?? undefined,
      runtimeToolsAllowPolicy,
      defaultMediatedToolNames: hostOwnedTools,
      scope: {
        cfg: config,
        ...(loopbackBundleMcp ? { bundledTools: loopbackBundleMcp.tools } : {}),
        ...(toolAuth && { authProfileStore: store, authProfileStoreAgentDir: toolAuth.agentDir }),
        ...(params.getCurrentUserMessages
          ? { getCurrentUserMessages: params.getCurrentUserMessages }
          : {}),
      },
      forGrant,
      resolvePolicyTools: resolveMcpLoopbackPolicyTools,
      resolveScopedTools: resolveMcpLoopbackScopedTools,
    });
    assertActive();
    const tools = projection.tools.filter(
      (tool) =>
        isSelectedTool(tool, params.selection) &&
        !isAgentToolRunPolicyDenied(tool) &&
        (!isCoreCodingSurfaceToolName(tool.name) || hostOwned.has(tool.name)),
    );
    if (params.selection !== undefined) {
      if (tools.length === 0) {
        releaseAll();
        return undefined;
      }
      // This server presents and serves only its own selection, not the run's stable catalog.
      const selected = new Set(tools.map((tool) => tool.name));
      context.excludedToolNames = [
        ...(context.excludedToolNames ?? []),
        ...projection.tools.flatMap((tool) => (selected.has(tool.name) ? [] : [tool.name])),
      ];
    }
    registerTurnObject("prepared_tools", tools);
    const { mcpGrant } = prepareCliMcpGrant(projection.params, {
      context,
      tools,
      runtimeToolsAllowPolicy,
      promptBuildRestrictsTools: params.selection !== undefined,
      hostOwnedTools: hostOwnedTools ?? [],
      nativeAuthorityAllowed: false,
      projectNativeToolAuthority: undefined,
    });
    if (!mcpGrant) {
      releaseAll();
      return undefined;
    }
    const servedTools = exactToolGrant(mcpGrant.context.toolsAllow ?? []);
    const completionToolsAllow = onPause
      ? servedTools
      : isExactToolGrant(runtimeToolsAllowPolicy)
        ? intersectRuntimeToolGrants(runtimeToolsAllowPolicy, servedTools)
        : runtimeToolsAllowPolicy;
    const minted = await mintCliMcpClientGrant(projection.params, agentId, {
      ...mcpGrant,
      ...(completionToolsAllow && {
        sessionEventSourcePolicy: { toolsAllow: completionToolsAllow },
      }),
      runtimeOwnerToken: runtime.ownerToken,
      turnAudience: projection.grantAudience,
      preparedSandbox: projection.preparedSandbox,
      ...(loopbackBundleMcp ? { bundledTools: loopbackBundleMcp.tools } : {}),
      ...(params.questionAnswerAuthority
        ? { bindQuestionAnswerAuthority: () => params.questionAnswerAuthority! }
        : {}),
      ...(toolAuth && { toolAuth }),
    });
    cleanup = minted.cleanup;
    assertActive();
    const { admittedRunContext } = projection.params;
    if (
      !bindMcpLoopbackClientGrantAdmission({
        token: minted.grant.token,
        runtimeOwnerToken: runtime.ownerToken,
        admittedRunContext,
        ...(params.skillsSnapshot?.resolvedSkills?.length
          ? { skillsSnapshot: params.skillsSnapshot }
          : {}),
      })
    ) {
      throw new Error("Harness MCP grant is no longer valid for this admitted run");
    }
    const bearer = minted.grant.token;
    const contentSources = new Map(
      tools.flatMap((tool) =>
        tool.resultContentSource ? [[tool.name, tool.resultContentSource] as const] : [],
      ),
    );
    const captureKey = createHash("sha256").update(`capture:${bearer}`).digest("hex");
    const facts: HarnessToolLoopbackFacts = {
      didSendViaMessagingTool: false,
      messagingToolSentTexts: [],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [],
      messagingToolSourceReplyPayloads: [],
      toolMediaUrls: [],
      toolCallCount: 0,
      acceptedSessionSpawns: [],
      successfulCronAdds: 0,
    };
    const messagingContext = {
      config: params.config,
      currentChannelId: attempt.currentChannelId,
      currentMessagingTarget: attempt.currentMessagingTarget,
      currentThreadId: attempt.currentThreadTs,
      replyToMode: attempt.replyToMode,
      hasRepliedRef: attempt.hasRepliedRef ? { value: attempt.hasRepliedRef.value } : undefined,
    };
    const finalSourceReply = new AbortController();
    const chat = { agentId, sessionKey: attempt.sessionKey };
    const awaitedExecs = new Set<ProcessSession>();
    const nothingLeftToResumeThePause = async () => {
      if (
        facts.yieldMessageWaitRegistered !== undefined ||
        awaitedExecs.size === 0 ||
        ![...awaitedExecs].every(
          (exec) =>
            exec.terminalPollObserved ||
            exec.cancellationRequested ||
            exec.resumesYieldedRun === false,
        )
      ) {
        return false;
      }
      const { listUnsettledRequesterChildren } =
        await import("../subagents/registry/subagent-registry.js");
      const children = await listUnsettledRequesterChildren({
        requesterSessionKey: chat.sessionKey,
        requesterAgentId: agentId,
      });
      return children.every((child) => child.state === "paused");
    };
    let possibleSends = 0;
    const settle = () => (possibleSends = Math.max(0, possibleSends - 1));
    beginMcpLoopbackToolCallCapture({
      captureKey,
      onPause:
        onPause &&
        ((_message, acknowledgment, messageWaitRegistered) => {
          facts.yieldDetected = true;
          facts.yieldAcknowledgment = acknowledgment;
          facts.yieldMessageWaitRegistered ??= messageWaitRegistered;
          listYieldAwaitableExecs(chat).forEach((exec) => awaitedExecs.add(exec));
          onPause();
        }),
      onRequestStart: () => (possibleSends += 1),
      onRequestClassified: settle,
      onToolCallStart: ({ toolName }) => {
        facts.toolCallCount += 1;
        possibleSends += isMessagingTool(toolName) ? 1 : 0;
      },
      onToolCallFinish: ({ toolName }) => (isMessagingTool(toolName) ? settle() : undefined),
      onToolCallResult: (call) => {
        const { toolName, args } = call;
        const result = "result" in call ? call.result : undefined;
        const isError = call.outcome !== "completed";
        const settled = call.outcome !== "cancelled" && call.outcome !== "unknown";
        const resultContentSource =
          call.outcome === "blocked"
            ? undefined
            : (getInternalToolResultContentSource(result) ??
              (settled ? contentSources.get(toolName) : undefined));
        observeToolOutcome({
          ctx: { onToolOutcome: attempt.onToolOutcome },
          toolName,
          resultContentSource,
          toolCallOrdinal: attempt.allocateToolOutcomeOrdinal?.(),
        });
        facts.latestMcpConnectAction = readMcpConnectAction(result) ?? facts.latestMcpConnectAction;
        if (isMessagingToolDeliveryAction(toolName, args)) {
          const final = recordMessagingResult(
            facts,
            messagingContext,
            attempt,
            call,
            result,
            isError,
          );
          if (final) {
            finalSourceReply.abort();
          }
        }
        const media = isError
          ? undefined
          : recordAgentHarnessToolResultMedia({ facts, toolName, result });
        if (media?.mediaUrls.length && media.trustedLocalMedia === true) {
          facts.toolTrustedLocalMedia = true;
        }
        if (!isError && toolName === "sessions_spawn") {
          const spawn = normalizeAcceptedSessionSpawnResult(result);
          if (spawn) {
            facts.acceptedSessionSpawns.push(spawn);
          }
        }
        if (!isError && isAutomationsToolName(toolName) && isCronAddAction(args)) {
          facts.successfulCronAdds += 1;
        }
      },
    });
    const activated = activateMcpLoopbackClientGrantCapture({
      token: bearer,
      runtimeOwnerToken: runtime.ownerToken,
      captureKey,
      userTurnEntryId: params.userTurnEntryId,
      getCurrentUserMessages: params.getCurrentUserMessages,
      admissionClosed: finalSourceReply.signal,
      assertCurrent: assertActive,
    });
    if (!activated) {
      clearMcpLoopbackToolCallCapture(captureKey);
      throw new Error("Harness MCP grant is no longer valid for this Gateway runtime");
    }
    const { toolNames, targetToolNames } = listLoopbackToolNames({
      tools,
      config,
      context,
      signal: params.signal,
    });
    const turnCleanup = cleanup;
    const bundleMcpCleanup = loopbackBundleMcp?.takeCleanup();
    let closed: Promise<HarnessToolLoopbackFacts> | undefined;
    const loopback: HarnessToolLoopback = Object.freeze({
      url: `http://127.0.0.1:${runtime.port}/mcp`,
      headers: Object.freeze({
        Authorization: `Bearer ${bearer}`,
        "x-openclaw-cli-capture-key": captureKey,
      }),
      toolNames,
      ...(targetToolNames ? { targetToolNames } : {}),
      finalSourceReplySignal: finalSourceReply.signal,
      close: () =>
        (closed ??= (async () => {
          try {
            const idle = await waitForMcpLoopbackToolCallCaptureIdle(captureKey, {
              timeoutMs: CLI_MCP_DELIVERY_DRAIN_GRACE_MS,
            });
            if (!idle && possibleSends > 0) {
              facts.didSendViaMessagingTool = true;
            }
            if (facts.yieldDetected && (await nothingLeftToResumeThePause())) {
              delete facts.yieldDetected;
              delete facts.yieldAcknowledgment;
            }
          } finally {
            try {
              await turnCleanup();
            } finally {
              try {
                await bundleMcpCleanup?.();
              } finally {
                clearMcpLoopbackToolCallCapture(captureKey);
                releaseAll();
              }
            }
          }
          return facts;
        })()),
    });
    params.signal?.addEventListener("abort", () => void loopback.close().catch(() => {}), {
      once: true,
    });
    if (params.signal?.aborted) {
      void loopback.close().catch(() => {});
    }
    return loopback;
  } catch (error) {
    try {
      await cleanup?.();
    } finally {
      releaseAll();
    }
    throw error;
  }
}

function listLoopbackToolNames(params: {
  tools: Parameters<typeof buildMcpToolSchema>[0];
  config: OpenClawConfig;
  context: ReturnType<typeof buildCliMcpGrantContext>;
  signal: AbortSignal | undefined;
}) {
  const toolSchema = buildMcpToolSchema(params.tools);
  const presentation = params.context.toolSurfacePresentation;
  if (!presentation) {
    return { toolNames: toolSchema.map((tool) => tool.name) };
  }
  const surface = createMcpLoopbackToolSearchSurface({
    presentation,
    tools: params.tools,
    toolSchema,
    config: params.config,
    context: params.context,
    signal: params.signal ?? new AbortController().signal,
    execute: () => Promise.reject(new Error("A tool inventory cannot run tools")),
  });
  try {
    return {
      toolNames: surface.toolSchema.map((tool) => tool.name),
      targetToolNames: surface.targetToolNames,
    };
  } finally {
    surface.cleanup();
  }
}

function recordMessagingResult(
  facts: HarnessToolLoopbackFacts,
  messagingContext: NonNullable<Parameters<typeof extractMessagingToolSend>[2]>,
  attempt: AgentHarnessHostAttempt,
  { toolName, args }: { toolName: string; args: Record<string, unknown> },
  result: unknown,
  isError: boolean,
) {
  const target = extractMessagingToolSend(toolName, args, messagingContext);
  const classified = classifyMessagingToolResult({
    route: attempt,
    toolName,
    args,
    result,
    isError,
    target,
  });
  if (!classified) {
    return false;
  }
  const { currentSourceReply, sourceReplyFinal, progress, partialDelivery } = classified;
  if (classified.sourceReplyDelivered) {
    facts.sourceReplyDelivered = true;
  }
  if (currentSourceReply && !progress) {
    facts.didDeliverSourceReplyViaMessageTool = true;
  }
  const sourceReplyPayload =
    classified.sourceReplyPayload ??
    (currentSourceReply ? extractMessagingToolSourceReplyPayload(result) : undefined);
  recordAgentHarnessMessagingDelivery({
    facts,
    messageAction: toolName === "message" ? args.action : undefined,
    sourceReplyPayload,
    sourceReplyFinal,
    progress,
    target: classified.confirmedTarget,
    text: readFirstString(args, ["text", "message", "body", "content"]),
    mediaUrls:
      !isError && !partialDelivery && args.dryRun !== true
        ? collectAgentHarnessMessagingMediaUrls(args)
        : [],
  });
  return currentSourceReply && !progress && sourceReplyFinal === true;
}
