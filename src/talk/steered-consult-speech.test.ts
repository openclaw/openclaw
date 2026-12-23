import { describe, expect, it } from "vitest";
import { removeSpokenSteeredReplies } from "./steered-consult-speech.js";

describe("removeSpokenSteeredReplies", () => {
  it.each([
    ["inner spaces", "Guest  WiFi", "Guest WiFi"],
    ["indentation", "Use this:\n\nif ready:\n    start()", "Use this:\n\nif ready:\n  start()"],
    ["leading indentation", "Run this:\n\n    start()", "start()"],
    ["trailing spaces inside a paragraph", "First  \nsecond", "First\nsecond"],
    ["a sentence inside a longer paragraph", "Added. More follows.", "Added."],
    ["a longer reply", "Added.", "Added.\n\nMore."],
    ["its surrounding code block", "```\nStart.\n\nAdded.\n\nEnd.\n```", "Added."],
    ["the rest of its code block", "```sh\nprintf hi\n\nprintf bye\n```", "```sh\nprintf hi"],
    [
      "the rest of its last code block",
      "Run:\n\n```sh\nprintf hi\n\nprintf bye\n```\n\nDone.",
      "Run:\n\n```sh\nprintf hi",
    ],
  ])("keeps a final that differs in %s", (_name, final, spoken) => {
    expect(removeSpokenSteeredReplies({ result: final }, [spoken])).toBeUndefined();
  });

  it.each([
    ["line endings", "First.\r\n\r\nSecond.\r\n", ["First.\n\nSecond."]],
    ["outer whitespace", "\n  Added.  \n\n", ["Added."]],
    ["several replies", "First.\n\nSecond.", ["Second.", "First."]],
    ["being a code block", "```\nrun()\n```", ["```\nrun()\n```"]],
  ])("treats a final as spoken despite %s", (_name, final, spoken) => {
    expect(removeSpokenSteeredReplies(final, spoken)).toEqual({ result: "", allSpoken: true });
  });

  it.each([
    ["start", "Added.\n\n    indented()\n\n\nEnd.", "    indented()\n\n\nEnd."],
    ["middle", "Start.\n\nAdded.\n\n    indented()", "Start.\n\n    indented()"],
    ["end", "    indented()\n\nAdded.", "    indented()"],
    ["later match", "Added. No.\n\nAdded.\n\nEnd.", "Added. No.\n\nEnd."],
    ["after a code block", "```\n\nAdded.\n\n```\n\nAdded.", "```\n\nAdded.\n\n```"],
  ])("keeps the spacing of the remaining text: %s", (_name, final, remaining) => {
    expect(removeSpokenSteeredReplies({ text: final, status: "ok" }, ["Added."])).toEqual({
      result: { text: remaining, status: "ok" },
      allSpoken: false,
    });
  });
});
