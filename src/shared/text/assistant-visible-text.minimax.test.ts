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

  it("rechecks a truncated invocation head that becomes a different tag name", () => {
    const projection = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    expect(projection.append("Ready.\n<minimax:tool_call><invoke").text).toBe("Ready.");
    const source = "Ready.\n<minimax:tool_call><invoked ordinary text";
    const result = projection.append("d ordinary text");

    expect(result.text).toBe(
      sanitizeAssistantVisibleTextWithProfile(source, "final-answer-delivery", true),
    );
    expect(result.text).toContain("<invoked ordinary text");
  });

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
      "XML invocation",
      'Ready.\n<minimax:tool_call><invoke name="exec">TAIL_SENTINEL',
      "</invoke></minimax:tool_call>\nDone.",
    ],
    [
      "encoded invocation",
      'Ready.\n]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">TAIL_SENTINEL',
      "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>]\nDone.",
    ],
  ])("never publishes an unfinished %s through one-character deltas", (_name, prefix, suffix) => {
    const source = prefix + suffix;
    const stream = createTextProjection(assistantVisibleTextFilters("final-answer-delivery", true));
    let delivered = "";
    for (let end = 1; end <= source.length; end += 1) {
      const result = stream.append(source[end - 1]!);
      delivered = result.delta === null ? result.text : delivered + result.delta;
      const expected = sanitizeAssistantVisibleTextWithProfile(
        source.slice(0, end),
        "final-answer-delivery",
        true,
      );
      expect(result.text, `prefix ${end}`).toBe(expected);
      expect(delivered, `delivered prefix ${end}`).toBe(expected);
      if (end <= prefix.length) {
        expect(result.text).not.toContain("TAIL_SENTINEL");
      }
    }
    expect(stream.text).toBe(
      sanitizeAssistantVisibleTextWithProfile(source, "final-answer-delivery", true),
    );
    expect(stream.text).not.toContain("TAIL_SENTINEL");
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

  it.each([
    [
      "namespaced",
      '<minimax:tool_call><invoke name="read" />The report is ready.<invoke name="exec">ls</invoke></minimax:tool_call>',
      "The report is ready.",
    ],
    [
      "namespaced with surrounding prose",
      'Before.\n<minimax:tool_call><invoke name="read" />After.\nDone.',
      "Before.\nAfter.\nDone.",
    ],
  ])("preserves prose after a self-closing %s invoke", (_name, input, expected) => {
    expect(sanitizeAssistantVisibleTextWithProfile(input, "final-answer-delivery")).toBe(expected);
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(expected);

    const projection = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    let delivered = "";
    for (const char of input) {
      const result = projection.append(char);
      delivered = result.delta === null ? result.text : delivered + result.delta;
    }
    expect(projection.text).toBe(expected);
    expect(delivered).toBe(expected);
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

  it("preserves terminal text after repeated incomplete openings without repeated close searches", () => {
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
    expect(minimaxToolCallTextFilter(true).transform(input)).toBe("");
  });

  it("preserves incomplete terminal envelopes while streaming withholds them", () => {
    const encoded =
      'Before ]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">secret</invoke>';
    expect(minimaxToolCallTextFilter().transform(encoded)).toBe(encoded);
    expect(minimaxToolCallTextFilter(true).transform(encoded)).toBe("Before ");

    const xml = 'Ready.\n<minimax:tool_call><invoke name="exec">TAIL_SENTINEL';
    expect(minimaxToolCallTextFilter().transform(xml)).toBe(
      'Ready.\n<invoke name="exec">TAIL_SENTINEL',
    );
    expect(minimaxToolCallTextFilter(true).transform(xml)).toBe("Ready.\n");
  });

  it("detects an incomplete encoded opener after complete envelopes", () => {
    const envelopes = [
      "Before",
      "]<]minimax[>[<tool_call>",
      ']<]minimax[>[<invoke name="exec">]' +
        "<]minimax[>[<command>printf PRIVATE_PAYLOAD]<]minimax[>[</command>",
      "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>",
      "After",
    ].join("\n");
    const input = `${envelopes} ]<]minimax[>[<tool_c`;

    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(
      "Before\n\nAfter ]<]minimax[>[<tool_c",
    );
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery", true)).toBe(
      "Before\n\nAfter",
    );
  });

  it("bounds MiniMax lowercase work across repeated encoded boundaries", () => {
    const envelope = [
      "Before ]<]minimax[>[<tool_call>",
      ']<]minimax[>[<invoke name="exec">payload</invoke>',
      "]<]minimax[>[</tool_call>",
    ].join("\n");
    const source = `${envelope}\n`.repeat(256) + "Ordinary trailing prose.";
    // oxlint-disable-next-line typescript/unbound-method -- Called below with the spied string receiver.
    const originalToLowerCase = String.prototype.toLowerCase;
    const lowerLengths: number[] = [];
    const lower = vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (
      this: string,
    ) {
      lowerLengths.push(this.length);
      return originalToLowerCase.call(this);
    });
    try {
      const complete = scanMinimaxToolCallXml(source, { recoverUnclosed: false });
      expect(complete.pending).toBe(false);
      expect(complete.incompleteEncodedStart).toBeUndefined();
      expect(lower).not.toHaveBeenCalled();

      const partial = scanMinimaxToolCallXml(`${source} ]<]minimax[>[<TOOL_C`, {
        recoverUnclosed: false,
      });
      expect(partial.pending).toBe(true);
      expect(partial.incompleteEncodedStart).toBeDefined();
      expect(lowerLengths.length).toBeGreaterThan(0);
      expect(Math.max(...lowerLengths)).toBeLessThanOrEqual(16);
      expect(lowerLengths.reduce((total, length) => total + length, 0)).toBeLessThanOrEqual(32);
    } finally {
      lower.mockRestore();
    }
  });

  it("replaces already projected text when a split encoded envelope closes", () => {
    const projection = createTextProjection(assistantVisibleTextFilters("delivery", true));

    const prefix = "Before ]<]mini";
    const payload = 'max[>[<tool_call>]<]minimax[>[<invoke name="exec">secret</invoke>';
    const closing = "]<]minimax[>[</tool_call>After";
    expect(projection.append(prefix)).toEqual({ text: prefix, delta: prefix });
    expect(projection.append(payload)).toEqual({ text: "Before", delta: null });
    expect(projection.append(closing)).toEqual({ text: "Before After", delta: " After" });
    expect(projection.append(".")).toEqual({ text: "Before After.", delta: "." });
  });

  it.each([
    {
      name: "XML invocation",
      opener: 'Ready.\n<minimax:tool_call><invoke name="exec">',
      suffixBeforeClose: " </invoke> AFTER_LITERAL",
      suffix: ' </invoke> AFTER_LITERAL"}</invoke></minimax:tool_call>\nDone.',
    },
    {
      name: "encoded envelope",
      opener: 'Ready.\n]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">',
      suffixBeforeClose: " </invoke> AFTER_LITERAL",
      suffix: ' </invoke> AFTER_LITERAL"}\n]<]minimax[>[</invoke>]<]minimax[>[</tool_call>\nDone.',
    },
    {
      name: "encoded envelope with a transport separator before JSON arguments",
      opener: 'Ready.\n]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">]<]minimax[>[',
      suffixBeforeClose: " </invoke> AFTER_LITERAL",
      suffix: ' </invoke> AFTER_LITERAL"}\n]<]minimax[>[</invoke>]<]minimax[>[</tool_call>\nDone.',
    },
  ])(
    "carries JSON quote state in the eviction prefix for $name",
    ({ opener, suffixBeforeClose, suffix }) => {
      const projection = createTextProjection(
        assistantVisibleTextFilters("final-answer-delivery", true),
      );
      projection.append(opener + '{"command":"printf </invoke>","note":"PRIVATE_TAIL');

      const prefix = projection.getEvictionPrefix();
      expect(prefix?.prefix).toBeDefined();
      const partial = scanMinimaxToolCallXml(prefix?.prefix + suffixBeforeClose, {
        recoverUnclosed: false,
      });
      expect(partial.openInvocation).toBeDefined();
      expect(partial.text).not.toContain("AFTER_LITERAL");

      const resumed = createTextProjection(
        assistantVisibleTextFilters("final-answer-delivery", true),
      );
      const closed = resumed.replace(prefix?.prefix + suffix);
      expect(closed.text).not.toContain("PRIVATE_TAIL");
      expect(closed.text).not.toContain("AFTER_LITERAL");
      expect(closed.text).toContain("Done.");
    },
  );

  it("derives JSON quote and escape state after an encoded transport separator", () => {
    const quoted = scanMinimaxToolCallXml(
      'Ready.]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">]<]minimax[>[{"command":"printf </invoke>',
      { recoverUnclosed: false },
    );
    expect(quoted.text).toBe("Ready.");
    expect(quoted.openInvocationJsonPrefix).toBe('{"');
    expect(quoted.openInvocation?.tag).toBe('<invoke name="exec">');

    const escaped = scanMinimaxToolCallXml(
      'Ready.]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">]<]minimax[>[{"note":"PRIVATE\\',
      { recoverUnclosed: false },
    );
    expect(escaped.text).toBe("Ready.");
    expect(escaped.openInvocationJsonPrefix).toBe('{"\\');
  });

  it.each([
    {
      name: "XML invocation",
      opener: 'Ready.\n<minimax:tool_call><invoke name="exec">',
      suffix: '"</invoke> AFTER_LITERAL"}</invoke></minimax:tool_call>\nDone.',
    },
    {
      name: "encoded envelope",
      opener: 'Ready.\n]<]minimax[>[<tool_call>]<]minimax[>[<invoke name="exec">',
      suffix: '"</invoke> AFTER_LITERAL"}\n]<]minimax[>[</invoke>]<]minimax[>[</tool_call>\nDone.',
    },
  ])("carries JSON escape state in the eviction prefix for $name", ({ opener, suffix }) => {
    const projection = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    projection.append(opener + '{"note":"PRIVATE\\');

    const prefix = projection.getEvictionPrefix();
    expect(prefix?.prefix.endsWith('{"\\')).toBe(true);
    const resumed = createTextProjection(
      assistantVisibleTextFilters("final-answer-delivery", true),
    );
    const closed = resumed.replace(prefix?.prefix + suffix);
    expect(closed.text).not.toContain("PRIVATE");
    expect(closed.text).not.toContain("AFTER_LITERAL");
    expect(closed.text).toContain("Done.");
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
});
