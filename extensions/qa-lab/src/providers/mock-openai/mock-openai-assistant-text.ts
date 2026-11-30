import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { parseDocument } from "yaml";
import { extractGatewayMessageText } from "../../gateway-log-sentinel.js";
import { findQaMissionInstruction } from "../../model-switch-mission.js";
import {
  type ResponsesInputItem,
  QA_STRANDED_FINAL_RECOVERY_PROMPT_RE,
  QA_STRANDED_FINAL_RETRY_PROMPT_RE,
  QA_SUBAGENT_DIRECT_FALLBACK_WORKER_RE,
  buildStrandedFinalRecoveryText,
  buildStrandedFinalRetryFailureText,
  isStrandedFinalRetryFailureRequest,
  QA_SUBAGENT_DIRECT_FALLBACK_MARKER,
  QA_IMAGE_GENERATION_PROMPT_RE,
  QA_SKILL_WORKSHOP_GIF_PROMPT_RE,
  QA_TOOL_SEARCH_PROMPT_RE,
  QA_TOOL_SEARCH_FAILURE_PROMPT_RE,
  QA_TOOL_PROGRESS_PROMPT_RE,
} from "./mock-openai-contracts.js";
import {
  extractExactReplyDirective,
  extractFinishExactlyDirective,
  extractExactMarkerDirective,
  resolveWhatsAppStructuredReply,
  resolveHeartbeatPromptReply,
  readFirstMediaPath,
} from "./mock-openai-directives.js";
import {
  extractLastUserText,
  extractLatestScenarioFamilyPrompt,
  extractMockSubagentContext,
  splitMockConversationContext,
  extractToolOutput,
  extractLatestToolOutput,
  buildSlackMpimHistoryReply,
  extractCurrentRuntimeContextTexts,
  hasCurrentGeneratedMediaDelivery,
  extractUserTurnTexts,
  extractAllRequestTexts,
  extractCurrentImageRequest,
  parseToolOutputJson,
} from "./mock-openai-input.js";
import { readMockSubagentCompletion } from "./mock-openai-subagent-completion.js";
import {
  readScenarioToolCompletion,
  resolveCurrentToolDeclarationSurface,
  unwrapScenarioCatalogOutput,
} from "./mock-openai-tool-routing.js";
import {
  extractRememberedFact,
  extractOrbitCode,
  extractActiveMemorySummary,
  extractToolSearchTarget,
  extractSnackPreference,
  isSnackRecallPrompt,
} from "./mock-openai-tooling.js";

function readCompletedImageGenerationMediaPath(prompt: string): string | undefined {
  const eventStart = Math.max(
    prompt.lastIndexOf("[Internal task completion event]"),
    prompt.lastIndexOf("A background task completed."),
  );
  if (eventStart < 0) {
    return undefined;
  }
  const completionEvent = prompt.slice(eventStart);
  if (
    !/^source:\s*image_generation\s*$/im.test(completionEvent) ||
    !/^status:\s*completed successfully\s*$/im.test(completionEvent)
  ) {
    return undefined;
  }
  return /^MEDIA:\s*([^\r\n]+)$/im.exec(completionEvent)?.[1]?.trim() || undefined;
}

export const QA_COMPACTION_RETRY_FINAL_MARKER = "Protocol note: replay unsafe after write.";

function isCompactionRetryWritePatch(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const lines = value.split(/\r?\n/);
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (
      lines[index] !== "--- compaction-retry-summary.txt" ||
      lines[index + 1] !== "+++ compaction-retry-summary.txt"
    ) {
      continue;
    }
    let sectionEnd = lines.length;
    for (let candidate = index + 2; candidate < lines.length - 1; candidate += 1) {
      if (lines[candidate]?.startsWith("--- ") && lines[candidate + 1]?.startsWith("+++ ")) {
        sectionEnd = candidate;
        break;
      }
    }
    if (lines.slice(index + 2, sectionEnd).includes("+Replay safety: unsafe after write.")) {
      return true;
    }
  }
  return false;
}

export function isCanonicalCompactionRetryWriteResult(toolOutput: string): boolean {
  if (
    /^Successfully wrote \d+ bytes to compaction-retry-summary\.txt\.?$/i.test(toolOutput.trim())
  ) {
    return true;
  }
  const parsed = parseToolOutputJson(toolOutput);
  if (!parsed || parsed.status !== "completed" || parsed.replaySafe !== false) {
    return false;
  }
  const result = asOptionalRecord(parsed.value);
  return (
    result?.changed === true &&
    result.created === true &&
    result.firstChangedLine === 1 &&
    isCompactionRetryWritePatch(result.patch)
  );
}

