import os from "node:os";
import { getSupportedThinkingLevels } from "@openclaw/ai/internal/runtime";
import { projectSessionEntryMessage } from "../../packages/agent-core/src/harness/session/session.js";
import type { WorkerToolSurface } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerModelObserver } from "../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import type { WorkerTurnAdmissionParams } from "../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import { toToolDefinitions } from "../agents/agent-tool-definition-adapter.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { wrapToolWithAbortSignal } from "../agents/agent-tools.abort.js";
import type { HookContext } from "../agents/agent-tools.before-tool-call.types.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.wrapper.js";
import { projectMemoryFlushTools } from "../agents/agent-tools.memory-flush.js";
import type { ExecToolDefaults } from "../agents/bash-tools.exec-types.js";
import { readCodeModeSkill } from "../agents/code-mode-skills.js";
import { disposeAllCodeModeRuns } from "../agents/code-mode-state.js";
import { createNativeModelOwnedRuntimeModel } from "../agents/defaults.js";
import {
  hasCompletedMessagingToolDeliveryEvidence,
  hasVisibleCommittedMessagingToolDeliveryEvidence,
} from "../agents/embedded-agent-runner/delivery-evidence.js";
import { classifyAssistantTurn } from "../agents/embedded-agent-runner/run/incomplete-turn-classification.js";
import {
  buildOutputLimitNoticeText,
  canContinueSettledTranscript,
  isEmptyLengthStop,
  resolveReplyAfterFailedModelStep,
  resolveSettledToolBatchEvidence,
  isSettledTurnCutOffByLengthLimit,
  resolveSettledToolTerminalContinuation,
} from "../agents/embedded-agent-runner/run/incomplete-turn-recovery.js";
import {
  OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT,
  resolveIncompleteTurnPayloadText,
} from "../agents/embedded-agent-runner/run/incomplete-turn-resolution.js";
import { buildRuntimeContextCustomMessage } from "../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { readSubscriptionCompletionEvidence } from "../agents/embedded-agent-runner/run/subscription-completion-evidence.js";
import { isTruncatedPartialReply } from "../agents/embedded-agent-runner/run/terminal-notices.js";
import { subscribeEmbeddedAgentSession } from "../agents/embedded-agent-subscribe.js";
import { recordModelFallbackStop } from "../agents/failover-error.js";
import type { PreparedGitHubToolEnvironment } from "../agents/github-tool-identity.types.js";
import { EmptySettledTurnFinalizationError } from "../agents/harness/settled-turn-finalization-outcome.js";
import { assertSettledTurnFinalizationResult } from "../agents/harness/settled-turn-finalization-result.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../agents/harness/tool-surface-runtime.js";
import { projectRuntimeContextFragments } from "../agents/internal-runtime-context.js";
import { isEchoedAssistantMessage } from "../agents/recovery-nudge-text.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
  resolveReplyCompletion,
} from "../agents/reply-completion.js";
import type { ReplyExpectation } from "../agents/reply-completion.types.js";
import { buildExecutionHostRuntimeFacts } from "../agents/runtime-execution-facts.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { AuthStorage } from "../agents/sessions/auth-storage.core.js";
import { convertToLlm } from "../agents/sessions/messages.js";
import { ModelRegistry } from "../agents/sessions/model-registry.core.js";
import { DefaultResourceLoader } from "../agents/sessions/resource-loader.js";
import { createAgentSession } from "../agents/sessions/sdk.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { SettingsManager } from "../agents/sessions/settings-manager.js";
import { resolveRuntimeShell } from "../agents/shell-utils.js";
import { resolveSystemPromptRepoRoot } from "../agents/system-prompt-params.js";
import { completeSystemPromptRuntime } from "../agents/system-prompt-runtime.js";
import { collectReplaySafeToolNames } from "../agents/tool-replay-safety.js";
import { wrapToolWithGatewayCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { getMachineDisplayName } from "../infra/machine-name.js";
import { resolveRuntimeOsLabel } from "../infra/os-summary.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { toAgentStoreSessionKey } from "../routing/session-key.js";
import { createDeferredCore } from "../shared/deferred.js";
import { materializeSkillResources } from "../skills/runtime/resources.js";
import { createWorkerBrowserToolRuntime, type WorkerBrowserRuntime } from "./browser-runtime.js";
import { createWorkerComputerTool } from "./computer-runtime.js";
import { createWorkerLiveRuntime, type WorkerLiveClient } from "./embedded-agent-live.runtime.js";
import {
  runSteerableWorkerPrompt,
  type WorkerTurnSteeringSource,
} from "./embedded-agent-steering.js";
import {
  createWorkerTranscriptRuntime,
  toWorkerInferenceContext,
  type WorkerTranscriptClient,
} from "./embedded-agent-transcript.runtime.js";
import type { createWorkerInferenceStreamAdapter } from "./inference-stream.runtime.js";
import type { WorkerLaunchPlan } from "./launch-descriptor.js";
import { createNativeInferenceStreamGuard } from "./native-inference-stream.js";
import type { NativeRuntimeResolved } from "./native-runtime.js";
import type { NodeExecutionContext } from "./node-execution-context.js";
import { WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE } from "./transcript-message.js";
import { createWorkerGatewayToolProxies } from "./worker-gateway-tools.js";
import { createWorkerLocalMcpTool, type WorkerLocalMcpCall } from "./worker-local-mcp.js";
import { createWorkerPlacementTools, WORKER_TOOL_CONFIG } from "./worker-placement-tools.js";
import type {
  WorkerCutoffOutcome,
  WorkerMissingAnswer,
  WorkerToolFailureEvidence,
  WorkerTurnTerminalEvidence,
} from "./worker-process-protocol.js";
import { logWorkerStartupPhase } from "./worker-startup-timing.js";
import { projectWorkerToolFailureEvidence } from "./worker-tool-failure-evidence.js";

function toWorkerAgentError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback, { cause: value });
}

