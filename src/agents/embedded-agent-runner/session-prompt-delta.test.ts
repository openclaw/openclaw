import { describe, expect, it } from "vitest";
import { buildSystemUpdateMessage } from "./run/runtime-context-prompt.js";
import { promptDelta } from "./session-prompt-delta.js";
import { reconcilePromptUpdate, SYSTEM_PROMPT_UPDATE_HEADER } from "./session-prompt-update.js";

const tool = (name: string) => `- ${name} { action: string; id?: string } -> { ok: boolean }`;
const tools = Array.from({ length: 40 }, (_, index) => tool(`tool_${index}`));
const prompt = (lines: string[]) =>
  `Opening.\n## Tooling\nTools allowed by policy.\n${lines.join("\n")}\n## Runtime\nhost`;
const without = (...names: string[]) =>
  tools.filter((line) => !names.some((name) => line.startsWith(`- ${name} `)));
const updateOf = (previous: string, current: string) =>
  `${SYSTEM_PROMPT_UPDATE_HEADER}\n\n${promptDelta(previous, current).join("\n\n")}`;

describe("prompt updates for a section with few changed lines", () => {
  it("names only the lines that changed", () => {
    const hidden = promptDelta(prompt(tools), prompt(without("tool_7")));
    expect(hidden).toEqual([
      `## Tooling\n(Only these lines changed. The rest of this section still applies.)\nRemoved: ${tools[7]}`,
    ]);
    const shown = promptDelta(prompt(without("tool_7")), prompt(tools));
    expect(shown).toEqual([
      `## Tooling\n(Only these lines changed. The rest of this section still applies.)\nAdded after: ${tools[6]}\n${tools[7]}`,
    ]);
    expect(hidden.join("").length).toBeLessThan(prompt(tools).length * 0.3);
  });

  it("needs no further update once the sent ones add up to the current prompt", () => {
    const states = [
      tools,
      without("tool_0", "tool_7"),
      tools,
      [...without("tool_39"), tool("extra")],
      [tools[3]!, ...without("tool_3")],
      ["", ...tools, tools[2]!, ""],
      tools.slice(0, 2),
      tools,
    ].map(prompt);
    const history: unknown[] = [];
    for (const [index, current] of states.entries()) {
      if (index > 0) {
        const update = updateOf(states[index - 1]!, current);
        history.push(buildSystemUpdateMessage(update, "prompt-update", false));
      }
      expect(
        reconcilePromptUpdate({ prefix: states[0]!, renderedPrefix: current, history }),
        `state ${index}`,
      ).toBeUndefined();
    }
  });
});
