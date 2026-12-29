import { describe, expect, it, vi } from "vitest";
import { scanMinimaxToolCallXml } from "./assistant-text-transforms.js";
import {
  assistantVisibleTextFilters,
  minimaxToolCallTextFilter,
  sanitizeAssistantVisibleTextWithProfile,
} from "./assistant-visible-text.js";
import { createTextProjection } from "./text-projection.js";

describe("MiniMax tool envelopes", () => {
  it.each(["delivery", "final-answer-delivery"] as const)(
    "recovers a terminal invocation with an unclosed JSON quote for %s",
    (profile) => {
      const input =
        'Ready.\n<minimax:tool_call><invoke name="exec">{"note":"TAIL_SENTINEL}</invoke></minimax:tool_call>\nDone.';
      expect(sanitizeAssistantVisibleTextWithProfile(input, profile)).toBe("Ready.\n\nDone.");
      expect(sanitizeAssistantVisibleTextWithProfile(input, profile, true)).toBe("Ready.");
    },
  );

  it("waits for the real closer while quoted arguments are still streaming", () => {
    const projection = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    const prefix =
      'Ready.\n<minimax:tool_call><invoke name="exec">{"command":"printf </invoke>","note":"TAIL_SENTINEL';
    expect(projection.append(prefix).text).toBe("Ready.");
    expect(projection.append('"}</invoke></minimax:tool_call>\nDone.').text).toBe(
      "Ready.\n\nDone.",
    );
  });

  it.each([
    [
      "a quoted closing tag in JSON arguments",
      JSON.stringify({ command: 'printf "</invoke>"', note: "TAIL_SENTINEL" }),
    ],
    ["a closing tag in inline code", "Write `</invoke>` followed by TAIL_SENTINEL."],
    ["an apostrophe in ordinary text", "Don't display TAIL_SENTINEL."],
  ])("removes the whole invocation with %s", (_name, payload) => {
    const input = `Ready.\n<minimax:tool_call><invoke name="exec">${payload}</invoke></minimax:tool_call>\nDone.`;
    const expected = "Ready.\n\nDone.";
    expect(sanitizeAssistantVisibleTextWithProfile(input, "final-answer-delivery")).toBe(expected);

    const projection = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    for (let offset = 0; offset < input.length; offset += 4) {
      projection.append(input.slice(offset, offset + 4));
    }
    expect(projection.text).toBe(expected);
  });

  it("does not let a JSON backtick mask the invocation closer", () => {
    const payload = JSON.stringify({ command: "printf `", note: "TAIL_SENTINEL" });
    const input = `Ready.\n<minimax:tool_call><invoke name="exec">${payload}</invoke>\nAfter \`done\`.`;
    for (const streaming of [false, true]) {
      expect(minimaxToolCallTextFilter(streaming).transform(input)).toBe("Ready.\n\nAfter `done`.");
    }
  });

  it("removes the internal envelope and retains surrounding prose in final answers", () => {
    const input = [
      "Before",
      "]<]minimax[>[<tool_call>",
      ']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>printf PRIVATE_PAYLOAD]<]minimax[>[</command>',
      "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>",
      "After",
    ].join("\n");
    expect(sanitizeAssistantVisibleTextWithProfile(input, "final-answer-delivery")).toBe(
      "Before\n\nAfter",
    );
  });

  it.each([
    [
      "fenced code",
      '```xml\n]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">example</invoke>]<]minimax[>[</tool_call>\n```',
    ],
    ["a standalone delimiter", "The literal ]<]minimax[>[ delimiter is not a tool call."],
  ])("preserves %s", (_name, input) => {
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(input);
  });

  it("ignores a false closer in code and removes the complete internal envelope", () => {
    const input = [
      "Before",
      "]<]minimax[>[<tool_call>",
      "Example: `]<]minimax[>[</tool_call>`",
      ']<]minimax[>[<invoke name="exec">PRIVATE_PAYLOAD</invoke>',
      "]<]minimax[>[</tool_call>",
      "After",
    ].join("\n");
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe("Before\n\nAfter");
  });

  it("preserves encoded text in the internal-scaffolding profile", () => {
    const input =
      'Before ]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">payload</invoke>]<]minimax[>[</tool_call> After';
    expect(sanitizeAssistantVisibleTextWithProfile(input, "internal-scaffolding")).toBe(input);
  });

  it("stops searching after no closer exists for repeated incomplete openings", () => {
    const input = "]<]minimax[>[<tool_call>\n".repeat(256);
    const closeSource = "\\]?<\\]minimax\\[>\\[<\\/tool_call>";
    const exec = vi.spyOn(RegExp.prototype, "exec");

    let output: string;
    let closeSearches: number;
    try {
      output = minimaxToolCallTextFilter().transform(input);
      closeSearches = exec.mock.contexts.filter(
        (context) => context instanceof RegExp && context.source === closeSource,
      ).length;
    } finally {
      exec.mockRestore();
    }
    expect(output).toBe(input);
    expect(closeSearches).toBe(1);
  });

  it("replaces already projected text when a split encoded envelope closes", () => {
    const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));

    const prefix = "Before ]<]mini";
    const payload = 'max[>[<tool_call>]<]minimax[>[<invoke name="exec">secret</invoke>';
    const closing = "]<]minimax[>[</tool_call>After";
    expect(projection.append(prefix)).toEqual({ text: prefix, delta: prefix });
    expect(projection.append(payload)).toEqual({ text: prefix + payload, delta: payload });
    expect(projection.append(closing)).toEqual({ text: "Before After", delta: null });
    expect(projection.append(".")).toEqual({ text: "Before After.", delta: "." });
  });

  it("preserves a code example when it replaces previously filtered source", () => {
    const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));
    projection.append(
      'Before ]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">secret</invoke>]<]minimax[>[</tool_call>After',
    );

    const example =
      'Use `]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">example</invoke>]<]minimax[>[</tool_call>`.';
    expect(projection.replace(example)).toEqual({ text: example, delta: null });
    expect(projection.append(" Kept.")).toEqual({ text: `${example} Kept.`, delta: " Kept." });
  });

  it.each(["delivery", "final-answer-delivery", "history", "tool-progress"] as const)(
    "removes bare encoded MiniMax invocations for %s",
    (profile) => {
      const bare =
        ']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>ls]<]minimax[>[</command>]<]minimax[>[</invoke>';
      expect(sanitizeAssistantVisibleTextWithProfile(bare, profile)).toBe("");
      expect(sanitizeAssistantVisibleTextWithProfile(`Before\n${bare}\nAfter`, profile)).toBe(
        "Before\n\nAfter",
      );
      const withoutBracket =
        '<]minimax[>[<invoke name="exec"><]minimax[>[<command>ls<]minimax[>[</command><]minimax[>[</invoke>';
      expect(sanitizeAssistantVisibleTextWithProfile(withoutBracket, profile)).toBe("");
    },
  );

  it("ignores false closers in code and JSON quotes for bare encoded MiniMax invocations", () => {
    const inCode = [
      "Before",
      ']<]minimax[>[<invoke name="exec">',
      "Example: `]<]minimax[>[</invoke>`",
      "]<]minimax[>[<command>ls]<]minimax[>[</command>",
      "]<]minimax[>[</invoke>",
      "After",
    ].join("\n");
    expect(sanitizeAssistantVisibleTextWithProfile(inCode, "delivery")).toBe("Before\n\nAfter");

    const plainCodeClose = [
      "Before",
      ']<]minimax[>[<invoke name="exec">',
      "Example: ]<]minimax[>[`</invoke>`",
      "]<]minimax[>[</invoke>",
      "After",
    ].join("\n");
    expect(sanitizeAssistantVisibleTextWithProfile(plainCodeClose, "delivery")).toBe(
      "Before\n\nAfter",
    );

    const quotedPayload = JSON.stringify({ command: 'printf "</invoke>"', note: "TAIL_SENTINEL" });
    const withQuotedClose = `Ready.\n]<]minimax[>[<invoke name="exec">]<]minimax[>[${quotedPayload}]<]minimax[>[</invoke>\nDone.`;
    expect(sanitizeAssistantVisibleTextWithProfile(withQuotedClose, "final-answer-delivery")).toBe(
      "Ready.\n\nDone.",
    );

    const spacedQuotedVariants = [
      `Ready.\n]<]minimax[>[<invoke name="exec">\n]<]minimax[>[${quotedPayload}]<]minimax[>[</invoke>\nDone.`,
      `Ready.\n]<]minimax[>[<invoke name="exec"> ]<]minimax[>[${quotedPayload}]<]minimax[>[</invoke>\nDone.`,
      `Ready.\n]<]minimax[>[<invoke name="exec">\t<]minimax[>[${quotedPayload}]<]minimax[>[</invoke>\nDone.`,
      `Ready.\n]<]minimax[>[<invoke name="exec">]<]minimax[>[\n]<]minimax[>[${quotedPayload}]<]minimax[>[</invoke>\nDone.`,
      `Ready.\n]<]minimax[>[<invoke name="exec">\n]<]minimax[>[[${quotedPayload}]]<]minimax[>[</invoke>\nDone.`,
      `Ready.\n]<]MiniMax[>[<invoke name="exec">\n]<]MiniMax[>[${quotedPayload}]<]MiniMax[>[</invoke>\nDone.`,
      `Ready.\n<]MINIMAX[>[<invoke name="exec"><]MINIMAX[>[${quotedPayload}]<]MINIMAX[>[</invoke>\nDone.`,
    ];
    for (const variant of spacedQuotedVariants) {
      expect(sanitizeAssistantVisibleTextWithProfile(variant, "delivery")).toBe("Ready.\n\nDone.");
      expect(sanitizeAssistantVisibleTextWithProfile(variant, "final-answer-delivery")).toBe(
        "Ready.\n\nDone.",
      );
      expect(sanitizeAssistantVisibleTextWithProfile(variant, "history")).toBe("Ready.\n\nDone.");
      expect(sanitizeAssistantVisibleTextWithProfile(variant, "tool-progress")).toBe(
        "Ready.\n\nDone.",
      );
      const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));
      for (let offset = 0; offset < variant.length; offset += 4) {
        projection.append(variant.slice(offset, offset + 4));
      }
      expect(projection.text).toBe("Ready.\n\nDone.");
    }

    const spacedUnclosedQuote =
      'Ready.\n]<]minimax[>[<invoke name="exec">\n]<]minimax[>[{"note":"TAIL_SENTINEL}]<]minimax[>[</invoke>\nDone.';
    expect(
      sanitizeAssistantVisibleTextWithProfile(spacedUnclosedQuote, "final-answer-delivery"),
    ).toBe("Ready.\n\nDone.");
    expect(sanitizeAssistantVisibleTextWithProfile(spacedUnclosedQuote, "delivery", true)).toBe(
      "Ready.",
    );

    const mixedCaseUnclosedQuote =
      'Ready.\n]<]MiniMax[>[<invoke name="exec">\n]<]MiniMax[>[{"note":"TAIL_SENTINEL}]<]MiniMax[>[</invoke>\nDone.';
    expect(
      sanitizeAssistantVisibleTextWithProfile(mixedCaseUnclosedQuote, "final-answer-delivery"),
    ).toBe("Ready.\n\nDone.");
    expect(sanitizeAssistantVisibleTextWithProfile(mixedCaseUnclosedQuote, "delivery", true)).toBe(
      "Ready.",
    );

    const withBacktickJson = `Ready.\n]<]minimax[>[<invoke name="exec">]<]minimax[>[${JSON.stringify({ command: "printf `", note: "TAIL_SENTINEL" })}]<]minimax[>[</invoke>\nAfter \`done\`.`;
    expect(minimaxToolCallTextFilter(false).transform(withBacktickJson)).toBe(
      "Ready.\n\nAfter `done`.",
    );
    expect(minimaxToolCallTextFilter(true).transform(withBacktickJson)).toBe(
      "Ready.\n\nAfter `done`.",
    );

    const unclosedQuote =
      'Ready.\n]<]minimax[>[<invoke name="exec">{"note":"TAIL_SENTINEL}]<]minimax[>[</invoke>\nDone.';
    expect(sanitizeAssistantVisibleTextWithProfile(unclosedQuote, "final-answer-delivery")).toBe(
      "Ready.\n\nDone.",
    );
    expect(sanitizeAssistantVisibleTextWithProfile(unclosedQuote, "delivery", true)).toBe("Ready.");
  });

  it("preserves bare encoded MiniMax invocations in code and internal-scaffolding", () => {
    const bare =
      ']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>ls]<]minimax[>[</command>]<]minimax[>[</invoke>';
    const fenced = `\`\`\`xml\n${bare}\n\`\`\``;
    const inline = `\`${bare}\``;
    expect(sanitizeAssistantVisibleTextWithProfile(fenced, "delivery")).toBe(fenced);
    expect(sanitizeAssistantVisibleTextWithProfile(inline, "delivery")).toBe(inline);
    expect(sanitizeAssistantVisibleTextWithProfile(bare, "internal-scaffolding")).toBe(bare);
  });

  it("withholds arguments when a split bare encoded MiniMax invocation streams", () => {
    const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));
    const prefix = "Before ]<]mini";
    const payload = 'max[>[<invoke name="exec">]<]minimax[>[<command>ls]<]minimax[>[</command>';
    const closing = "]<]minimax[>[</invoke>After";
    expect(projection.append(prefix)).toEqual({ text: prefix, delta: prefix });
    expect(projection.append(payload)).toEqual({ text: "Before", delta: null });
    expect(projection.append(closing)).toEqual({ text: "Before After", delta: " After" });
    expect(projection.append(".")).toEqual({ text: "Before After.", delta: "." });

    const clean = createTextProjection(assistantVisibleTextFilters("delivery", true));
    expect(clean.append("Before ")).toEqual({ text: "Before", delta: "Before" });
    expect(clean.append(']<]minimax[>[<invoke name="exec">')).toEqual({
      text: "Before",
      delta: "",
    });
    expect(clean.append("]<]minimax[>[<command>secret")).toEqual({
      text: "Before",
      delta: "",
    });
    expect(clean.append("]<]minimax[>[</command>]<]minimax[>[</invoke>After")).toEqual({
      text: "Before After",
      delta: " After",
    });
  });

  it("preserves prose after a self-closing bare encoded MiniMax invoke", () => {
    const input = [
      ']<]minimax[>[<invoke name="read" />',
      "The report is ready.",
      ']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>ls]<]minimax[>[</command>]<]minimax[>[</invoke>',
    ].join("\n");
    for (const profile of [
      "delivery",
      "final-answer-delivery",
      "history",
      "tool-progress",
    ] as const) {
      expect(sanitizeAssistantVisibleTextWithProfile(input, profile)).toBe(
        profile === "history" ? "\nThe report is ready.\n" : "The report is ready.",
      );
    }
    const nsInput =
      '<minimax:tool_call><invoke name="read" />The report is ready.<invoke name="exec">ls</invoke></minimax:tool_call>';
    expect(sanitizeAssistantVisibleTextWithProfile(nsInput, "delivery")).toBe(
      "The report is ready.",
    );
  });

  it("preserves settled prose and fenced code before pending bare encoded MiniMax invocations", () => {
    const prefix = "First paragraph.\n\nSecond paragraph.\n\n";
    const unclosed = `${prefix}]<]minimax[>[<invoke name="exec">]<]minimax[>[<command>ls -la`;
    expect(
      scanMinimaxToolCallXml(unclosed, { recoverUnclosed: false, settleBefore: prefix.length }),
    ).toEqual({
      text: prefix,
      canSettle: true,
      retainedOutputStart: prefix.length,
    });

    const truncated = `${prefix}]<]minimax[>[<invoke name="exec"`;
    expect(
      scanMinimaxToolCallXml(truncated, { recoverUnclosed: false, settleBefore: prefix.length }),
    ).toEqual({
      text: prefix,
      canSettle: true,
      retainedOutputStart: prefix.length,
    });

    const selfClosing = ']<]minimax[>[<invoke name="read" />';
    const afterSelfClosing = `${selfClosing}${prefix}]<]minimax[>[<invoke name="exec">]<]minimax[>[<command>ls -la`;
    expect(
      scanMinimaxToolCallXml(afterSelfClosing, {
        recoverUnclosed: false,
        settleBefore: selfClosing.length + prefix.length,
      }),
    ).toEqual({
      text: prefix,
      canSettle: true,
      retainedOutputStart: prefix.length,
    });

    const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));
    expect(projection.append(prefix)).toEqual({
      text: "First paragraph.\n\nSecond paragraph.",
      delta: "First paragraph.\n\nSecond paragraph.",
    });
    expect(projection.append(']<]minimax[>[<invoke name="exec">').text).toBe(
      "First paragraph.\n\nSecond paragraph.",
    );
    expect(projection.append("]<]minimax[>[<command>ls -la").text).toBe(
      "First paragraph.\n\nSecond paragraph.",
    );
    expect(
      projection.append("]<]minimax[>[</command>]<]minimax[>[</invoke>\nThird paragraph.").text,
    ).toBe("First paragraph.\n\nSecond paragraph.\n\n\nThird paragraph.");

    const fenced =
      '```xml\n]<]minimax[>[<invoke name="exec">example</invoke>\n```\n\nAnswer line.\n\n';
    const fencedProjection = createTextProjection([minimaxToolCallTextFilter(true)]);
    fencedProjection.append(fenced);
    fencedProjection.append(']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>secret');
    expect(fencedProjection.text).toBe(fenced);
    fencedProjection.append("]<]minimax[>[</command>]<]minimax[>[</invoke>Third paragraph.");
    expect(fencedProjection.text).toBe(`${fenced}Third paragraph.`);
  });

  it("stops searching after no closer exists for repeated incomplete bare encoded invocations", () => {
    const input = ']<]minimax[>[<invoke name="exec">\n'.repeat(256);
    const closeSource = "(?:\\]?<\\]minimax\\[>\\[)?<\\/invoke>";
    const exec = vi.spyOn(RegExp.prototype, "exec");

    let output: string;
    let closeSearches: number;
    try {
      output = minimaxToolCallTextFilter().transform(input);
      closeSearches = exec.mock.contexts.filter(
        (context) => context instanceof RegExp && context.source === closeSource,
      ).length;
    } finally {
      exec.mockRestore();
    }
    expect(output).toBe(input);
    expect(closeSearches).toBe(1);
  });
});
