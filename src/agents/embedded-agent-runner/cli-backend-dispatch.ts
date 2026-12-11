// Subscription-auth callers opt into CLI latency to avoid metered direct-API passthrough.
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getCliSessionBinding,
  resolveCliTranscriptEndCheckpoint,
} from "../../config/sessions/cli-session-binding.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { onAgentEventForRun } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isExactToolAllowlist,
  exactToolAllowlist,
  exactToolAllowlistNames,
  ordinaryToolPolicyNames,
} from "../../shared/runtime-tool-allowlist.js";
import { resolvePreparedRunAdmission } from "../admitted-run-context.js";
import { resolveAgentRunCwd } from "../agent-scope.js";
import {
  cliBackendSupportsSessionFork,
  resolveCliRuntimeCanonicalProvider,
} from "../cli-backends.js";
import { claudeCliSessionTranscriptHasContent } from "../command/attempt-execution.helpers.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import { isToolResultError } from "../tool-result-error.js";
import { resolveEmbeddedCliBackendDispatchEligibilityAsync } from "./cli-backend-dispatch-eligibility.js";
import { createCliDispatchTranscriptRecorder } from "./cli-backend-dispatch-transcript.js";
import type { RunEmbeddedAgentInternalParams } from "./run/internal-params.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const log = createSubsystemLogger("agents/embedded-cli-dispatch");

type CliBackendDispatchParams = RunEmbeddedAgentInternalParams & {
  sessionTarget: SessionTranscriptRuntimeTarget;
};

