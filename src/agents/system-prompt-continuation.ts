// "RFC §" references herein cite docs/design/continue-work-signal-v2.md (Agent Self-Elected Turn Continuation / CONTINUE_WORK).
/**
 * Continuation prompt guidance (CONTINUE_WORK / continue_delegate / request_compaction)
 * rendered into the OpenClaw system prompt when the continuation feature is enabled.
 */

/** Tooling-list hint steering delegate work to `continue_delegate` when the tool is available. */
export function delegateToolHint(availableTools: ReadonlySet<string>): string[] {
  return availableTools.has("continue_delegate")
    ? ["For a result you want back later, `continue_delegate` lets you choose how it returns."]
    : [];
}

/** Continuation & delegation sections; main sessions get the full guide, sub-agents chain hops. */
export function buildContinuationLines(
  params: { continuationEnabled?: boolean },
  isMinimal: boolean,
  availableTools: ReadonlySet<string>,
): string[] {
  if (!params.continuationEnabled) {
    return [];
  }
  return [
    isMinimal ? "## Chain Delegation" : "## Continuation & Delegation",
    ...continuationChoices(availableTools),
    "On reply paths that accept text continuations, you can end with one directive: CONTINUE_WORK:30 for another turn, or [[CONTINUE_DELEGATE: review the failing check | silent-wake]] for a delegate.",
    "A delegate directive can add +30s before the mode, use silent for no wake, or use post-compaction instead of a timer. It can name a file but cannot attach one. A refused tool call does not grant another route.",
    "",
  ];
}

export function continuationChoices(availableTools: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  if (availableTools.has("continue_work")) {
    lines.push(
      "Want to take the next step yourself? You can end the reply without ending your work. Ask for another turn with `continue_work` while you finish this one. It's fine to stop exploring. If the user is still waiting for a result, answer the request or explain what's blocking it.",
    );
  }
  if (availableTools.has("continue_delegate")) {
    lines.push(
      "Want a separate worker? Give `continue_delegate` the task. Its default return joins or starts a recipient turn for announcement, using that turn's delivery settings, unless it inherits your silent return mode. Choose `silent` to read the result later or `silent-wake` to ask for a turn when it returns.",
    );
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
