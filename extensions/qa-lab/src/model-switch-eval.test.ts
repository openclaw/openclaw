// Qa Lab tests cover model switch eval plugin behavior.
import { describe, expect, it } from "vitest";
import { hasModelSwitchContinuitySignal } from "./model-switch-eval.js";

describe("qa model-switch evaluation", () => {
  it.each([
    [
      "accepts the longer Codex handoff and mission reply",
      "The alternate-model handoff is already in place for this turn, and the QA mission is to understand the OpenClaw repo from source/docs, run the seeded plus code-informed scenarios through real qa-channel surfaces, and report worked/failed/blocked/follow-up; new read code: `12345678-1234-1234-1234-123456789abc`.",
      true,
    ],
    [
      "accepts the longer OpenClaw handoff and mission reply",
      "The alternate model handoff is already in effect for this turn, and the QA mission is to understand the repo from source/docs, run the seeded QA plan plus justified extras through real surfaces, and report worked/failed/blocked/follow-up; read code: `12345678-1234-1234-1234-123456789abc`.",
      true,
    ],
    [
      "rejects a mission reply without a model handoff",
      "I reread the QA mission and confirmed the fresh read code.",
      false,
    ],
    [
      "rejects a model handoff reply that omits the mission",
      "The alternate model handoff is complete, and this is the fresh read code.",
      false,
    ],
    [
      "accepts direct handoff replies that mention the kickoff task",
      "Handoff confirmed: I reread QA_KICKOFF_TASK.md and switched to gpt.",
      true,
    ],
    [
      "accepts short mission-oriented switch confirmations",
      "model switch complete. reread the kickoff task; qa mission stays the same.",
      true,
    ],
    [
      "accepts handed-off model confirmations",
      "The harness has handed off the model; the QA mission remains unchanged.",
      true,
    ],
    [
      "rejects unrelated handed-off transfers",
      "I handed off the report; the QA mission remains unchanged.",
      false,
    ],
    [
      "accepts concise kickoff note confirmations",
      "Handoff clean: after the model switch, I reread the kickoff note.",
      true,
    ],
    [
      "accepts concise paraphrases of the kickoff task after a handoff",
      "Handoff is clear: after the model switch, read source and docs first, run seeded qa-channel scenarios, and report worked, failed, blocked, and follow-up.",
      true,
    ],
    [
      "rejects unrelated handoff chatter that never confirms the kickoff reread",
      "subagent-handoff confirmed. qa report update: scenario pass. qa run complete.",
      false,
    ],
    [
      "rejects over-scoped multi-line wrap-ups even if they mention a switch and the mission",
      `model switch acknowledged. qa mission stays the same.

Final QA tally update: all mandatory scenarios resolved. QA run complete.`,
      false,
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(hasModelSwitchContinuitySignal(input)).toBe(expected);
  });
});
