import { missionFromPackRead, modelSwitchPackPath } from "../../model-switch-mission.js";
import type { ResponsesInputItem } from "./mock-openai-contracts.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import {
  extractLastMatchingUserTurn,
  extractUserTurnTexts,
  hasToolOutput,
} from "./mock-openai-input.js";
import {
  buildScenarioToolCallEvents,
  type readScenarioToolCompletion,
  readSuccessfulScenarioRead,
} from "./mock-openai-tool-routing.js";
import { readTargetFromPrompt } from "./mock-openai-tooling.js";

export function buildModelSwitchScenarioEvents(
  input: ResponsesInputItem[],
  currentPrompt: string,
  tools: Record<string, unknown>,
  completion: ReturnType<typeof readScenarioToolCompletion>,
) {
  const range = /starting at line (\d+) for (\d+) lines/iu.exec(currentPrompt);
  const args = {
    path: readTargetFromPrompt(currentPrompt),
    ...(range ? { offset: Number(range[1]), limit: Number(range[2]) } : {}),
  };
  const current = extractLastMatchingUserTurn(input);
  const turn = input.slice((current?.index ?? -1) + 1);
  if (!hasToolOutput(turn)) {
    return buildScenarioToolCallEvents(tools, "read", args);
  }
  const read =
    args.path === modelSwitchPackPath && readSuccessfulScenarioRead(turn, args, completion);
  const mission = read && missionFromPackRead(read, args.limit);
  const kickoff = extractUserTurnTexts(input).findLast((text) =>
    text.includes("Start your answer with this handoff label:"),
  );
  const label = kickoff?.match(
    /Start your answer with this handoff label:\s*(Model handoff [0-9a-f]{8}:)/u,
  )?.[1];
  return buildAssistantEvents(
    label && mission ? `${label} ${mission}` : "Missing the handoff label or mission.",
  );
}
