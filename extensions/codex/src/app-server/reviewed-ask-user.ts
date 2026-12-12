import { isJsonObject, type CodexDynamicToolSpec } from "./protocol.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

// v2026.12.10 (0f68edcaed4ad): only the copy changed by #219675. Remove when
// pending reviews from before direct ask_user are no longer supported.
const reviewedDescription =
  'Ask the human user 1-3 structured questions and wait for their answer; `multiSelect` allows picking several options and `timeoutSeconds` bounds the wait. For questions, ask only about decisions genuinely theirs that cannot be resolved from the request, code, or sensible defaults; never ask whether to proceed or confirm a plan. Put only the actual question or human-action request in the question arguments; Markdown is supported. Send preamble, progress, context, commands, and explanatory prose in a regular assistant message BEFORE calling this tool. For requiredAction, keep reason to the brief observed blocker and instructions to the actual action request. Never turn a blocked-status notice into a question with an "I did that" option; explain it in chat when no supported human action can resolve it. Use ask_user with requiredAction for an observed external prerequisite only the human can meet while this run waits, such as sign-in. For setup failures, try supported recovery within current permissions before asking. Finish independent work first. Do not invent approval or manual prerequisites for already authorized work. An inactive Goal stops automatic pursuit, not the current user-requested turn; continue executable work within its actual permissions without requiring Goal Resume. Never wait in ask_user for a native session control that requires this run to end; if that control is genuinely needed, explain it and finish the turn first. Give the specific observed blocker and supported instructions; an optional verified URL opens separately from the completion answer. Reuse existing approval or native permission cards when available; never add another approval prompt, invent a remediation, request credentials in chat, or hide an incorrect denial. ready_to_verify grants no authority: verify the original prerequisite before resuming from recorded progress. For action_unresolved follow nextAction; never bypass the step or repeat the handoff. Ask exactly one question per call unless several answers must be submitted together; one single-select question uses native controls on supported messaging channels. Put every selectable choice in `options`, never only in the question text. Put the recommended option first and suffix its label with ` (Recommended)`. Use `multiSelect` only when the user may choose several options at once; otherwise omit it. Do not include an Other option; free text is added automatically. For ordinary questions only, no_answer means continue with best judgment.';

// Cold managed threads have only a fingerprint. Never reconstruct executors,
// schema constraints or other tools from the reviewed declaration.
export function matchReviewedAskUser(
  specs: CodexDynamicToolSpec[],
  saved: string,
  searchable: boolean,
): CodexDynamicToolSpec[] {
  const ask = specs.find((spec) => spec.type === "function" && spec.name === "ask_user");
  if (!ask || ask.type !== "function" || codexDynamicToolsFingerprint(specs) === saved) {
    return specs;
  }
  const schema = structuredClone(ask.inputSchema);
  if (!isJsonObject(schema) || !isJsonObject(schema.properties)) {
    return specs;
  }
  const { questions, requiredAction, timeoutSeconds } = schema.properties;
  if (
    !isJsonObject(questions) ||
    !isJsonObject(questions.items) ||
    !isJsonObject(questions.items.properties) ||
    !isJsonObject(requiredAction) ||
    !isJsonObject(requiredAction.properties) ||
    !isJsonObject(timeoutSeconds)
  ) {
    return specs;
  }
  const { question, options, multiSelect } = questions.items.properties;
  const { reason, instructions, url } = requiredAction.properties;
  if (
    !isJsonObject(question) ||
    !isJsonObject(options) ||
    !isJsonObject(multiSelect) ||
    !isJsonObject(reason) ||
    !isJsonObject(instructions) ||
    !isJsonObject(url)
  ) {
    return specs;
  }
  delete questions.description;
  delete requiredAction.description;
  question.description =
    "Only the actual question; Markdown is supported. Put all selectable choices in options. Send preamble, progress, context, commands, and explanatory prose in a regular assistant message BEFORE this tool call.";
  options.description =
    "Every selectable choice. Put the recommended choice first; do not repeat choices only in the question text.";
  multiSelect.description = "True only when the user may choose several options at once.";
  reason.description =
    "Brief observed external blocker only, not an assumed policy denial or inactive Goal status. Put its background and explanation in a regular assistant message BEFORE this tool call.";
  instructions.description =
    "Only the actual human-only action request; detailed steps and commands belong in a regular assistant message BEFORE this tool call. The step must be able to finish while this run waits. Never Goal Resume, an idle-session control, or approval of already authorized work.";
  url.description =
    "Optional verified HTTP(S) destination. Opening it is not completion or authorization.";
  timeoutSeconds.description =
    "Maximum human wait in seconds; default 900, clamped 30-3600. Earlier run cancellation or overall run timeout still applies.";
  const prior = { ...ask, description: reviewedDescription, inputSchema: schema };
  const candidate = specs.filter((spec) => spec !== ask);
  if (searchable) {
    const group = candidate.find((spec) => spec.type === "namespace" && spec.name === "openclaw");
    const tools = [
      ...(group?.type === "namespace" ? group.tools : []),
      { ...prior, deferLoading: true },
    ].toSorted((a, b) => a.name.localeCompare(b.name));
    if (group?.type === "namespace") {
      candidate[candidate.indexOf(group)] = { ...group, tools };
    } else {
      candidate.push({ type: "namespace", name: "openclaw", description: "", tools });
    }
  } else {
    candidate.splice(specs.indexOf(ask), 0, prior);
  }
  return codexDynamicToolsFingerprint(candidate) === saved ? candidate : specs;
}