type RunWorkerEmbeddedTurnParams = Omit<
  WorkerLaunchPlan["assignment"],
  | "workspaceDir"
  | "github"
  | "transcript"
  | "liveEvents"
  | "computer"
  | "toolAuthority"
  | "inference"
> & {
  cwd: string;
  workerContainmentRoot: string;
  stateDir: string;
  github?: PreparedGitHubToolEnvironment;
  nodeExecution?: NodeExecutionContext;
  sessionId: string;
  sessionKey: string;
  observeToolAttempts?: boolean;
  admitToolCall?: HookContext["admitToolCall"];
  inference: { stream: ReturnType<typeof createWorkerInferenceStreamAdapter> };
  nativeInference?: NativeRuntimeResolved;
  observeModel?: WorkerModelObserver;
  transcript: WorkerTranscriptClient;
  live: WorkerLiveClient;
  gatewayTools: Parameters<typeof createWorkerGatewayToolProxies>[1];
  toolSurface: WorkerToolSurface;
  allowedToolNames: readonly string[];
  mcpTools?: WorkerLaunchPlan["assignment"]["toolAuthority"]["mcpTools"];
  localMcp?: WorkerLocalMcpCall;
  execAuthority: WorkerLaunchPlan["assignment"]["toolAuthority"]["exec"];
  createApprovalTransport?: ExecToolDefaults["createApprovalTransport"];
  browserRuntime?: WorkerBrowserRuntime;
  computer?: Omit<Parameters<typeof createWorkerComputerTool>[0], "runId" | "registerRunCleanup">;
  signal?: AbortSignal;
  admitTurn?: (
    event: Omit<WorkerTurnAdmissionParams, "runEpoch">,
    onWritten: () => void,
  ) => Promise<false | { replyExpectation?: ReplyExpectation }>;
  steering?: WorkerTurnSteeringSource;
  /** Receives the terminal facts the Gateway presents with its shared notices. */
  onTerminalEvidence?: (evidence: WorkerTurnTerminalEvidence) => void;
};

export async function prepareWorkerEmbeddedTurn(
  params: Pick<
    RunWorkerEmbeddedTurnParams,
    "skillResources" | "signal" | "sessionId" | "cwd" | "systemPrompt"
  >,
) {
  logWorkerStartupPhase("preparation-start");
  logWorkerStartupPhase("skills-start");
  const resources = params.skillResources
    ? materializeSkillResources(params.skillResources, () => params.signal?.throwIfAborted(), {
        sessionId: params.sessionId,
        workspaceDir: params.cwd,
        onPhase: (phase) => logWorkerStartupPhase(`skills-${phase}`),
      })
    : Promise.resolve(undefined);
  try {
    logWorkerStartupPhase("host-facts-start");
    const [materialized, host, shell, repoRoot] = await Promise.all([
      resources.then((value) => {
        logWorkerStartupPhase("skills-ready");
        return value;
      }),
      getMachineDisplayName().then((value) => {
        logWorkerStartupPhase("host-name-ready");
        return value;
      }),
      resolveRuntimeShell().then((value) => {
        logWorkerStartupPhase("host-shell-ready");
        return value;
      }),
      resolveSystemPromptRepoRoot({ workspaceDir: params.cwd, cwd: params.cwd }).then((value) => {
        logWorkerStartupPhase("host-repo-ready");
        return value;
      }),
    ]);
    logWorkerStartupPhase("host-os-start");
    const runtimeOs = resolveRuntimeOsLabel();
    logWorkerStartupPhase("host-facts-ready");
    const prepared = {
      resources: materialized,
      systemPrompt: completeSystemPromptRuntime(params.systemPrompt ?? "", {
        host,
        os: runtimeOs,
        arch: os.arch(),
        node: process.version,
        shell,
        repoRoot,
      }),
    };
    logWorkerStartupPhase("preparation-ready");
    return prepared;
  } catch (error) {
    await resources.then(
      (value) => value?.cleanup(),
      () => {},
    );
    throw error;
  }
}

