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
      `## Tooling\n(Partial update, not a replacement: only these lines changed. Keep the rest of this section.)\nRemoved: ${tools[7]}\n(End of changes.)`,
    ]);
    const shown = promptDelta(prompt(without("tool_7")), prompt(tools));
    expect(shown).toEqual([
      `## Tooling\n(Partial update, not a replacement: only these lines changed. Keep the rest of this section.)\nAdded after: ${tools[6]}\n${tools[7]}\n(End of changes.)`,
    ]);
    expect(hidden.join("").length).toBeLessThan(prompt(tools).length * 0.3);
  });

  it("sends the whole section when a short form would be unclear or longer", () => {
    const reordered = [tools[5]!, ...without("tool_5")];
    expect(promptDelta(prompt(tools), prompt(reordered)).join("")).toContain(tools[20]);
    expect(promptDelta(prompt(tools), prompt(tools.slice(0, 3)))).toEqual([
      `## Tooling\nTools allowed by policy.\n${tools.slice(0, 3).join("\n")}\n`,
    ]);
    const fenced = [...tools, "```", "## Not a heading", "```"];
    expect(promptDelta(prompt(tools), prompt(fenced)).join("")).toContain(tools[20]);
  });

  it("stays short when the blank lines around a changed line move too", () => {
    const spaced = (...middle: string[]) =>
      prompt([...tools.slice(0, 20), ...middle, ...tools.slice(20)]);
    const before = spaced("", "MCP servers: team.", "", "- MCP: call them by name.", "");
    const after = spaced("");
    for (const [from, to] of [
      [before, after],
      [after, before],
    ] as const) {
      const update = promptDelta(from, to).join("");
      expect(update).toContain("Partial update");
      expect(update.length).toBeLessThan(to.length * 0.4);
    }
  });

  it("sends the whole section when a line can't be named exactly or sits in an example", () => {
    const rule = (person: string) => `- ${"Share the daily report ".repeat(5)}with ${person}.`;
    const both = [...tools, rule("Alice"), rule("Bob")];
    for (const [from, to] of [
      [both, [...tools, rule("Bob")]],
      [both, [...both.slice(0, -1), "New rule.", rule("Bob")]],
      [
        [...tools, "```", "old sample", "```"],
        [...tools, "```", "new sample", "```"],
      ],
    ] as const) {
      const update = promptDelta(prompt([...from]), prompt([...to])).join("");
      expect(update).not.toContain("Partial update");
      expect(update).toContain(tools[20]);
    }
  });

  it("sends new sections that share a heading in full", () => {
    const notices = "\n## Notices\nFirst.\n## Notices\nSecond.";
    const update = promptDelta(prompt(tools), prompt(tools) + notices).join("\n");
    expect(update).toContain("## Notices\nFirst.");
    expect(update).toContain("## Notices\nSecond.");
  });

  it.each([
    [12, 70],
    [40, 1],
  ])(
    "sends all of %i lines and %i later ones once an update has left the history",
    (kept, late) => {
      const start = tools.slice(0, kept);
      const added = Array.from({ length: late }, (_, index) => tool(`late_${index}`));
      const states = [start, [...start, "- Note."]];
      for (const line of added) {
        states.push([...states.at(-1)!, line]);
      }
      const prompts = states.map(prompt);
      const sent = prompts
        .slice(1)
        .map((current, index) =>
          buildSystemUpdateMessage(updateOf(prompts[index]!, current), "prompt-update", false),
        );
      const [prefix, renderedPrefix] = [prompts[0]!, prompts.at(-1)!];
      expect(reconcilePromptUpdate({ prefix, renderedPrefix, history: sent })).toBeUndefined();
      const update = reconcilePromptUpdate({ prefix, renderedPrefix, history: sent.slice(1) });
      expect(update).not.toContain("Partial update");
      expect(update).toContain([...start, "- Note.", ...added].join("\n"));
    },
  );

  it("still removes a section whose earlier partial update has left the history", () => {
    const withHost = (lines: string[], host: string) => `${prompt(lines)}\n${host}`;
    const states = [
      withHost(tools, "old host"),
      withHost([...tools, "- Note."], "new host"),
      withHost([...tools, "- Note.", "- Later."], "new host"),
    ];
    const renderedPrefix = "Opening.\n## Runtime\nhost\nnew host";
    const update = reconcilePromptUpdate({
      prefix: states[0]!,
      renderedPrefix,
      history: [buildSystemUpdateMessage(updateOf(states[1]!, states[2]!), "prompt-update", false)],
      fresh: updateOf(states[2]!, renderedPrefix),
    });
    expect(update).toContain("## Tooling\n(removed)");
    expect(update).toContain("## Runtime\nhost\nnew host");
  });

  it("sends the whole section when the chat still has two with that heading", () => {
    const fresh = updateOf(prompt(without("tool_7")), prompt(tools));
    expect(fresh).toContain("Partial update");
    const update = reconcilePromptUpdate({
      prefix: prompt(tools).replace("## Tooling\n", "## Tooling\nShare it.\n## Tooling\n"),
      renderedPrefix: prompt(tools),
      history: [],
      fresh,
    });
    expect(update).not.toContain("Partial update");
    expect(update).toContain(tools.join("\n"));
  });

  it("sends a section with a quoted code example in full", () => {
    const quoted = (line: string) => prompt([...tools, "> ```text", `> ${line}`, "> ```"]);
    expect(promptDelta(quoted("one"), quoted("two")).join("\n")).not.toContain("Partial update");
  });

  it("gives the same section when an update is applied again", () => {
    const current = prompt([...without("tool_7"), tool("extra")]);
    const update = updateOf(prompt(tools), current);
    expect(update).toContain("Partial update");
    const sent = buildSystemUpdateMessage(update, "prompt-update", false);
    expect(
      reconcilePromptUpdate({
        prefix: prompt(tools),
        renderedPrefix: current,
        history: [sent, sent],
      }),
    ).toBeUndefined();
    expect(
      reconcilePromptUpdate({ prefix: current, renderedPrefix: current, history: [sent] }),
    ).toBeUndefined();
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
