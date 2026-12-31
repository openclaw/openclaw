import type { MockProviderVariant } from "../shared/mock-provider-variant.js";
import {
  type MockScenarioState,
  type ResponsesInputItem,
  type StreamEvent,
  subagentFanoutTaskForProvider,
} from "./mock-openai-contracts.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import { extractAllRequestTexts, readSubagentResults } from "./mock-openai-input.js";
import { buildScenarioToolCallEvents, canCallScenarioTool } from "./mock-openai-tool-routing.js";

export function planSubagentFanoutTurn(params: {
  input: ResponsesInputItem[];
  body: Record<string, unknown>;
  toolDeclarationBody: Record<string, unknown>;
  currentPrompt: string;
  allInputText: string;
  hasCompletedToolOutput: boolean;
  hasCompletedYield: boolean;
  providerVariant: MockProviderVariant;
  scenarioState: MockScenarioState;
}): StreamEvent[] | null {
  const {
    input,
    body,
    toolDeclarationBody,
    currentPrompt,
    allInputText,
    hasCompletedToolOutput,
    hasCompletedYield,
    providerVariant,
    scenarioState,
  } = params;
  const canCallSessionsSpawn = canCallScenarioTool(toolDeclarationBody, "sessions_spawn");
  const canCallSessionsYield = canCallScenarioTool(toolDeclarationBody, "sessions_yield");
  const canCallMessage = canCallScenarioTool(toolDeclarationBody, "message", true);
  const buildToolCallEventsWithArgs = (name: string, args: Record<string, unknown>) =>
    buildScenarioToolCallEvents(toolDeclarationBody, name, args);
  const isSubagentFanoutPrompt = /subagent fanout synthesis check/i.test(allInputText);
  const currentFanoutInstructions = extractAllRequestTexts(
    input.filter((item) => item.role === "system" || item.role === "developer"),
    body,
  );
  const fanoutRequiresFinalMessage =
    /visible source replies are not automatically delivered for this run\.\s*use `?message\(action=send\)`?[\s\S]*set `?final=true`?/i.test(
      currentFanoutInstructions,
    );
  const fanoutHasPrivateSourceReply =
    isSubagentFanoutPrompt &&
    (fanoutRequiresFinalMessage ||
      /visible reply must use `?message\(action=send\)`?;\s*final text is private/i.test(
        currentFanoutInstructions,
      ));
  const fanoutRequiresMessageTool = fanoutHasPrivateSourceReply && canCallMessage;
  if (
    scenarioState.subagentFanoutPhase === 3 &&
    fanoutRequiresMessageTool &&
    hasCompletedToolOutput
  ) {
    return buildAssistantEvents("");
  }
  const completeSubagentFanout = () => {
    scenarioState.subagentFanoutPhase = 3;
    const message = "subagent-1: ok\nsubagent-2: ok";
    return fanoutRequiresMessageTool
      ? buildToolCallEventsWithArgs("message", {
          action: "send",
          message,
          ...(fanoutRequiresFinalMessage ? { final: true } : {}),
        })
      : buildAssistantEvents(message);
  };
  if (
    !hasCompletedToolOutput &&
    /subagent fanout synthesis check/i.test(currentPrompt) &&
    scenarioState.subagentFanoutPhase !== 0
  ) {
    scenarioState.subagentFanoutPhase = 0;
    scenarioState.subagentFanoutCompletedWorkers.clear();
  }
  const delivered = readSubagentResults(currentPrompt).filter(
    ({ title, status }) => title.startsWith("qa-fanout-") && status === "completed",
  );
  const kickoff = allInputText.toLowerCase().lastIndexOf("subagent fanout synthesis check");
  for (const { title, result } of readSubagentResults(allInputText.slice(Math.max(0, kickoff)))) {
    if (title === "qa-fanout-alpha" && result === "ALPHA-OK") {
      scenarioState.subagentFanoutCompletedWorkers.add("alpha");
    }
    if (title === "qa-fanout-beta" && result === "BETA-OK") {
      scenarioState.subagentFanoutCompletedWorkers.add("beta");
    }
  }
  if (isSubagentFanoutPrompt && scenarioState.subagentFanoutPhase === 0 && delivered.length > 0) {
    scenarioState.subagentFanoutPhase = 2;
  }
  if (isSubagentFanoutPrompt && scenarioState.subagentFanoutPhase === 3) {
    return buildAssistantEvents("subagent-1: ok\nsubagent-2: ok");
  }
  if (canCallSessionsSpawn && isSubagentFanoutPrompt) {
    if (!hasCompletedToolOutput && scenarioState.subagentFanoutPhase === 0) {
      scenarioState.subagentFanoutPhase = 1;
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: subagentFanoutTaskForProvider(providerVariant, "alpha"),
        label: "qa-fanout-alpha",
        thread: false,
      });
    }
    if (
      (hasCompletedToolOutput || delivered.length > 0) &&
      scenarioState.subagentFanoutPhase === 1
    ) {
      scenarioState.subagentFanoutPhase = 2;
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: subagentFanoutTaskForProvider(providerVariant, "beta"),
        label: "qa-fanout-beta",
        thread: false,
      });
    }
  }
  if (scenarioState.subagentFanoutPhase === 2) {
    if (fanoutHasPrivateSourceReply && !fanoutRequiresMessageTool) {
      return buildAssistantEvents("");
    }
    if (scenarioState.subagentFanoutCompletedWorkers.size === 2) {
      return completeSubagentFanout();
    }
    if (hasCompletedYield) {
      return buildAssistantEvents(delivered.length > 0 ? "NO_REPLY" : "");
    }
    if (canCallSessionsYield) {
      return buildToolCallEventsWithArgs("sessions_yield", {
        message: "Waiting for both QA fanout workers to finish.",
      });
    }
    if (fanoutRequiresMessageTool || hasCompletedToolOutput || delivered.length > 0) {
      return buildAssistantEvents("");
    }
  }
  return null;
}
