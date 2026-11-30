import { expect, it } from "vitest";
import { buildAgentHarnessQuestionPromptPayload } from "./user-input-bridge.js";

it.each([false, true])(
  "keeps the separate prerequisite URL in text-only delivery exactly once (already in text: %s)",
  (alreadyInText) => {
    const url = "https://example.test/manual_step";
    const payload = buildAgentHarnessQuestionPromptPayload({
      questionId: "manual",
      questions: [
        {
          id: "setup",
          header: "Setup",
          question: alreadyInText ? `Complete setup.\n\n${url}` : "Complete setup.",
          url,
          options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
        },
      ],
      options: { formatText: (value) => value.replaceAll("_", "\\_") },
    });
    expect(payload.text.split(url)).toHaveLength(2);
    expect(payload.presentation?.blocks[0]).toEqual({
      type: "text",
      text: alreadyInText ? `Complete setup.\n\n${url}` : "Complete setup.",
    });
  },
);
