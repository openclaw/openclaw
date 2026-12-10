// One harness turn's OpenClaw tools, served over the Gateway MCP loopback.
import { createHash, randomBytes } from "node:crypto";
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
import { classifyMessagingToolResult } from "../embedded-agent-message-tool-result.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging-extraction.js";
import { isMessagingToolDeliveryAction } from "../embedded-agent-messaging.js";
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
const BEARER_PATTERN = /^[0-9a-f]{64}$/u;
// The open loopback that owns each capture key; a stable bearer reuses the key across turns.
const captureOwners = new Map<string, object>();
// The agent session each core-minted bearer was issued to: a bearer serves only that session.
const bearerSessions = new Map<string, string>();

/** Delivery evidence from the turn's loopback tool calls, for the harness attempt result. */
type HarnessToolLoopbackFacts = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts & {
    toolCallCount: number;
    acceptedSessionSpawns: AcceptedSessionSpawn[];
    successfulCronAdds: number;
    sourceReplyDelivered?: true;
    didDeliverSourceReplyViaMessageTool?: true;
  };

export type HarnessToolLoopbackOptions = Readonly<{
  /**
   * A stable 64-hex bearer the native runtime keeps across turns (its MCP config is
   * fixed at launch). Each turn's grant moves onto it; omit for a fresh one.
   */
  bearer?: string;
  /** OpenClaw coding tools (such as exec and process) the loopback serves instead of the runtime. */
  hostOwnedTools?: readonly string[];
  /** Tools this runtime cannot honor: the Gateway neither lists nor runs them. */
  excludedTools?: readonly string[];
}>;

export type HarnessToolLoopback = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  bearer: string;
  toolNames: readonly string[];
  /** Changes when the served tool catalog changes; a runtime that caches tools must reconnect. */
  catalogFingerprint: string;
  /** Waits for in-flight calls, revokes the grant and returns the turn's delivery facts. */
  close: () => Promise<HarnessToolLoopbackFacts>;
}>;

/**
 * Mint, bind, transfer and activate one turn's loopback grant, the way the CLI runner
 * does for its MCP children, and collect the turn's delivery facts from the capture.
 */
