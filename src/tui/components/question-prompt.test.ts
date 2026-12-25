import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import type { QuestionRecord } from "@openclaw/gateway-protocol";
import { describe, expect, it, vi } from "vitest";
import { QuestionPrompt } from "./question-prompt.js";

type PromptQuestion = QuestionRecord["questions"][number];
const makePrompt = (
  rows?: () => number,
  question: Partial<PromptQuestion> = {},
  onSubmit = vi.fn(),
) =>
  new QuestionPrompt(
    {
      id: "request-1",
      agentId: "main",
      sessionKey: "agent:main:main",
      createdAtMs: 1_000,
      expiresAtMs: Date.now() + 60_000,
      status: "pending",
      questions: [
        {
          questionId: "target",
          header: "Target",
          question: "→ Where should the sample run?",
          options: [
            { label: "Staging" },
            { label: "Production", description: "→ Use this for production" },
          ],
          ...question,
        },
      ],
    },
    { onSubmit, onSkip() {}, onCollapse() {}, requestRender() {} },
    rows,
  );
const strip = (lines: string[]) =>
  lines.map((line) => line.split(CURSOR_MARKER).join("").trimEnd());
const cursorLine = (lines: string[]) =>
  lines.find((line) => line.includes(CURSOR_MARKER))?.trimEnd();

describe("QuestionPrompt screen reader cursor", () => {
  it("parks the cursor on the selected option, not on arrow-led description text", () => {
    const prompt = makePrompt(() => 24);
    prompt.focused = true;
    const first = prompt.render(60);
    prompt.handleInput("\x1b[B");
    const second = prompt.render(60);
    expect(cursorLine(first)).toBe(`${CURSOR_MARKER}  1. Staging`);
    expect(cursorLine(second)).toBe(`${CURSOR_MARKER}  2. Production`);
    expect(strip(second)).toEqual(strip(first));
  });

  it.each([false, true])(
    "keeps the chosen option visible and actionable (multi=%s)",
    (multiSelect) => {
      let height = 24;
      const options = Array.from({ length: 25 }, (_, index) => ({
        label: `Choice ${index + 1}`,
        description: "A long description that wraps across terminal rows. ".repeat(3),
      }));
      const submit = vi.fn();
      const prompt = makePrompt(() => height, { options, multiSelect }, submit);
      prompt.focused = true;
      const frame = () => prompt.render(42);
      for (let index = 0; index < 25; index++) {
        if (index === 22) {
          height = 4;
        }
        if (index) {
          prompt.handleInput("\x1b[B");
        }
        const rows = frame();
        expect(rows.length).toBeLessThanOrEqual(height);
        expect(cursorLine(rows)).toContain(`${index + 1}. Choice ${index + 1}`);
      }
      prompt.handleInput("\r");
      if (multiSelect) {
        expect(submit).not.toHaveBeenCalled();
        expect(cursorLine(frame())).toContain("[x] 25. Choice 25");
        prompt.handleInput("\x1b[B");
        prompt.handleInput("\x1b[B");
        expect(cursorLine(frame())).toContain("Confirm answer");
        prompt.handleInput("\r");
      }
      expect(submit).toHaveBeenCalledExactlyOnceWith({ answers: { target: ["Choice 25"] } });
    },
  );

  it.each([false, true])("follows the Other editor after wrapped rows (masked=%s)", (isSecret) => {
    let height = 24;
    const submit = vi.fn();
    const prompt = makePrompt(
      () => height,
      {
        options: [{ label: "Preset", description: "wrapped description ".repeat(70) }],
        isSecret,
      },
      submit,
    );
    prompt.focused = true;
    prompt.handleInput("\x1b[B");
    expect(cursorLine(prompt.render(34))).toContain("Other");
    prompt.handleInput("\r");
    prompt.handleInput("canary");
    for (height of [24, 4, 1]) {
      const rows = prompt.render(34);
      expect(rows.length).toBeLessThanOrEqual(height);
      expect(cursorLine(rows)).toContain(isSecret ? "••••••" : "canary");
      if (isSecret) {
        expect(rows.join("\n")).not.toContain("canary");
      }
    }
    prompt.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith({ answers: { target: ["canary"] } });
  });

  it("keeps the visual selection arrow and no cursor outside screen reader mode", () => {
    const prompt = makePrompt();
    prompt.focused = true;
    const lines = prompt.render(60);
    expect(cursorLine(lines)).toBeUndefined();
    expect(lines.some((line) => line.includes("› 1. Staging"))).toBe(true);
  });
});
