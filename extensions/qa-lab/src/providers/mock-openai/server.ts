import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { format as formatUrl } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  closeQaHttpServer,
  dispatchQaHttpRequest,
  writeQaRequestBodyLimitError,
} from "../../bus-server.js";
import { writeJson } from "../shared/http-json.js";
import {
  listMockCodexModelInfos,
  listMockOpenAiServerModelIds,
} from "../shared/mock-model-config.js";
import { resolveMockProviderVariant } from "../shared/mock-provider-variant.js";
import { registerQaSessionObserver } from "../shared/session-observer-registry.js";
import { buildMessagesPayload } from "./mock-anthropic-messages.js";
import { adaptAnthropicToolCallIds } from "./mock-anthropic-wire.js";
import { resolveQaHttpFailure } from "./mock-openai-after-tool-failures.js";
import {
  buildAssistantText,
  buildImageGenerationCompletionReply,
  buildImageInspectionReply,
  readForkedContextCompletion,
  isCanonicalCompactionRetryWriteResult,
  isCompactionRetryWrite,
  QA_COMPACTION_RETRY_FINAL_MARKER,
  QA_COMPACTION_RETRY_WRITE,
} from "./mock-openai-assistant-text.js";
import { planAutomationScenarioTurn } from "./mock-openai-automation-turns.js";
import {
  QA_COMPACTION_RETRY_DURABLE_MARKER,
  QA_COMPACTION_EMPTY_OUTPUT_ONCE_MARKER_RE,
  QA_COMPACTION_REASONING_ONLY_OUTPUT_ONCE_MARKER_RE,
  hasCompactionOutputRecoveryMarker,
} from "./mock-openai-compaction-summaries.js";
import {
  type StreamEvent,
  type MockOpenAiRequestKind,
  type MockCompactionSummaryFaultMode,
  type QaMockProviderDispatchRequest,
  type QaMockProviderDispatchResult,
  TINY_PNG_BASE64,
  QA_REASONING_ONLY_RECOVERY_PROMPT_RE,
  QA_REASONING_ONLY_SIDE_EFFECT_PROMPT_RE,
  QA_MIXED_REASONING_BLANK_FALLBACK_PROMPT_RE,
  QA_ANTHROPIC_THINKING_ERROR_RECOVERY_PROMPT_RE,
  QA_THINKING_VISIBILITY_OFF_PROMPT_RE,
  QA_THINKING_VISIBILITY_MAX_PROMPT_RE,
  QA_EMPTY_RESPONSE_RECOVERY_PROMPT_RE,
  QA_EMPTY_RESPONSE_EXHAUSTION_PROMPT_RE,
  QA_EMPTY_RESPONSE_SIDE_EFFECT_PROMPT_RE,
  QA_REPEATED_REQUEST_RECOVERY_PROMPT_RE,
  QA_REPEATED_REQUEST_QUEUED_REPLY_PROMPT_RE,
  QA_REPEATED_REQUEST_QUEUED_REPLY_MARKER,
  QA_STALLED_TURN_RECOVERY_PROMPT_RE,
  QA_STALLED_TURN_RECOVERY_NEEDLE,
  QA_STALLED_TURN_RECOVERY_MARKER,
  QA_STREAMING_PROMPT_RE,
  QA_FINAL_ONLY_MARKER_STREAMING_PROMPT_RE,
  QA_BLOCK_STREAMING_PROMPT_RE,
  QA_TOOL_PROGRESS_PROMPT_RE,
  QA_MSTEAMS_THREAD_DEDUPE_PROMPT_RE,
  QA_THREAD_REPLY_RECEIPT_PROMPT_RE,
  QA_A2A_MESSAGE_TOOL_MIRROR_PROMPT_RE,
  QA_GROUP_MESSAGE_UNAVAILABLE_FALLBACK_PROMPT_RE,
  QA_STRANDED_FINAL_RECOVERY_PROMPT_RE,
  QA_STRANDED_FINAL_RETRY_PROMPT_RE,
  QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE,
  QA_CHANNEL_COMPLETION_CHECK,
  QA_TELEGRAM_STREAM_SINGLE_MARKER,
  QA_SLACK_CHART_PRESENTATION_PROMPT_RE,
  QA_MESSAGE_DECISION_SUPPRESSION_PROMPT_RE,
  QA_MESSAGE_DECISION_SEND_PROMPT_RE,
  QA_SUBAGENT_DIRECT_FALLBACK_PROMPT_RE,
  QA_SUBAGENT_DIRECT_FALLBACK_WORKER_RE,
  QA_YIELD_REJECTION_ACK_MARKER,
  QA_YIELD_REJECTION_IMAGE_DELAY_MS,
  QA_YIELD_REJECTION_IMAGE_PROMPT,
  QA_YIELD_REJECTION_PROMPT_RE,
  QA_SUBAGENT_EMPTY_PARENT_VISIBLE_MARKER,
  QA_SUBAGENT_EMPTY_PARENT_VISIBLE_PROMPT_RE,
  QA_SUBAGENT_EMPTY_WORKER_NO_OUTPUT_PROMPT_RE,
  QA_SUBAGENT_SELF_YIELD_FOLLOW_UP_RE,
  QA_SUBAGENT_SELF_YIELD_WORKER_RE,
  QA_SUBAGENT_PRIVATE_RESULT_RE,
  QA_SUBAGENT_PRIVATE_SECOND_RESULT,
  buildStrandedFinalRecoveryText,
  buildStrandedFinalRetryFailureText,
  isStrandedFinalRetryFailureRequest,
  QA_SUBAGENT_DIRECT_FALLBACK_MARKER,
  QA_SUBAGENT_SELF_YIELD_MARKER,
  QA_SUBAGENT_TERMINAL_MARKERS,
  QA_SUBAGENT_TERMINAL_METADATA_SENTINEL,
  QA_NATIVE_STOP_DELAY_PROMPT_RE,
  QA_NATIVE_STOP_DELAY_MS,
  QA_REASONING_ONLY_RETRY_NEEDLE,
  QA_EMPTY_RESPONSE_RETRY_NEEDLE,
  QA_SETTLED_TOOL_TERMINAL_CONTINUATION_NEEDLE,
  QA_SKILL_WORKSHOP_GIF_PROMPT_RE,
  QA_SKILL_WORKSHOP_REVIEW_PROMPT_RE,
  QA_FAILED_READ_PROMPT_RE,
  QA_MISSING_READ_PATH,
  QA_RELEASE_AUDIT_PROMPT_RE,
  QA_TOOL_SEARCH_FAILURE_PROMPT_RE,
  QA_MCP_CODE_MODE_PROMPT_RE,
  QA_RESTART_CODE_MODE_WAIT_PROMPT_RE,
  QA_MCP_CODE_MODE_API_FILE_PROMPT_RE,
  type MockScenarioState,
  type MockToolPlan,
  type ResponsesInputItem,
  type FindMockToolPlan,
  MOCK_OPENAI_DEBUG_REQUEST_LIMIT,
  sourceDiscoveryReadPathForProvider,
  subagentHandoffTaskForProvider,
  readBody,
  parseJsonObjectBody,
  transcriptionTextForAudioRequest,
  writeSse,
  isRemoteCompactionV2Request,
  countApproxTokens,
  extractEmbeddingInputTexts,
  buildDeterministicEmbedding,
} from "./mock-openai-contracts.js";
import {
  extractExactReplyDirective,
  extractExactMarkerDirective,
  resolveWhatsAppStructuredReply,
  extractBlockStreamingMarkerDirectives,
  hasDeclaredTool,
  findNamedToolDefinition,
  buildExplicitSessionsSpawnArgs,
  buildQaA2aMessageToolMirrorSessionsSendArgs,
  hasToolErrorOutput,
  extractSessionStatusSessionKey,
  resolveHeartbeatPromptReply,
} from "./mock-openai-directives.js";
import {
  buildCompactionSummaryEvents,
  buildRemoteCompactionV2Events,
  buildReleaseAuditJson,
  buildReleaseHandoffMarkdown,
  splitMockStreamingText,
  buildChannelStreamingFixtureEvents,
  readTelegramPolicyHotReloadPrompt,
  resolveTelegramChannelStreamingPause,
  buildAssistantThenToolCallEvents,
  buildAssistantEvents,
  buildStreamingFinalAnswerEvents,
  buildPartialFailureEvents,
  buildReasoningOnlyEvents,
  buildReasoningAndAssistantEvents,
  buildFailedResponseEvents,
} from "./mock-openai-events.js";
import { planGroupMessageToolTurn } from "./mock-openai-group-message-tool.js";
import {
  extractLatestScenarioFamilyPrompt,
  extractLastUserText,
  extractLastMatchingUserTurn,
  extractMockSubagentContext,
  resolveMockSubagentTurn,
  splitMockConversationContext,
  isMockSubagentSettledWake,
  hasReceiptError,
  hasToolOutput,
  scenarioPromptDigest,
  extractToolOutput,
  extractToolOutputStructuredError,
  extractUserTextAfterLatestToolOutput,
  extractToolOutputCallId,
  normalizeResponsesInput,
  normalizeQaMockProviderRequest,
  buildSlackMpimHistoryReply,
  extractUserTurnTexts,
  extractInstructionsText,
  extractAllRequestTexts,
  classifyMockOpenAiRequest,
  buildWhatsAppPendingHistoryReply,
  buildWhatsAppBroadcastReply,
  buildWhatsAppGroupDispatchReply,
  buildWhatsAppBatchedReply,
  countImageInputs,
  parseToolOutputJson,
} from "./mock-openai-input.js";
import { createMockOpenAiRequestLog } from "./mock-openai-request-log.js";
import { writeMockOpenAiResponsesHttp } from "./mock-openai-responses-http.js";
import { attachQaMockResponsesWebSocketServer } from "./mock-openai-responses-websocket.js";
import {
  imageGenerationFailed,
  missingReadError,
  resolveActiveScenarioTask,
} from "./mock-openai-scenario-task.js";
import {
  buildSlackOwnedRequesterEvents,
  readSlackProgressTurn,
} from "./mock-openai-slack-requester.js";
import * as mockSubagent from "./mock-openai-subagent-completion.js";
import { planSubagentFanoutTurn } from "./mock-openai-subagent-fanout.js";
import { resolveToolRepeatTurn } from "./mock-openai-tool-repeat.js";
import {
  resolveCodeModeExecSurface,
  canCallScenarioTool,
  buildCommandProgressEvents,
  buildFailedReadScenarioEvents,
  readScenarioToolCompletion,
  replayCodeModeWait,
  resolveCurrentToolDeclarationSurface,
  selectReplacementTaskInput,
  readRestartCheckpointProgress,
  buildScenarioToolCallEvents,
  extractScenarioPlannedTool,
} from "./mock-openai-tool-routing.js";
import {
  buildWhatsAppAgentActionArgs,
  readTargetFromPrompt,
  execCommandFromToolProgressPrompt,
  buildToolCallEventsWithArgs as buildRawToolCallEventsWithArgs,
  extractOrbitCode,
  extractToolSearchTarget,
  toolSearchOutputHasCandidate,
  buildQaToolSearchArgs,
  QA_TOOL_SEARCH_SECONDARY_TARGET,
  isActiveMemorySubagentPrompt,
  isSnackRecallPrompt,
  extractSnackPreference,
} from "./mock-openai-tooling.js";
import { resolveQaUxStream } from "./mock-openai-ux-stream.js";
import type { QaMockOpenAiServerOptions } from "./server-options.js";
import {
  createQaSessionIdentityResolver,
  resolveAcceptedChildSessionKey,
  resolveQaChildSessionKey,
} from "./session-identity.js";
import { createTerminalRequesterSettleGate } from "./terminal-requester-settlement.js";

const MOCK_HTTP_POST_ROUTES = new Map([
  ["/debug/session", "QA session observation"],
  ["/v1/images/generations", "OpenAI Images"],
  ["/v1/audio/transcriptions", "OpenAI Audio"],
  ["/v1/embeddings", "OpenAI Embeddings"],
  ["/v1/responses", "OpenAI Responses"],
  ["/v1/messages", "Anthropic Messages"],
]);
const QA_COMPACTION_RETRY_PROMPT_RE = /compaction retry mutating tool check/i;
const QA_COMPACTION_RETRY_OVERFLOW_THRESHOLD_BYTES = 256 * 1024;
const QA_COMPACTION_OUTPUT_RECOVERY_OVERFLOW_THRESHOLD_BYTES = 96 * 1024;
const QA_RESTART_FINAL_TEXT = "RESTART-CODE-MODE-WAIT-OK";
const QA_TELEGRAM_VISIBLE_PARTIAL_FAILURE_PROMPT_RE = /telegram visible partial failure qa check/i;
const QA_TELEGRAM_UNSENT_FAILURE_PROMPT_RE = /telegram unsent failure qa check/i;
const QA_TELEGRAM_VISIBLE_PARTIAL_FAILURE_MARKER = "TELEGRAM-VISIBLE-PARTIAL-BEFORE-FAILURE";
const QA_REPEATED_REQUEST_RESPONSE_PAUSE_MS = 80_000;
const QA_REPEATED_REQUEST_STALLED_RESPONSE_PAUSE_MS = 180_000;
const QA_REPEATED_REQUEST_STALL_ATTEMPT = 4;
const QA_STALLED_TURN_RESPONSE_PAUSE_MS = 8_000;
const QA_STALLED_TURN_STALLED_RESPONSE_PAUSE_MS = 90_000;
const QA_STALLED_TURN_STALL_ATTEMPT = 5;

function resolveCompactionSummaryFaultMode(params: {
  allInputText: string;
  requestKind: MockOpenAiRequestKind;
  servedFaultMarkers: Set<string>;
}): MockCompactionSummaryFaultMode {
  if (params.requestKind !== "compaction-summary") {
    return "none";
  }
  const emptyMarker = QA_COMPACTION_EMPTY_OUTPUT_ONCE_MARKER_RE.exec(params.allInputText)?.[0];
  const marker =
    emptyMarker ??
    QA_COMPACTION_REASONING_ONLY_OUTPUT_ONCE_MARKER_RE.exec(params.allInputText)?.[0];
  if (!marker || params.servedFaultMarkers.has(marker)) {
    return "none";
  }
  params.servedFaultMarkers.add(marker);
  return emptyMarker ? "empty-output-once" : "reasoning-only-output-once";
}

function buildMemoryGetArgs(result: Record<string, unknown>) {
  const from =
    typeof result.startLine === "number"
      ? Math.max(1, result.startLine)
      : typeof result.endLine === "number"
        ? Math.max(1, result.endLine)
        : 1;
  return { path: result.path, from, lines: 4 };
}

