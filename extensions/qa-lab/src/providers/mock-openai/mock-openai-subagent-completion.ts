import type { MockScenarioState, ResponsesInputItem } from "./mock-openai-contracts.js";
import {
  extractAllRequestTexts,
  extractLastUserText,
  parseToolOutputJson,
  resolveMockSubagentTurn,
  splitMockConversationContext,
} from "./mock-openai-input.js";

export function readMockSubagentCompletion(
  input: ResponsesInputItem[],
  label: "qa-sidecar" | "qa-fork-context",
) {
  const found = resolveMockSubagentTurn(input)?.results.find(({ title }) => title === label);
  return found && { ok: found.status === "completed", result: found.result };
}

type HandoffPlan =
  | { text: string }
  | { tool: "sessions_spawn" | "sessions_yield"; args: Record<string, unknown> };

export function resolveMockSubagentHandoff(params: {
  input: ResponsesInputItem[];
  body: Record<string, unknown>;
  state: MockScenarioState;
  toolOutput: string;
  canSpawn: boolean;
  canYield: boolean;
  task: string;
}): HandoffPlan | undefined {
  const { input, toolOutput } = params;
  const completion = readMockSubagentCompletion(input, "qa-sidecar");
  if (completion) {
    const result = completion.result.trim();
    const detail =
      completion.ok && result
        ? result
        : `Subagent unavailable: ${result || "missing child result"}`;
    return {
      text: `Delegated task:\n- Inspect the QA workspace via a bounded subagent.\nResult:\n- ${detail}\nEvidence:\n- The completed child result was returned to the requester.`,
    };
  }
  const { current } = splitMockConversationContext(extractLastUserText(input));
  const handoff = /delegate (?:one |a )bounded qa task|subagent handoff/i;
  const allText = extractAllRequestTexts(input, params.body);
  if (
    !handoff.test(current) &&
    !(/^(?:continue|continue again)[.!]?$/i.test(current) && handoff.test(allText))
  ) {
    return undefined;
  }
  const toolResult = parseToolOutputJson(toolOutput);
  if (toolResult?.status === "error" || toolResult?.status === "forbidden") {
    return {
      text: `Failed to delegate: ${typeof toolResult.error === "string" ? toolResult.error : "spawn failed"}`,
    };
  }
  if (!toolOutput && !params.state.subagentHandoffSpawned && params.canSpawn) {
    params.state.subagentHandoffSpawned = true;
    return {
      tool: "sessions_spawn",
      args: {
        task: params.task,
        label: "qa-sidecar",
        ...(!/nested worker lineage handoff/i.test(allText) ? { thread: false } : {}),
      },
    };
  }
  return params.canYield
    ? {
        tool: "sessions_yield",
        args: { message: "Waiting for the bounded QA subagent to finish." },
      }
    : { text: "Waiting for the bounded QA subagent to finish." };
}
