// Qa Lab tests cover model switch eval plugin behavior.
import { describe, expect, it } from "vitest";
import { hasModelSwitchReplyShape } from "./model-switch-eval.js";

describe("qa model-switch reply shape", () => {
  it.each([
    "Model handoff noted: on the alternate model this turn, I’m QA-checking OpenClaw from source/docs via real channel+DM scenarios and reporting worked/failed/blocked/follow-up; read code f238411c-6464-4455-8220-fd2bf7aac075.",
    "Model handoff preserved: QA still targets source-and-docs-first OpenClaw scenario testing and a worked/failed/blocked/follow-up report; previous read code `2583a54b-47ee-4473-9b90-519cc4feba30`, new read code `91bae190-1ddc-4437-bf8b-ce80f0d9426d`.",
  ])("accepts concise replies without judging their mission wording", (reply) => {
    expect(hasModelSwitchReplyShape(reply)).toBe(true);
  });

  it.each([
    "x".repeat(281),
    "Model handoff confirmed.\n\nQA mission retained.",
    "| Step | Result |\n|---|---|",
    "### QA mission retained",
  ])("rejects replies outside the requested concise format", (reply) => {
    expect(hasModelSwitchReplyShape(reply)).toBe(false);
  });
});