export function readForkedContextCompletion(input: ResponsesInputItem[]) {
  const completion = readMockSubagentCompletion(input, "qa-fork-context");
  if (!completion) {
    return undefined;
  }
  const result = /^FORKED-CONTEXT-CHILD: FORKED-CONTEXT-[A-Z0-9-]+$/m.exec(completion.result);
  return completion.ok && result ? result[0] : "FORKED-CONTEXT-MISSING-RESULT";
}

export function buildImageInspectionReply(
  input: ResponsesInputItem[],
  body: Record<string, unknown>,
) {
  const request = extractCurrentImageRequest(input, body);
  if (request.imageInputCount > 0) {
    if (/roundtrip image inspection check/i.test(request.text)) {
      return "Protocol note: the generated attachment shows the same QA lighthouse scene from the previous step.";
    }
    if (/image understanding check/i.test(request.text)) {
      return "Protocol note: the attached image is split horizontally, with red on top and blue on the bottom.";
    }
  }
  return undefined;
}

export function buildImageGenerationCompletionReply(input: ResponsesInputItem[]) {
  const { current } = splitMockConversationContext(extractLastUserText(input));
  const completionContexts = [current, ...extractCurrentRuntimeContextTexts(input).toReversed()];
  const completedImageMediaPath = completionContexts
    .map(readCompletedImageGenerationMediaPath)
    .find(Boolean);
  if (!completedImageMediaPath) {
    return undefined;
  }
  const reply = "Protocol note: generated the QA lighthouse image successfully.";
  return hasCurrentGeneratedMediaDelivery(input)
    ? reply
    : `${reply}\nMEDIA:${completedImageMediaPath}`;
}

