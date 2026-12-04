import type { MockProviderVariant } from "../shared/mock-provider-variant.js";
import {
  type MockScenarioState,
  type ResponsesInputItem,
  type StreamEvent,
  subagentFanoutTaskForProvider,
} from "./mock-openai-contracts.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import {
  extractAllRequestTexts,
  extractCurrentRuntimeContextCarriers,
  extractInputText,
  isMockSubagentSettledWake,
} from "./mock-openai-input.js";
import { buildScenarioToolCallEvents, canCallScenarioTool } from "./mock-openai-tool-routing.js";

const PRIVATE_REPLY_POLICY_RE =
  /^(?:- By default, your final response is not sent here automatically\.|Your final response (?:is not automatically sent here|will not be sent to this conversation)|Put the result and all pending answers in your final response\. It will not be sent to this conversation\.)/mu;

function fanoutUsesPrivateReply(input: ResponsesInputItem[], body: Record<string, unknown>) {
  // Codex appends a carrier only when it changes. The latest one, not a
  // previous private turn or the base instructions, owns the route.
  const nativePolicy = input
    .filter((item) => item.role === "developer")
    .map((item) => extractInputText(item.content))
    .findLast((text) => text.startsWith("<openclaw_source_delivery>"));
  if (nativePolicy !== undefined) {
    return PRIVATE_REPLY_POLICY_RE.test(nativePolicy.slice("<openclaw_source_delivery>".length));
  }
  const currentContext = extractCurrentRuntimeContextCarriers(input).join("\n");
  if (
    /^For this turn, OpenClaw delivers your reply from your final response\./mu.test(currentContext)
  ) {
    return false;
  }
  return (
    PRIVATE_REPLY_POLICY_RE.test(currentContext) ||
    PRIVATE_REPLY_POLICY_RE.test(
      extractAllRequestTexts(
        input.filter((item) => item.role === "system" || item.role === "developer"),
        body,
      ),
    )
  );
}

export function planSubagentFanoutTurn(params: {
  input: ResponsesInputItem[];
  body: Record<string, unknown>;
  toolDeclarationBody: Record<string, unknown>;
  currentPrompt: string;
  allInputText: string;
  hasCompletedToolOutput: boolean;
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
    providerVariant,
    scenarioState,
  } = params;
  const canCallSessionsSpawn = canCallScenarioTool(toolDeclarationBody, "sessions_spawn");
  const canCallSessionsYield = canCallScenarioTool(toolDeclarationBody, "sessions_yield");
  const canCallMessage = canCallScenarioTool(toolDeclarationBody, "message", true);
  const buildToolCallEventsWithArgs = (name: string, args: Record<string, unknown>) =>
    buildScenarioToolCallEvents(toolDeclarationBody, name, args);
  const isSubagentFanoutPrompt = /subagent fanout synthesis check/i.test(allInputText);
  const fanoutHasPrivateSourceReply = isSubagentFanoutPrompt && fanoutUsesPrivateReply(input, body);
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
          final: true,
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
  // A requester can resume in a fresh native session. Its current all-settled
  // envelope carries both results independently of this session's local phase.
  if (
    isSubagentFanoutPrompt &&
    scenarioState.subagentFanoutPhase === 0 &&
    isMockSubagentSettledWake(currentPrompt) &&
    /\bALPHA-OK\b/i.test(currentPrompt) &&
    /\bBETA-OK\b/i.test(currentPrompt)
  ) {
    scenarioState.subagentFanoutPhase = 2;
  }
  // A later requester-settle wake must replay the completed synthesis without spawning again.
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
    if (hasCompletedToolOutput && scenarioState.subagentFanoutPhase === 1) {
      scenarioState.subagentFanoutPhase = 2;
      return buildToolCallEventsWithArgs("sessions_spawn", {
        task: subagentFanoutTaskForProvider(providerVariant, "beta"),
        label: "qa-fanout-beta",
        thread: false,
      });
    }
  }
  if (scenarioState.subagentFanoutPhase === 2) {
    if (/\bALPHA-OK\b/i.test(allInputText)) {
      scenarioState.subagentFanoutCompletedWorkers.add("alpha");
    }
    if (/\bBETA-OK\b/i.test(allInputText)) {
      scenarioState.subagentFanoutCompletedWorkers.add("beta");
    }
    // A frozen child envelope may deny message. Its private final cannot be
    // published; keep the batch for the requester-owned all-settled wake.
    if (fanoutHasPrivateSourceReply && !fanoutRequiresMessageTool) {
      return buildAssistantEvents("");
    }
    if (scenarioState.subagentFanoutCompletedWorkers.size === 2) {
      return completeSubagentFanout();
    }
    if (canCallSessionsYield) {
      return buildToolCallEventsWithArgs("sessions_yield", {
        message: "Waiting for both QA fanout workers to finish.",
      });
    }
    if (fanoutRequiresMessageTool) {
      // Restricted completion turns cannot yield; stay silent until both
      // workers settle instead of advancing past the sole visible reply.
      return buildAssistantEvents("");
    }
    if (hasCompletedToolOutput) {
      return completeSubagentFanout();
    }
  }
  return null;
}