export async function runWorkerEmbeddedTurn(
  params: RunWorkerEmbeddedTurnParams,
  preparation?: Awaited<ReturnType<typeof prepareWorkerEmbeddedTurn>>,
): Promise<void> {
  logWorkerStartupPhase("embedded-turn-start");
  const { resources, systemPrompt } = preparation ?? (await prepareWorkerEmbeddedTurn(params));
  try {
    const browserAuthorized = params.allowedToolNames.includes("browser");
    if (browserAuthorized !== (params.browser !== undefined)) {
      throw new Error("Worker Browser authority and launch descriptor must be provided together.");
    }
    if (params.allowedToolNames.includes("computer") !== (params.computer !== undefined)) {
      throw new Error("Worker computer authority and launch descriptor must be provided together.");
    }
    if (params.operationalRunInstance.runId !== params.runId) {
      throw new Error("worker operational run instance disagrees with the admitted turn");
    }
    const toolSurface = resources
      ? {
          ...params.toolSurface,
          presentation: {
            ...params.toolSurface.presentation,
            skills: params.toolSurface.presentation.skills?.map((skill) =>
              Object.assign({}, skill, { location: resources.rewriteReferences(skill.location) }),
            ),
          },
        }
      : params.toolSurface;
    const model =
      params.nativeInference?.model ??
      createNativeModelOwnedRuntimeModel({
        provider: params.modelRef.provider,
        modelId: params.modelRef.model,
      });
    if (!params.nativeInference) {
      model.contextWindow = toolSurface.policy.modelContextWindowTokens ?? model.contextWindow;
      if (toolSurface.policy.modelHasVision !== undefined) {
        model.input = toolSurface.policy.modelHasVision ? ["text", "image"] : ["text"];
      }
    }
    const requestedReasoning = params.inferenceOptions?.reasoning;
    if (params.nativeInference && requestedReasoning === "adaptive") {
      throw new Error("Adaptive thinking is not supported by runtime-local worker inference");
    }
    const thinkingLevel = params.nativeInference
      ? requestedReasoning === "adaptive"
        ? "off"
        : (requestedReasoning ?? "off")
      : "medium";
    if (params.nativeInference && !getSupportedThinkingLevels(model).includes(thinkingLevel)) {
      throw new Error("Requested thinking level is not supported by the node-local model");
    }
    if (
      params.nativeInference &&
      ((params.inferenceOptions?.maxTokens !== undefined &&
        params.inferenceOptions.maxTokens !== model.maxTokens) ||
        Object.values(params.inferenceOptions?.thinkingBudgets ?? {}).some(
          (budget) => budget !== undefined && budget > model.maxTokens,
        ))
    ) {
      throw new Error("Worker inference options exceed or override the node-local model budget");
    }
    logWorkerStartupPhase("session-state-start");
    const authStorage = AuthStorage.inMemory({});
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: params.cwd,
      agentDir: params.stateDir,
    });
    const baseSessionManager = SessionManager.inMemory(params.cwd);
    for (const message of params.initialMessages ?? []) {
      await baseSessionManager.appendMessageAsync(structuredClone(message));
    }

    let recoveryInstruction: string | undefined;
    const transcriptRuntime = createWorkerTranscriptRuntime(params.transcript, params.signal);
    const sessionManager = guardSessionManager(baseSessionManager, {
      contextWindowTokens: params.nativeInference
        ? model.contextWindow
        : toolSurface.policy.modelContextWindowTokens,
      suppressNextUserMessagePersistence: params.suppressPromptTranscript,
      onMessagePersisted(message) {
        if (!isEchoedAssistantMessage(message, recoveryInstruction)) {
          transcriptRuntime.onMessagePersisted(message);
        }
      },
    });
    const appendCustomMessage = sessionManager.appendCustomMessageEntryAsync.bind(sessionManager);
    sessionManager.appendCustomMessageEntryAsync = async (
      customType,
      content,
      display,
      details,
    ) => {
      const entryId = await appendCustomMessage(customType, content, display, details);
      if (!entryId) {
        return entryId;
      }
      const entry = sessionManager.getEntry(entryId);
      const message = entry && projectSessionEntryMessage(entry);
      if (!message) {
        throw new Error("Worker custom message was not committed");
      }
      transcriptRuntime.onMessagePersisted(message);
      return entryId;
    };
    logWorkerStartupPhase("session-state-ready");

    const allowedToolNameSet = new Set<string>(params.allowedToolNames);
    const placementToolNames = new Set(
      toolSurface.tools
        .filter((entry) => entry.execution === "placement")
        .map((entry) => entry.definition.name),
    );
    for (const name of placementToolNames) {
      if (!allowedToolNameSet.has(name)) {
        throw new Error(`Worker tool surface exceeds launch authority: ${name}`);
      }
    }
    const activeToolNames = new Set(toolSurface.tools.map(({ definition }) => definition.name));
    logWorkerStartupPhase("prompt-assembly-start");
    const preparedPrompt = resources?.rewriteReferences(systemPrompt) ?? systemPrompt;
    logWorkerStartupPhase("prompt-assembly-ready");
    logWorkerStartupPhase("agent-session-start");
    const { session } = await createAgentSession({
      systemPrompt: preparedPrompt,
      cwd: params.cwd,
      modelRegistry,
      model,
      thinkingLevel,
      tools: [],
      customTools: [],
      sessionManager,
      settingsManager,
      resourceLoader,
      withSessionWriteSettlement: transcriptRuntime.withSessionWriteSettlement,
      toolRepeatPolicy: { enabled: toolSurface.policy.toolRepeatGuard !== false },
    });
    logWorkerStartupPhase("agent-session-ready");
    using sessionCleanup = new DisposableStack();
    sessionCleanup.defer(() => session.dispose());
    const content =
      typeof params.prompt === "string"
        ? [{ type: "text" as const, text: params.prompt }]
        : [...params.prompt];
    if (resources) {
      for (const [index, part] of content.entries()) {
        if (part.type === "text") {
          content[index] = { ...part, text: resources.rewriteReferences(part.text) };
        }
      }
    }
    params.signal?.throwIfAborted();
    let turnAdmission: Promise<false | { replyExpectation?: ReplyExpectation }> = Promise.resolve(
      {},
    );
    if (params.admitTurn) {
      const history = toWorkerInferenceContext({
        messages: convertToLlm(session.agent.state.messages),
      });
      if (history.kind !== "complete") {
        throw new Error(WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE);
      }
      const written = createDeferredCore();
      const releasePreparation = () => written.resolve();
      turnAdmission = params.admitTurn(
        {
          systemPrompt: session.agent.state.systemPrompt,
          prompt: content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
          messages: history.context.messages,
        },
        releasePreparation,
      );
      void turnAdmission.then(releasePreparation, releasePreparation);
      await written.promise;
    }

    logWorkerStartupPhase("placement-tools-start");
    const coreTools = projectMemoryFlushTools(
      createWorkerPlacementTools({
        ...params,
        policy: toolSurface.policy,
        containmentRoot: params.workerContainmentRoot,
        skillsSnapshot: resources?.snapshot,
      }),
      toolSurface.policy.memoryFlushWritePath
        ? {
            root: params.workerContainmentRoot,
            relativePath: toolSurface.policy.memoryFlushWritePath,
          }
        : undefined,
    );
    logWorkerStartupPhase("placement-tools-ready");
    logWorkerStartupPhase("browser-start");
    const browserRuntime =
      params.browser && activeToolNames.has("browser")
        ? await createWorkerBrowserToolRuntime({
            descriptor: params.browser,
            sessionKey: toAgentStoreSessionKey({
              agentId: params.agentId,
              requestKey: params.sessionKey,
            }),
            stateDir: params.stateDir,
            workspaceDir: params.cwd,
            ...(params.browserRuntime ? { runtime: params.browserRuntime } : {}),
          })
        : undefined;
    logWorkerStartupPhase("browser-ready");
    const turnLifetime = new AbortController();
    const toolSignal = params.signal
      ? AbortSignal.any([params.signal, turnLifetime.signal])
      : turnLifetime.signal;
    let computerCleanup: ((reason: string) => Promise<void>) | undefined;
    const liveRuntime = createWorkerLiveRuntime(params.live);
    let replaySafeToolNames = new Set<string>();
    let toolSurfaceRuntime:
      | ReturnType<typeof createPreparedAgentHarnessToolSurfaceRuntime>
      | undefined;
    function disposeTools(failure: Error): Promise<Error>;
    function disposeTools(failure?: Error): Promise<Error | undefined>;
    async function disposeTools(failure?: Error): Promise<Error | undefined> {
      turnLifetime.abort();
      const cleanup = computerCleanup;
      computerCleanup = undefined;
      const failures = failure ? [failure] : [];
      const disposals = await Promise.allSettled(
        [
          () => toolSurfaceRuntime?.cleanup(),
          () => cleanup?.("Worker turn finished"),
          () => browserRuntime?.dispose(),
          disposeAllCodeModeRuns,
        ].map(async (dispose) => await dispose()),
      );
      for (const disposal of disposals) {
        if (disposal.status === "rejected") {
          const cleanupFailure = toWorkerAgentError(disposal.reason, "Worker tool cleanup failed.");
          recordModelFallbackStop(cleanupFailure);
          failures.push(cleanupFailure);
        }
      }
      return failures.length > 1 ? new AggregateError(failures, "Worker turn failed") : failures[0];
    }
    await (async () => {
      try {
        logWorkerStartupPhase("tool-surface-start");
        const computerTool =
          params.computer && activeToolNames.has("computer")
            ? createWorkerComputerTool({
                ...params.computer,
                runId: params.runId,
                registerRunCleanup: (cleanup) => {
                  computerCleanup = cleanup;
                },
              })
            : undefined;
        const localTools = new Map(
          [
            ...coreTools,
            ...(browserRuntime ? [browserRuntime.tool] : []),
            ...(computerTool ? [computerTool] : []),
          ].map((tool) => [tool.name, tool]),
        );
        const gatewayTools = new Map(
          createWorkerGatewayToolProxies(
            toolSurface,
            params.gatewayTools,
            resources
              ? {
                  rewriteReferences: resources.rewriteReferences,
                  readInstructions: async (name, location, signal) => {
                    const workerLocation = resources.rewriteReferences(location);
                    const skill = resources.snapshot.resolvedSkills.find(
                      (candidate) =>
                        candidate.name === name && candidate.filePath === workerLocation,
                    );
                    if (!skill) {
                      return undefined;
                    }
                    return {
                      name,
                      location: workerLocation,
                      content: await readCodeModeSkill(
                        {
                          name,
                          description: skill.description,
                          location: workerLocation,
                          source: skill,
                        },
                        signal,
                      ),
                    };
                  },
                }
              : undefined,
          ).map((tool) => [tool.name, tool]),
        );
        const tools = toolSurface.tools.map((entry) => {
          if (entry.execution === "gateway") {
            return wrapToolWithAbortSignal(gatewayTools.get(entry.definition.name)!, toolSignal);
          }
          const source = entry.plugin?.mcp
            ? createWorkerLocalMcpTool(entry, params.mcpTools, params.localMcp)
            : localTools.get(entry.definition.name);
          if (!source) {
            throw new Error(`Worker placement tool unavailable: ${entry.definition.name}`);
          }
          const tool = copyAgentToolMetadata(source, { ...source, ...entry.definition });
          if (entry.plugin) {
            setPluginToolMeta(tool, entry.plugin);
          }
          return wrapToolWithGatewayCallerIdentity(
            wrapToolWithAbortSignal(
              wrapToolWithBeforeToolCallHook(tool, {
                agentId: params.agentId,
                config: WORKER_TOOL_CONFIG,
                cwd: params.cwd,
                workspaceDir: params.cwd,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                runId: params.runId,
                ...(params.observeToolAttempts
                  ? { reportToolAttempt: liveRuntime.reportToolAttempt }
                  : {}),
                ...(params.admitToolCall ? { admitToolCall: params.admitToolCall } : {}),
              }),
              toolSignal,
            ),
            {
              agentId: params.agentId,
              sessionKey: params.sessionKey,
              operationalRunInstance: params.operationalRunInstance,
              signedAgentRuntimeIdentityToken: params.agentRuntimeIdentityToken,
            },
          );
        });

        replaySafeToolNames = collectReplaySafeToolNames(tools);
        toolSurfaceRuntime = createPreparedAgentHarnessToolSurfaceRuntime({
          subagentResultSource: "gateway",
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          runId: params.runId,
          abortSignal: toolSignal,
          executeTool: liveRuntime.executeTool,
          presentation: toolSurface.presentation,
          supportsDeferredToolCalls: false,
          modelToolsEnabled: tools.length > 0,
          model,
        });
        const projected = toolSurfaceRuntime
          .compactTools(tools, {
            prepared: { abortSignal: toolSignal, preserveToolNames: [] },
          })
          .promptToolPolicy.apply();
        logWorkerStartupPhase("tool-surface-ready");
        session.replaceCustomTools(
          toToolDefinitions(projected.tools),
          projected.tools.map((tool) => tool.name),
        );
      } catch (error) {
        throw await disposeTools(toWorkerAgentError(error, "Worker agent setup failed."));
      }
    })();
    logWorkerStartupPhase("prompt-tools-ready");
    session.agent.sessionId = params.sessionId;
    const guardNativeStream = params.nativeInference
      ? createNativeInferenceStreamGuard(params.nativeInference, params.observeModel)
      : undefined;
    session.agent.streamFn = async (_model, context, options) => {
      if (params.nativeInference && guardNativeStream) {
        const native = params.nativeInference;
        return guardNativeStream(
          () =>
            native.streamFn(model, context, {
              ...params.inferenceOptions,
              reasoning: thinkingLevel,
              signal: options?.signal,
            }),
          options?.signal,
        );
      }
      return transcriptRuntime.startInference((signal) => {
        const projected = toWorkerInferenceContext(context);
        if (projected.kind === "provider-replay-unavailable") {
          throw new Error(
            `${WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE} (${projected.details.reason})`,
          );
        }
        return params.inference.stream({
          modelRef: params.modelRef,
          context: projected.context,
          options: params.inferenceOptions,
          ...(signal ? { signal } : {}),
        });
      }, options?.signal);
    };

    const completion = subscribeEmbeddedAgentSession({
      session,
      runId: params.runId,
      sessionKey: params.sessionKey,
      terminalLifecyclePhase: "finishing",
      replaySafeToolNames,
      codeModeExecToolNames: new Set(toolSurfaceRuntime?.codeModeControlsEnabled ? ["exec"] : []),
    });
    const unsubscribe = session.subscribe((event) => {
      if (
        recoveryInstruction &&
        (event.type === "message_update" ||
          (event.type === "message_end" &&
            isEchoedAssistantMessage(event.message, recoveryInstruction)))
      ) {
        return;
      }
      liveRuntime.handleSessionEvent(event);
    });

    const abortTurn = () => session.agent.abort();
    params.signal?.addEventListener("abort", abortTurn, { once: true });

    let runFailure: Error | undefined;
    let cutoffOutcome: WorkerCutoffOutcome | undefined;
    let toolFailure: WorkerToolFailureEvidence | undefined;
    let missingAnswer: WorkerMissingAnswer | undefined;
    try {
      const fragments = params.runtimeContext
        ? [
            ...(await buildExecutionHostRuntimeFacts({
              ...params,
              capabilityToolNames: placementToolNames,
              includeEmptySnapshots: true,
            })),
            ...params.runtimeContext,
          ]
        : [];
      const runtimeContext = buildRuntimeContextCustomMessage(
        projectRuntimeContextFragments(fragments),
        fragments,
      );
      params.signal?.throwIfAborted();
      const inputAllowed = await turnAdmission;
      params.signal?.throwIfAborted();
      if (!inputAllowed) {
        liveRuntime.handleSessionEvent({ type: "agent_end", messages: [], willRetry: false });
      } else {
        const prompt = () =>
          runSteerableWorkerPrompt(session, params.steering, () =>
            session.agent.prompt([
              { role: "user", content, timestamp: Date.now() },
              ...(runtimeContext ? [runtimeContext] : []),
            ]),
          );
        if (params.nativeInference) {
          await prompt();
        } else {
          await transcriptRuntime.withPipelinedInput(prompt);
        }
        await completion.waitForPendingEvents();
        params.signal?.throwIfAborted();
        let terminalAssistant = completion.getCurrentAttemptAssistant();
        const readAttempt = () => {
          const evidence = readSubscriptionCompletionEvidence(completion);
          return {
            ...evidence,
            currentAttemptReplayMetadata:
              evidence.lastToolError || evidence.toolMetas.some((tool) => tool.isError === true)
                ? undefined
                : evidence.replayMetadata,
            currentAttemptAssistant: terminalAssistant,
            messagesSnapshot: session.agent.state.messages,
            terminal: { kind: "ok" as const },
          };
        };
        let attempt = readAttempt();
        // Like the local run owner, resume a bodyless length stop once with tools
        // before any tool-free finalizer; its retry attempt has no settled batch.
        const toolCountBeforeOutputLimit = attempt.toolMetas.length;
        let continuedOutputLimit = false;
        if (
          isEmptyLengthStop(terminalAssistant, model.contextWindow, attempt) &&
          canContinueSettledTranscript(attempt, resolveSettledToolBatchEvidence(attempt)) &&
          (await resolveReplyAfterFailedModelStep(attempt, undefined)) === "owed"
        ) {
          continuedOutputLimit = true;
          await session.sendCustomMessage(
            {
              customType: "incomplete-tool-call",
              content: buildOutputLimitNoticeText(undefined),
              display: false,
              details: { reason: "max_output_tokens" },
            },
            { triggerTurn: true },
          );
          await completion.waitForPendingEvents();
          params.signal?.throwIfAborted();
          terminalAssistant = completion.getCurrentAttemptAssistant();
          attempt = readAttempt();
        }
        const answer = classifyAssistantTurn({ attempt, payloadCount: 0 });
        const replyDeliveryState = completion.getSourceReplyDeliveryState() ?? "missing";
        const silenceRequiresResult =
          inputAllowed.replyExpectation !== undefined &&
          replyDeliveryState === "missing" &&
          resolveReplyCompletion(inputAllowed.replyExpectation, "silent").outcome === "missing";
        const payloadCount = answer.visibleText || answer.hasMedia ? 1 : 0;
        // Like the local run owner, an optional reply gets no settled-tool finalization.
        const resolveContinuation = (candidate: typeof attempt) =>
          inputAllowed.replyExpectation === "optional"
            ? null
            : resolveSettledToolTerminalContinuation({
                provider: model.provider,
                modelId: model.id,
                modelApi: model.api,
                terminalReplyExpectation: inputAllowed.replyExpectation,
                replyDeliveryState: completion.getSourceReplyDeliveryState() ?? "missing",
                aborted: false,
                timedOut: false,
                attempt: candidate,
                allowEmptyStopContinuation: !answer.silent || silenceRequiresResult,
                payloadCount,
              });
        const continuation = resolveContinuation(attempt);
        const settledStop =
          terminalAssistant?.stopReason === "stop" || terminalAssistant?.stopReason === "length";
        let settledAttempt = attempt;
        let requiredResultMissingText = settledAttempt.replayMetadata.hadPotentialSideEffects
          ? MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT
          : MISSING_REPLY_NOTICE_TEXT;
        const resolveSettledTurnIncompleteText = () =>
          resolveIncompleteTurnPayloadText({
            payloadCount,
            aborted: false,
            externalAbort: false,
            timedOut: false,
            withoutToolFailureWarning: true,
            attempt: settledAttempt,
          });
        // The Gateway presents this turn's unanswered tool failure with its shared warning.
        const settledIncompleteFailure = (text: string) => {
          toolFailure = settledAttempt.lastToolError
            ? projectWorkerToolFailureEvidence(settledAttempt.lastToolError)
            : undefined;
          missingAnswer =
            text === MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT
              ? "missing-after-side-effects"
              : text === MISSING_REPLY_NOTICE_TEXT
                ? "missing"
                : text === OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT
                  ? "output-limit"
                  : undefined;
          return new Error(text);
        };
        const settledBatchCurrent =
          !continuedOutputLimit || attempt.toolMetas.length > toolCountBeforeOutputLimit;
        if (continuation && settledStop && settledBatchCurrent) {
          const settledCutOff = isSettledTurnCutOffByLengthLimit(settledAttempt);
          let emptyFinalization: EmptySettledTurnFinalizationError | undefined;
          let silentFinalization = false;
          let next = continuation;
          for (let index = 0; index < 2; index += 1) {
            recoveryInstruction = next.instruction;
            const settledMessages = next.disableTools
              ? [...session.agent.state.messages]
              : undefined;
            if (settledMessages) {
              session.agent.state.tools = [];
              transcriptRuntime.beginBufferedAttempt();
            }
            try {
              await session.sendCustomMessage(
                {
                  customType: "openclaw.settled-tool-finalization",
                  content: next.instruction,
                  display: false,
                },
                { triggerTurn: true },
              );
              await completion.waitForPendingEvents();
              params.signal?.throwIfAborted();
              terminalAssistant = completion.getCurrentAttemptAssistant();
              emptyFinalization = undefined;
              silentFinalization = false;
              try {
                assertSettledTurnFinalizationResult(
                  { assistant: terminalAssistant! },
                  { injectedInstruction: next.instruction },
                );
              } catch (error) {
                if (!(error instanceof EmptySettledTurnFinalizationError)) {
                  throw error;
                }
                emptyFinalization = error;
                silentFinalization =
                  error.result.preparedTerminalReply.terminalReply.disposition === "silent";
              }
              const echoed =
                terminalAssistant && isEchoedAssistantMessage(terminalAssistant, next.instruction);
              if (settledMessages) {
                if (
                  !emptyFinalization ||
                  (silentFinalization && !silenceRequiresResult && !settledAttempt.lastToolError)
                ) {
                  await transcriptRuntime.commitBufferedAttempt();
                  break;
                }
                transcriptRuntime.discardBufferedAttempt();
                session.agent.state.messages = settledMessages;
                terminalAssistant = emptyFinalization.result.assistant;
                if (!echoed) {
                  break;
                }
                continue;
              }
              if (echoed && emptyFinalization) {
                terminalAssistant = emptyFinalization.result.assistant;
              }
              settledAttempt = readAttempt();
              requiredResultMissingText = settledAttempt.replayMetadata.hadPotentialSideEffects
                ? MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT
                : MISSING_REPLY_NOTICE_TEXT;
              if (!echoed || !emptyFinalization) {
                break;
              }
              const last = session.agent.state.messages.at(-1);
              if (!last || !isEchoedAssistantMessage(last, next.instruction)) {
                break;
              }
              const summary = resolveContinuation({
                ...settledAttempt,
                currentAttemptReplayMetadata: undefined,
              });
              if (!summary?.disableTools) {
                break;
              }
              session.agent.state.messages = session.agent.state.messages.slice(0, -1);
              next = summary;
            } catch (error) {
              if (settledMessages) {
                transcriptRuntime.discardBufferedAttempt();
              }
              throw error;
            }
          }
          if (silentFinalization && silenceRequiresResult) {
            throw settledIncompleteFailure(requiredResultMissingText);
          }
          // Like the local finalizer, a silent recovery answer keeps the settled tool failure.
          if (emptyFinalization && silentFinalization && settledAttempt.lastToolError) {
            throw settledIncompleteFailure(emptyFinalization.message);
          }
          // An empty finalizer preserves the settled turn's own outcome, as on the Gateway host.
          if (emptyFinalization && !silentFinalization) {
            throw settledIncompleteFailure(
              resolveSettledTurnIncompleteText() ??
                (answer.silent && silenceRequiresResult
                  ? requiredResultMissingText
                  : emptyFinalization.message),
            );
          }
          // A tool-free summary of a turn cut off at the output limit, as on the Gateway host.
          if (settledCutOff && !silentFinalization) {
            cutoffOutcome = "summary";
          }
        } else if (settledStop) {
          // Authored silence on a turn that requires a result is its missing answer.
          if (answer.silent && silenceRequiresResult) {
            throw settledIncompleteFailure(requiredResultMissingText);
          }
          // Like the local run owner, an optional reply without a tool failure stays quiet.
          const incompleteTurnText =
            inputAllowed.replyExpectation === "optional" && !settledAttempt.lastToolError
              ? null
              : resolveSettledTurnIncompleteText();
          if (incompleteTurnText) {
            throw settledIncompleteFailure(incompleteTurnText);
          }
        }
        params.signal?.throwIfAborted();
        if (
          terminalAssistant?.stopReason === "error" ||
          terminalAssistant?.stopReason === "aborted"
        ) {
          throw new Error(
            terminalAssistant.errorMessage ?? `Worker inference ${terminalAssistant.stopReason}.`,
          );
        }
        const finalAttempt = readAttempt();
        if (
          cutoffOutcome === undefined &&
          isTruncatedPartialReply({
            stopReason: terminalAssistant?.stopReason,
            attempt: {
              ...finalAttempt,
              // Worker turns reject client tools and have no yield.
              clientToolCalls: undefined,
              yieldDetected: false,
              didDeliverSourceReplyViaMessageTool: finalAttempt.sourceReplyDelivered === true,
            },
            attemptAssistant: terminalAssistant,
          })
        ) {
          cutoffOutcome = "partial";
        }
        // Silence without completed visible delivery keeps its tool failure for the Gateway.
        if (
          finalAttempt.lastToolError &&
          classifyAssistantTurn({ attempt: finalAttempt, payloadCount: 0 }).silent &&
          !(
            hasVisibleCommittedMessagingToolDeliveryEvidence(finalAttempt) &&
            hasCompletedMessagingToolDeliveryEvidence(finalAttempt)
          )
        ) {
          toolFailure = projectWorkerToolFailureEvidence(finalAttempt.lastToolError);
        }
      }
    } catch (error) {
      runFailure = params.signal?.aborted
        ? toWorkerAgentError(params.signal.reason, "Worker agent turn aborted.")
        : toWorkerAgentError(error, "Worker agent turn failed.");
    }
    if (params.signal?.aborted) {
      cutoffOutcome = undefined;
      toolFailure = undefined;
      missingAnswer = undefined;
    }
    params.onTerminalEvidence?.({
      ...(cutoffOutcome && !runFailure ? { cutoffOutcome } : {}),
      ...(toolFailure ? { toolFailure } : {}),
      ...(missingAnswer && runFailure ? { missingAnswer } : {}),
    });

    try {
      const [cleanupFailure, transcriptFailure] = await Promise.all([
        disposeTools(runFailure),
        transcriptRuntime
          .withSessionWriteSettlement(() => undefined)
          .catch((error: unknown) => toWorkerAgentError(error, "Worker transcript flush failed.")),
      ]);
      runFailure = cleanupFailure;
      if (runFailure) {
        liveRuntime.enqueueRunFailure({
          aborted: params.signal?.aborted === true,
          error: runFailure,
        });
      }
      if (transcriptFailure) {
        throw runFailure ?? transcriptFailure;
      }
      await liveRuntime.emitTerminal();
    } finally {
      turnLifetime.abort();
      params.signal?.removeEventListener("abort", abortTurn);
      unsubscribe();
      completion.unsubscribe();
    }
    if (runFailure !== undefined) {
      throw runFailure;
    }
  } finally {
    await resources?.cleanup();
  }
}