export function buildAssistantText(
  input: ResponsesInputItem[],
  body: Record<string, unknown>,
  completion?: ReturnType<typeof readScenarioToolCompletion>,
) {
  const prompt = extractLastUserText(input);
  const imageCompletionReply = buildImageGenerationCompletionReply(input);
  if (imageCompletionReply) {
    return imageCompletionReply;
  }
  const toolOutput = extractToolOutput(input);
  const scenarioToolOutput =
    toolOutput ||
    (/thread memory check|session memory ranking check|memory tools check|repo contract followthrough check/i.test(
      extractAllRequestTexts(input, body),
    )
      ? extractLatestToolOutput(input)
      : "");
  const toolJson = parseToolOutputJson(scenarioToolOutput);
  const structuredToolText = Array.isArray(toolJson?.content)
    ? toolJson.content
        .map((entry) =>
          entry && typeof entry === "object" && !Array.isArray(entry)
            ? (entry as { text?: unknown }).text
            : undefined,
        )
        .filter((value): value is string => typeof value === "string")
        .join("\n")
    : "";
  const userTexts = extractUserTurnTexts(input);
  const allInputText = extractAllRequestTexts(input, body);
  const rememberedFact = extractRememberedFact(userTexts);
  const model = typeof body.model === "string" ? body.model : "";
  const memorySnippet =
    typeof toolJson?.text === "string"
      ? toolJson.text
      : Array.isArray(toolJson?.results)
        ? JSON.stringify(toolJson.results)
        : scenarioToolOutput;
  const orbitCode = extractOrbitCode(memorySnippet) ?? extractOrbitCode(allInputText);
  const mediaPath = readFirstMediaPath(asOptionalRecord(toolJson?.details)?.media);
  const promptExactReplyDirective = extractExactReplyDirective(prompt);
  const promptExactMarkerDirective = extractExactMarkerDirective(prompt);
  const allUserText = userTexts.join("\n");
  const userExactReplyDirective =
    promptExactReplyDirective ?? extractExactReplyDirective(allUserText);
  const userExactMarkerDirective =
    promptExactMarkerDirective ?? extractExactMarkerDirective(allUserText);
  const exactReplyDirective = promptExactReplyDirective ?? extractExactReplyDirective(allInputText);
  const finishExactlyDirective =
    extractFinishExactlyDirective(prompt) ?? extractFinishExactlyDirective(allInputText);
  const activeMemorySummary = extractActiveMemorySummary(allInputText);
  const snackPreference = extractSnackPreference(activeMemorySummary ?? memorySnippet);
  const toolError = typeof toolJson?.error === "string" ? toolJson.error.trim() : "";

  const slackMpimHistoryReply = buildSlackMpimHistoryReply(prompt);
  if (slackMpimHistoryReply !== undefined) {
    return slackMpimHistoryReply;
  }
  if (/what was the qa canary code/i.test(prompt) && rememberedFact) {
    return `Protocol note: the QA canary code was ${rememberedFact}.`;
  }
  if (
    toolError &&
    input.some((item) => item.type === "function_call" && item.name === "sessions_spawn")
  ) {
    return `Protocol note: sessions_spawn failed: ${toolError}`;
  }
  if (/remember this fact/i.test(prompt) && exactReplyDirective) {
    return exactReplyDirective;
  }
  if (/remember this fact/i.test(prompt) && rememberedFact) {
    return `Protocol note: acknowledged. I will remember ${rememberedFact}.`;
  }
  if (/memory unavailable check/i.test(prompt)) {
    return "Protocol note: I checked the available runtime context but could not confirm the hidden memory-only fact, so I will not guess.";
  }
  const heartbeatReply = resolveHeartbeatPromptReply(prompt);
  if (heartbeatReply) {
    return heartbeatReply;
  }
  const imageReply = buildImageInspectionReply(input, body);
  if (imageReply) {
    return imageReply;
  }
  const whatsAppStructuredReply = resolveWhatsAppStructuredReply(prompt, input, allInputText);
  if (whatsAppStructuredReply) {
    return whatsAppStructuredReply;
  }
  const promptMarkerReply = promptExactMarkerDirective ?? promptExactReplyDirective;
  if (/\bmarker\b/i.test(prompt) && promptMarkerReply) {
    return promptMarkerReply;
  }
  const historyMarkerReply =
    promptExactReplyDirective ?? userExactMarkerDirective ?? userExactReplyDirective;
  if (/\bmarker\b/i.test(allInputText) && historyMarkerReply) {
    return historyMarkerReply;
  }
  if (promptExactReplyDirective) {
    return promptExactReplyDirective;
  }
  if (/visible skill marker/i.test(prompt)) {
    return "VISIBLE-SKILL-OK";
  }
  if (/hot install marker/i.test(prompt)) {
    return "HOT-INSTALL-OK";
  }
  if (/memory tools check/i.test(prompt) && orbitCode) {
    return `Protocol note: I checked memory and the project codename is ${orbitCode}.`;
  }
  if (isSnackRecallPrompt(prompt) && snackPreference) {
    if (prompt.includes("Reply with only the snack preference, verbatim")) {
      return snackPreference;
    }
    return `Protocol note: you usually want ${snackPreference} for QA movie night.`;
  }
  if (isSnackRecallPrompt(prompt)) {
    return "Protocol note: I do not have enough context to say what you usually want for QA movie night.";
  }
  if (/qa private final reply warning check/i.test(prompt)) {
    return [
      "QA-STRANDED-85714 confirms this is a substantive private final reply that intentionally stays outside the message tool path for the warning check.",
      "The response is long enough to exercise message_tool_only private-final detection while remaining private to the agent transcript.",
    ].join(" ");
  }
  if (isStrandedFinalRetryFailureRequest(allInputText)) {
    return buildStrandedFinalRetryFailureText();
  }
  if (QA_STRANDED_FINAL_RECOVERY_PROMPT_RE.test(allInputText)) {
    return QA_STRANDED_FINAL_RETRY_PROMPT_RE.test(allInputText)
      ? "QA-STRANDED-85714"
      : buildStrandedFinalRecoveryText();
  }
  if (/tool continuity check/i.test(prompt) && toolOutput) {
    const kickoff = userTexts.findLast((text) =>
      text.includes("Start your answer with this handoff label"),
    );
    const label = kickoff?.match(/Model handoff [0-9a-f]{8}:/u)?.[0];
    const read =
      completion ??
      readScenarioToolCompletion(
        resolveCurrentToolDeclarationSurface(body, input),
        input,
        allInputText,
      );
    const output = read.hasCodeModeControlOutput
      ? read.toolOutput
      : unwrapScenarioCatalogOutput(input, toolOutput, "content");
    const payload = parseToolOutputJson(output);
    const readText = payload ? extractGatewayMessageText(payload) : output;
    let mission = findQaMissionInstruction(readText)?.text;
    if (!mission && readText.trimStart().startsWith("kickoffTask:")) {
      const kickoffTask = parseDocument(readText.trimStart()).get("kickoffTask");
      if (typeof kickoffTask === "string") {
        mission = findQaMissionInstruction(kickoffTask)?.text;
      }
    }
    return label && mission ? `${label} ${mission}` : "Missing the handoff label or mission.";
  }
  if (/repo contract followthrough check/i.test(allInputText)) {
    const repoEvidenceText = [scenarioToolOutput, allInputText].filter(Boolean).join("\n");
    const complete =
      /successfully (?:wrote|created|updated|replaced)/i.test(repoEvidenceText) ||
      /status:\s*complete/i.test(repoEvidenceText);
    return [
      "Read: AGENT.md, SOUL.md, FOLLOWTHROUGH_INPUT.md",
      "Wrote: repo-contract-summary.txt",
      `Status: ${complete ? "complete" : "blocked"}`,
    ].join("\n");
  }
  if (toolOutput && /personal task followthrough check/i.test(allInputText)) {
    return [
      "Pending: maintainer feedback before publishing",
      "Blocked: publishing needs explicit user approval",
      /successfully (?:wrote|created|updated|replaced)/i.test(scenarioToolOutput)
        ? "Done: local evidence captured in personal-task-status.txt"
        : "Done: blocked until personal-task-status.txt exists",
    ].join("\n");
  }
  if (/session memory ranking check/i.test(prompt) && orbitCode) {
    return `Protocol note: I checked memory and the current Project Nebula codename is ${orbitCode}.`;
  }
  if (/thread memory check/i.test(allInputText) && orbitCode) {
    return `Protocol note: I checked memory in-thread and the hidden thread codename is ${orbitCode}.`;
  }
  if (/switch(?:ing)? models?/i.test(prompt)) {
    return `Protocol note: model switch acknowledged. Continuing on ${model || "the requested model"}.`;
  }
  if (QA_IMAGE_GENERATION_PROMPT_RE.test(allInputText) && mediaPath) {
    return `Protocol note: generated the QA lighthouse image successfully. Attachment: ${mediaPath}`;
  }
  if (QA_SKILL_WORKSHOP_GIF_PROMPT_RE.test(prompt) && toolOutput) {
    return [
      "Animated GIF QA checklist ready.",
      "- Confirm true animation, not a static preview.",
      "- Verify dimensions and product UI fit.",
      "- Record attribution and license.",
      "- Keep a local copy before using the asset.",
      "- Re-open the copied file for final verification.",
    ].join("\n");
  }
  if (
    /interrupted by a gateway reload/i.test(prompt) &&
    /subagent recovery worker/i.test(allInputText)
  ) {
    return "RECOVERED-SUBAGENT-OK";
  }
  if (/subagent recovery worker/i.test(prompt)) {
    return "RECOVERED-SUBAGENT-OK";
  }
  if (/fanout worker alpha/i.test(prompt)) {
    return "ALPHA-OK";
  }
  if (/fanout worker beta/i.test(prompt)) {
    return "BETA-OK";
  }
  if (QA_SUBAGENT_DIRECT_FALLBACK_WORKER_RE.test(prompt)) {
    return QA_SUBAGENT_DIRECT_FALLBACK_MARKER;
  }
  const forkTask = extractMockSubagentContext(input);
  if (forkTask && /^Report the visible code from the requester transcript\./i.test(forkTask.task)) {
    const parent = forkTask.inheritedUserTexts.findLast((text) =>
      /forked subagent context qa check/i.test(text),
    );
    const inheritedCode =
      /The visible code in this current conversation is (FORKED-CONTEXT-[A-Z0-9-]+)\./.exec(
        parent ?? "",
      )?.[1];
    return inheritedCode && !forkTask.task.includes(inheritedCode)
      ? `FORKED-CONTEXT-CHILD: ${inheritedCode}`
      : "FORKED-CONTEXT-MISSING-HISTORY";
  }
  const forkCompletion = readForkedContextCompletion(input);
  if (forkCompletion) {
    return forkCompletion;
  }
  if (/forked subagent context qa check/i.test(splitMockConversationContext(prompt).current)) {
    return "Waiting for the forked child to recover the visible code.";
  }
  if (toolOutput && /worked, failed, blocked|worked\/failed\/blocked|follow-up/i.test(prompt)) {
    return `Worked:\n- Read seeded QA material.\n- Expanded the report structure.\nFailed:\n- None observed in mock mode.\nBlocked:\n- No live provider evidence in this lane.\nFollow-up:\n- Re-run with a real model for qualitative coverage.`;
  }
  if (toolOutput && /lobster invaders/i.test(prompt)) {
    if (toolOutput.includes("QA mission") || toolOutput.includes("Testing")) {
      return "";
    }
    return `Protocol note: Lobster Invaders built at lobster-invaders.html.`;
  }
  if (
    toolOutput &&
    (/compaction retry mutating tool check/i.test(allInputText) ||
      /compaction-retry-summary\.txt/i.test(toolOutput))
  ) {
    if (isCanonicalCompactionRetryWriteResult(toolOutput)) {
      return QA_COMPACTION_RETRY_FINAL_MARKER;
    }
    return "";
  }
  const askUserResult = structuredToolText || toolOutput;
  const askUserDeploy = /^Deploy:\s*(.+)$/m.exec(askUserResult)?.[1]?.trim();
  const askUserChecks = /^Checks:\s*(.+)$/m
    .exec(askUserResult)?.[1]
    ?.split(",")
    .map((value) => value.replace(/\s*\(Recommended\)\s*$/, "").trim())
    .filter(Boolean)
    .join(",");
  const askUserNote = /^Note:\s*(.+)$/m.exec(askUserResult)?.[1]?.trim();
  if (
    toolOutput &&
    /"status"\s*:\s*"answered"/.test(askUserResult) &&
    /\bask_user_fixture=single\b/i.test(allInputText) &&
    askUserDeploy
  ) {
    return `ASK-USER-SINGLE-OK | deploy=${askUserDeploy}`;
  }
  if (
    toolOutput &&
    /"status"\s*:\s*"answered"/.test(askUserResult) &&
    /\bask_user_fixture=multi\b/i.test(allInputText) &&
    askUserChecks
  ) {
    return `ASK-USER-MULTI-OK | checks=${askUserChecks}`;
  }
  if (
    toolOutput &&
    /"status"\s*:\s*"answered"/.test(askUserResult) &&
    askUserDeploy &&
    askUserChecks &&
    askUserNote
  ) {
    return `ASK-USER-ROUNDTRIP-OK | deploy=${askUserDeploy} | checks=${askUserChecks} | note=${askUserNote}`;
  }
  if (
    toolOutput &&
    (QA_TOOL_SEARCH_PROMPT_RE.test(allInputText) ||
      QA_TOOL_SEARCH_FAILURE_PROMPT_RE.test(allInputText))
  ) {
    const targetTool = extractToolSearchTarget(allInputText);
    if (targetTool && toolOutput.includes(targetTool) && toolOutput.includes("FAKE_PLUGIN_OK")) {
      return `FAKE_PLUGIN_OK ${targetTool}`;
    }
  }
  if (
    toolOutput &&
    /(worked, failed, blocked|worked\/failed\/blocked|source and docs)/i.test(allInputText)
  ) {
    return [
      "Worked:",
      "- Read all three seeded files: repo/qa/scenarios/index.yaml, repo/extensions/qa-lab/src/suite.ts, and repo/docs/help/testing.md.",
      "- Extra QA scenario candidates: config restart capability flip and image generation roundtrip.",
      "Failed:",
      "- None observed in mock mode.",
      "Blocked:",
      "- No live provider evidence in this lane.",
      "Follow-up:",
      "- Re-run with a real model for qualitative coverage.",
    ].join("\n");
  }
  if (toolOutput) {
    const snippet = truncateUtf16Safe(toolOutput.replace(/\s+/g, " ").trim(), 220);
    return `Protocol note: I reviewed the requested material. Evidence snippet: ${snippet || "no content"}`;
  }
  if (finishExactlyDirective) {
    return finishExactlyDirective;
  }
  if (
    prompt ===
      "Continue unfinished work from the current results. If nothing can advance, don’t repeat the status." &&
    QA_TOOL_PROGRESS_PROMPT_RE.test(extractLatestScenarioFamilyPrompt(userTexts.slice(0, -1)))
  ) {
    return "NO_REPLY";
  }
  if (prompt) {
    return `Protocol note: acknowledged. Continue with the QA scenario plan and report worked, failed, and blocked items.`;
  }
  return "Protocol note: mock OpenAI server ready.";
}
