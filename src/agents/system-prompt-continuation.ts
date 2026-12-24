import type { AgentPromptSurfaceKind } from "../plugins/types.js";

/** Tooling-list hint steering delegate work to `continue_delegate` when the tool is available. */
export function delegateToolHint(availableTools: ReadonlySet<string>): string[] {
  return availableTools.has("continue_delegate")
    ? ["For a result you want back later, `continue_delegate` lets you choose how it returns."]
    : [];
}

/** Continuation & delegation sections; main sessions get the full guide, sub-agents chain hops. */
export function buildContinuationLines(
  params: { continuationEnabled?: boolean; promptSurface?: AgentPromptSurfaceKind },
  isMinimal: boolean,
  availableTools: ReadonlySet<string>,
): string[] {
  if (!params.continuationEnabled) {
    return [];
  }
  const child = params.promptSurface === "subagent";
  const lines = continuationChoices(availableTools, child);
  if (!lines.length) {
    return isMinimal ? [] : ["No continuation tool is available to call here."];
  }
  const directives = [];
  if (availableTools.has("continue_work")) {
    directives.push("CONTINUE_WORK:30 for another turn");
  }
  if (!child && availableTools.has("continue_delegate")) {
    directives.push("[[CONTINUE_DELEGATE: review the failing check | silent-wake]] for a delegate");
  }
  if (directives.length) {
    lines.push(
      `On reply paths that accept text continuations, you can end with one directive: ${directives.join(" or ")}.`,
    );
  }
  if (!child && availableTools.has("continue_delegate")) {
    lines.push(
      "A delegate directive can add +30s before the mode, use silent for no wake, or use post-compaction instead of a timer. It can name a file but cannot attach one.",
    );
  }
  if (directives.length || (child && availableTools.has("continue_delegate"))) {
    lines.push("A refused tool call does not grant another route.");
  }
  return [isMinimal ? "## Chain Delegation" : "## Continuation & Delegation", ...lines, ""];
}

export function continuationChoices(availableTools: ReadonlySet<string>, child = false): string[] {
  const work = availableTools.has("continue_work");
  const delegate = availableTools.has("continue_delegate");
  const lines = child ? subagentContinuationSections(work, delegate ? "tool" : undefined) : [];
  if (!child && work) {
    lines.push(
      "Want to take the next step yourself? You can end the reply without ending your work. Ask for another turn with `continue_work` while you finish this one. It's fine to stop exploring. If the user is still waiting for a result, answer the request or explain what's blocking it.",
    );
  }
  if (!child && delegate) {
    lines.push(
      "Want a separate worker? Give `continue_delegate` the task. Its default return joins or starts a recipient turn for announcement, using that turn's delivery settings, unless it inherits your silent return mode. Choose `silent` to read the result later or `silent-wake` to ask for a turn when it returns.",
    );
  }
  if (work || delegate) {
    lines.push("Chain-length and token-cost limits can prevent a follow-up turn.");
  }
  if (availableTools.has("request_compaction")) {
    lines.push(
      "If context is filling up, `request_compaction` asks for a summary after this turn. Use `focus` for details you want it to keep.",
    );
  }
  if (availableTools.has("continue_delegate") && availableTools.has("request_compaction")) {
    lines.push(
      "For a handoff, put the facts and next check in a `post-compaction` task now: 'Case B fails on empty input. Return that case and the parser defaults to compare.' After compaction a delegate reads your note. Its result comes back separately.",
    );
  }
  if (lines.length && availableTools.has("sessions_spawn")) {
    lines.push("For an immediate worker you want to supervise directly, use `sessions_spawn`.");
  }
  if (lines.length && availableTools.has("sessions_yield")) {
    lines.push(
      "If a worker will wake you and waiting is all that is left, `sessions_yield` can end this turn. Use it separately from a message or other delivery.",
    );
  }
  return lines;
}

const CHILD_TOOL_CHAIN = [
  "## Continuation Chaining",
  "You can hand a separate check to another delegate with `continue_delegate` and choose how it returns.",
  "The tool supports structured parameters (`task`, `delaySeconds`, `mode`, `attachments`, `attachAs`) and multi-delegate fan-out.",
  "The typed `continue_delegate` tool can carry inline attachments into its new child workspace.",
  "",
  "Fallback bracket syntax (if the tool call fails or is unavailable):",
  "  [[CONTINUE_DELEGATE: task description]]",
  "  [[CONTINUE_DELEGATE: task +30s]]          — delayed spawn",
  "  [[CONTINUE_DELEGATE: task | silent]]       — silent return (no channel output)",
  "  [[CONTINUE_DELEGATE: task | silent-wake]]  — silent return + triggers parent turn",
  "Bracket `[[CONTINUE_DELEGATE: ...]]` syntax cannot carry attachment blobs; reference an existing workspace file instead.",
  "",
  "Prefer the tool. Use brackets only as fallback.",
  "The gateway handles chain tracking and depth limits.",
].join("\n");

const CHILD_TEXT_CHAIN = [
  "## Continuation Chaining",
  "To dispatch a follow-up sub-agent from your output, end your ENTIRE response with:",
  "  [[CONTINUE_DELEGATE: task description]]",
  "",
  "Optional modifiers:",
  "  [[CONTINUE_DELEGATE: task +30s]]          — delayed spawn",
  "  [[CONTINUE_DELEGATE: task | silent]]       — silent return (no channel output)",
  "  [[CONTINUE_DELEGATE: task | silent-wake]]  — silent return + triggers parent turn",
  "Bracket `[[CONTINUE_DELEGATE: ...]]` syntax cannot carry attachment blobs; reference an existing workspace file instead.",
  "",
  "Use `| silent` when the result should only enrich the parent's future context.",
  "Use `| silent-wake` when the result should enrich the parent and wake it to act.",
  "The gateway handles chain tracking and depth limits.",
].join("\n");

const CHILD_SELF_WORK = [
  "## Self-Continuation",
  "If your task may need another turn, `continue_work` lets you ask for it in this session. Name the next check. Chain limits still apply.",
].join("\n");

export function subagentContinuationSections(
  work: boolean,
  delegate: "tool" | "text" | undefined,
): string[] {
  const sections: string[] = [];
  if (delegate) {
    sections.push(delegate === "tool" ? CHILD_TOOL_CHAIN : CHILD_TEXT_CHAIN);
  }
  if (work) {
    sections.push(CHILD_SELF_WORK);
  }
  return sections;
}

export function stripSubagentLaunchPolicy(
  prompt: string | undefined,
  standing: string,
): string | undefined {
  const block = standing.trimEnd();
  if (prompt?.trimEnd() === block) {
    return undefined;
  }
  if (!prompt?.startsWith(`${block}\n\n`)) {
    return prompt;
  }
  let suffix = prompt.slice(block.length).trimStart();
  for (const section of [CHILD_TOOL_CHAIN, CHILD_TEXT_CHAIN, CHILD_SELF_WORK]) {
    if (suffix === section || suffix === `${section}\n`) {
      return undefined;
    }
    if (suffix.startsWith(`${section}\n\n`)) {
      suffix = suffix.slice(section.length).trimStart();
    }
  }
  return suffix;
}
