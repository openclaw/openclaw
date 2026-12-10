import { createHash, randomBytes } from "node:crypto";
import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  activateMcpLoopbackClientGrantCapture,
  bindMcpLoopbackClientGrantAdmission,
  deactivateMcpLoopbackClientGrantCapture,
  transferMcpLoopbackClientGrant,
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
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import {
  normalizeAcceptedSessionSpawnResult,
  type AcceptedSessionSpawn,
} from "../accepted-session-spawn.js";
import { isAgentToolRunPolicyDenied } from "../agent-tool-availability.js";
import { observeToolOutcome } from "../agent-tools.before-tool-call.diagnostics.js";
import { resolveRuntimeAuthProfileAgentDir } from "../auth-profiles/store.js";
import { CLI_MCP_DELIVERY_DRAIN_GRACE_MS } from "../cli-runner/execute-tool-tracking.js";
import { mintCliMcpClientGrant } from "../cli-runner/mcp-client-grant.js";
import { buildCliMcpGrantContext } from "../cli-runner/mcp-grant-context.js";
import { resolveCliMcpMemoryAudience } from "../cli-runner/mcp-memory-audience.js";
import {
  prepareCliMcpGrant,
  prepareCliMcpToolProjection,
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
import { readMcpConnectAction, type McpConnectAction } from "../mcp-connect-action.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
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
const idleBearers = new Map<string, string>();
const MAX_IDLE_BEARERS = 512;

type HarnessToolLoopbackFacts = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts & {
    latestMcpConnectAction?: McpConnectAction;
    toolTrustedLocalMedia?: true;
    toolCallCount: number;
    acceptedSessionSpawns: AcceptedSessionSpawn[];
    successfulCronAdds: number;
    sourceReplyDelivered?: true;
    didDeliverSourceReplyViaMessageTool?: true;
  };

export type HarnessToolLoopbackOptions = Readonly<{
  bearer?: string;
  hostOwnedTools?: readonly string[];
  excludedTools?: readonly string[];
}>;

export type HarnessToolLoopback = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  bearer: string;
  toolNames: readonly string[];
  catalogFingerprint: string;
  close: () => Promise<HarnessToolLoopbackFacts>;
}>;