export async function openHarnessToolLoopback(params: {
  attempt: AgentHarnessHostAttempt;
  config: OpenClawConfig | undefined;
  assertActive: () => void;
  signal: AbortSignal | undefined;
  /** The attempt's question-answer authority, so `ask_user` answers bind as in-process. */
  questionAnswerAuthority?: ReturnType<typeof resolveAgentQuestionAnswerAuthority>;
  options?: HarnessToolLoopbackOptions;
}): Promise<HarnessToolLoopback | undefined> {
  const { attempt, assertActive, options = {} } = params;
  const agentId = attempt.agentId?.trim();
  if (attempt.disableTools === true || !agentId || !attempt.sessionKey || !params.config) {
    return undefined;
  }
  if (options.bearer !== undefined && !BEARER_PATTERN.test(options.bearer)) {
    throw new Error("Harness tool loopback bearer must be 64 lowercase hex characters");
  }
  const bearerSession = `${agentId}\0${attempt.sessionKey}`;
  if (options.bearer !== undefined && bearerSessions.get(options.bearer) !== bearerSession) {
    throw new Error("Harness tool loopback bearer was not issued to this session");
  }
  const runtime = await startCliMcpLoopbackRuntime();
  assertActive();
  // Reply-run field names, as tool-authority.runtime.ts maps an attempt: without the policy
  // session key the message tool misses its turn capability. The grant helpers read only the
  // fields mapped here; the CLI-only ones (CLI session ids, process state) stay unset.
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
  if (options.excludedTools?.length) {
    context.excludedToolNames = [...options.excludedTools];
  }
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
      defaultMediatedToolNames: options.hostOwnedTools,
      scope: { cfg: params.config },
      forGrant,
      resolvePolicyTools: resolveMcpLoopbackPolicyTools,
      resolveScopedTools: resolveMcpLoopbackScopedTools,
    });
    assertActive();
    // As on the CLI runner: a tool the run policy denies is not authority. The rest are this
    // grant's exact allowlist, host-owned coding tools included.
    const tools = projection.tools.filter((tool) => !isAgentToolRunPolicyDenied(tool));
    const { mcpGrant } = prepareCliMcpGrant(projection.params, {
      context,
      tools,
      promptBuildRestrictsTools: false,
      hostOwnedTools: options.hostOwnedTools ?? [],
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
    });
    cleanup = minted.cleanup;
    const { admittedRunContext } = projection.params;
    if (
      !bindMcpLoopbackClientGrantAdmission({
        token: minted.grant.token,
        runtimeOwnerToken: runtime.ownerToken,
        admittedRunContext,
        ...(attempt.skillsSnapshot?.resolvedSkills?.length
          ? { skillsSnapshot: attempt.skillsSnapshot }
          : {}),
      })
    ) {
      throw new Error("Harness MCP grant is no longer valid for this admitted run");
    }
    const bearer = options.bearer ?? randomBytes(32).toString("hex");
    if (
      !transferMcpLoopbackClientGrant({
        sourceToken: minted.grant.token,
        targetToken: bearer,
        runtimeOwnerToken: runtime.ownerToken,
      })
    ) {
      throw new Error("Harness MCP grant could not move onto the session bearer");
    }
    bearerSessions.set(bearer, bearerSession);
    const toolSchema = buildMcpToolSchema(tools);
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
    const owner = {};
    captureOwners.set(captureKey, owner);
    let inFlightDeliveries = 0;
    beginMcpLoopbackToolCallCapture({
      captureKey,
      onToolCallStart: ({ toolName, args }) => {
        facts.toolCallCount += 1;
        if (isMessagingToolDeliveryAction(toolName, args)) {
          inFlightDeliveries += 1;
        }
      },
      onToolCallResult: (call) => {
        const { toolName, args } = call;
        const result = "result" in call ? call.result : undefined;
        const isError = call.outcome !== "completed";
        if (isMessagingToolDeliveryAction(toolName, args)) {
          inFlightDeliveries = Math.max(0, inFlightDeliveries - 1);
          recordMessagingResult(facts, messagingContext, attempt, call, result, isError);
        }
        if (!isError) {
          recordAgentHarnessToolResultMedia({ facts, toolName, result });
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
      userTurnEntryId: attempt.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId,
      assertCurrent: assertActive,
    });
    if (!activated) {
      if (captureOwners.get(captureKey) === owner) {
        captureOwners.delete(captureKey);
      }
      clearMcpLoopbackToolCallCapture(captureKey);
      throw new Error("Harness MCP grant is no longer valid for this Gateway runtime");
    }
    const turnCleanup = cleanup;
    let closed: Promise<HarnessToolLoopbackFacts> | undefined;
    return Object.freeze({
      url: `http://127.0.0.1:${runtime.port}/mcp`,
      headers: Object.freeze({
        Authorization: `Bearer ${bearer}`,
        "x-openclaw-cli-capture-key": captureKey,
      }),
      bearer,
      toolNames: toolSchema.map((tool) => tool.name),
      catalogFingerprint: createHash("sha256").update(JSON.stringify(toolSchema)).digest("hex"),
      close: () =>
        (closed ??= (async () => {
          try {
            const idle = await waitForMcpLoopbackToolCallCaptureIdle(captureKey, {
              timeoutMs: CLI_MCP_DELIVERY_DRAIN_GRACE_MS,
            });
            // As on the CLI runner: a send still in flight may have reached the channel, so a
            // retry must not repeat it.
            if (!idle && inFlightDeliveries > 0) {
              facts.didSendViaMessagingTool = true;
            }
          } finally {
            // A later turn on the same bearer owns the key now: leave its capture alone.
            if (captureOwners.get(captureKey) === owner) {
              captureOwners.delete(captureKey);
              // Fence the grant before dropping the observers, as the CLI runner does.
              try {
                deactivateMcpLoopbackClientGrantCapture({
                  token: bearer,
                  runtimeOwnerToken: runtime.ownerToken,
                  captureKey,
                });
              } finally {
                clearMcpLoopbackToolCallCapture(captureKey);
              }
            }
            await turnCleanup();
            releaseAll();
          }
          // The capture is cleared, so nothing writes these lists any more. Never
          // structuredClone them: reply dedupe reads a symbol key on each target.
          return facts;
        })()),
    });
  } catch (error) {
    await cleanup?.();
    releaseAll();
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
  // The CLI runner's rules, so both count a send the same way.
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
