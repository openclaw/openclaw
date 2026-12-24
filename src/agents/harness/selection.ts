import { sha256Hex, sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { copyChannelSourceTurnContext } from "../../auto-reply/reply/source-turn-id.js";
import { readRuntimeConfig } from "../../config/runtime-snapshot.js";
import { hasInternalHookListeners } from "../../hooks/internal-hooks.js";
import { prepareActiveNodeContext } from "../../infra/active-node-context.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import {
  bindTurnObjectScope,
  registerTurnObject,
  runWithTurnObjectCensus,
} from "../../infra/turn-object-census.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { promptAudioInput } from "../../media/prompt-image-input.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import { readUnsentTurnRecordings } from "../../sessions/reply-operation-steered-input.js";
import { readRecordingDestination } from "../../sessions/user-turn-transcript-admission.js";
import { projectToolGrant, readToolGrant } from "../../shared/tool-grant.js";
import {
  assertOperatorAccessProgramAllowed,
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  readRunExecutionGrant,
  readRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../admitted-run-context.js";
import { narrowToolsAllowToSenderCeiling } from "../agent-command-execution-identity.js";
import { projectAgentRunAttemptTerminal } from "../agent-run-terminal-outcome.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import {
  isHostScopedAgentToolActive,
  runWithAgentRingZeroTools,
} from "../agent-tools.ring-zero-context.js";
import { withAudioUploadPrompt } from "../audio-upload-fallback.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { resolveProviderRefusal } from "../embedded-agent-runner/run/provider-refusal.js";
import type {
  NativeAwareEmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "../embedded-agent-runner/run/types.js";
import { resolveAgentHarnessOperatorPolicyError } from "../operator-access-program.js";
import { assertParticipationRuntime } from "../participation-ceiling.js";
import { captureAgentPluginRuntimeRefresh } from "../plugin-runtime-refresh.js";
import {
  unwrapModelHeaderSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "../provider-secret-egress.js";
import { resolveRunCensusTrigger } from "../run-census-trigger.js";
import type { SystemAgentToolOptions } from "../tools/system-agent-tool.js";
import { copyCoreTtsAttemptResultProvenance } from "../tools/tts-tool-result-provenance.js";
import { createOpenClawAgentHarness, isBuiltInOpenClawAgentHarness } from "./builtin-openclaw.js";
import {
  resolveContextEngineCompletionRuntimeContext,
  runWithContextEngineAssemblyAttempt,
  type ContextEngineAssemblySnapshot,
} from "./context-engine-assembly-attempt.js";
import { beginContextEngineLogicalTurn } from "./context-engine-turn-begin.js";
import { AgentHarnessPreflightError } from "./errors.js";
import {
  assertAgentHarnessExecutionEnvironment,
  describeAgentHarnessToolPolicyBlock,
  isSystemAgentOnlyAllowlist,
  prepareAgentHarnessNativeToolPolicies,
  resolvePluginHarnessDenyAllToolPolicyPrompt,
  resolvePluginHarnessToolPolicies,
  type ResolvedPluginHarnessToolPolicies,
} from "./execution-environment.js";
import { bindHarnessSettledTurnCallback } from "./host-source-authority.js";
import {
  runAgentHarnessLifecycleAttempt,
  runAgentHarnessLifecycleFinalization,
} from "./lifecycle.js";
import { offerNativeRuntimeConsent } from "./native-consent-offer.js";
import { preparePluginHarnessParams } from "./plugin-attempt-params.js";
import { resolveAgentHarnessQueueInputAdapter } from "./registry.js";
import {
  buildAgentHarnessSelectionDecision,
  resolveAgentHarnessSelectionDecision,
  type AgentHarnessSelectionParams,
  type AgentHarnessSelectionDecisionParams,
  type AgentHarnessSelectionDecision as AgentHarnessSelectionFact,
  type AgentHarnessPreparedModelProvider,
} from "./selection-decision.js";
import {
  assertPluginHarnessConversationToolPolicySupport,
  resolveAgentHarnessPreparedAuthSupport,
  resolveAgentHarnessPreparedRouteSupport,
} from "./support.js";
import {
  hasAgentHarnessThinkingLevel,
  isAgentHarnessV3,
  type AgentHarnessImplementation,
} from "./types.js";

const log = createSubsystemLogger("agents/harness");
const WORKSPACE_EFFECT_HOOKS = [
  "agent_turn_prepare",
  "before_prompt_build",
  "before_agent_run",
  "before_model_request",
  "llm_input",
  "llm_output",
  "before_agent_finalize",
  "agent_end",
  "before_message_write",
  "tool_result_persist",
  "before_compaction",
  "after_compaction",
] as const;
export { resolveAvailableAgentHarnessPolicy } from "./availability.js";

type AgentHarnessSelectionDecision = Omit<AgentHarnessSelectionFact, "harness"> & {
  harness: AgentHarnessImplementation;
};

export function selectAgentHarness(
  params: AgentHarnessSelectionParams,
): AgentHarnessImplementation {
  return selectAgentHarnessDecision(params).harness;
}

export function selectAgentHarnessForPreparedModelProviders(
  params: Omit<AgentHarnessSelectionParams, "modelProvider"> & {
    modelProviders: readonly AgentHarnessPreparedModelProvider[];
  },
): AgentHarnessImplementation {
  const { modelProviders, ...selectionParams } = params;
  if (modelProviders.length === 0) {
    return selectAgentHarness(selectionParams);
  }
  const decisions = modelProviders.map((modelProvider) =>
    selectAgentHarnessDecision({
      ...selectionParams,
      modelProvider,
      preparedModelProvider: true,
    }),
  );
  const first = decisions[0];
  if (
    !first ||
    decisions.every((decision) => decision.selectedHarnessId === first.selectedHarnessId)
  ) {
    return first?.harness ?? selectAgentHarness(selectionParams);
  }
  return (
    decisions.find((decision) => decision.selectedHarnessId === "openclaw")?.harness ??
    createOpenClawAgentHarness()
  );
}

function selectAgentHarnessDecision(
  params: AgentHarnessSelectionDecisionParams,
): AgentHarnessSelectionDecision {
  const selection = resolveAgentHarnessSelectionDecision(params);
  return {
    ...selection,
    harness: selection.builtIn ? createOpenClawAgentHarness() : selection.harness,
  };
}

export async function runAgentHarnessSettledTurnFinalization(
  params: EmbeddedRunAttemptInternalParams<NativeAwareEmbeddedRunAttemptParams>,
  settledAttempt: EmbeddedRunAttemptResult,
  harness: AgentHarnessImplementation,
) {
  const internalParams: typeof params & {
    systemAgentTool?: SystemAgentToolOptions;
  } = params;
  if (!harness.finalizeSettledTurn) {
    throw new Error(`Agent harness ${harness.id} cannot safely finalize a settled tool turn.`);
  }
  if (internalParams.systemAgentTool && !isSystemAgentOnlyAllowlist(internalParams.toolsAllow)) {
    throw new Error('OpenClaw host authority requires toolsAllow: ["openclaw"]');
  }
  const builtIn = isBuiltInOpenClawAgentHarness(harness);
  const operatorAuthority = assertHarnessModelPolicySupport(harness, params);
  const modelExecution = builtIn
    ? undefined
    : bindOperatorModelExecution(
        operatorAuthority,
        harness.nativeModelPolicySupport === "exact"
          ? (settledAttempt.runtimeModelSelection ?? {
              provider: params.provider,
              model: params.modelId,
            })
          : undefined,
      );
  try {
    modelExecution?.assertCurrent();
    const attemptParams = prepareHarnessFinalizationParams(
      {
        ...internalParams,
        operation: "settled-tool-finalization",
        promptCacheKey: `finalization:${sha256HexPrefixCore(params.runId, 32)}`,
        abortSignal: modelExecution
          ? params.abortSignal
            ? AbortSignal.any([params.abortSignal, modelExecution.signal])
            : modelExecution.signal
          : params.abortSignal,
      },
      builtIn,
    );
    const { withPreparedEmbeddedRunToolAuthority } = await import("./tool-authority.runtime.js");
    const result = await runAgentHarnessOperation(harness, params, () =>
      runWithAgentRingZeroTools([], () =>
        withPreparedEmbeddedRunToolAuthority(internalParams, attemptParams, undefined, (prepared) =>
          runAgentHarnessLifecycleFinalization(harness, prepared, () => {
            assertHarnessModelPolicySupport(harness, params);
            modelExecution?.assertCurrent();
            if (isAgentHarnessV3(harness) && harness.finalizeSettledTurn) {
              return harness.finalizeSettledTurn({ attempt: prepared, settledAttempt });
            }
            if (hasAgentHarnessThinkingLevel(prepared) && harness.finalizeSettledTurn) {
              return harness.finalizeSettledTurn({ attempt: prepared, settledAttempt });
            }
            throw new Error("Legacy harness finalization requires a resolved thinking level.");
          }),
        ),
      ),
    );
    modelExecution?.assertCurrent();
    return result;
  } finally {
    modelExecution?.release();
  }
}

export async function runAgentHarnessAttempt(
  params: EmbeddedRunAttemptInternalParams<NativeAwareEmbeddedRunAttemptParams>,
  nativeSessionRuntime?: import("../embedded-agent-runner/run/model-setup.js").PreparedNativeSessionRuntime,
): Promise<EmbeddedRunAttemptResult> {
  const nativeOwnsAccessProgram =
    nativeSessionRuntime?.auth === "native" &&
    nativeSessionRuntime.harness.nativeModelPolicySupport === "exact";
  if (!nativeOwnsAccessProgram) {
    assertOperatorAccessProgramAllowed(readRunOperatorAuthority(params), params.cyberAccessProgram);
  }
  let internalParams: EmbeddedRunAttemptInternalParams<NativeAwareEmbeddedRunAttemptParams> & {
    systemAgentTool?: SystemAgentToolOptions;
  } = params;
  if (nativeSessionRuntime) {
    await nativeSessionRuntime.assertCurrent();
  } else {
    assertOperatorModelAllowed(readRunOperatorAuthority(params), {
      provider: params.provider,
      model: params.modelId,
    });
  }
  const selection =
    nativeSessionRuntime?.auth === "native"
      ? {
          ...buildAgentHarnessSelectionDecision({
            harness: isBuiltInOpenClawAgentHarness(nativeSessionRuntime.harness)
              ? undefined
              : nativeSessionRuntime.harness,
            policy: { runtime: nativeSessionRuntime.harness.id, runtimeSource: "model" },
            selectedReason: "forced_plugin",
            candidates: [],
          }),
          harness: nativeSessionRuntime.harness,
        }
      : selectAgentHarnessDecision({
          provider: params.provider,
          modelId: params.modelId,
          modelProvider: {
            api: params.model.api,
            baseUrl: params.model.baseUrl,
            ...resolveAgentHarnessPreparedRouteSupport(params.runtimePlan?.auth),
            preparedAuth: resolveAgentHarnessPreparedAuthSupport({
              plan: params.runtimePlan?.auth,
            }),
          },
          config: params.config,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          agentHarnessId: params.agentHarnessId,
          agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride,
          preparedModelProvider: params.runtimePlan?.auth !== undefined,
        });
  const harness = selection.harness;
  const retained =
    !selection.builtIn && params.skipPreparedUserTurnMessage
      ? readRecordingDestination(params.userTurnTranscriptRecorder)
      : undefined;
  const promptAudio = selection.builtIn
    ? undefined
    : promptAudioInput(
        params.skipPreparedUserTurnMessage ? { replyOperation: params.replyOperation } : params,
      );
  const requestedAudio = retained?.submitted ? "recording" : promptAudio;
  let inputAudio = false;
  let recordingAccount: string | undefined;
  if (requestedAudio && selection.ownerPluginId === harness.id) {
    const {
      supportsRecordingRuntime,
      runtimeRejectsRecording,
      resolveAttemptProviderInput,
      matchRecordingAttempt,
    } = await import("../model-input.js");
    if (supportsRecordingRuntime(harness.id)) {
      const runtime = params.preparedModelRuntime;
      const profileId = params.authProfileId;
      const credential = profileId ? params.authProfileStore?.profiles[profileId] : undefined;
      const privateOutcomes =
        profileId && credential
          ? runtime?.accountCatalog?.readPublishedOutcomes(profileId, credential)
          : undefined;
      const admitted = runtime?.capturedModelCatalog?.admitted ?? runtime?.modelCatalog;
      const route = params.runtimePlan?.auth.modelRoute;
      const model = route
        ? { ...params.model, api: route.api, baseUrl: route.baseUrl }
        : params.model;
      inputAudio =
        (!route || (route.provider === params.provider && route.modelId === params.modelId)) &&
        resolveAttemptProviderInput(
          model,
          params.config,
          admitted,
          runtime?.metadataSnapshot?.manifestRegistry,
          profileId,
          privateOutcomes,
          harness.id,
          { authStore: params.authProfileStore, cfg: params.config, agentDir: params.agentDir },
        )?.includes("audio") === true;
      if (inputAudio && requestedAudio === "recording") {
        const agentId = resolveSessionAgentId({
          config: params.config,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
        });
        const recorder = params.userTurnTranscriptRecorder;
        const recording = params.skipPreparedUserTurnMessage
          ? retained?.submitted && retained
          : readRecordingDestination(recorder);
        const destination =
          recording &&
          !readUnsentTurnRecordings(params.replyOperation).some(
            (pending) => pending.recorder !== recorder,
          ) &&
          (await matchRecordingAttempt(recording, { ...params, model }, agentId, harness.id));
        if (!destination) {
          const message =
            "The recording destination changed. Select the intended model and send the recording again.";
          throw new AgentHarnessPreflightError(message, { userMessage: message });
        }
        if (destination.identity) {
          recordingAccount = sha256Hex(JSON.stringify(destination.identity));
        }
      }
      if (
        inputAudio &&
        runtimeRejectsRecording(
          harness.routeSupport,
          resolveAgentHarnessPreparedAuthSupport({ plan: params.runtimePlan?.auth }),
          credential,
          profileId,
          params.config,
          params.agentDir,
        )
      ) {
        inputAudio = false;
      }
    }
  }
  const audio = inputAudio ? undefined : requestedAudio;
  if (audio === "recording") {
    const message = "Choose a model and runtime that accept recording input, then try again.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
  const censusHarness = selection.builtIn
    ? "embedded"
    : harness.id === "codex"
      ? "codex"
      : selection.ownerPluginId === "acpx"
        ? "acp"
        : undefined;
  if (
    !hasAgentHarnessThinkingLevel(params) &&
    !(
      nativeSessionRuntime?.auth === "native" &&
      nativeSessionRuntime.harness === harness &&
      isAgentHarnessV3(harness)
    )
  ) {
    throw new AgentHarnessPreflightError(
      "Thinking omission requires the captured native V3 harness.",
    );
  }
  const queueInputAdapter = selection.builtIn
    ? "human-and-question-permission"
    : resolveAgentHarnessQueueInputAdapter(harness);
  const nativeOwnsModel = nativeSessionRuntime?.auth === "native";
  const nativeModelPolicySupported = harness.nativeModelPolicySupport === "exact";
  assertHarnessModelPolicySupport(harness, params);
  let nativePermissionsConsented = false;
  const runPreparedAttempt = async (
    admitted: Parameters<typeof runAgentHarnessLifecycleAttempt>[1],
  ) => {
    if (nativeSessionRuntime) {
      await nativeSessionRuntime.assertCurrent();
    } else {
      assertOperatorModelAllowed(readRunOperatorAuthority(params), {
        provider: params.provider,
        model: params.modelId,
      });
    }
    const work = internalParams.completionCheck?.memoryScribe;
    const formatReport =
      work?.formatReport ??
      (internalParams.toolBindings?.knowledge_scribe === "conversations"
        ? (text: string) => internalParams.completionCheck?.conversationScribe?.formatReport(text)
        : undefined);
    const prepared = formatReport
      ? {
          ...admitted,
          toolBindings: {
            ...admitted.toolBindings,
            ...(work && { knowledge_memory_import_progress: work.observe }),
            knowledge_memory_import_report: formatReport,
          },
        }
      : admitted;
    const operatorAuthority = assertHarnessModelPolicySupport(harness, params);
    const modelExecution =
      selection.builtIn || (nativeOwnsModel && nativeModelPolicySupported)
        ? undefined
        : bindOperatorModelExecution(
            operatorAuthority,
            !nativeModelPolicySupported
              ? undefined
              : nativeSessionRuntime
                ? nativeSessionRuntime.modelRef
                : { provider: params.provider, model: params.modelId },
          );
    try {
      modelExecution?.assertCurrent();
      const result = await runAgentHarnessLifecycleAttempt(
        harness,
        modelExecution
          ? {
              ...prepared,
              abortSignal: prepared.abortSignal
                ? AbortSignal.any([prepared.abortSignal, modelExecution.signal])
                : modelExecution.signal,
            }
          : prepared,
        async (attempt) => {
          registerTurnObject("attempt_context", attempt);
          if (harness.executionEnvironment === "host-only") {
            const current = await assertAgentHarnessExecutionEnvironment(harness, {
              ...params,
              config: readRuntimeConfig(),
            });
            if (nativePermissionsConsented && !current.consented) {
              const message =
                "Native runtime consent was revoked before dispatch. Review this chat's permissions before retrying.";
              throw new AgentHarnessPreflightError(message, { desktopMessage: message });
            }
          }
          attempt.hostCapabilities?.assertActive();
          if (!nativeOwnsAccessProgram) {
            assertOperatorAccessProgramAllowed(
              readRunOperatorAuthority(params),
              params.cyberAccessProgram,
            );
          }
          if (!selection.builtIn) {
            await scheduledNoticePrompt(internalParams.runId)?.();
            if (work?.sources) {
              return createOpenClawAgentHarness().runAttempt({
                ...internalParams,
                ...attempt,
                thinkLevel: attempt.thinkLevel ?? "off",
                agentHarnessRuntimeOverride: attempt.agentHarnessRuntimeOverride ?? harness.id,
              });
            }
          }
          if (isAgentHarnessV3(harness)) {
            return harness.runAttempt(attempt);
          }
          if (hasAgentHarnessThinkingLevel(attempt)) {
            return harness.runAttempt(attempt);
          }
          throw new Error("Legacy harness attempt requires a resolved thinking level.");
        },
      );
      await nativeSessionRuntime?.assertCurrent();
      modelExecution?.assertCurrent();
      const batch = internalParams.completionCheck?.conversationScribe;
      if (
        !selection.builtIn &&
        batch?.trackingBatch &&
        result.terminal.kind === "ok" &&
        !result.yieldDetected &&
        !captureAgentPluginRuntimeRefresh().continuesAfterAttempt() &&
        !resolveProviderRefusal(result.currentAttemptAssistant ?? result.lastAssistant) &&
        batch.checkReply(result.assistantTexts.at(-1) ?? "")
      ) {
        return {
          ...result,
          terminal: {
            kind: "failed",
            source: "prompt",
            error: new Error(
              "Scribe status: failed — the harness ended before completing the conversation batch.",
            ),
          },
        } satisfies EmbeddedRunAttemptResult;
      }
      return result;
    } finally {
      modelExecution?.release();
    }
  };
  if (nativeSessionRuntime && harness !== nativeSessionRuntime.harness) {
    const message =
      "Native session runtime changed before dispatch. Reattach the original native session before retrying.";
    throw new AgentHarnessPreflightError(message, { desktopMessage: message });
  }
  let harnessOwnsSessionContext = false;
  if (typeof harness.resolveSessionContextOwner === "function") {
    const assertCurrent = resolveAdmittedRunActiveAssertion(
      internalParams.admittedRunContext,
      internalParams.abortSignal,
    );
    const ownerToolPolicyParams =
      !selection.builtIn && readRunExecutionGrant(internalParams)?.permissionCeiling
        ? {
            ...internalParams,
            ...projectToolGrant(narrowToolsAllowToSenderCeiling(readToolGrant(internalParams))),
          }
        : internalParams;
    const nativeToolPolicies = selection.builtIn
      ? undefined
      : await prepareAgentHarnessNativeToolPolicies(ownerToolPolicyParams, harness);
    assertCurrent?.();
    const hostOpenClawAuthority =
      (Boolean(internalParams.systemAgentTool) || isHostScopedAgentToolActive("openclaw")) &&
      isSystemAgentOnlyAllowlist(ownerToolPolicyParams.toolsAllow);
    const nativeToolPolicyRestricted =
      Boolean(nativeToolPolicies?.toolPolicyRestricted) && !hostOpenClawAuthority;
    harnessOwnsSessionContext =
      (await harness.resolveSessionContextOwner({
        config: internalParams.config,
        agentId: resolveSessionAgentId({
          config: internalParams.config,
          agentId: internalParams.agentId,
          sessionKey: internalParams.sessionKey,
        }),
        sessionId: internalParams.sessionId,
        sessionKey: internalParams.sessionKey,
        workspaceDir: internalParams.workspaceDir,
        ...(nativeToolPolicies
          ? {
              nativeToolSurface: nativeToolPolicyRestricted ? "host-isolated" : "unrestricted",
              ...(nativeToolPolicies.safeDeniedToolNames.length > 0
                ? {
                    pluginHarnessToolPolicySafeDeniedTools: nativeToolPolicies.safeDeniedToolNames,
                  }
                : {}),
            }
          : {}),
        abortSignal: internalParams.abortSignal,
        assertCurrent,
      })) === "native";
    assertCurrent?.();
  }
  if (harnessOwnsSessionContext) {
    internalParams = {
      ...internalParams,
      contextEngine: undefined,
    };
  } else if (internalParams.contextEngineLogicalTurnLease) {
    const effective = await beginContextEngineLogicalTurn({
      lease: internalParams.contextEngineLogicalTurnLease,
      host: {
        id: `agent-harness:${harness.id}`,
        label: `agent harness "${harness.id}"`,
        capabilities: harness.contextEngineHostCapabilities ?? [],
      },
      recorder: internalParams.userTurnTranscriptRecorder,
      sessionTarget: internalParams.sessionTarget,
    });
    internalParams = {
      ...internalParams,
      contextEngine: effective.engine.info.id === "legacy" ? undefined : effective.engine,
    };
  }
  if (internalParams.systemAgentTool && !isSystemAgentOnlyAllowlist(internalParams.toolsAllow)) {
    throw new Error('OpenClaw host authority requires toolsAllow: ["openclaw"]');
  }
  const ringZeroTools = internalParams.systemAgentTool
    ? [
        (await import("../tools/system-agent-tool.js")).createSystemAgentTool(
          internalParams.systemAgentTool,
        ),
      ]
    : [];
  const recorder =
    !selection.builtIn && !internalParams.suppressNextUserMessagePersistence
      ? internalParams.userTurnTranscriptRecorder
      : undefined;
  const awaitBaseline = internalParams.awaitSessionDiffBaseline;
  if (
    recorder ||
    audio ||
    (awaitBaseline &&
      (!selection.builtIn ||
        WORKSPACE_EFFECT_HOOKS.some((hook) => hasGlobalHooks(hook)) ||
        hasInternalHookListeners("agent", "bootstrap")))
  ) {
    const assertCurrent = resolveAdmittedRunActiveAssertion(
      internalParams.admittedRunContext,
      internalParams.abortSignal,
    );
    if (!assertCurrent) {
      throw new Error("agent harness requires active admitted run authority");
    }
    assertCurrent();
    await awaitBaseline?.();
    internalParams.abortSignal?.throwIfAborted();
    assertCurrent();
    if (audio) {
      internalParams = await withAudioUploadPrompt(internalParams, audio, {
        ...params,
        api: params.model.api,
        signal: params.abortSignal,
        assertCurrent,
      });
      assertCurrent();
    }
    if (recorder) {
      await recorder.persistApproved({ cwd: internalParams.cwd ?? internalParams.workspaceDir });
      assertCurrent();
    }
  }
  if (nativeSessionRuntime) {
    await nativeSessionRuntime.assertCurrent();
  }
  const {
    contextEngineLogicalTurnLease: _contextEngineLogicalTurnLease,
    systemAgentTool: _systemAgentTool,
    ...attemptParams
  } = internalParams;
  // A plugin harness runs native tools under the session's own mode, so every sender ceiling
  // holds to the read-only allowlist there.
  if (!selection.builtIn && readRunExecutionGrant(attemptParams)?.permissionCeiling) {
    const grant = narrowToolsAllowToSenderCeiling(readToolGrant(attemptParams));
    Object.assign(attemptParams, projectToolGrant(grant));
  }
  const pluginAttempt = await withoutInternalHarnessAuthority(
    attemptParams,
    harness,
    selection.builtIn,
    selection.ownerPluginId,
    inputAudio,
  );
  if (recordingAccount) {
    pluginAttempt.params.recordingAccount = recordingAccount;
  }
  let result: EmbeddedRunAttemptResult;
  let assembly: ContextEngineAssemblySnapshot | undefined;
  try {
    const run = (execute: typeof runPreparedAttempt) =>
      runAgentHarnessOperation(harness, params, () =>
        runWithAgentRingZeroTools(ringZeroTools, async () => {
          const hostOpenClawAuthority =
            isHostScopedAgentToolActive("openclaw") &&
            isSystemAgentOnlyAllowlist(pluginAttempt.params.toolsAllow);
          let nativePermissions = await assertAgentHarnessExecutionEnvironment(harness, params);
          const assertActive = resolveAdmittedRunActiveAssertion(
            params.admittedRunContext,
            params.abortSignal,
          );
          if (
            nativePermissions.canOfferConsent &&
            selection.ownerPluginId &&
            params.sessionKey &&
            assertActive &&
            (await offerNativeRuntimeConsent({
              config: params.config,
              harness,
              ownerPluginId: selection.ownerPluginId,
              agentId: resolveSessionAgentId({
                config: params.config,
                agentId: params.agentId,
                sessionKey: params.sessionKey,
              }),
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              admittedRunContext: params.admittedRunContext,
              turnSource: {
                channel: params.messageChannel ?? params.messageProvider,
                to: params.currentMessagingTarget ?? params.currentChannelId,
                accountId: params.agentAccountId,
                threadId: params.currentThreadTs,
              },
              assertActive,
              signal: params.abortSignal,
            }))
          ) {
            nativePermissions = await assertAgentHarnessExecutionEnvironment(harness, {
              ...params,
              config: readRuntimeConfig(),
            });
          }
          nativePermissionsConsented = nativePermissions.consented;
          let toolPolicies: ResolvedPluginHarnessToolPolicies | undefined;
          const preparedParams = selection.builtIn
            ? pluginAttempt.params
            : await preparePluginHarnessParams(
                pluginAttempt.params,
                harness,
                nativePermissionsConsented,
                pluginAttempt.setInputAttachmentReadAllowed,
                attemptParams.runtimePluginToolGrant !== undefined,
                nativeSessionRuntime?.auth === "native"
                  ? (nativeSessionRuntime.modelRef ?? null)
                  : undefined,
                pluginAttempt.setToolPolicyScope,
                (policies) => {
                  toolPolicies = policies;
                },
              );
          const effectiveAttemptParams =
            hostOpenClawAuthority && preparedParams.pluginHarnessToolPolicyRestricted
              ? { ...preparedParams, pluginHarnessToolPolicyRestricted: false }
              : preparedParams;
          const preparedToolPolicies = toolPolicies;
          assertPluginHarnessConversationToolPolicySupport(
            harness,
            effectiveAttemptParams.pluginHarnessToolPolicyRestricted === true &&
              !nativePermissionsConsented,
            preparedToolPolicies &&
              (() => describeAgentHarnessToolPolicyBlock(preparedToolPolicies, harness)),
          );
          return import("./tool-authority.runtime.js").then(
            ({ withPreparedEmbeddedRunToolAuthority }) => {
              const toolAuthorityParams = {
                admittedRunContext: internalParams.admittedRunContext,
                replyOperation: internalParams.replyOperation,
                sessionPersistence: internalParams.sessionPersistence,
                trigger: internalParams.trigger,
                mcpRequesterProfileId: internalParams.mcpRequesterProfileId,
                bindWatchdogAttempt: internalParams.bindWatchdogAttempt,
                joinObservation: internalParams.joinObservation,
                queueInputAdapter,
              };
              copyChannelSourceTurnContext(toolAuthorityParams, internalParams);
              return withPreparedEmbeddedRunToolAuthority(
                toolAuthorityParams,
                effectiveAttemptParams,
                selection.builtIn
                  ? undefined
                  : (input, sandbox) => {
                      const policies = resolvePluginHarnessToolPolicies(
                        {
                          ...input.run,
                          modelId: input.run.model,
                          sandboxSessionKey: input.run.runtimePolicySessionKey,
                          messageChannel: input.originatingChannel,
                          toolsAllow: input.toolsAllow,
                          disableTools: input.disableTools,
                        },
                        undefined,
                        undefined,
                        sandbox,
                      );
                      return resolvePluginHarnessDenyAllToolPolicyPrompt(policies)
                        ? { ...input, toolsAllow: [] }
                        : input;
                    },
                (prepared) => pluginAttempt.runWithHostScope(() => execute(prepared)),
              );
            },
          );
        }),
      );
    ({ result, assembly } = await runWithTurnObjectCensus(
      censusHarness,
      resolveRunCensusTrigger(internalParams),
      undefined,
      () => {
        if (harness.id === "codex") {
          registerTurnObject("host_capability_snapshot", pluginAttempt.params.hostCapabilities);
        }
        const execute = bindTurnObjectScope(runPreparedAttempt);
        return runWithContextEngineAssemblyAttempt(() => run(execute));
      },
      ({ result: attemptResult }) => {
        const terminal = projectAgentRunAttemptTerminal(attemptResult.terminal);
        if (
          terminal.aborted ||
          terminal.timedOut ||
          (!terminal.cleanupYieldAborted && attemptResult.lastAssistant?.stopReason === "aborted")
        ) {
          return "aborted";
        }
        return terminal.failed || attemptResult.lastAssistant?.stopReason === "error"
          ? "error"
          : "ok";
      },
      { signal: internalParams.abortSignal },
    ));
  } finally {
    pluginAttempt.closeHostCapabilities();
  }
  const admission = internalParams.userTurnTranscriptRecorder?.getAdmissionReceipt();
  if (
    !harnessOwnsSessionContext &&
    internalParams.onContextEngineTurnCandidate &&
    admission &&
    result.contextEngineTerminalAnchor
  ) {
    internalParams.onContextEngineTurnCandidate({
      boundary: {
        admission,
        terminal: result.contextEngineTerminalAnchor,
      },
      sessionIdUsed: result.sessionIdUsed,
      sessionKey: internalParams.sessionKey,
      sessionTarget: internalParams.sessionTarget,
      promptError: result.terminal.kind === "failed",
      aborted:
        result.terminal.kind === "aborted" ||
        (result.terminal.kind === "timeout" &&
          "aborted" in result.terminal &&
          result.terminal.aborted === true),
      yieldAborted:
        result.terminal.kind === "aborted" && result.terminal.source === "yield_cleanup",
      runtimeContext: resolveContextEngineCompletionRuntimeContext(
        internalParams,
        result,
        nativeSessionRuntime !== undefined,
        assembly,
      ),
    });
  }
  const { contextEngineTerminalAnchor: _contextEngineTerminalAnchor, ...publicResult } = result;
  return copyCoreTtsAttemptResultProvenance(result, publicResult);
}

function assertHarnessModelPolicySupport(
  harness: AgentHarnessImplementation,
  params: NativeAwareEmbeddedRunAttemptParams,
) {
  const authority = readRunOperatorAuthority(params);
  assertParticipationRuntime(authority?.participationCeiling, harness.id);
  const error = !isBuiltInOpenClawAgentHarness(harness)
    ? resolveAgentHarnessOperatorPolicyError(harness, authority)
    : undefined;
  if (error) {
    throw new AgentHarnessPreflightError(error);
  }
  return authority;
}

async function runAgentHarnessOperation<T>(
  harness: AgentHarnessImplementation,
  params: NativeAwareEmbeddedRunAttemptParams,
  execute: () => Promise<T>,
): Promise<T> {
  const builtIn = isBuiltInOpenClawAgentHarness(harness);
  if (!builtIn) {
    await prepareActiveNodeContext(readRunOperatorAuthority(params)?.profileId);
  }
  resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)?.();
  const activeTrace = getActiveDiagnosticTraceContext();
  const harnessTrace = freezeDiagnosticTraceContext(
    activeTrace ? createChildDiagnosticTraceContext(activeTrace) : createDiagnosticTraceContext(),
  );
  try {
    return await runWithDiagnosticTraceContext(harnessTrace, execute);
  } catch (error) {
    if (!builtIn) {
      log.warn(`${harness.label} failed; not falling back to embedded OpenClaw backend`, {
        harnessId: harness.id,
        provider: params.provider,
        modelId: params.modelId,
        error: formatErrorMessage(error),
      });
    }
    throw error;
  }
}

function withoutPluginHarnessPrivateState(
  params: EmbeddedRunAttemptInternalParams<NativeAwareEmbeddedRunAttemptParams> & {
    __openclawSourceReplyDeliveryRuntime?: unknown;
  },
) {
  const {
    admittedRunContext: _admittedRunContext,
    thinkingExplicit: _thinkingExplicit,
    runtimePluginToolGrant: _runtimePluginToolGrant,
    assistantErrorTranscript: _assistantErrorTranscript,
    compactionCountOwner: _compactionCountOwner,
    completionCheck: _completionCheck,
    preparedSessionTarget: _preparedSessionTarget,
    bindWatchdogAttempt: _bindWatchdogAttempt,
    onMemoryFlushModelProgress: _onMemoryFlushModelProgress,
    onContextAccountingEvent: _onContextAccountingEvent,
    onCompactionRequestBudget: _onCompactionRequestBudget,
    contextEngineLogicalTurnLease: _contextEngineLogicalTurnLease,
    hostCapabilities: _hostCapabilities,
    onContextEngineTurnCandidate: _onContextEngineTurnCandidate,
    trajectoryRecorder: _trajectoryRecorder,
    inputAttachmentMedia: _inputAttachmentMedia,
    supportsTurnScopedToolRestrictions: _supportsTurnScopedToolRestrictions,
    prepareContinuationRetryCount: _prepareContinuationRetryCount,
    __openclawSourceReplyDeliveryRuntime: _sourceReplyDeliveryRuntime,
    ...pluginParams
  } = params;
  return pluginParams;
}

function prepareHarnessFinalizationParams(
  params: NativeAwareEmbeddedRunAttemptParams & { systemAgentTool?: SystemAgentToolOptions },
  builtIn: boolean,
): import("./types.js").AgentHarnessSettledTurnFinalizationAttemptParams<
  import("./types.js").AgentHarnessAttemptParamsV3
> {
  const {
    hostCapabilities: _hostCapabilities,
    systemAgentTool: _systemAgentTool,
    ...withoutCapabilities
  } = params;
  const { onSettledTurn: _onSettledTurn, ...finalizationParams } = builtIn
    ? withoutCapabilities
    : withoutPluginHarnessPrivateState(withoutCapabilities);
  if (builtIn) {
    return finalizationParams;
  }
  const boundary = "plugin harness finalization handoff";
  return {
    ...finalizationParams,
    model: unwrapModelHeaderSentinelsForProviderEgress(finalizationParams.model, boundary),
    resolvedApiKey: finalizationParams.resolvedApiKey
      ? unwrapSecretSentinelsForProviderEgress(finalizationParams.resolvedApiKey, boundary)
      : finalizationParams.resolvedApiKey,
  };
}

async function withoutInternalHarnessAuthority(
  params: NativeAwareEmbeddedRunAttemptParams,
  harness: AgentHarnessImplementation,
  builtIn: boolean,
  ownerPluginId: string | undefined,
  inputAudio: boolean,
): Promise<{
  params: import("./types.js").AgentHarnessAttemptParamsV3;
  closeHostCapabilities: () => void;
  setInputAttachmentReadAllowed: (allowed: boolean) => void;
  setToolPolicyScope: (
    scope: "conversation" | "turn" | undefined,
    sessionEventSteerEligible?: boolean,
  ) => void;
  runWithHostScope: <T>(run: () => Promise<T>) => Promise<T>;
}> {
  if (builtIn) {
    return {
      params: Object.assign(params, {
        operationalRunInstance: params.admittedRunContext.operationalRunInstance,
      }) as import("./types.js").AgentHarnessAttemptParamsV2,
      closeHostCapabilities: () => {},
      setInputAttachmentReadAllowed: () => {},
      setToolPolicyScope: () => {},
      runWithHostScope: (run) => run(),
    };
  }
  const { createAgentHarnessHostCapabilities } = await import("./host-capability.js");
  resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)?.();
  const pluginParams = withoutPluginHarnessPrivateState(params);
  const host = createAgentHarnessHostCapabilities({
    attempt: params,
    inputAudio,
    requiredNodeCommands: harness.cloudPlacement?.devicePlacement?.requiredNodeCommands,
    nativeModelPolicySupport: harness.nativeModelPolicySupport,
    nativeTools:
      harness.executionEnvironment === "host-only"
        ? harness.conversationToolPolicyNativeTools
        : undefined,
    pluginId:
      ownerPluginId ??
      (() => {
        throw new Error(`Agent harness ${harness.id} has no authoritative registry owner.`);
      })(),
  });
  return {
    params: {
      ...pluginParams,
      hostCapabilities: host.capabilities,
      onSettledTurn: bindHarnessSettledTurnCallback(
        params.onSettledTurn,
        host.capabilities.assertActive,
        params.abortSignal,
      ),
    },
    closeHostCapabilities: host.close,
    setInputAttachmentReadAllowed: host.setInputAttachmentReadAllowed,
    setToolPolicyScope: host.setToolPolicyScope,
    runWithHostScope: host.runWithScope,
  };
}