export async function openHarnessToolLoopback(params: {
  attempt: AgentHarnessHostAttempt;
  config: OpenClawConfig | undefined;
  assertActive: () => void;
  signal: AbortSignal | undefined;
  questionAnswerAuthority?: ReturnType<typeof resolveAgentQuestionAnswerAuthority>;
  skillsSnapshot?: AgentHarnessHostAttempt["skillsSnapshot"];
  userTurnEntryId?: string;
  options?: HarnessToolLoopbackOptions;
}): Promise<HarnessToolLoopback | undefined> {
  const { attempt, assertActive } = params;
  const { bearer: issuedBearer, hostOwnedTools, excludedTools } = params.options ?? {};
  const agentId = attempt.agentId?.trim();
  if (attempt.disableTools === true || !agentId || !attempt.sessionKey || !params.config) {
    return undefined;
  }
  const runtime = await startCliMcpLoopbackRuntime();
  assertActive();
  const run = {
    ...attempt,
    model: attempt.modelId,
    elevatedLevel: attempt.bashElevated?.defaultLevel,
    runtimePolicySessionKey: attempt.sandboxSessionKey,
    traceAuthorized: false,
    ...Object.fromEntries(NULLABLE_RUN_FIELDS.map((key) => [key, attempt[key] ?? undefined])),
    config: params.config,
    abortSignal: params.signal,
    assertCurrent: assertActive,
  } as RunCliAgentParams; // SAFETY: the grant helpers never read the CLI-only fields.
  const context = buildCliMcpGrantContext({
    run,
    config: params.config,
    requireExplicitMessageTarget:
      attempt.requireExplicitMessageTarget ?? isSubagentSessionKey(attempt.sessionKey),
    agentId,
    modelProvider: attempt.provider ?? "",
    modelId: attempt.modelId ?? "",
  });
  const bearerSession = `${agentId}\0${context.sessionKey}`;
  const excluded = [...(excludedTools ?? []), ...(attempt.disableMessageTool ? ["message"] : [])];
  if (excluded.length) {
    context.excludedToolNames = excluded;
  }
  const hostOwned = new Set(hostOwnedTools?.map(normalizeToolPolicyName));
  const store = attempt.toolAuthProfileStore ?? attempt.authProfileStore;
  const toolAuth = store && {
    agentDir: resolveRuntimeAuthProfileAgentDir(attempt.agentDir),
    store,
  };
  const releases: Array<() => void> = [];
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
    const projection = await prepareCliMcpToolProjection(run, {
      agentId,
      context,
      runtimeToolsAllowPolicy: attempt.toolsAllow ? [...attempt.toolsAllow] : undefined,
      defaultMediatedToolNames: hostOwnedTools,
      scope: {
        cfg: params.config,
        ...(toolAuth && { authProfileStore: store, authProfileStoreAgentDir: toolAuth.agentDir }),
      },
      forGrant,
      resolvePolicyTools: resolveMcpLoopbackPolicyTools,
      resolveScopedTools: resolveMcpLoopbackScopedTools,
    });
    assertActive();
    const tools = projection.tools.filter(
      (tool) =>
        !isAgentToolRunPolicyDenied(tool) &&
        (!isCoreCodingSurfaceToolName(tool.name) || hostOwned.has(tool.name)),
    );
    const { mcpGrant } = prepareCliMcpGrant(projection.params, {
      context,
      tools,
      promptBuildRestrictsTools: false,
      hostOwnedTools: hostOwnedTools ?? [],
      nativeAuthorityAllowed: false,
      projectNativeToolAuthority: undefined,
    });
    if (!mcpGrant) {
      releaseAll();
      return undefined;
    }
    const minted = await mintCliMcpClientGrant(projection.params, agentId, {
      ...mcpGrant,
      runtimeOwnerToken: runtime.ownerToken,
      turnAudience: projection.grantAudience,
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
    const reuse = issuedBearer !== undefined && idleBearers.get(bearerSession) === issuedBearer;
    const bearer = reuse ? issuedBearer : randomBytes(32).toString("hex");
    if (reuse) {
      idleBearers.delete(bearerSession);
    }
    if (
      !transferMcpLoopbackClientGrant({
        sourceToken: minted.grant.token,
        targetToken: bearer,
        runtimeOwnerToken: runtime.ownerToken,
      })
    ) {
      throw new Error("Harness MCP grant could not move onto the session bearer");
    }
    const toolSchema = buildMcpToolSchema(tools);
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
    let possibleSends = 0;
    const settle = () => (possibleSends = Math.max(0, possibleSends - 1));
    beginMcpLoopbackToolCallCapture({
      captureKey,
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
        if (resultContentSource === "network" || resultContentSource === "untrusted-memory") {
          observeToolOutcome({
            ctx: { onToolOutcome: attempt.onToolOutcome },
            toolName,
            resultContentSource,
            toolCallOrdinal: attempt.allocateToolOutcomeOrdinal?.(),
          });
        }
        facts.latestMcpConnectAction = readMcpConnectAction(result) ?? facts.latestMcpConnectAction;
        if (isMessagingToolDeliveryAction(toolName, args)) {
          recordMessagingResult(facts, messagingContext, attempt, call, result, isError);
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
      assertCurrent: assertActive,
    });
    if (!activated) {
      clearMcpLoopbackToolCallCapture(captureKey);
      throw new Error("Harness MCP grant is no longer valid for this Gateway runtime");
    }
    const turnCleanup = cleanup;
    let closed: Promise<HarnessToolLoopbackFacts> | undefined;
    const loopback: HarnessToolLoopback = Object.freeze({
      url: `http://127.0.0.1:${runtime.port}/mcp`,
      headers: Object.freeze({
        Authorization: `Bearer ${bearer}`,
        "x-openclaw-cli-capture-key": captureKey,
      }),
      bearer,
      toolNames: toolSchema.map((tool) => tool.name),
      catalogFingerprint: createHash("sha256").update(JSON.stringify(toolSchema)).digest("hex"),
      close: () => {
        if (closed) {
          return closed;
        }
        closed = (async () => {
          let idle = false;
          let fenced = false;
          try {
            idle = await waitForMcpLoopbackToolCallCaptureIdle(captureKey, {
              timeoutMs: CLI_MCP_DELIVERY_DRAIN_GRACE_MS,
            });
            if (!idle && possibleSends > 0) {
              facts.didSendViaMessagingTool = true;
            }
          } finally {
            try {
              try {
                fenced = deactivateMcpLoopbackClientGrantCapture({
                  token: bearer,
                  runtimeOwnerToken: runtime.ownerToken,
                  captureKey,
                });
              } finally {
                clearMcpLoopbackToolCallCapture(captureKey);
              }
            } finally {
              try {
                await turnCleanup();
              } finally {
                releaseAll();
              }
            }
          }
          if (idle && fenced && !params.signal?.aborted) {
            idleBearers.delete(bearerSession);
            idleBearers.set(bearerSession, bearer);
            const [oldest] = idleBearers.keys();
            if (idleBearers.size > MAX_IDLE_BEARERS && oldest !== undefined) {
              idleBearers.delete(oldest);
            }
          }
          return facts;
        })();
        return closed;
      },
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
    return;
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
}
