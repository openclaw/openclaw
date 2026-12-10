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
// The open loopback that owns each capture key; a stable bearer reuses the key across turns.
const captureOwners = new Map<string, object>();
// Each agent session's current core-minted bearer: a bearer serves only that session.
const sessionBearers = new Map<string, string>();
// Each agent session's last closing turn (one per session): the next turn waits for its drain.
const sessionClosing = new Map<string, Promise<unknown>>();

/** Delivery evidence from the turn's loopback tool calls, for the harness attempt result. */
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
  /**
   * The bearer core gave this session last turn, which the native runtime keeps (its MCP
   * config is fixed at launch). Each turn's grant moves onto it. Core serves a fresh one
   * instead when it retired that bearer or never issued it to this session; the runtime
   * must then reconnect with the new one.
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
  /** The tools this turn's grant allows; the Gateway also lists others as refused. */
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
  /** The host's captured snapshot and gated user-turn entry, not the mutable attempt's. */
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
  // Keyed by the canonical session, so an alias of the same session shares its bearer.
  const bearerSession = `${agentId}\0${context.sessionKey}`;
  // As the in-process tool surface does, a run whose own delivery owns the reply gets no message.
  const excluded = [...(excludedTools ?? []), ...(attempt.disableMessageTool ? ["message"] : [])];
  if (excluded.length) {
    context.excludedToolNames = excluded;
  }
  const hostOwned = new Set(hostOwnedTools?.map(normalizeToolPolicyName));
  // The tool auth the CLI runner gives its loopback grant, so tools see the same profiles.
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
    // As on the CLI runner: a tool the run policy denies is not authority. The rest are this
    // grant's exact allowlist; an exact grant serves a coding tool as the Gateway's own, so
    // only the host-owned ones stay.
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
    // A closing turn's drain decides whether its bearer lives on: wait for it.
    await sessionClosing.get(bearerSession)?.catch(() => undefined);
    assertActive();
    // No await from here to the transfer: a retired or foreign bearer is never reused.
    const bearer =
      issuedBearer !== undefined && sessionBearers.get(bearerSession) === issuedBearer
        ? issuedBearer
        : randomBytes(32).toString("hex");
    if (
      !transferMcpLoopbackClientGrant({
        sourceToken: minted.grant.token,
        targetToken: bearer,
        runtimeOwnerToken: runtime.ownerToken,
      })
    ) {
      throw new Error("Harness MCP grant could not move onto the session bearer");
    }
    sessionBearers.set(bearerSession, bearer);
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
    // As on the CLI runner: unparsed requests and messaging-tool calls by name, so a send
    // whose arguments a hook rewrote still counts.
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
      if (captureOwners.get(captureKey) === owner) {
        captureOwners.delete(captureKey);
      }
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
        const closing = (closed = (async () => {
          try {
            // A later turn on the same bearer owns the key now: its calls are not ours to wait on.
            const idle =
              captureOwners.get(captureKey) === owner &&
              (await waitForMcpLoopbackToolCallCaptureIdle(captureKey, {
                timeoutMs: CLI_MCP_DELIVERY_DRAIN_GRACE_MS,
              }));
            // A call that outlived the drain must not finish under the next turn's grant.
            if (
              !idle &&
              captureOwners.get(captureKey) === owner &&
              sessionBearers.get(bearerSession) === bearer
            ) {
              sessionBearers.delete(bearerSession);
            }
            // As on the CLI runner: a send still in flight may have reached the channel, so a
            // retry must not repeat it.
            if (!idle && possibleSends > 0) {
              facts.didSendViaMessagingTool = true;
            }
          } finally {
            try {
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
            } finally {
              try {
                await turnCleanup();
              } finally {
                releaseAll();
              }
            }
          }
          // The capture is cleared, so nothing writes these lists any more. Never
          // structuredClone them: reply dedupe reads a symbol key on each target.
          return facts;
        })());
        sessionClosing.set(bearerSession, closing);
        return closing;
      },
    });
    // An aborted or closed host revokes the grant even if the runtime never calls close().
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