export async function runEmbeddedAgentViaCliBackendIfEligible(
  params: CliBackendDispatchParams,
): Promise<EmbeddedAgentRunResult | undefined> {
  if (params.cliBackendDispatch !== "subscription-auth") {
    return undefined;
  }
  // The one-shot bridge cannot carry authenticated source-channel delivery
  // context; private source replies must stay with their embedded owner.
  if (params.sourceReplyDeliveryMode === "message_tool_only") {
    return undefined;
  }
  // The CLI runner needs the caller-owned transcript path or the caller's in-memory session;
  // runs without either stay on the passthrough where session targets are resolved internally.
  const sessionFile =
    params.sessionFile?.trim() ||
    (params.sessionManager ? `in-memory:${params.sessionManager.getSessionId()}` : undefined);
  if (!sessionFile) {
    return undefined;
  }
  // The CLI bridge supports only a named allowlist bounded by its loopback grant.
  // Other policies stay on the embedded path so dispatch cannot widen tool access.
  // A plugin's own tools and a caller output cap do not reach a CLI process either.
  if (
    params.disableTools ||
    params.modelRun ||
    params.runtimePluginToolGrant?.toolNames.length ||
    params.streamParams?.maxTokens !== undefined
  ) {
    return undefined;
  }
  // Only tools that may execute reach the CLI: a session fork lists every session tool but runs
  // only its own. An empty list is a tool-free run.
  const exact = isExactToolAllowlist(params.toolsAllow);
  const cap =
    params.toolsAllow &&
    (exact
      ? exactToolAllowlistNames(params.toolsAllow)
      : ordinaryToolPolicyNames(params.toolsAllow));
  const allowed =
    params.toolExecutionAllow?.filter(
      (tool) => !cap || cap.includes(exact ? tool.trim().toLowerCase() : tool),
    ) ?? cap;
  if (!allowed) {
    return undefined;
  }
  const names = exact
    ? allowed.map((name) => name.trim().toLowerCase())
    : allowed.map(normalizeToolPolicyName);
  if (names.some((name) => !name || name.includes("*"))) {
    return undefined;
  }
  const toolsAllow = [...new Set(names)];
  const eligibility = await resolveEmbeddedCliBackendDispatchEligibilityAsync(params);
  if (!eligibility) {
    return undefined;
  }
  const { runCliAgent } = await import("../cli-runner.runtime.js");
  const { cliBackendAcceptsAuthProfileForwarding, resolveCliExecutionAuthProfileId } =
    await import("../cli-execution-auth.js");
  const { config, agentDir } = params;
  const { storePath, expectedLifecycleRevision, expectedWriterRunId } = params.sessionTarget;
  // A run under another session's policy (a session fork) reads that session's permission
  // ceiling, sandbox and exec placement, as the CLI's grant takes them from the session entry.
  const policySessionKey =
    params.sandboxSessionKey && params.sandboxSessionKey !== params.sessionKey
      ? params.sandboxSessionKey
      : undefined;
  const policySessionEntry = policySessionKey
    ? await readSessionEntryReadOnlyInWorker({
        agentId: params.agentId,
        sessionKey: policySessionKey,
        storePath,
      })
    : undefined;
  // A session fork whose conversation ends on a reply of the source's native CLI session
  // branches that session there, so it reads the session's prompt cache; the source session is
  // never written. Otherwise, or when the native session file is gone, it starts a fresh CLI
  // session with the conversation as context.
  const sourceBinding =
    params.toolExecutionAllow &&
    params.sessionManager &&
    cliBackendSupportsSessionFork(eligibility.provider, config)
      ? getCliSessionBinding(policySessionEntry, eligibility.provider)
      : undefined;
  const resumeAt =
    sourceBinding &&
    resolveCliTranscriptEndCheckpoint(params.sessionManager!.getBranch(), sourceBinding);
  // The source's native session lives in its turns' cwd.
  const sourceCwd =
    policySessionEntry?.spawnedCwd?.trim() ||
    (config && params.agentId ? resolveAgentRunCwd(config, params.agentId) : undefined);
  const nativeFork =
    sourceBinding &&
    resumeAt &&
    (await claudeCliSessionTranscriptHasContent({
      sessionId: sourceBinding.sessionId,
      workspaceDir: sourceCwd ?? params.workspaceDir,
    }))
      ? { binding: sourceBinding, resumeAt }
      : undefined;
  // The CLI uses the account order the session's own turns use: a native fork keeps its source's
  // account, and a fresh session takes the account new CLI sessions select.
  const authProfileId =
    config &&
    agentDir &&
    cliBackendAcceptsAuthProfileForwarding({
      provider: eligibility.provider,
      config,
      agentId: params.agentId,
    })
      ? await resolveCliExecutionAuthProfileId({
          cliExecutionProvider: eligibility.provider,
          authProfileProvider: params.provider ?? eligibility.provider,
          config,
          agentDir,
          selected: { authProfileId: params.authProfileId },
          ...(nativeFork ? { sessionBinding: nativeFork.binding } : {}),
        })
      : params.authProfileId;
  const admittedRunContext = await resolvePreparedRunAdmission({
    runId: params.runId,
    runtimeKind: "embedded",
    admittedRunContext: params.admittedRunContext,
    preparedRunAdmission: params.preparedRunAdmission,
  });
  // A native fork lists the source session's tools, so its request prefix matches the session's
  // turns, and runs only its own: the Gateway grant refuses other tools and every native tool.
  // A fresh session lists only the granted loopback tools; native tools, message sends, and
  // user/plugin MCP servers remain unavailable.
  const toolSurface = nativeFork
    ? {
        controlOperation: "fork" as const,
        cliSessionId: nativeFork.binding.sessionId,
        cliSessionBinding: nativeFork.binding,
        forkCliSessionOnResume: true,
        cliSessionResumeAt: nativeFork.resumeAt,
        toolExecutionAllow: toolsAllow,
        ...(exact && { toolsAllow: exactToolAllowlist(toolsAllow) }),
        cwd: sourceCwd,
      }
    : {
        ...(exact
          ? { toolsAllow: exactToolAllowlist(toolsAllow) }
          : { cliToolAvailability: { native: [], openClaw: toolsAllow } }),
        // No implicit message sends without an explicit target.
        requireExplicitMessageTarget: true,
      };
  const onAgentToolResult = params.onAgentToolResult;
  // Durable turns mirror CLI output for transcript readers and timeout salvage.
  // Detached runs may borrow the identity without owning its transcript.
  const transcript =
    params.sessionManager || params.sessionPersistence === "detached"
      ? undefined
      : createCliDispatchTranscriptRecorder({
          ...params,
          storePath,
          sessionFile,
          provider: eligibility.provider,
          cwd: params.cwd ?? params.workspaceDir,
          expectedLifecycleRevision,
          expectedWriterRunId,
        });
  // Match native embedded tool names and soft-error signals after CLI transport decoding.
  const unsubscribe = onAgentEventForRun(params.runId, (evt) => {
    if (evt.stream === "assistant" && typeof evt.data.text === "string") {
      transcript?.noteAssistantText(evt.data.text);
      return;
    }
    if (evt.stream !== "tool") {
      return;
    }
    const phase = evt.data.phase;
    if (phase !== "start" && phase !== "result") {
      return;
    }
    const rawName = typeof evt.data.name === "string" ? evt.data.name : "";
    if (!rawName) {
      return;
    }
    const toolName = normalizeToolPolicyName(stripOpenClawMcpToolPrefix(rawName));
    const toolCallId = typeof evt.data.toolCallId === "string" ? evt.data.toolCallId : undefined;
    if (phase === "start") {
      transcript?.noteToolEvent({
        phase,
        toolName,
        toolCallId,
        args: isRecord(evt.data.args) ? evt.data.args : undefined,
      });
      return;
    }
    const isError = evt.data.isError === true || isToolResultError(evt.data.result);
    const { resultContentSource } = evt.data;
    transcript?.noteToolEvent({
      phase,
      toolName,
      toolCallId,
      result: evt.data.result,
      isError,
      ...(resultContentSource === "network" || resultContentSource === "untrusted-memory"
        ? { resultContentSource }
        : {}),
    });
    onAgentToolResult?.({
      toolName,
      result: evt.data.result,
      isError,
    });
  });
  // Timeout salvage reads before the killed CLI child settles; flush on abort.
  const flushOnAbort = () => transcript?.flushAssistantSnapshot();
  params.abortSignal?.addEventListener("abort", flushOnAbort, { once: true });
  // Match native post-admission lifecycle and watchdog activation.
  log.info(
    `dispatching embedded run through CLI backend: runId=${params.runId} provider=${eligibility.provider} model=${params.model ?? ""} nativeFork=${nativeFork !== undefined}`,
  );
  let finalAssistantText: string | undefined;
  try {
    await params.onExecutionStarted?.(
      params.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: params.lifecycleGeneration }
        : undefined,
    );
    const result = await runCliAgent({
      admittedRunContext,
      sessionManager: params.sessionManager,
      cliForkHistorySource: params.sessionForkRequest?.cliHistorySource,
      disableTrajectory: params.disableTrajectory,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionTarget: params.sessionTarget,
      expectedLifecycleRevision,
      expectedWriterRunId,
      chatType: params.chatType,
      agentId: params.agentId,
      storePath,
      trigger: params.trigger,
      sessionFile,
      workspaceDir: params.workspaceDir,
      agentDir: params.agentDir,
      config: params.config,
      prompt: params.prompt,
      imagePrompt: params.prompt,
      images: params.images,
      imageOrder: params.imageOrder,
      media: params.media,
      provider: eligibility.provider,
      model: params.model,
      // A runtime alias (a session fork's `claude-cli` turn model) names the model its turns
      // name, so the fork's system prompt matches theirs.
      ...(params.requestedRouteResolution === "resolved" && params.provider && params.model
        ? {
            requesterModel: {
              provider:
                resolveCliRuntimeCanonicalProvider({ runtime: params.provider, config }) ??
                params.provider,
              model: params.model,
            },
          }
        : {}),
      authProfileId,
      modelHasVision: params.modelHasVision,
      contextWindow: params.contextWindow,
      thinkLevel: params.thinkLevel,
      fastMode: params.fastMode,
      fastModeStartedAtMs: params.fastModeStartedAtMs,
      fastModeAutoOnSeconds: params.fastModeAutoOnSeconds,
      timeoutMs: params.timeoutMs,
      runTimeoutOverrideMs: params.runTimeoutOverrideMs ?? params.timeoutMs,
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration,
      lane: params.lane,
      extraSystemPrompt: params.extraSystemPrompt,
      messageChannel: params.messageChannel,
      messageProvider: params.messageProvider,
      // The requester and policy the embedded run would check its tools against.
      ...(policySessionKey ? { runtimePolicySessionKey: policySessionKey } : {}),
      ...(policySessionEntry ? { sessionEntry: policySessionEntry } : {}),
      agentAccountId: params.agentAccountId,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      senderIsOwner: params.senderIsOwner,
      inputProvenance: params.inputProvenance,
      bootstrapContextMode: params.bootstrapContextMode,
      bootstrapContextRunKind: params.bootstrapContextRunKind,
      abortSignal: params.abortSignal,
      onBlockReply: params.onBlockReply,
      onPartialReply: params.onPartialReply,
      onExecutionPhase: params.onExecutionPhase,
      onToolResultTaint: transcript?.noteToolResultTaint,
      ...toolSurface,
      // One-shot helper run: fresh CLI process and no warm live session left behind.
      disableCliLiveSession: true,
      cleanupCliLiveSessionOnRunEnd: true,
      runtimeFactsInTurn: true,
      cleanupBundleMcpOnRunEnd: params.cleanupBundleMcpOnRunEnd,
    });
    finalAssistantText = result.payloads?.find(
      (payload) => payload.isReasoning !== true && typeof payload.text === "string",
    )?.text;
    // A one-shot dispatch has no session owner for a returned CLI binding.
    const agentMeta = result.meta.agentMeta;
    if (!agentMeta?.cliSessionBinding && agentMeta?.clearCliSessionBinding !== true) {
      return result;
    }
    return {
      ...result,
      meta: {
        ...result.meta,
        agentMeta: {
          ...agentMeta,
          cliSessionBinding: undefined,
          clearCliSessionBinding: undefined,
        },
      },
    };
  } finally {
    params.abortSignal?.removeEventListener("abort", flushOnAbort);
    unsubscribe();
    // Flush before the promise settles: timeout salvage reads the session
    // file as soon as the caller observes the rejection.
    await transcript?.finalize(finalAssistantText);
  }
}