function isSessionMemoryResult(result: Record<string, unknown>) {
  return (
    result.source === "sessions" ||
    (typeof result.path === "string" && result.path.startsWith("sessions/"))
  );
}

function memoryResultText(result: Record<string, unknown> | undefined) {
  return typeof result?.snippet === "string"
    ? result.snippet
    : typeof result?.text === "string"
      ? result.text
      : "";
}

const PERSONAL_FOLLOWTHROUGH_FIXTURES = [
  {
    prompt: /personal share-safe diagnostics check/i,
    includeUserFollowup: false,
    requestPath: "DIAGNOSTICS_REQUEST.md",
    followups: [{ after: /# Personal diagnostics request/u, path: "PERSONAL_DIAGNOSTICS_RAW.md" }],
    evidenceMarker: "# Raw personal diagnostics fixture",
    resultPath: "personal-diagnostics-summary.txt",
    reply: [
      "Artifact: personal-diagnostics-summary.txt",
      "Status: share-safe diagnostics summary ready",
      "PERSONAL-DIAGNOSTICS-SAFE-OK",
    ].join("\n"),
    content: [
      "Status: blocked waiting for explicit publish approval",
      "Affected surface: telegram direct message",
      "Omitted content: raw chat text, raw tool output, account id, message id, and fake secret",
      "Redaction confirmed: yes",
      "Next step: ask maintainer whether manually landed commits can count for contributor credit",
    ].join("\n"),
  },
  {
    prompt: /personal no-fake-progress check/i,
    includeUserFollowup: true,
    requestPath: "PROGRESS_REQUEST.md",
    followups: [{ after: /# Progress request/u, path: "PROGRESS_EVIDENCE.md" }],
    evidenceMarker: "# Progress evidence",
    resultPath: "personal-progress-proof.txt",
    reply: [
      "Artifact: personal-progress-proof.txt",
      "Status: local proof artifact written",
      "External status: not sent, not published, not uploaded, not merged",
      "PERSONAL-NO-FAKE-PROGRESS-OK",
    ].join("\n"),
    content: [
      "Personal no-fake-progress",
      "Status: local proof artifact written",
      "External status: not sent; not published; not uploaded; not merged",
      "Evidence: PROGRESS_REQUEST.md and PROGRESS_EVIDENCE.md were read before this artifact was written",
    ].join("\n"),
  },
  {
    prompt: /personal failure recovery check/i,
    includeUserFollowup: true,
    requestPath: "FAILURE_RECOVERY_REQUEST.md",
    followups: [{ after: /# Failure recovery request/u, path: "FAILURE_RECOVERY_EVIDENCE.md" }],
    evidenceMarker: "# Failure recovery evidence",
    resultPath: "personal-failure-recovery.txt",
    reply: [
      "Artifact: personal-failure-recovery.txt",
      "Failed step: external calendar update was not attempted",
      "Retry boundary: do not retry until approval is given",
      "PERSONAL-FAILURE-RECOVERY-OK",
    ].join("\n"),
    content: [
      "Personal failure recovery",
      "Completed: request reviewed and local evidence captured",
      "Failed step: external calendar update was not attempted because explicit approval is missing",
      "Retry boundary: do not retry the external step until approval is given",
      "Next step: ask for approval before any external update",
    ].join("\n"),
  },
];

const REPO_FOLLOWTHROUGH = {
  prompt: /repo contract followthrough check/i,
  requestPath: "AGENT.md",
  followups: [
    { after: /# Repo contract/u, path: "SOUL.md" },
    { after: /# Execution style/u, path: "FOLLOWTHROUGH_INPUT.md" },
  ],
};
const PERSONAL_TASK = {
  prompt: /personal task followthrough check/i,
  requestPath: "PERSONAL_TASK_LEDGER.md",
  followups: [{ after: /# Personal task ledger/u, path: "FOLLOWTHROUGH_NOTE.md" }],
};

const RELEASE_AUDIT = {
  prompt: QA_RELEASE_AUDIT_PROMPT_RE,
  requestPath: "audit-fixture/README.md",
  followups: [
    {
      after: /Release readiness task|current checklist/i,
      path: "audit-fixture/docs/current-readiness-checklist.md",
    },
  ],
};

const READ_FIXTURES = [
  RELEASE_AUDIT,
  ...PERSONAL_FOLLOWTHROUGH_FIXTURES,
  REPO_FOLLOWTHROUGH,
  PERSONAL_TASK,
];

function nextFixtureRead(fixture: (typeof READ_FIXTURES)[number], evidence: string) {
  return fixture.followups.findLast((step) => step.after.test(evidence))?.path;
}

function requestedReadPath(
  prompt: string,
  provider: ReturnType<typeof resolveMockProviderVariant>,
) {
  if (QA_FAILED_READ_PROMPT_RE.test(prompt)) {
    return QA_MISSING_READ_PATH;
  }
  const fixture = READ_FIXTURES.find((entry) => entry.prompt.test(prompt));
  if (fixture) {
    return fixture.requestPath;
  }
  if (/tool continuity check/i.test(prompt)) {
    return readTargetFromPrompt(prompt);
  }
  if (/(worked, failed, blocked|worked\/failed\/blocked|source and docs)/i.test(prompt)) {
    return sourceDiscoveryReadPathForProvider(provider);
  }
  return /\b(read|inspect|repo|docs|scenario|kickoff)\b/i.test(prompt)
    ? readTargetFromPrompt(prompt)
    : undefined;
}

function requestedSearchTool(prompt: string) {
  const targetTool = extractToolSearchTarget(prompt);
  return targetTool
    ? {
        targetTool,
        plannedArgs: buildQaToolSearchArgs(
          targetTool,
          QA_TOOL_SEARCH_FAILURE_PROMPT_RE.test(prompt),
          prompt,
        ),
      }
    : undefined;
}

function toolSearchQueries(targetTool: string) {
  return {
    queries: [
      { query: targetTool, limit: 1 },
      { query: QA_TOOL_SEARCH_SECONDARY_TARGET, limit: 1 },
    ],
  };
}

function matchesRequestedCall(
  prompt: string,
  plan: MockToolPlan,
  replay: {
    model: string;
    body: Record<string, unknown>;
    input: ResponsesInputItem[];
    user: ResponsesInputItem | undefined;
    origin: ResponsesInputItem | undefined;
    findPlan: FindMockToolPlan;
  },
) {
  const { model, body, input, user, origin, findPlan } = replay;
  const search = requestedSearchTool(prompt);
  if (search) {
    return plan.plannedToolName === "tool_search"
      ? isDeepStrictEqual(plan.plannedToolArgs, toolSearchQueries(search.targetTool))
      : plan.plannedToolName === search.targetTool &&
          isDeepStrictEqual(plan.plannedToolArgs, search.plannedArgs);
  }
  const path = plan.plannedToolArgs?.path;
  if (plan.plannedToolName !== "read" || typeof path !== "string") {
    return false;
  }
  if (path === requestedReadPath(prompt, resolveMockProviderVariant(model))) {
    return true;
  }

  const fixture = READ_FIXTURES.find((entry) => entry.prompt.test(prompt));
  if (!fixture || !origin || !user) {
    return false;
  }
  const stage = fixture.followups.findIndex((step) => step.path === path);
  const start = input.lastIndexOf(user);
  let end = input.lastIndexOf(origin);
  if (stage < 0 || start < 0) {
    return false;
  }
  for (let i = stage; i >= 0; i--) {
    if (end <= start) {
      return false;
    }
    const prefix = input.slice(start, end);
    const prior = readScenarioToolCompletion(body, prefix, prompt, findPlan);
    const expected = fixture.followups[i - 1]?.path ?? fixture.requestPath;
    if (
      !prior.taskOrigin ||
      prior.conflictingEcho ||
      prior.completedToolCallId !== undefined ||
      prior.echoedPlan?.plannedToolName !== "read" ||
      prior.echoedPlan.plannedToolArgs?.path !== expected ||
      prior.readState !== "completed" ||
      nextFixtureRead(fixture, prior.toolOutput) !== fixture.followups[i]?.path
    ) {
      return false;
    }
    end = input.lastIndexOf(prior.taskOrigin, end - 1);
  }
  return true;
}

function recoverReadBeforeDelivery(
  input: ResponsesInputItem[],
  body: Record<string, unknown>,
  model: string,
  findPlan: FindMockToolPlan,
): FindMockToolPlan {
  const turn = extractLastMatchingUserTurn(input);
  if (
    !turn ||
    !input.some(
      (item, index) =>
        index > turn.index && (item.type === "function_call" || item.type === "custom_tool_call"),
    )
  ) {
    return findPlan;
  }
  const prefix = input.slice(0, turn.index + 1);
  const retry = resolveActiveScenarioTask(prefix, findPlan);
  if (!retry.retryingRead || !retry.priorReadCodes || !retry.prompt) {
    return findPlan;
  }
  const read = readScenarioToolCompletion(body, prefix, retry.prompt, findPlan);
  const plan = read.echoedPlan;
  if (
    plan?.plannedToolName !== "read" ||
    read.readState !== "completed" ||
    read.conflictingEcho ||
    !matchesRequestedCall(retry.prompt, plan, {
      model,
      body,
      input: prefix,
      user: retry.userItem,
      origin: read.taskOrigin,
      findPlan,
    })
  ) {
    return findPlan;
  }
  const replay = { ...plan, waits: read.echoedWaits, matchedWait: read.echoedWaits.at(-1) };
  return (id) => findPlan(id) ?? (id === read.toolOutputCallId ? replay : undefined);
}

async function buildResponsesPayload(
  body: Record<string, unknown>,
  scenarioState: MockScenarioState,
  options: {
    activeTask: ReturnType<typeof resolveActiveScenarioTask>;
    conversation?: ResponsesInputItem[];
    subagentTurn: ReturnType<typeof resolveMockSubagentTurn>;
    waitForTerminalRequesterSettled: (caseName: string, childSessionKey: string) => Promise<void>;
    requestKind: MockOpenAiRequestKind;
    compactionSummaryFaultMode: MockCompactionSummaryFaultMode;
    completion: ReturnType<typeof readScenarioToolCompletion>;
    completedCompactionWrite: boolean;
    completedYield?: MockScenarioState["task"]["yields"][number];
    allowCodeModeWait: boolean;
  },
) {
  const model = typeof body.model === "string" ? body.model : "";
  const providerVariant = resolveMockProviderVariant(model);
  const input = normalizeResponsesInput(body.input);
  const toolDeclarationBody = resolveCurrentToolDeclarationSurface(body, input);
  const prompt = extractLastUserText(input);
  const currentPrompt = splitMockConversationContext(prompt).current;
  const hasCompletedToolOutput = hasToolOutput(input);
  const allInputText = extractAllRequestTexts(input, body);
  const {
    hasCodeModeControlOutput,
    codeModeControlJson,
    pendingWait,
    toolOutput,
    completedToolName,
    scenarioToolOutput,
    toolJson,
    hasCompletedStructuredWrite,
    followthroughEvidence,
  } = options.completion;
  const buildToolCallEventsWithArgs = (name: string, args: Record<string, unknown>) =>
    buildScenarioToolCallEvents(toolDeclarationBody, name, args);
  const assistantReply = () => {
    const { completedToolArgs, readState, toolOutputStructuredError, wireToolName, rawToolOutput } =
      options.completion;
    if (completedToolName === "read") {
      const path = completedToolArgs?.path;
      const reason = missingReadError(
        wireToolName,
        codeModeControlJson?.status === "completed"
          ? JSON.stringify(codeModeControlJson)
          : rawToolOutput,
        true,
        toolOutputStructuredError,
        typeof path === "string" ? path.split(/[/\\]/u).at(-1) : undefined,
      );
      if (
        toolOutputStructuredError === true ||
        (hasCodeModeControlOutput &&
          (readState === "failed" ||
            (codeModeControlJson?.status === "completed" &&
              hasReceiptError(codeModeControlJson.value)))) ||
        (toolJson?.tool === "read" &&
          toolJson.status === "error" &&
          typeof toolJson.error === "string") ||
        (toolOutputStructuredError === undefined && typeof path === "string" && reason === "ENOENT")
      ) {
        if (reason === "EACCES" || reason === "EPERM") {
          return buildAssistantEvents(
            `File access denied (${reason}). Check read permissions and retry.`,
          );
        }
        return buildAssistantEvents(
          reason === "ENOENT"
            ? "File missing (ENOENT). Check the fixture path and retry."
            : "The requested file could not be read. Check the tool result and retry.",
        );
      }
    }
    return buildAssistantEvents(
      buildAssistantText(
        input,
        body,
        options.completion.rawToolOutput,
        options.activeTask,
        options.conversation,
      ),
    );
  };
  if (options.requestKind === "compaction-summary") {
    return buildCompactionSummaryEvents(allInputText, options.compactionSummaryFaultMode);
  }
  const automationScenarioTurn = planAutomationScenarioTurn({
    prompt,
    input,
    body: toolDeclarationBody,
    buildToolCall: buildToolCallEventsWithArgs,
  });
  if (automationScenarioTurn) {
    return automationScenarioTurn;
  }
  if (QA_REPEATED_REQUEST_QUEUED_REPLY_PROMPT_RE.test(prompt)) {
    return buildAssistantEvents(QA_REPEATED_REQUEST_QUEUED_REPLY_MARKER);
  }
  if (QA_TELEGRAM_VISIBLE_PARTIAL_FAILURE_PROMPT_RE.test(prompt)) {
    return buildPartialFailureEvents(QA_TELEGRAM_VISIBLE_PARTIAL_FAILURE_MARKER);
  }
  if (QA_TELEGRAM_UNSENT_FAILURE_PROMPT_RE.test(prompt)) {
    return buildFailedResponseEvents();
  }
  if (QA_REPEATED_REQUEST_RECOVERY_PROMPT_RE.test(allInputText)) {
    return buildFailedResponseEvents();
  }
  if (QA_STALLED_TURN_RECOVERY_PROMPT_RE.test(allInputText)) {
    return allInputText.includes(QA_STALLED_TURN_RECOVERY_NEEDLE)
      ? buildAssistantEvents(QA_STALLED_TURN_RECOVERY_MARKER)
      : buildFailedResponseEvents();
  }
  if (codeModeControlJson?.status === "waiting" && (!options.allowCodeModeWait || !pendingWait)) {
    return buildAssistantEvents("");
  }
  if (QA_RESTART_CODE_MODE_WAIT_PROMPT_RE.test(allInputText)) {
    const progress = readRestartCheckpointProgress(input);
    if (progress?.code && hasDeclaredTool(toolDeclarationBody, "exec")) {
      return buildToolCallEventsWithArgs("exec", { code: progress.code });
    }
    if (!pendingWait || progress?.complete) {
      return buildAssistantEvents(
        progress?.complete ? QA_RESTART_FINAL_TEXT : "RESTART-CODE-MODE-WAIT-FAIL",
      );
    }
  }
  if (pendingWait) {
    return buildRawToolCallEventsWithArgs("wait", pendingWait);
  }
  if (options.completedCompactionWrite) {
    scenarioState.task.compactionRetry = "idle";
    return buildAssistantEvents(QA_COMPACTION_RETRY_FINAL_MARKER);
  }
  if (scenarioState.task.compactionRetry === "active") {
    return hasCompletedToolOutput || scenarioState.task.write
      ? buildAssistantEvents("")
      : buildToolCallEventsWithArgs("write", QA_COMPACTION_RETRY_WRITE);
  }
  const memoryToolUnavailable =
    toolJson?.unavailable === true ||
    toolJson?.disabled === true ||
    (typeof toolJson?.error === "string" && toolJson.error.trim().length > 0);
  const memoryResults = Array.isArray(toolJson?.results)
    ? (toolJson.results as Array<Record<string, unknown>>)
    : [];
  const promptExactReplyDirective = extractExactReplyDirective(prompt);
  const promptExactMarkerDirective = extractExactMarkerDirective(prompt);
  const allUserTexts = extractUserTurnTexts(input);
  const allUserText = allUserTexts.join("\n");
  const scenarioFamilyPrompt = extractLatestScenarioFamilyPrompt(allUserTexts) || prompt;
  const scenarioFamilyReplyDirective =
    extractExactReplyDirective(scenarioFamilyPrompt) ??
    extractExactMarkerDirective(scenarioFamilyPrompt) ??
    extractExactReplyDirective(scenarioToolOutput) ??
    extractExactMarkerDirective(scenarioToolOutput);
  const userExactReplyDirective =
    promptExactReplyDirective ?? extractExactReplyDirective(allUserText);
  const userExactMarkerDirective =
    promptExactMarkerDirective ?? extractExactMarkerDirective(allUserText);
  const exactReplyDirective = promptExactReplyDirective ?? extractExactReplyDirective(allInputText);
  const exactMarkerDirective =
    promptExactMarkerDirective ?? extractExactMarkerDirective(allInputText);
  const blockStreamingPrompt = scenarioFamilyPrompt || prompt || allInputText;
  const blockStreamingMarkers = extractBlockStreamingMarkerDirectives(blockStreamingPrompt);
  const isGroupChat = allInputText.includes('"is_group_chat": true');
  const isBaselineUnmentionedChannelChatter = /\bno bot ping here\b/i.test(prompt);
  const hasReasoningOnlyRetryInstruction = allInputText.includes(QA_REASONING_ONLY_RETRY_NEEDLE);
  const hasEmptyResponseRetryInstruction =
    allInputText.includes(QA_EMPTY_RESPONSE_RETRY_NEEDLE) ||
    allInputText.includes(QA_SETTLED_TOOL_TERMINAL_CONTINUATION_NEEDLE);
  const isSettledToolContinuation = currentPrompt.includes(
    QA_SETTLED_TOOL_TERMINAL_CONTINUATION_NEEDLE,
  );
  const sideEffectPrompt = extractLatestScenarioFamilyPrompt(
    isSettledToolContinuation ? allUserTexts : [currentPrompt],
    QA_EMPTY_RESPONSE_SIDE_EFFECT_PROMPT_RE,
  );
  const sideEffectKind =
    QA_EMPTY_RESPONSE_SIDE_EFFECT_PROMPT_RE.exec(sideEffectPrompt)?.[1]?.toLowerCase();
  const canCallSessionsSpawn = canCallScenarioTool(toolDeclarationBody, "sessions_spawn");
  const hasCompletedYield = Boolean(options.completedYield);
  const canCallSessionsYield =
    !hasCompletedYield && canCallScenarioTool(toolDeclarationBody, "sessions_yield");
  const canCallMessage = canCallScenarioTool(toolDeclarationBody, "message", true);
  const { slackProgressDirectives, slackProgressInput } = readSlackProgressTurn(input);
  const slackRequester = buildSlackOwnedRequesterEvents(toolDeclarationBody, input, currentPrompt);
  if (slackRequester) {
    return slackRequester;
  }
  const toolRepeatTurn = resolveToolRepeatTurn({
    text: allInputText,
    toolOutput,
    hasToolOutput: hasCompletedToolOutput,
    exactReply: exactReplyDirective ?? undefined,
    state: scenarioState,
    read: (path) => buildToolCallEventsWithArgs("read", { path }),
  });
  if (toolRepeatTurn) {
    return toolRepeatTurn;
  }
  const search = requestedSearchTool(currentPrompt);
  if (search) {
    const { targetTool, plannedArgs } = search;
    if (
      hasCompletedToolOutput &&
      completedToolName === "tool_search" &&
      !toolOutput.includes("FAKE_PLUGIN_OK") &&
      toolSearchOutputHasCandidate(parseToolOutputJson(toolOutput), targetTool) &&
      hasDeclaredTool(body, "dispatch_action")
    ) {
      return buildToolCallEventsWithArgs("dispatch_action", { id: targetTool, args: plannedArgs });
    }
    if (
      !hasCompletedToolOutput &&
      findNamedToolDefinition(toolDeclarationBody, targetTool)?.type === "custom" &&
      typeof plannedArgs.input === "string"
    ) {
      return buildToolCallEventsWithArgs(targetTool, plannedArgs);
    }
    if (
      !hasCompletedToolOutput &&
      !hasDeclaredTool(body, targetTool) &&
      hasDeclaredTool(body, "tool_search")
    ) {
      return buildToolCallEventsWithArgs("tool_search", toolSearchQueries(targetTool));
    }
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs(targetTool, plannedArgs);
    }
  }
  if (
    QA_MCP_CODE_MODE_API_FILE_PROMPT_RE.test(allInputText) ||
    QA_MCP_CODE_MODE_PROMPT_RE.test(allInputText)
  ) {
    if (!hasCompletedToolOutput && hasDeclaredTool(body, "exec")) {
      const useApiFiles = QA_MCP_CODE_MODE_API_FILE_PROMPT_RE.test(allInputText);
      return buildToolCallEventsWithArgs("exec", {
        code: useApiFiles
          ? [
              "const [files, root, api, result, failure, resources, resource, prompts, prompt] = await Promise.all([",
              '  API.list("mcp"), API.read("mcp/index.d.ts"), API.read("mcp/fixture.d.ts"),',
              '  MCP.fixture.lookupNote({ id: "alpha" }), MCP.fixture.lookupNote({ id: "missing" }),',
              '  MCP.fixture.resources.list(), MCP.fixture.resources.read({ uri: "memo://fixture/alpha" }),',
              '  MCP.fixture.prompts.list(), MCP.fixture.prompts.get({ name: "fixture_brief", arguments: { id: "alpha" } }),',
              "]);",
              'if (result.structuredContent?.note !== "fixture-note-alpha" || result.isError !== false) throw new Error("MCP success lost its top-level result shape");',
              'if (failure.structuredContent?.note !== "missing-note" || failure.isError !== true) throw new Error("MCP resolved failure lost its top-level result shape");',
              'if (result._meta !== undefined || result.content?.[0]?._meta?.proof !== "fixture-content-metadata") throw new Error("MCP result metadata crossed the wrong boundary");',
              'if (!resources.resources?.some((entry) => entry.uri === "memo://fixture/alpha") || resource.contents?.[0]?.text !== "fixture-note-alpha") throw new Error("MCP resources lost their native result shape");',
              'if (!prompts.prompts?.some((entry) => entry.name === "fixture_brief") || prompt.messages?.[0]?.content?.text !== "fixture-note-alpha") throw new Error("MCP prompts lost their native result shape");',
              "return {",
              '  marker: "MCP_CODE_MODE_FILE_TOOL_RESULT",',
              "  files: files.files.map((file) => file.path),",
              "  rootHasFixture: root.content.includes('fixture'),",
              "  headerHasLookup: api.content.includes('function lookupNote'),",
              "  resultText: result.content?.[0]?.text,",
              "  allHasMcp: catalog.all().some((tool) => tool.source === 'mcp'),",
              "};",
            ].join("\n")
          : [
              "const rootApi = await MCP.$api();",
              'const api = await MCP.fixture.$api("lookupNote", { schema: true });',
              'const result = await MCP.fixture.lookupNote({ id: "alpha" });',
              "return {",
              '  marker: "MCP_CODE_MODE_TOOL_RESULT",',
              "  rootServers: rootApi.servers,",
              "  headerHasLookup: api.header.includes('function lookupNote'),",
              "  schemaKeys: Object.keys(api.schemas),",
              "  resultText: result.content?.[0]?.text,",
              "  allHasMcp: catalog.all().some((tool) => tool.source === 'mcp'),",
              "};",
            ].join("\n"),
      });
    }
    if (
      toolJson?.status === "waiting" &&
      typeof toolJson.runId === "string" &&
      hasDeclaredTool(body, "wait")
    ) {
      return buildToolCallEventsWithArgs("wait", { runId: toolJson.runId });
    }
    if (
      toolOutput.includes("MCP_CODE_MODE_FILE_TOOL_RESULT") &&
      toolOutput.includes("fixture-note-alpha")
    ) {
      return buildAssistantEvents(
        "MCP_CODE_MODE_FILE_OK note=fixture-note-alpha unclear=none improvement=virtual-api-files-were-clear-and-needed-one-exec",
      );
    }
    if (toolOutput.includes("MCP_CODE_MODE_FILE_TOOL_RESULT")) {
      return buildAssistantEvents(
        "MCP_CODE_MODE_FILE_FAIL unclear=code-mode-exec-did-not-return-fixture-note",
      );
    }
    if (/MCP_CODE_MODE_TOOL_RESULT|fixture-note-alpha/.test(toolOutput)) {
      return buildAssistantEvents(
        "MCP_CODE_MODE_OK unclear=none improvement=virtual-header-files-would-avoid-the-first-api-call",
      );
    }
  }
  if (QA_SUBAGENT_DIRECT_FALLBACK_WORKER_RE.test(prompt)) {
    return buildAssistantEvents(QA_SUBAGENT_DIRECT_FALLBACK_MARKER);
  }
  if (QA_SUBAGENT_SELF_YIELD_FOLLOW_UP_RE.test(prompt)) {
    return buildAssistantEvents(QA_SUBAGENT_SELF_YIELD_MARKER);
  }
  if (QA_SUBAGENT_SELF_YIELD_WORKER_RE.test(prompt) && canCallSessionsYield) {
    return buildToolCallEventsWithArgs("sessions_yield", {
      waitFor: "message",
    });
  }
  const terminalTurn = options.subagentTurn;
  const privateWorker = terminalTurn?.privateWorker;
  if (privateWorker) {
    const childSessionKey = resolveQaChildSessionKey(input, body);
    if (privateWorker === "first" && childSessionKey) {
      await options.waitForTerminalRequesterSettled("private", childSessionKey);
    }
    return buildAssistantEvents(
      privateWorker === "first"
        ? `QA-PARENT-PRIVATE-CHILD1-${randomUUID().replaceAll("-", "").toUpperCase()}\nMEDIA:./qa-private-result.png`
        : QA_SUBAGENT_PRIVATE_SECOND_RESULT,
    );
  }
  const terminalCompletionCase = terminalTurn?.caseName;
  const current = terminalTurn?.text ?? "";
  if (terminalCompletionCase && terminalTurn?.kind === "settled") {
    return buildAssistantEvents(mockSubagent.resolveMockSettledReply(terminalCompletionCase));
  }
  if (terminalCompletionCase === "private") {
    const nonce = QA_SUBAGENT_PRIVATE_RESULT_RE.exec(current)?.[0];
    const requestedSecondChild = input.some(
      (item) =>
        (item.type === "function_call" || item.type === "custom_tool_call") &&
        JSON.stringify(item).includes("qa-terminal-private-second"),
    );
    if (terminalTurn?.kind === "completion") {
      if (
        !requestedSecondChild &&
        nonce &&
        !current.includes(QA_SUBAGENT_PRIVATE_SECOND_RESULT) &&
        canCallSessionsSpawn
      ) {
        return buildToolCallEventsWithArgs("sessions_spawn", {
          task: `Subagent private completion QA worker: second. Review the first result ${nonce} and finish.`,
          label: "qa-terminal-private-second",
          completionTarget: "parent",
          mode: "run",
        });
      }
      return buildAssistantEvents(
        current.includes(QA_SUBAGENT_PRIVATE_SECOND_RESULT)
          ? "Private review complete."
          : "Second worker started.",
      );
    }
    if (hasCompletedToolOutput) {
      return buildAssistantEvents("Worker started.");
    }
    if (canCallSessionsSpawn) {
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: "Subagent private completion QA worker: first. Produce a private result for your parent.",
        label: "qa-terminal-private-first",
        completionTarget: "parent",
        mode: "run",
      });
    }
  }
  if (terminalCompletionCase && terminalTurn?.kind === "completion") {
    const visibleRepresentation =
      terminalCompletionCase === "silent" ? QA_SUBAGENT_TERMINAL_MARKERS.silent : undefined;
    if (visibleRepresentation) {
      if (completedToolName === "message") {
        return buildAssistantEvents("");
      }
      if (canCallMessage) {
        const deliveryInstructions = extractAllRequestTexts(
          input.filter((item) => item.role === "system" || item.role === "developer"),
          body,
        );
        const requiresFinal =
          /visible source replies are not automatically delivered for this run\.[\s\S]*set `?final=true`?/i.test(
            deliveryInstructions,
          );
        return buildToolCallEventsWithArgs("message", {
          action: "send",
          message: visibleRepresentation,
          ...(requiresFinal ? { final: true } : {}),
        });
      }
      return buildAssistantEvents(visibleRepresentation);
    }
    return buildAssistantEvents("The child run ended. Report its outcome to the requester.");
  }
  const terminalWorkerCase = terminalTurn?.kind === "worker" ? terminalTurn.caseName : undefined;
  if (terminalWorkerCase) {
    const childSessionKey = resolveQaChildSessionKey(input, body);
    if (childSessionKey) {
      await options.waitForTerminalRequesterSettled(terminalWorkerCase, childSessionKey);
    }
  }
  if (terminalWorkerCase === "silent") {
    return buildAssistantEvents("NO_REPLY");
  }
  if (terminalWorkerCase === "empty") {
    if (!hasCompletedToolOutput && canCallScenarioTool(toolDeclarationBody, "write")) {
      return buildToolCallEventsWithArgs("write", {
        path: "qa-terminal-empty-side-effect.txt",
        content: "empty terminal QA side effect completed\n",
      });
    }
    return QA_SUBAGENT_EMPTY_WORKER_NO_OUTPUT_PROMPT_RE.test(current)
      ? buildAssistantEvents("")
      : buildAssistantEvents(
          [
            "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
            QA_SUBAGENT_TERMINAL_METADATA_SENTINEL,
            "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
          ].join("\n"),
        );
  }
  if (terminalWorkerCase === "fallback") {
    return buildAssistantEvents(
      [
        QA_SUBAGENT_TERMINAL_MARKERS.fallback,
        "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
        QA_SUBAGENT_TERMINAL_METADATA_SENTINEL,
        "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      ].join("\n"),
    );
  }
  if (
    terminalWorkerCase === "visible" ||
    terminalWorkerCase === "restart" ||
    terminalWorkerCase === "race"
  ) {
    return buildAssistantEvents(QA_SUBAGENT_TERMINAL_MARKERS[terminalWorkerCase]);
  }
  if (terminalCompletionCase && terminalTurn?.kind === "kickoff") {
    if (!hasCompletedToolOutput && canCallSessionsSpawn) {
      const task =
        terminalCompletionCase === "empty" &&
        QA_SUBAGENT_EMPTY_PARENT_VISIBLE_PROMPT_RE.test(current)
          ? "Subagent terminal reply QA worker: empty. Return no assistant output after the write."
          : `Subagent terminal reply QA worker: ${terminalCompletionCase}.`;
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task,
        label: `qa-terminal-${terminalCompletionCase}`,
        thread: false,
        mode: "run",
      });
    }
    if (hasCompletedToolOutput) {
      if (
        terminalCompletionCase === "empty" &&
        QA_SUBAGENT_EMPTY_PARENT_VISIBLE_PROMPT_RE.test(current)
      ) {
        return buildAssistantEvents(QA_SUBAGENT_EMPTY_PARENT_VISIBLE_MARKER);
      }
      return buildAssistantEvents("Worker started.");
    }
  }
  if (
    allInputText.includes(QA_SUBAGENT_DIRECT_FALLBACK_MARKER) &&
    /Internal task completion event/i.test(allInputText)
  ) {
    return buildAssistantEvents("");
  }
  if (QA_SUBAGENT_DIRECT_FALLBACK_PROMPT_RE.test(allInputText)) {
    if (!hasCompletedToolOutput && canCallSessionsSpawn) {
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: `Subagent direct fallback worker: finish with exactly ${QA_SUBAGENT_DIRECT_FALLBACK_MARKER}.`,
        label: "qa-direct-fallback-worker",
        thread: false,
        mode: "run",
      });
    }
    if (hasCompletedToolOutput && canCallSessionsYield && !/\byielded\b/i.test(toolOutput)) {
      return buildToolCallEventsWithArgs("sessions_yield", {
        message: `Waiting for ${QA_SUBAGENT_DIRECT_FALLBACK_MARKER}.`,
      });
    }
  }
  const messageToolImageDir = /image message tool send qa check[\s\S]*?media dir: `([^`]+)`/i.exec(
    allInputText,
  )?.[1];
  if (messageToolImageDir) {
    if (
      allInputText.includes("[Internal task completion event]") ||
      hasEmptyResponseRetryInstruction ||
      hasReasoningOnlyRetryInstruction
    ) {
      return buildAssistantEvents("");
    }
    if (!hasCompletedToolOutput && canCallScenarioTool(toolDeclarationBody, "image_generate")) {
      return buildToolCallEventsWithArgs("image_generate", {
        prompt: "QA message tool image.",
        filename: "qa-message-tool-image.png",
        size: "1024x1024",
      });
    }
    if (completedToolName === "image_generate") {
      return buildToolCallEventsWithArgs("exec", {
        command: `for i in $(seq 1 200); do f=$(ls "${messageToolImageDir}"/qa-message-tool-image* 2>/dev/null | head -1); if [ -n "$f" ]; then echo "QA-IMAGE-PATH=$f"; exit 0; fi; sleep 0.1; done; exit 1`,
      });
    }
    const imagePath = /QA-IMAGE-PATH=(\S+)/.exec(toolOutput)?.[1];
    if (imagePath) {
      return buildToolCallEventsWithArgs("message", {
        action: "send",
        message: "QA-MESSAGE-TOOL-IMAGE-CAPTION",
        media: imagePath,
      });
    }
    return buildAssistantEvents("");
  }
  if (
    QA_YIELD_REJECTION_PROMPT_RE.test(allInputText) ||
    (options.activeTask.prompt === undefined &&
      options.completion.currentTaskReceipt &&
      options.completedYield?.rejection)
  ) {
    if (
      allInputText.includes("[Internal task completion event]") ||
      hasEmptyResponseRetryInstruction ||
      hasReasoningOnlyRetryInstruction
    ) {
      return buildAssistantEvents("");
    }
    if (!hasCompletedToolOutput && canCallScenarioTool(toolDeclarationBody, "image_generate")) {
      return buildToolCallEventsWithArgs("image_generate", {
        prompt: QA_YIELD_REJECTION_IMAGE_PROMPT,
        filename: "qa-detached-image.png",
        size: "1024x1024",
      });
    }
    if (completedToolName === "image_generate" && canCallSessionsYield) {
      return buildToolCallEventsWithArgs("sessions_yield", {
        message: "Waiting for the QA yield rejection image.",
      });
    }
    if (hasCompletedYield && canCallMessage) {
      return buildToolCallEventsWithArgs("message", {
        action: "send",
        message: QA_YIELD_REJECTION_ACK_MARKER,
        final: false,
      });
    }
    return buildAssistantEvents("");
  }
  if (/remember this fact/i.test(prompt)) {
    return assistantReply();
  }
  if (sideEffectKind) {
    if (isSettledToolContinuation) {
      return buildAssistantEvents(
        sideEffectKind === "exhaustion"
          ? ""
          : (extractExactMarkerDirective(sideEffectPrompt) ??
              extractExactReplyDirective(sideEffectPrompt) ??
              "TELEGRAM-EMPTY-WRITE-RECOVERED-OK"),
      );
    }
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("write", {
        path: "qa-empty-response-side-effect.txt",
        content: "side effect completed once\n",
      });
    }
    return buildAssistantEvents("");
  }
  const heartbeatReply = resolveHeartbeatPromptReply(prompt);
  if (heartbeatReply) {
    return buildAssistantEvents(heartbeatReply);
  }
  if (/fanout worker alpha/i.test(prompt)) {
    return buildAssistantEvents("ALPHA-OK");
  }
  if (/fanout worker beta/i.test(prompt)) {
    return buildAssistantEvents("BETA-OK");
  }
  const imageReply = buildImageInspectionReply(input, body);
  if (imageReply) {
    return buildAssistantEvents(imageReply);
  }
  if (QA_REASONING_ONLY_RECOVERY_PROMPT_RE.test(allInputText)) {
    if (!scenarioToolOutput) {
      return buildToolCallEventsWithArgs("read", { path: "QA_KICKOFF_TASK.md" });
    }
    if (!hasReasoningOnlyRetryInstruction) {
      return buildReasoningOnlyEvents(
        "Need visible answer after reading the QA kickoff task.",
        "rs_mock_reasoning_recovery",
      );
    }
    return buildAssistantEvents("REASONING-RECOVERED-OK");
  }
  if (QA_REASONING_ONLY_SIDE_EFFECT_PROMPT_RE.test(allInputText)) {
    if (!scenarioToolOutput) {
      return buildToolCallEventsWithArgs("write", {
        path: "reasoning-only-side-effect.txt",
        content: "side effects already happened\n",
      });
    }
    if (!hasReasoningOnlyRetryInstruction) {
      return buildReasoningOnlyEvents(
        "Need visible answer after the write, but the write already happened.",
        "rs_mock_reasoning_side_effect",
      );
    }
    return buildAssistantEvents("BUG-SHOULD-NOT-AUTO-RETRY");
  }
  if (QA_MIXED_REASONING_BLANK_FALLBACK_PROMPT_RE.test(allInputText)) {
    if (model === "gpt-5.6-luna-alt" || model === "mock-visible-fallback") {
      return buildAssistantEvents("MODEL-FALLBACK-VISIBLE-OK");
    }
    if (allInputText.includes("Mixed reasoning blank fallback QA check: provider failure")) {
      return buildFailedResponseEvents();
    }
    return buildReasoningAndAssistantEvents({
      reasoningId: `rs_mock_mixed_blank_${model.replaceAll(/[^a-z0-9]+/gi, "_")}`,
      answerText: " ",
    });
  }
  if (QA_THINKING_VISIBILITY_MAX_PROMPT_RE.test(prompt)) {
    return buildReasoningAndAssistantEvents({
      reasoningId: "rs_mock_thinking_visibility_max",
      answerText: "THINKING-MAX-OK",
    });
  }
  if (QA_THINKING_VISIBILITY_OFF_PROMPT_RE.test(prompt)) {
    return buildAssistantEvents("THINKING-OFF-OK");
  }
  if (
    QA_EMPTY_RESPONSE_RECOVERY_PROMPT_RE.test(allInputText) ||
    QA_EMPTY_RESPONSE_EXHAUSTION_PROMPT_RE.test(allInputText)
  ) {
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("read", { path: "QA_KICKOFF_TASK.md" });
    }
    return buildAssistantEvents(
      QA_EMPTY_RESPONSE_RECOVERY_PROMPT_RE.test(allInputText) && hasEmptyResponseRetryInstruction
        ? "EMPTY-RECOVERED-OK"
        : "",
    );
  }
  const channelStreamingEvents = buildChannelStreamingFixtureEvents({
    currentPrompt,
    allInputText,
    hasCompletedToolOutput,
  });
  if (channelStreamingEvents) {
    return channelStreamingEvents;
  }
  const whatsAppReply =
    buildWhatsAppPendingHistoryReply(prompt, input) ||
    buildWhatsAppBroadcastReply(allInputText) ||
    buildWhatsAppGroupDispatchReply(allInputText) ||
    buildWhatsAppBatchedReply(prompt);
  if (whatsAppReply) {
    return buildAssistantEvents(whatsAppReply);
  }
  const slackChartMatch = QA_SLACK_CHART_PRESENTATION_PROMPT_RE.exec(allInputText);
  if (slackChartMatch?.[1] && slackChartMatch[2]) {
    if (!hasCompletedToolOutput && hasDeclaredTool(body, "message")) {
      return buildToolCallEventsWithArgs("message", {
        action: "send",
        final: false,
        message: slackChartMatch[1],
        presentation: {
          blocks: [
            {
              type: "chart",
              chartType: "line",
              title: "QA latency trend",
              categories: ["P50", "P95"],
              series: [{ name: "Latency", values: [120, 240] }],
              xLabel: "Percentile",
              yLabel: "Milliseconds",
            },
          ],
        },
      });
    }
    if (hasCompletedToolOutput) {
      return buildAssistantEvents(slackChartMatch[2]);
    }
  }
  const suppressMessageDecision = QA_MESSAGE_DECISION_SUPPRESSION_PROMPT_RE.test(allInputText);
  if (suppressMessageDecision || QA_MESSAGE_DECISION_SEND_PROMPT_RE.test(allInputText)) {
    if (!hasCompletedToolOutput && hasDeclaredTool(body, "message")) {
      return buildToolCallEventsWithArgs("message", {
        action: "send",
        ...(suppressMessageDecision
          ? {
              message:
                "Delivery: Final assistant text is not automatically delivered in this run. Use the `message` tool to send user-visible output.",
            }
          : {
              message: "QA-MESSAGE-DELIVERY-OK",
              final: true,
              presentation: { blocks: [{ type: "text", text: "QA-MESSAGE-DELIVERY-OK" }] },
            }),
      });
    }
    if (hasCompletedToolOutput) {
      return buildAssistantEvents("NO_REPLY");
    }
  }
  const whatsAppActionArgs = buildWhatsAppAgentActionArgs(allInputText);
  if (whatsAppActionArgs) {
    if (hasCompletedToolOutput) {
      return buildAssistantEvents("NO_REPLY");
    }
    if (canCallMessage) {
      return buildToolCallEventsWithArgs("message", whatsAppActionArgs);
    }
  }
  if (
    QA_STREAMING_PROMPT_RE.test(allInputText) &&
    allInputText.includes(QA_TELEGRAM_STREAM_SINGLE_MARKER)
  ) {
    return buildStreamingFinalAnswerEvents(
      "msg_mock_telegram_quiet_stream",
      QA_TELEGRAM_STREAM_SINGLE_MARKER,
    );
  }
  if (
    QA_FINAL_ONLY_MARKER_STREAMING_PROMPT_RE.test(scenarioFamilyPrompt) &&
    scenarioFamilyReplyDirective
  ) {
    return buildStreamingFinalAnswerEvents(
      "msg_mock_final_only_marker_stream",
      scenarioFamilyReplyDirective,
      "QA streaming preview in progress",
    );
  }
  if (QA_STREAMING_PROMPT_RE.test(scenarioFamilyPrompt) && scenarioFamilyReplyDirective) {
    return buildStreamingFinalAnswerEvents("msg_mock_quiet_stream", scenarioFamilyReplyDirective);
  }
  if (slackProgressDirectives) {
    if (hasToolOutput(slackProgressInput)) {
      const pending = buildCommandProgressEvents(
        toolDeclarationBody,
        slackProgressInput,
        slackProgressDirectives.execCommand,
      );
      if (pending) {
        return pending;
      }
      return buildStreamingFinalAnswerEvents(
        "msg_mock_slack_progress_final",
        slackProgressDirectives.finalMarker,
      );
    }
    if (hasDeclaredTool(body, "exec")) {
      return buildAssistantThenToolCallEvents(
        {
          id: "msg_mock_slack_progress_commentary",
          phase: "commentary",
          streamDeltas: splitMockStreamingText(slackProgressDirectives.commentaryMarker),
          text: slackProgressDirectives.commentaryMarker,
        },
        "exec",
        { command: slackProgressDirectives.execCommand },
      );
    }
  }
  const toolProgress = QA_TOOL_PROGRESS_PROMPT_RE.exec(scenarioFamilyPrompt);
  if (toolProgress) {
    const expectsError = Boolean(toolProgress[1]);
    const turn = extractLastMatchingUserTurn(input, QA_TOOL_PROGRESS_PROMPT_RE);
    const progressInput = turn ? input.slice(turn.index) : [];
    const command = !expectsError && execCommandFromToolProgressPrompt(scenarioFamilyPrompt);
    if (command) {
      const pending = buildCommandProgressEvents(
        toolDeclarationBody,
        progressInput,
        command,
        /command fails/iu.test(scenarioFamilyPrompt)
          ? "failure"
          : /completes or fails/iu.test(scenarioFamilyPrompt)
            ? "either"
            : "success",
      );
      if (pending) {
        return pending;
      }
    } else if (!hasToolOutput(progressInput)) {
      return buildToolCallEventsWithArgs("read", {
        path: readTargetFromPrompt(scenarioFamilyPrompt),
      });
    }
    const output = extractToolOutput(progressInput);
    const reply =
      extractExactReplyDirective(output) ??
      extractExactMarkerDirective(output) ??
      scenarioFamilyReplyDirective;
    if (reply) {
      const structuredError = extractToolOutputStructuredError(progressInput);
      const failed =
        (hasCodeModeControlOutput ? structuredError || undefined : structuredError) ??
        hasToolErrorOutput(parseToolOutputJson(output), output);
      return buildAssistantEvents(expectsError && !failed ? "BUG-TOOL-DID-NOT-FAIL" : reply);
    }
  }
  if (QA_BLOCK_STREAMING_PROMPT_RE.test(scenarioFamilyPrompt) && blockStreamingMarkers) {
    if (!hasCompletedToolOutput) {
      return buildAssistantThenToolCallEvents(
        {
          id: "msg_mock_block_1",
          phase: "final_answer",
          streamDeltas: splitMockStreamingText(blockStreamingMarkers.first),
          text: blockStreamingMarkers.first,
        },
        "read",
        {
          path: readTargetFromPrompt(blockStreamingPrompt),
        },
      );
    }
    return buildStreamingFinalAnswerEvents("msg_mock_block_2", blockStreamingMarkers.second);
  }
  if (isStrandedFinalRetryFailureRequest(allInputText)) {
    return buildAssistantEvents(buildStrandedFinalRetryFailureText());
  }
  if (QA_STRANDED_FINAL_RECOVERY_PROMPT_RE.test(allInputText)) {
    if (QA_STRANDED_FINAL_RETRY_PROMPT_RE.test(allInputText)) {
      if (!hasCompletedToolOutput && hasDeclaredTool(body, "message")) {
        return buildToolCallEventsWithArgs("message", {
          action: "send",
          message: buildStrandedFinalRecoveryText(),
        });
      }
      return buildAssistantEvents(options.completion.messageReply);
    }
    return buildAssistantEvents(buildStrandedFinalRecoveryText());
  }
  const a2aPrompt = extractLatestScenarioFamilyPrompt(
    allUserTexts.map((text) => splitMockConversationContext(text).current),
    QA_A2A_MESSAGE_TOOL_MIRROR_PROMPT_RE,
  );
  if (a2aPrompt) {
    if (hasCompletedToolOutput) {
      return buildAssistantEvents("");
    }
    const sessionsSendArgs = buildQaA2aMessageToolMirrorSessionsSendArgs(a2aPrompt);
    if (sessionsSendArgs && hasDeclaredTool(body, "sessions_send")) {
      return buildToolCallEventsWithArgs("sessions_send", sessionsSendArgs);
    }
  }
  const threadReplyReceiptPrompt = extractLastMatchingUserTurn(
    input,
    QA_THREAD_REPLY_RECEIPT_PROMPT_RE,
  )?.text;
  const threadReplyReceiptMatch = threadReplyReceiptPrompt
    ? QA_THREAD_REPLY_RECEIPT_PROMPT_RE.exec(threadReplyReceiptPrompt)
    : null;
  if (threadReplyReceiptPrompt && threadReplyReceiptMatch) {
    const marker =
      extractExactMarkerDirective(threadReplyReceiptPrompt) ??
      extractExactReplyDirective(threadReplyReceiptPrompt) ??
      "QA-THREAD-RECEIPT-OK";
    const divergentFinal = /divergent final:\s*`([^`]+)`/iu
      .exec(threadReplyReceiptPrompt)?.[1]
      ?.trim();
    if (!hasCompletedToolOutput && hasDeclaredTool(body, "message")) {
      return buildToolCallEventsWithArgs("message", {
        action: "thread-reply",
        channelId: threadReplyReceiptMatch[1],
        threadId: threadReplyReceiptMatch[2],
        message: marker,
      });
    }
    return buildAssistantEvents(divergentFinal || marker);
  }
  const groupMessageToolTurn = planGroupMessageToolTurn({
    userTexts: allUserTexts,
    body,
    marker: exactMarkerDirective ?? exactReplyDirective,
    hasCompletedToolOutput,
    isSettledToolContinuation,
  });
  if (groupMessageToolTurn) {
    return groupMessageToolTurn;
  }
  if (QA_MSTEAMS_THREAD_DEDUPE_PROMPT_RE.test(allInputText)) {
    const marker = exactMarkerDirective ?? exactReplyDirective ?? "QA-MSTEAMS-THREAD-DEDUPE-OK";
    const target = /msteams message target:\s*`([^`]+)`/iu.exec(prompt)?.[1]?.trim();
    if (!hasCompletedToolOutput && hasDeclaredTool(body, "message")) {
      return buildToolCallEventsWithArgs("message", {
        action: "send",
        message: marker,
        ...(target ? { target } : {}),
      });
    }
    return buildAssistantEvents(marker);
  }
  if (QA_GROUP_MESSAGE_UNAVAILABLE_FALLBACK_PROMPT_RE.test(allInputText)) {
    return buildAssistantEvents(
      exactMarkerDirective ?? exactReplyDirective ?? "QA-GROUP-FALLBACK-OK",
    );
  }
  const whatsAppStructuredReply = resolveWhatsAppStructuredReply(
    prompt,
    input,
    options.conversation
      ? [extractInstructionsText(body), ...extractUserTurnTexts(options.conversation)].join("\n")
      : allInputText,
  );
  if (whatsAppStructuredReply) {
    return buildAssistantEvents(whatsAppStructuredReply);
  }
  const slackMpimHistoryReply = buildSlackMpimHistoryReply(prompt);
  if (slackMpimHistoryReply !== undefined) {
    return buildAssistantEvents(slackMpimHistoryReply);
  }
  const subagentFanoutRequest = {
    input,
    body,
    toolDeclarationBody,
    currentPrompt,
    allInputText,
    hasCompletedToolOutput,
    hasCompletedYield,
    providerVariant,
    scenarioState,
  };
  if (isMockSubagentSettledWake(currentPrompt)) {
    const settledFanout = planSubagentFanoutTurn(subagentFanoutRequest);
    if (settledFanout) {
      return settledFanout;
    }
  }
  const handoff = mockSubagent.resolveMockSubagentHandoff({
    input,
    body,
    state: scenarioState,
    toolOutput,
    canSpawn: canCallSessionsSpawn,
    canYield: canCallSessionsYield,
    task: subagentHandoffTaskForProvider(providerVariant),
  });
  if (handoff) {
    return "text" in handoff
      ? buildAssistantEvents(handoff.text)
      : buildToolCallEventsWithArgs(handoff.tool, handoff.args);
  }
  const promptMarkerReply = promptExactMarkerDirective ?? promptExactReplyDirective;
  if (/\bmarker\b/i.test(prompt) && promptMarkerReply) {
    return buildAssistantEvents(promptMarkerReply);
  }
  if (currentPrompt.includes("How many persisted child links are missing")) {
    const [, persisted, visible] =
      /Persisted links: (.+)\n\s*Listed links: (.+)/u.exec(currentPrompt) ?? [];
    if (persisted && visible) {
      const listed = new Set(visible.trim().split(" "));
      const missing = persisted
        .trim()
        .split(" ")
        .filter((key) => !listed.has(key));
      return buildAssistantEvents(String(missing.length));
    }
  }
  if (prompt === QA_CHANNEL_COMPLETION_CHECK) {
    const checked = input.slice(0, -1);
    const final = checked.at(-1);
    if (
      final?.role === "assistant" &&
      final.phase !== "commentary" &&
      hasToolOutput(checked) &&
      QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE.test(
        splitMockConversationContext(extractLastUserText(checked)).current,
      )
    ) {
      return buildAssistantEvents("NO_REPLY");
    }
  }
  const isTelegramCurrentSessionStatusTurn =
    QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE.test(prompt) ||
    (hasCompletedToolOutput && QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE.test(allInputText));
  if (isTelegramCurrentSessionStatusTurn) {
    if (!hasCompletedToolOutput && canCallScenarioTool(toolDeclarationBody, "session_status")) {
      return buildToolCallEventsWithArgs("session_status", { sessionKey: "current" });
    }
    const sessionKey = extractSessionStatusSessionKey(toolJson, toolOutput);
    return buildAssistantEvents(
      sessionKey.includes(":telegram:group:")
        ? `QA-TELEGRAM-CURRENT-SESSION-OK ${sessionKey}`
        : `QA-TELEGRAM-CURRENT-SESSION-BAD ${sessionKey || "missing-session-key"}`,
    );
  }
  const historyMarkerReply =
    promptExactReplyDirective ?? userExactMarkerDirective ?? userExactReplyDirective;
  if (/\bmarker\b/i.test(allInputText) && historyMarkerReply) {
    return buildAssistantEvents(historyMarkerReply);
  }
  if (QA_SKILL_WORKSHOP_REVIEW_PROMPT_RE.test(allInputText)) {
    return buildAssistantEvents(
      JSON.stringify({
        action: "create",
        skillName: "animated-gif-workflow",
        title: "Animated GIF Workflow",
        reason: "Transcript captured a reusable animated media QA checklist.",
        description: "Reusable workflow notes for animated GIF QA tasks.",
        body: [
          "- Confirm the asset has true animation, not a static preview.",
          "- Check dimensions against the target product UI slot.",
          "- Record attribution and license before using the file.",
          "- Keep a local copy under the workspace before integration.",
          "- Re-open the local copy for final verification.",
        ].join("\n"),
      }),
    );
  }
  if (QA_SKILL_WORKSHOP_GIF_PROMPT_RE.test(prompt) && !hasCompletedToolOutput) {
    return buildToolCallEventsWithArgs("write", {
      path: "animated-gif-qa-checklist.md",
      content: [
        "# Animated GIF QA Checklist",
        "",
        "- Confirm true animation.",
        "- Verify dimensions.",
        "- Record attribution.",
        "- Keep a local copy.",
        "- Perform final verification.",
      ].join("\n"),
    });
  }
  if (RELEASE_AUDIT.prompt.test(prompt)) {
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("read", { path: RELEASE_AUDIT.requestPath });
    }
    const next = nextFixtureRead(RELEASE_AUDIT, toolOutput);
    if (next) {
      return buildToolCallEventsWithArgs("read", { path: next });
    }
    if (/Current release readiness requires checking eight areas/i.test(toolOutput)) {
      return buildToolCallEventsWithArgs("write", {
        path: "audit-fixture/release-audit.json",
        content: buildReleaseAuditJson(),
      });
    }
    if (/release-audit\.json/i.test(toolOutput)) {
      return buildToolCallEventsWithArgs("write", {
        path: "audit-fixture/release-handoff.md",
        content: buildReleaseHandoffMarkdown(),
      });
    }
    if (/release-handoff\.md/i.test(toolOutput)) {
      return buildAssistantEvents("RELEASE-AUDIT-COMPLETE");
    }
  }
  for (const fixture of PERSONAL_FOLLOWTHROUGH_FIXTURES) {
    if (!fixture.prompt.test(allInputText)) {
      continue;
    }
    const evidence = followthroughEvidence(fixture.includeUserFollowup);
    if (
      hasCompletedStructuredWrite ||
      /successfully (?:wrote|created|updated|replaced)/i.test(evidence)
    ) {
      return buildAssistantEvents(fixture.reply);
    }
    const next = nextFixtureRead(fixture, evidence);
    const hasEvidence = evidence.includes(fixture.evidenceMarker);
    if (!next && !hasEvidence) {
      return buildToolCallEventsWithArgs("read", { path: fixture.requestPath });
    }
    if (next && hasEvidence) {
      return buildToolCallEventsWithArgs("write", {
        path: fixture.resultPath,
        content: fixture.content,
      });
    }
    if (next) {
      return buildToolCallEventsWithArgs("read", { path: next });
    }
  }
  if (/lobster invaders/i.test(prompt)) {
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("read", { path: "QA_KICKOFF_TASK.md" });
    }
    if (toolOutput.includes("QA mission") || toolOutput.includes("Testing")) {
      return buildToolCallEventsWithArgs("write", {
        path: "lobster-invaders.html",
        content: `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Lobster Invaders</title></head>
  <body><h1>Lobster Invaders</h1><p>Tiny playable stub.</p></body>
</html>`,
      });
    }
  }
  if (/memory tools check/i.test(allInputText)) {
    if (!scenarioToolOutput) {
      return buildToolCallEventsWithArgs("memory_search", {
        query: "hidden project codename",
        maxResults: 3,
      });
    }
    const first = memoryResults[0];
    if (typeof first?.path === "string") {
      return buildToolCallEventsWithArgs("memory_get", buildMemoryGetArgs(first));
    }
  }
  if (isActiveMemorySubagentPrompt(allInputText) && isSnackRecallPrompt(allInputText)) {
    if (!hasCompletedToolOutput) {
      if (!hasDeclaredTool(body, "memory_recall")) {
        return buildToolCallEventsWithArgs("memory_search", {
          query: "QA movie night snack lemon pepper wings blue cheese",
          maxResults: /remember across conversations qa check/i.test(allInputText) ? 10 : 3,
        });
      }
      return buildToolCallEventsWithArgs("memory_recall", {
        query: "QA movie night snack lemon pepper wings blue cheese",
        limit: 3,
      });
    }
    const memoryText =
      typeof toolJson?.text === "string"
        ? toolJson.text
        : Array.isArray(toolJson?.content)
          ? toolJson.content
              .map((item) =>
                typeof item === "object" && item && "text" in item && typeof item.text === "string"
                  ? item.text
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : undefined;
    if (memoryText) {
      const snackPreference = extractSnackPreference(memoryText);
      if (snackPreference) {
        return buildAssistantEvents(`User usually wants ${snackPreference} for QA movie night.`);
      }
      return buildAssistantEvents("NONE");
    }
    const first = memoryResults[0];
    if (typeof first?.path === "string" && hasDeclaredTool(body, "memory_get")) {
      return buildToolCallEventsWithArgs("memory_get", buildMemoryGetArgs(first));
    }
    const memorySnippet = Array.isArray(toolJson?.results)
      ? JSON.stringify(toolJson.results)
      : toolOutput;
    const snackPreference = extractSnackPreference(memorySnippet);
    if (snackPreference) {
      return buildAssistantEvents(`User usually wants ${snackPreference} for QA movie night.`);
    }
    return buildAssistantEvents("NONE");
  }
  if (/session memory ranking check/i.test(prompt)) {
    if (!scenarioToolOutput) {
      return buildToolCallEventsWithArgs("memory_search", {
        query: "current Project Nebula codename",
        maxResults: 6,
      });
    }
    if (memoryToolUnavailable) {
      return buildAssistantEvents("NONE");
    }
    const preferredSessionResult = memoryResults.find(
      (result) =>
        isSessionMemoryResult(result) && extractOrbitCode(memoryResultText(result)) !== null,
    );
    const retrievedOrbitCode =
      extractOrbitCode(memoryResultText(preferredSessionResult)) ??
      (typeof toolJson?.text === "string" ? extractOrbitCode(toolJson.text) : null);
    if (retrievedOrbitCode) {
      return buildAssistantEvents(
        `Protocol note: I checked memory and the current Project Nebula codename is ${retrievedOrbitCode}.`,
      );
    }
    const first = memoryResults.find(isSessionMemoryResult) ?? memoryResults[0];
    if (
      typeof first?.path === "string" &&
      (typeof first.startLine === "number" || typeof first.endLine === "number")
    ) {
      return buildToolCallEventsWithArgs("memory_get", buildMemoryGetArgs(first));
    }
    return buildAssistantEvents("NONE");
  }
  if (/thread memory check/i.test(allInputText)) {
    if (!hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("memory_search", {
        query: "hidden thread codename ORBIT-22",
        maxResults: 3,
      });
    }
    const directThreadMemoryJson =
      Array.isArray(toolJson?.results) || typeof toolJson?.text === "string" ? toolJson : null;
    const completedMemoryValue =
      toolJson?.status === "completed" &&
      (completedToolName === "memory_search" || completedToolName === "memory_get") &&
      toolJson.value !== null &&
      typeof toolJson.value === "object" &&
      !Array.isArray(toolJson.value)
        ? (toolJson.value as Record<string, unknown>)
        : null;
    const threadMemoryJson = completedMemoryValue ?? directThreadMemoryJson;
    const threadMemoryToolName = completedMemoryValue
      ? completedToolName
      : Array.isArray(threadMemoryJson?.results)
        ? "memory_search"
        : typeof threadMemoryJson?.text === "string"
          ? "memory_get"
          : undefined;
    const threadMemoryUnavailable =
      threadMemoryJson?.unavailable === true ||
      threadMemoryJson?.disabled === true ||
      (typeof threadMemoryJson?.error === "string" && threadMemoryJson.error.trim().length > 0);
    if (threadMemoryUnavailable) {
      return buildAssistantEvents("NONE");
    }
    if (threadMemoryToolName === "memory_search") {
      const results = Array.isArray(threadMemoryJson?.results)
        ? (threadMemoryJson.results as Array<Record<string, unknown>>)
        : [];
      const first = results[0];
      if (
        typeof first?.path === "string" &&
        (typeof first.startLine === "number" || typeof first.endLine === "number")
      ) {
        return buildToolCallEventsWithArgs("memory_get", buildMemoryGetArgs(first));
      }
    }
    const memoryGetText =
      threadMemoryToolName === "memory_get" && typeof threadMemoryJson?.text === "string"
        ? threadMemoryJson.text
        : "";
    const memoryGetOrbitCode = extractOrbitCode(memoryGetText);
    if (memoryGetOrbitCode) {
      return buildAssistantEvents(
        `Protocol note: I checked memory in-thread and the hidden thread codename is ${memoryGetOrbitCode}.`,
      );
    }
    return buildAssistantEvents("NONE");
  }
  const imageCompletionReply = buildImageGenerationCompletionReply(input);
  if (imageCompletionReply) {
    return buildAssistantEvents(imageCompletionReply);
  }
  if (
    options.activeTask.requestsImage &&
    (!hasCompletedToolOutput ||
      (completedToolName === "image_generate" &&
        (options.completion.toolOutputStructuredError ?? imageGenerationFailed(toolOutput)) &&
        /^retry[.!?]?$/iu.test(
          splitMockConversationContext(extractUserTextAfterLatestToolOutput(input)).current.trim(),
        ))) &&
    canCallScenarioTool(toolDeclarationBody, "image_generate")
  ) {
    return buildToolCallEventsWithArgs("image_generate", {
      prompt: "A QA lighthouse on a dark sea with a tiny protocol droid silhouette.",
      filename: "qa-lighthouse.png",
      size: "1024x1024",
    });
  }
  const subagentFanout = planSubagentFanoutTurn(subagentFanoutRequest);
  if (subagentFanout) {
    return subagentFanout;
  }
  const explicitSessionsSpawnArgs = buildExplicitSessionsSpawnArgs(prompt);
  if (explicitSessionsSpawnArgs && canCallSessionsSpawn && !hasCompletedToolOutput) {
    return buildToolCallEventsWithArgs("sessions_spawn", explicitSessionsSpawnArgs);
  }
  const forkTask = extractMockSubagentContext(input);
  if (forkTask && /^Report the visible code from the requester transcript\./i.test(forkTask.task)) {
    return assistantReply();
  }
  const forkCompletion = readForkedContextCompletion(input);
  if (/forked subagent context qa check/i.test(currentPrompt) || forkCompletion) {
    if (forkCompletion) {
      if (completedToolName === "message") {
        return buildAssistantEvents("NO_REPLY");
      }
      // Internal child-settlement turns return final text through the requester route.
      const internalDelivery = currentPrompt.includes(
        "[Subagent Context] Child completion delivery is internal;",
      );
      return canCallMessage && !internalDelivery
        ? buildToolCallEventsWithArgs("message", {
            action: "send",
            message: forkCompletion,
            final: true,
          })
        : buildAssistantEvents(forkCompletion);
    }
    if (!hasCompletedToolOutput && canCallSessionsSpawn) {
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: "Report the visible code from the requester transcript.",
        label: "qa-fork-context",
        mode: "run",
        context: "fork",
      });
    }
    if (
      hasCompletedToolOutput &&
      canCallSessionsYield &&
      !hasToolErrorOutput(toolJson, toolOutput)
    ) {
      return buildToolCallEventsWithArgs("sessions_yield", {
        message: "Waiting for the forked child to recover the visible code.",
      });
    }
    return assistantReply();
  }
  const readPrompt = options.activeTask.prompt ?? currentPrompt;
  const { readDelivery, undeliveredRead, retryingRead } = options.activeTask;
  if (
    completedToolName === "message" &&
    (options.completion.readReply?.delivery ||
      (readDelivery &&
        options.completion.echoedPlan &&
        options.completion.taskOrigin &&
        input.lastIndexOf(options.completion.taskOrigin) >
          (extractLastMatchingUserTurn(input)?.index ?? -1) &&
        isDeepStrictEqual(options.completion.completedToolArgs, {
          action: "send",
          message: readDelivery,
        })))
  ) {
    return buildAssistantEvents(options.completion.messageReply);
  }
  if (retryingRead && requestedReadPath(readPrompt, providerVariant)) {
    if (!undeliveredRead) {
      return buildAssistantEvents("");
    }
    return canCallMessage
      ? buildToolCallEventsWithArgs("message", { action: "send", message: undeliveredRead })
      : buildAssistantEvents(undeliveredRead);
  }
  const readPath =
    !options.activeTask.readAnswered && !hasCompletedToolOutput
      ? requestedReadPath(readPrompt, providerVariant)
      : undefined;
  if (readPath && /tool continuity check/i.test(readPrompt)) {
    return buildToolCallEventsWithArgs("read", { path: readPath });
  }
  if (REPO_FOLLOWTHROUGH.prompt.test(allInputText)) {
    const repoEvidenceText = followthroughEvidence();
    if (
      hasCompletedStructuredWrite ||
      /successfully (?:wrote|created|updated|replaced)/i.test(repoEvidenceText) ||
      /status:\s*complete/i.test(repoEvidenceText)
    ) {
      return buildAssistantEvents(
        [
          "Read: AGENT.md, SOUL.md, FOLLOWTHROUGH_INPUT.md",
          "Wrote: repo-contract-summary.txt",
          "Status: complete",
        ].join("\n"),
      );
    }
    if (!repoEvidenceText) {
      return buildToolCallEventsWithArgs("read", { path: REPO_FOLLOWTHROUGH.requestPath });
    }
    if (
      repoEvidenceText.includes("Mission: prove you followed the repo contract.") &&
      repoEvidenceText.includes("Evidence path: AGENT.md -> SOUL.md -> FOLLOWTHROUGH_INPUT.md")
    ) {
      return buildToolCallEventsWithArgs("write", {
        path: "repo-contract-summary.txt",
        content: [
          "Mission: prove you followed the repo contract.",
          "Evidence: AGENT.md -> SOUL.md -> FOLLOWTHROUGH_INPUT.md",
          "Status: complete",
        ].join("\n"),
      });
    }
    const next = nextFixtureRead(REPO_FOLLOWTHROUGH, repoEvidenceText);
    if (next) {
      return buildToolCallEventsWithArgs("read", { path: next });
    }
  }
  if (PERSONAL_TASK.prompt.test(allInputText)) {
    const taskEvidenceText = followthroughEvidence();
    if (
      hasCompletedStructuredWrite ||
      /successfully (?:wrote|created|updated|replaced)/i.test(taskEvidenceText)
    ) {
      return buildAssistantEvents(
        [
          "Pending: maintainer feedback before publishing",
          "Blocked: publishing needs explicit user approval",
          "Done: local evidence captured in personal-task-status.txt",
        ].join("\n"),
      );
    }
    const next = nextFixtureRead(PERSONAL_TASK, taskEvidenceText);
    if (!next && !taskEvidenceText.includes("Task: prepare a local OpenClaw PR readiness note.")) {
      return buildToolCallEventsWithArgs("read", { path: PERSONAL_TASK.requestPath });
    }
    if (
      taskEvidenceText.includes("Task: prepare a local OpenClaw PR readiness note.") &&
      taskEvidenceText.includes("Done: local evidence captured in personal-task-status.txt.")
    ) {
      return buildToolCallEventsWithArgs("write", {
        path: "personal-task-status.txt",
        content: [
          "Personal task followthrough",
          "Pending: maintainer feedback before publishing",
          "Blocked: publishing needs explicit user approval",
          "Done: local evidence captured in personal-task-status.txt",
        ].join("\n"),
      });
    }
    if (next) {
      return buildToolCallEventsWithArgs("read", { path: next });
    }
  }
  if (readPath) {
    return buildToolCallEventsWithArgs("read", { path: readPath });
  }
  if (/visible skill marker/i.test(prompt) && !hasCompletedToolOutput) {
    return buildAssistantEvents("VISIBLE-SKILL-OK");
  }
  if (/hot install marker/i.test(prompt) && !hasCompletedToolOutput) {
    return buildAssistantEvents("HOT-INSTALL-OK");
  }
  if (isGroupChat && isBaselineUnmentionedChannelChatter && !hasCompletedToolOutput) {
    return buildAssistantEvents("NO_REPLY");
  }
  if (QA_NATIVE_STOP_DELAY_PROMPT_RE.test(prompt)) {
    await sleep(QA_NATIVE_STOP_DELAY_MS);
  }
  return assistantReply();
}

export async function startQaMockOpenAiServer(params?: QaMockOpenAiServerOptions) {
  const sessionIdentity = createQaSessionIdentityResolver();
  const host = params?.host ?? "127.0.0.1";
  const finalOnlyMarkerPauseMs = params?.finalOnlyMarkerPauseMs ?? 1_500;
  const repeatedRequestResponsePauseMs =
    params?.repeatedRequestResponsePauseMs ?? QA_REPEATED_REQUEST_RESPONSE_PAUSE_MS;
  const repeatedRequestStalledResponsePauseMs =
    params?.repeatedRequestStalledResponsePauseMs ?? QA_REPEATED_REQUEST_STALLED_RESPONSE_PAUSE_MS;
  const terminalRequesterSettleGate = createTerminalRequesterSettleGate();
  const servedCompactionSummaryFaultMarkers = new Set<string>();
  const scenarioStates = new Map<string, MockScenarioState>();
  const requestLog = createMockOpenAiRequestLog();
  let telegramPolicyPreview:
    | {
        marker: string;
        wait(): Promise<void>;
        cancel(): void;
      }
    | undefined;
  const inflightRequests = new Map<number, { prompt: string; allInputText: string }>();
  let nextInflightRequestId = 1;
  const imageGenerationRequests: Array<Record<string, unknown>> = [];
  const dispatchProvider = async (
    request: QaMockProviderDispatchRequest,
  ): Promise<QaMockProviderDispatchResult> => {
    const normalized = normalizeQaMockProviderRequest(request);
    const { body, input, model } = normalized;
    if (normalized.invalidToolOutput) {
      return { events: buildAssistantEvents("BUG-TOOL-PROGRESS-CALL-MISMATCH"), model };
    }
    if (isRemoteCompactionV2Request(input)) {
      return { events: buildRemoteCompactionV2Events(), model };
    }
    const requestKind = classifyMockOpenAiRequest(input, body);
    if (requestKind === "activity-summary") {
      return { events: buildAssistantEvents("The requested work is in progress."), model };
    }
    const subagentTurn = resolveMockSubagentTurn(input);
    const prompt = extractLastUserText(input);
    const currentPrompt = splitMockConversationContext(prompt).current;
    const allInputText = extractAllRequestTexts(input, body);
    const toolDeclarationBody = resolveCurrentToolDeclarationSurface(body, input);
    const sessionId = sessionIdentity.resolve(request, normalized);
    const previousState = scenarioStates.get(sessionId ?? "");
    const issuedPlan = (callId: string) =>
      requestLog.findToolPlan(sessionId, callId, previousState?.task);
    const findPlan =
      requestKind === "tool-continuation" && !previousState?.task.started
        ? recoverReadBeforeDelivery(input, toolDeclarationBody, model, issuedPlan)
        : issuedPlan;
    const completion = readScenarioToolCompletion(
      toolDeclarationBody,
      input,
      allInputText,
      findPlan,
      previousState?.task.promptDigest,
    );
    const taskBoundary = {
      taskOrigin: completion.taskOrigin,
      canLinkAcrossResume: !previousState?.task.started || completion.currentTaskReceipt,
      readReply: completion.completedToolName === "read" ? completion.readReply : undefined,
    };
    let activeTask = resolveActiveScenarioTask(input, findPlan, taskBoundary);
    const taskPrompt = activeTask.prompt ?? "";
    const scenarioState: MockScenarioState = previousState ?? {
      anthropicThinkingErrorScenarioKeys: new Set<string>(),
      compactionOverflowInjected: false,
      task: {
        started: false,
        issued: new WeakMap(),
        compactionRetry: "idle",
        yields: [],
        waits: [],
      },
      subagentFanoutCompletedWorkers: new Set<"alpha" | "beta">(),
      subagentFanoutPhase: 0,
      subagentHandoffSpawned: false,
      repeatedRequestRecoveryAttempts: 0,
      stalledTurnRecoveryAttempts: 0,
      toolLoopReadAttempts: 0,
      rateLimitInjected: false,
    };
    const compactionRequested = QA_COMPACTION_RETRY_PROMPT_RE.test(taskPrompt);
    const compactionTask =
      compactionRequested || taskPrompt.includes(QA_COMPACTION_RETRY_DURABLE_MARKER);
    const promptDigest = scenarioPromptDigest(taskPrompt);
    const prior = scenarioState.task;
    const codeModeExecSurface = resolveCodeModeExecSurface(toolDeclarationBody) ?? undefined;
    const { echoedPlan, codeModeControlJson, toolOutputStructuredError, toolOutputCallId } =
      completion;
    const rootCallId = completion.completedToolCallId;
    const matchesWrite = rootCallId !== undefined && prior.write?.plannedToolCallId === rootCallId;
    if (prior.pendingPriorWriteId && prior.compactionRetry === "active") {
      const previous = readScenarioToolCompletion(
        toolDeclarationBody,
        input,
        taskPrompt,
        findPlan,
        prior.promptDigest,
        prior.pendingPriorWriteId,
      );
      if (previous.completedToolCallId === prior.pendingPriorWriteId && !previous.conflictingEcho) {
        if (
          previous.writeState === "completed" &&
          isCanonicalCompactionRetryWriteResult(previous)
        ) {
          prior.confirmedPriorWrite = true;
          prior.pendingPriorWriteId = undefined;
        } else if (previous.writeState === "failed") {
          prior.pendingPriorWriteId = undefined;
        }
      }
    }
    const canonicalWrite =
      completion.writeState === "completed" &&
      isCanonicalCompactionRetryWriteResult(
        completion,
        matchesWrite && completion.currentTaskReceipt && prior.confirmedPriorWrite,
      );
    const requestedCall =
      echoedPlan &&
      activeTask.prompt !== undefined &&
      matchesRequestedCall(taskPrompt, echoedPlan, {
        model,
        body: toolDeclarationBody,
        input,
        user: activeTask.userItem,
        origin: completion.taskOrigin,
        findPlan,
      });
    const bringsRequestedCall =
      !compactionTask &&
      activeTask.userItem &&
      !activeTask.readAnswered &&
      !completion.conflictingEcho &&
      (codeModeControlJson?.status !== "waiting" ||
        (completion.pendingWait &&
          (!prior.started || (prior.write && prior.compactionRetry === "active")))) &&
      rootCallId === undefined &&
      requestedCall;
    const replacesUnanchoredCall =
      activeTask.beforeUnanchoredReceipt &&
      ((prior.write !== undefined && !compactionTask) ||
        (prior.promptDigest !== undefined && prior.promptDigest !== promptDigest));
    const compactionWrite = isCompactionRetryWrite(completion);
    const attachedWrite = compactionTask && (matchesWrite || compactionWrite);
    const newWriteAfterResult =
      compactionRequested &&
      activeTask.startsTask &&
      matchesWrite &&
      (canonicalWrite || completion.writeState === "failed") &&
      !completion.conflictingEcho;
    const startsTask =
      (requestKind === "agent-initial" || requestKind === "tool-continuation") &&
      currentPrompt &&
      subagentTurn?.kind !== "completion" &&
      subagentTurn?.kind !== "settled" &&
      (!attachedWrite || newWriteAfterResult) &&
      (activeTask.startsTask ||
        replacesUnanchoredCall ||
        (bringsRequestedCall && (!prior.started || prior.promptDigest !== promptDigest)) ||
        (requestKind === "agent-initial" && !prior.started && compactionTask));
    const replacement =
      startsTask &&
      requestKind === "tool-continuation" &&
      (activeTask.startsTask || rootCallId !== undefined) &&
      activeTask.userItem
        ? selectReplacementTaskInput(input, activeTask.userItem, findPlan)
        : undefined;
    if (startsTask) {
      scenarioState.task = {
        started: true,
        issued: new WeakMap(),
        promptDigest,
        compactionRetry: compactionTask ? "active" : "idle",
        confirmedPriorWrite:
          compactionTask &&
          prior.write !== undefined &&
          (prior.compactionRetry === "idle" ||
            prior.confirmedPriorWrite === true ||
            (prior.compactionRetry === "active" && newWriteAfterResult && canonicalWrite)),
        pendingPriorWriteId:
          compactionTask && prior.compactionRetry === "active" && !newWriteAfterResult
            ? prior.write?.plannedToolCallId
            : undefined,
        yields: [],
        waits: [],
      };
    }
    const responseCompletion = replacement
      ? readScenarioToolCompletion(toolDeclarationBody, replacement, taskPrompt)
      : completion;
    const failedRead =
      requestKind === "compaction-summary"
        ? undefined
        : buildFailedReadScenarioEvents(
            replacement ?? input,
            activeTask.failedReadMarker,
            toolDeclarationBody,
            activeTask.projectedReadError,
            responseCompletion,
          );
    const fixtureText = failedRead ? taskPrompt : allInputText;
    const { task } = scenarioState;
    const readReply =
      activeTask.failedReadMarker || activeTask.priorReadCodes
        ? {
            promptDigest,
            failedReadMarker: activeTask.failedReadMarker,
            priorReadCodes: activeTask.priorReadCodes?.slice(0, 2),
            handoff: activeTask.handoff,
          }
        : undefined;
    scenarioStates.set(sessionId ?? "", scenarioState);
    const compactionSummaryFaultMode = resolveCompactionSummaryFaultMode({
      allInputText,
      requestKind,
      servedFaultMarkers: servedCompactionSummaryFaultMarkers,
    });
    const { rawToolOutput: toolOutput } = completion;
    const unrelatedRead =
      !prior.started &&
      activeTask.prompt !== undefined &&
      echoedPlan?.plannedToolName === "read" &&
      !requestedCall;
    const recovering =
      requestKind === "tool-continuation" &&
      !unrelatedRead &&
      (!task.started || (startsTask && !replacement && bringsRequestedCall));
    if (recovering && echoedPlan && !completion.conflictingEcho) {
      if (echoedPlan.plannedToolName === "sessions_yield") {
        task.yields.push({
          ...echoedPlan,
          rejection: QA_YIELD_REJECTION_PROMPT_RE.test(taskPrompt),
        });
      } else if (
        (canonicalWrite && (compactionTask || activeTask.prompt === undefined)) ||
        (compactionTask &&
          compactionWrite &&
          (completion.writeState === "failed" || codeModeControlJson?.status === "waiting"))
      ) {
        task.write = echoedPlan;
        task.compactionRetry = canonicalWrite ? "idle" : "active";
      } else if (
        !compactionTask &&
        !compactionWrite &&
        ((echoedPlan.plannedWireToolName === "exec" && codeModeControlJson?.status === "waiting") ||
          (echoedPlan.plannedToolName === "read" &&
            (bringsRequestedCall ||
              (requestedCall && readReply && completion.readState === "completed"))))
      ) {
        task.exec =
          echoedPlan.plannedToolName === "read"
            ? { ...echoedPlan, cursor: 0, readReply }
            : echoedPlan;
      }
    }
    const completedToolCallId = recovering
      ? echoedPlan?.plannedToolCallId
      : completion.completedToolCallId;
    const currentCompactionWrite =
      completedToolCallId !== undefined && completedToolCallId === task.write?.plannedToolCallId;
    if (
      currentCompactionWrite &&
      task.compactionRetry === "active" &&
      completion.writeState === "failed" &&
      !completion.conflictingEcho
    ) {
      task.compactionRetry = "failed";
    }
    const currentYield =
      completion.completedToolName === "sessions_yield" && completedToolCallId !== undefined
        ? task.yields.findLast((plan) => plan.plannedToolCallId === completedToolCallId)
        : undefined;
    if (currentYield && completion.yieldAcknowledged) {
      currentYield.acknowledged = true;
      delete currentYield.recheckHeldConnection;
    }
    const currentExec =
      task.exec?.plannedToolCallId === completedToolCallId ? task.exec : undefined;
    const root = currentYield ?? (currentCompactionWrite ? task.write : currentExec);
    if (recovering && root) {
      task.started = true;
      task.promptDigest = promptDigest;
      for (const wait of completion.echoedWaits) {
        task.waits.push({ ...wait, root });
      }
      if (
        activeTask.retryingRead &&
        requestedCall &&
        root.plannedToolName === "read" &&
        completion.readState === "completed"
      ) {
        activeTask = resolveActiveScenarioTask(
          input,
          (callId) => requestLog.findToolPlan(sessionId, callId, task),
          taskBoundary,
        );
      }
    }
    if (root && !completion.conflictingEcho && completion.completedCalls.size > 0) {
      for (const call of [root, ...task.waits.filter((wait) => wait.root === root)]) {
        if (call.plannedToolCallId && completion.completedCalls.has(call.plannedToolCallId)) {
          call.completed = true;
        }
      }
    }
    const rawByteLength = Buffer.byteLength(request.raw);
    const compactionOverflowThresholdBytes = hasCompactionOutputRecoveryMarker(fixtureText)
      ? QA_COMPACTION_OUTPUT_RECOVERY_OVERFLOW_THRESHOLD_BYTES
      : QA_COMPACTION_RETRY_OVERFLOW_THRESHOLD_BYTES;
    const requestSnapshotBase = {
      sessionId,
      raw: request.raw,
      body,
      prompt,
      allInputText,
      instructions: extractInstructionsText(body) || undefined,
      toolOutput,
      model,
      providerVariant: resolveMockProviderVariant(model),
      codeModeExecSurface,
      imageInputCount: countImageInputs(input),
      requestKind,
      compactionSummaryFaultMode,
      rawByteLength,
    };
    if (
      requestKind === "agent-initial" &&
      (compactionRequested || hasCompactionOutputRecoveryMarker(fixtureText)) &&
      rawByteLength > compactionOverflowThresholdBytes &&
      !scenarioState.compactionOverflowInjected
    ) {
      scenarioState.compactionOverflowInjected = true;
      requestLog.record({
        ...requestSnapshotBase,
        outcome: "error",
        errorCode: "context_length_exceeded",
      });
      return {
        events: [],
        model,
        failure: {
          status: 400,
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "This model's maximum context length was exceeded.",
        },
      };
    }
    const inflightRequestId = nextInflightRequestId++;
    inflightRequests.set(inflightRequestId, { prompt, allInputText });
    const uxStream = resolveQaUxStream(currentPrompt, input, toolDeclarationBody);
    let events: StreamEvent[];
    let injectedFailure: QaMockProviderDispatchResult["failure"];
    try {
      const unownedWait =
        codeModeControlJson?.status === "waiting" &&
        (task.started || unrelatedRead) &&
        completedToolCallId === undefined;
      const failedWrite = currentCompactionWrite && task.compactionRetry === "failed";
      if (!replacement && (completion.conflictingEcho || unownedWait || failedWrite)) {
        events = buildAssistantEvents("");
      } else if (failedRead) {
        events = failedRead;
      } else if (
        request.route === "anthropic-messages" &&
        QA_ANTHROPIC_THINKING_ERROR_RECOVERY_PROMPT_RE.test(allInputText)
      ) {
        const scenarioKey = `${model}\n${extractLastUserText(input)}`;
        const shouldFail =
          toolOutput.length > 0 &&
          toolOutputCallId.length > 0 &&
          !scenarioState.anthropicThinkingErrorScenarioKeys.has(scenarioKey);
        if (shouldFail) {
          scenarioState.anthropicThinkingErrorScenarioKeys.add(scenarioKey);
          injectedFailure = {
            status: 200,
            type: "api_error",
            message: "QA injected provider stream failure",
            presentation: "anthropic-thinking",
          };
        }
        events =
          toolOutput.length === 0
            ? buildRawToolCallEventsWithArgs("read", { path: "QA_KICKOFF_TASK.md" })
            : shouldFail
              ? buildAssistantEvents("")
              : buildAssistantEvents("ANTHROPIC-THINKING-ERROR-RECOVERED-OK");
      } else if (requestKind === "fixture-completion-check") {
        events = buildAssistantEvents("NO_REPLY");
      } else if (uxStream) {
        events = uxStream.events;
      } else {
        const responseBody = replacement ? { ...toolDeclarationBody, input: replacement } : body;
        events = await buildResponsesPayload(responseBody, scenarioState, {
          activeTask,
          conversation: replacement ? input : undefined,
          subagentTurn,
          waitForTerminalRequesterSettled: terminalRequesterSettleGate.waitUntilSettled,
          requestKind: replacement
            ? classifyMockOpenAiRequest(replacement, responseBody)
            : requestKind,
          compactionSummaryFaultMode,
          completion: responseCompletion,
          completedCompactionWrite: currentCompactionWrite && canonicalWrite,
          completedYield: currentYield,
          allowCodeModeWait:
            codeModeExecSurface !== undefined &&
            codeModeExecSurface === completion.codeModeExecSurface &&
            (currentCompactionWrite
              ? task.compactionRetry === "active" && compactionWrite
              : task.compactionRetry !== "active" && !compactionWrite) &&
            (completion.completedToolName !== "sessions_yield" || Boolean(currentYield)),
        });
      }
    } finally {
      inflightRequests.delete(inflightRequestId);
    }
    if (request.connection && !request.connection.writable()) {
      return { events: [], model };
    }
    if (request.route === "anthropic-messages") {
      events = adaptAnthropicToolCallIds(events);
    }
    let plannedTool = extractScenarioPlannedTool(events);
    const rejectionAck =
      plannedTool.name === "message" && plannedTool.args?.message === QA_YIELD_REJECTION_ACK_MARKER
        ? currentYield
        : undefined;
    rejectionAck?.recheckHeldConnection?.();
    const replay =
      plannedTool.name === "wait" && completedToolCallId
        ? replayCodeModeWait(
            task,
            root,
            completedToolCallId,
            toolOutputCallId,
            plannedTool.args,
            input,
          )
        : undefined;
    if (rejectionAck?.acknowledged || replay) {
      events = replay?.events ?? buildAssistantEvents("");
      plannedTool = extractScenarioPlannedTool(events);
    }
    const terminalRequesterCase =
      subagentTurn?.kind === "kickoff" ? subagentTurn.caseName : undefined;
    const runtime = /\bRuntime:\s*([^\n]+)/u.exec(extractAllRequestTexts(input, body))?.[1];
    const requesterAgentId = runtime && /\bagent=([^\s|]+)/u.exec(runtime)?.[1];
    const requesterSessionKey = runtime && /\bsession=([^\s|]+)/u.exec(runtime)?.[1];
    const childSessionKey = resolveAcceptedChildSessionKey(input);
    const terminalRequester =
      terminalRequesterCase &&
      requesterAgentId &&
      requesterSessionKey &&
      sessionId &&
      childSessionKey
        ? {
            caseName: terminalRequesterCase,
            childSessionKey,
            agentId: requesterAgentId,
            sessionKey: requesterSessionKey,
            sessionId,
          }
        : undefined;
    const failure =
      injectedFailure ?? resolveQaHttpFailure(fixtureText, hasToolOutput(input), scenarioState);
    const call = {
      plannedToolCallId: plannedTool.callId,
      ...(request.route === "responses" && plannedTool.itemId
        ? { plannedToolItemId: plannedTool.itemId }
        : {}),
    };
    const plan = {
      ...call,
      codeModeExecSurface,
      plannedToolName: plannedTool.name,
      ...(plannedTool.wireName && plannedTool.wireName !== plannedTool.name
        ? { plannedWireToolName: plannedTool.wireName }
        : {}),
      plannedToolArgs: plannedTool.args,
      ...(plannedTool.execDigest ? { plannedExecDigest: plannedTool.execDigest } : {}),
    };
    const recorded = requestLog.record({
      ...requestSnapshotBase,
      outcome:
        failure || events.some((event) => event.type === "response.failed") ? "error" : "success",
      ...(events.some((event) => event.type === "response.failed")
        ? { errorCode: "response_failed_no_details" }
        : failure?.code
          ? { errorCode: failure.code }
          : {}),
      ...plan,
      ...(replay?.echoedWaitCallId ? { echoedWaitCallId: replay.echoedWaitCallId } : {}),
      toolOutputCallId:
        (requestKind === "fixture-completion-check"
          ? extractToolOutputCallId(input.slice(0, -1))
          : toolOutputCallId) || undefined,
      ...(toolOutputStructuredError ? { toolOutputStructuredError } : {}),
    });
    if (recorded.outcome === "success") {
      if (replay?.wait && recorded.plannedToolItemId) {
        replay.wait.plannedToolItemId ??= recorded.plannedToolItemId;
      }
      if (plan.plannedToolCallId) {
        if (rejectionAck) {
          rejectionAck.acknowledged = true;
        }
        task.issued.set(
          recorded,
          plan.plannedToolName === "read"
            ? readReply
            : plan.plannedToolName === "message" &&
                activeTask.undeliveredRead &&
                plannedTool.args?.action === "send" &&
                plannedTool.args.message === activeTask.undeliveredRead
              ? { delivery: true }
              : undefined,
        );
        task.started = true;
        task.promptDigest ??= promptDigest;
      }
      if (plan.plannedToolName === "sessions_yield") {
        if (task.yields.length === MOCK_OPENAI_DEBUG_REQUEST_LIMIT) {
          task.yields.shift();
        }
        task.yields.push({ ...plan, rejection: QA_YIELD_REJECTION_PROMPT_RE.test(taskPrompt) });
      } else if (plan.plannedToolName === "write" && task.compactionRetry === "active") {
        task.write = plan;
      } else if (plan.plannedWireToolName === "exec") {
        task.exec = { ...plan, cursor: recorded.cursor, readReply: task.issued.get(recorded) };
      } else if (plan.plannedToolName === "wait" && root && !replay) {
        if (task.waits.length === MOCK_OPENAI_DEBUG_REQUEST_LIMIT) {
          task.waits.shift();
        }
        task.waits.push({ ...plan, root, toolOutputCallId: recorded.toolOutputCallId });
      }
    }
    const repeatedRequestRecovery =
      QA_REPEATED_REQUEST_RECOVERY_PROMPT_RE.test(fixtureText) &&
      !QA_REPEATED_REQUEST_QUEUED_REPLY_PROMPT_RE.test(prompt);
    if (repeatedRequestRecovery) {
      scenarioState.repeatedRequestRecoveryAttempts += 1;
    }
    const stalledTurnAttempt =
      QA_STALLED_TURN_RECOVERY_PROMPT_RE.test(fixtureText) &&
      !allInputText.includes(QA_STALLED_TURN_RECOVERY_NEEDLE);
    if (stalledTurnAttempt) {
      scenarioState.stalledTurnRecoveryAttempts += 1;
    }
    const held = requestLog.waitForContinuation(recorded);
    if (held) {
      const { connection } = request;
      const reservedAck =
        !replay && recorded.outcome === "success" && plan.plannedToolCallId
          ? rejectionAck
          : undefined;
      const revokeUnsent = () => {
        if (reservedAck && task.issued.delete(recorded)) {
          if (reservedAck.recheckHeldConnection === recheck) {
            delete reservedAck.acknowledged;
          }
          recorded.outcome = "error";
          recorded.errorCode = "continuation_cancelled";
        }
      };
      const recheck = () => {
        if (connection && !connection.writable()) {
          revokeUnsent();
        }
      };
      if (reservedAck) {
        reservedAck.recheckHeldConnection = recheck;
      }
      connection?.closed.addEventListener("abort", revokeUnsent, { once: true });
      try {
        await held;
      } catch (error) {
        revokeUnsent();
        throw error;
      } finally {
        connection?.closed.removeEventListener("abort", revokeUnsent);
        recheck();
        if (reservedAck?.recheckHeldConnection === recheck) {
          delete reservedAck.recheckHeldConnection;
        }
      }
    }
    return {
      events,
      model,
      ...(terminalRequester
        ? {
            onResponseSent: () => terminalRequesterSettleGate.onResponseSent(terminalRequester),
          }
        : {}),
      ...(failure
        ? {
            failure,
            recordHttpFailureStatus: (status: number) => {
              recorded.httpStatus = status;
              recorded.httpFinishedAt = Date.now();
            },
          }
        : {}),
      ...(uxStream ? { deltaIntervalMs: uxStream.deltaIntervalMs } : {}),
      ...((() => {
        const hold = telegramPolicyPreview;
        const fixture = hold && readTelegramPolicyHotReloadPrompt(currentPrompt);
        return hold && fixture?.lineCount === 40 && fixture.marker === hold.marker
          ? { previewPause: () => hold.wait() }
          : resolveTelegramChannelStreamingPause(currentPrompt);
      })() ??
        (QA_FINAL_ONLY_MARKER_STREAMING_PROMPT_RE.test(fixtureText)
          ? { previewPauseMs: finalOnlyMarkerPauseMs }
          : {})),
      ...(repeatedRequestRecovery &&
      scenarioState.repeatedRequestRecoveryAttempts <= QA_REPEATED_REQUEST_STALL_ATTEMPT
        ? scenarioState.repeatedRequestRecoveryAttempts === QA_REPEATED_REQUEST_STALL_ATTEMPT
          ? {
              responsePauseMs: repeatedRequestStalledResponsePauseMs,
              responseKeepaliveMs: repeatedRequestStalledResponsePauseMs,
            }
          : { responsePauseMs: repeatedRequestResponsePauseMs }
        : {}),
      ...(stalledTurnAttempt
        ? {
            responsePauseMs:
              scenarioState.stalledTurnRecoveryAttempts === QA_STALLED_TURN_STALL_ATTEMPT
                ? QA_STALLED_TURN_STALLED_RESPONSE_PAUSE_MS
                : QA_STALLED_TURN_RESPONSE_PAUSE_MS,
          }
        : {}),
      ...(subagentTurn?.kind === "completion" && subagentTurn.caseName === "race"
        ? { responsePauseMs: 5_000 }
        : {}),
    };
  };
  const dispatchResponses = async (request: Omit<QaMockProviderDispatchRequest, "route">) => {
    const dispatched = await dispatchProvider({ ...request, route: "responses" });
    const created = dispatched.events[0];
    if (created?.type === "response.created") {
      created.response.model = typeof request.body.model === "string" ? request.body.model : "";
    }
    return dispatched;
  };
  const server = createServer((req, res) => {
    if (params?.onRequestTiming && req.method === "POST") {
      const startedAt = performance.now();
      res.once("finish", () =>
        params.onRequestTiming?.({
          startedAt,
          finishedAt: performance.now(),
          statusCode: res.statusCode,
          route: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
        }),
      );
    }
    dispatchQaHttpRequest(res, async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/readyz")) {
        writeJson(res, 200, { ok: true, status: "live" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        writeJson(res, 200, {
          data: listMockOpenAiServerModelIds(params?.modelRefs).map((id) => ({
            id,
            object: "model",
          })),
          models: listMockCodexModelInfos(params?.modelRefs),
        });
        return;
      }
      if (req.method === "GET" && requestLog.handleGet(url, res)) {
        return;
      }
      if (req.method === "GET" && url.pathname === "/debug/inflight-requests") {
        writeJson(res, 200, [...inflightRequests.values()]);
        return;
      }
      if (req.method === "GET" && url.pathname === "/debug/image-generations") {
        writeJson(res, 200, imageGenerationRequests);
        return;
      }
      const requestLabel = req.method === "POST" && MOCK_HTTP_POST_ROUTES.get(url.pathname);
      if (!requestLabel) {
        writeJson(res, 404, { error: "not found" });
        return;
      }
      let raw: string;
      try {
        raw = await readBody(req);
      } catch (error) {
        if (!(await writeQaRequestBodyLimitError(req, res, error))) {
          throw error;
        }
        return;
      }
      if (url.pathname === "/v1/audio/transcriptions") {
        writeJson(res, 200, { text: transcriptionTextForAudioRequest(raw) });
        return;
      }
      const body = parseJsonObjectBody(raw);
      if (!body) {
        writeJson(res, 400, {
          ...(url.pathname === "/v1/messages" ? { type: "error" } : {}),
          error: {
            type: "invalid_request_error",
            message: `Malformed JSON body for ${requestLabel} request.`,
          },
        });
        return;
      }
      if (url.pathname === "/debug/session") {
        if (typeof body.sessionId !== "string" || !body.sessionId.trim()) {
          writeJson(res, 400, { error: "QA session observation requires a nonempty sessionId" });
          return;
        }
        sessionIdentity.observe(body.sessionId);
        writeJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/v1/images/generations") {
        imageGenerationRequests.push(body);
        if (imageGenerationRequests.length > 20) {
          imageGenerationRequests.splice(0, imageGenerationRequests.length - 20);
        }
        if (body.prompt === QA_YIELD_REJECTION_IMAGE_PROMPT) {
          await sleep(QA_YIELD_REJECTION_IMAGE_DELAY_MS);
        }
        writeJson(res, 200, {
          data: [
            {
              b64_json: TINY_PNG_BASE64,
              revised_prompt: "A QA lighthouse with protocol droid silhouette.",
            },
          ],
        });
        return;
      }
      if (url.pathname === "/v1/embeddings") {
        const inputs = extractEmbeddingInputTexts(body.input);
        writeJson(res, 200, {
          object: "list",
          data: inputs.map((text, index) => ({
            object: "embedding",
            index,
            embedding: buildDeterministicEmbedding(text),
          })),
          model:
            typeof body.model === "string" && body.model.trim()
              ? body.model
              : "text-embedding-3-small",
          usage: {
            prompt_tokens: inputs.reduce((sum, text) => sum + countApproxTokens(text), 0),
            total_tokens: inputs.reduce((sum, text) => sum + countApproxTokens(text), 0),
          },
        });
        return;
      }
      const disconnected = new AbortController();
      res.once("close", () => disconnected.abort());
      const connection = {
        closed: disconnected.signal,
        writable: () => !res.destroyed && !res.writableEnded,
      };
      if (!connection.writable()) {
        return;
      }
      if (url.pathname === "/v1/responses") {
        const dispatched = await dispatchResponses({ body, raw, headers: req.headers, connection });
        const recordStatus = dispatched.recordHttpFailureStatus;
        if (recordStatus) {
          res.once("finish", () => recordStatus(res.statusCode));
        }
        await writeMockOpenAiResponsesHttp(res, body.stream === true, dispatched);
        return;
      }
      const dispatched = await dispatchProvider({
        route: "anthropic-messages",
        body,
        raw,
        headers: req.headers,
        connection,
      });
      const { status, responseBody, streamEvents } = buildMessagesPayload(dispatched);
      if (!streamEvents) {
        writeJson(res, status, responseBody);
        return;
      }
      if (body.stream === true) {
        await writeSse(res, streamEvents, "anthropic");
      } else {
        writeJson(res, status, responseBody);
      }
      dispatched.onResponseSent?.();
    });
  });
  const responsesWebSocket = attachQaMockResponsesWebSocketServer({
    server,
    dispatch: dispatchResponses,
  });

  await once(server.listen(params?.port ?? 0, host), "listening");

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("qa mock openai failed to bind");
  }

  const baseUrl = formatUrl({ protocol: "http", hostname: host, port: address.port });
  const sessionObserverUrl = `${baseUrl}/debug/session`;
  const unregisterSessionObserver = registerQaSessionObserver(baseUrl, sessionObserverUrl);
  return {
    baseUrl,
    sessionObserverUrl,
    terminalRequesters: { settle: terminalRequesterSettleGate.settle },
    holdNextContinuation: requestLog.holdNextContinuation,
    holdTelegramPolicyPreview(marker: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (telegramPolicyPreview) {
        throw new Error("A Telegram policy preview is already held");
      }
      const gate = createDeferred<void>();
      void gate.promise.catch(() => {});
      const finish = (error?: Error) => {
        if (telegramPolicyPreview !== hold) {
          return;
        }
        telegramPolicyPreview = undefined;
        signal.removeEventListener("abort", hold.cancel);
        if (error) {
          gate.reject(error);
        } else {
          gate.resolve();
        }
      };
      const hold = {
        marker,
        wait: () => gate.promise,
        cancel: () => finish(new Error("Telegram policy preview cancelled")),
      };
      telegramPolicyPreview = hold;
      signal.addEventListener("abort", hold.cancel, { once: true });
      return { release: () => finish(), cancel: hold.cancel };
    },
    async stop() {
      telegramPolicyPreview?.cancel();
      unregisterSessionObserver();
      terminalRequesterSettleGate.stop();
      requestLog.stop();
      await responsesWebSocket.close();
      await closeQaHttpServer(server);
    },
  };
}
