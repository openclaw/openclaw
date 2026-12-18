import { describe, expect, it, vi } from "vitest";
import { Parser, Tree } from "web-tree-sitter";
import { resolveCommandAnalysisSummaryForDisplay } from "../command-analysis/explain.js";
import { parseEnvInvocationPrelude, resolveCarrierCommandArgv } from "../command-carriers.js";
import {
  extractShellWrapperInlineCommand,
  inspectShellWrapperSource,
  resolveShellWrapperTransportArgv,
} from "../shell-wrapper-resolution.js";
import { CommandExplanationWorkLimitError, explainShellCommand } from "./extract.js";
import { formatCommandSpans } from "./format.js";
import { getBashParserForCommandExplanation } from "./tree-sitter-runtime.js";
import type { CommandStep } from "./types.js";

function expectRisk(risks: readonly unknown[], fields: Record<string, unknown>): void {
  expect(risks).toContainEqual(expect.objectContaining(fields));
}

async function expectSourceRisk(
  source: string,
  fields: Record<string, unknown>,
  sourceText?: string,
) {
  const explanation = await explainShellCommand(source);
  expectRisk(
    explanation.risks.map((risk) => ({
      ...risk,
      sourceText: source.slice(risk.span.startIndex, risk.span.endIndex),
    })),
    { ...fields, ...(sourceText === undefined ? {} : { sourceText }) },
  );
  return explanation;
}

function expectCommand(commands: readonly CommandStep[], argv: string[]): void {
  expect(commands).toEqual([expect.objectContaining({ executable: argv[0], argv })]);
}

function expectExecutables(commands: readonly CommandStep[], executables: string[]): void {
  expect(commands.map((step) => step.executable)).toEqual(executables);
}

async function expectDynamicExecutable(source: string, text: string): Promise<void> {
  const explanation = await expectSourceRisk(source, { kind: "dynamic-executable" }, text);
  expect(explanation.topLevelCommands).toStrictEqual([]);
}

describe("command explainer tree-sitter runtime", () => {
  it("bounds live native trees across concurrent wrapper explanations", async () => {
    const liveTrees = new Set<Tree>();
    let peakLiveTrees = 0;
    // oxlint-disable typescript/unbound-method -- The spies invoke both native methods with their original receiver below.
    const parse = Parser.prototype.parse;
    const deleteTree = Tree.prototype.delete;
    // oxlint-enable typescript/unbound-method
    const parseSpy = vi.spyOn(Parser.prototype, "parse").mockImplementation(function (
      this: Parser,
      ...args
    ) {
      const tree = parse.apply(this, args);
      if (tree) {
        liveTrees.add(tree);
        peakLiveTrees = Math.max(peakLiveTrees, liveTrees.size);
      }
      return tree;
    });
    const deleteSpy = vi.spyOn(Tree.prototype, "delete").mockImplementation(function (this: Tree) {
      deleteTree.call(this);
      liveTrees.delete(this);
    });
    try {
      const explanations = await Promise.all(
        Array.from({ length: 4 }, () => explainShellCommand(`bash -c 'sh -c "echo hello"'`)),
      );
      expect(explanations.every((explanation) => explanation.ok)).toBe(true);
      expect(liveTrees.size).toBe(0);
      expect(peakLiveTrees).toBeGreaterThan(0);
      expect(peakLiveTrees).toBeLessThanOrEqual(3);
    } finally {
      parseSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it("decodes ordinary argument text only once without preparing wrapper offsets", async () => {
    await getBashParserForCommandExplanation();
    const word = "buf149_decode_once";
    // oxlint-disable-next-line typescript/unbound-method -- Called with its original receiver below.
    const charAt = String.prototype.charAt;
    let decodedCharacters = 0;
    const spy = vi.spyOn(String.prototype, "charAt").mockImplementation(function (
      this: string,
      index: number,
    ) {
      if (this === word) {
        decodedCharacters += 1;
      }
      return charAt.call(this, index);
    });
    try {
      const explanation = await explainShellCommand(`printf ${word}`);
      expectCommand(explanation.topLevelCommands, ["printf", word]);
      expect(decodedCharacters).toBe(word.length);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects oversized parser input before parsing", async () => {
    const parse = await getBashParserForCommandExplanation();
    expect(() => parse("x".repeat(128 * 1024 + 1))).toThrow(
      "Shell command is too large to explain",
    );
  });

  it.each`
    source                                           | shapes                        | executables
    ${"pnpm test && pnpm build || echo failed; pwd"} | ${["and", "or", "sequence"]}  | ${["pnpm", "pnpm", "echo", "pwd"]}
    ${"echo a\necho b"}                              | ${["sequence"]}               | ${["echo", "echo"]}
    ${"echo a & echo b"}                             | ${["background", "sequence"]} | ${["echo", "echo"]}
  `("extracts command shapes: $source", async ({ source, shapes, executables }) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.shapes).toEqual(expect.arrayContaining(shapes));
    expectExecutables(explanation.topLevelCommands, executables);
  });

  it.each(["[", "[["])("extracts %s test arguments", async (bracket) => {
    const source = `${bracket} -f package.json ${bracket === "[" ? "]" : "]]"}`;
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.topLevelCommands, [bracket, "-f", "package.json"]);
  });

  it("projects declaration arguments, substitutions, and dynamic argument spans", async () => {
    const source = "export COUNT=42 NEXT=$VALUE A=$(whoami)";
    const text = "NEXT=$VALUE";
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.topLevelCommands, ["export", "COUNT=42", text, "A=$(whoami)"]);
    expect(explanation.nestedCommands).toEqual([
      expect.objectContaining({ context: "command-substitution", executable: "whoami" }),
    ]);
    const startIndex = source.indexOf(text);
    expectRisk(explanation.risks, {
      kind: "dynamic-argument",
      command: "export",
      text,
      span: {
        startIndex,
        endIndex: startIndex + text.length,
        startPosition: { row: 0, column: startIndex },
        endPosition: { row: 0, column: startIndex + text.length },
      },
    });
  });

  it("detects shell wrappers", async () => {
    const source = 'bash -lc "echo hi | wc -c"';
    const explanation = await explainShellCommand(source);
    expectExecutables(explanation.topLevelCommands, ["bash"]);
    expect(explanation.nestedCommands).toEqual([
      expect.objectContaining({ context: "wrapper-payload", executable: "echo" }),
      expect.objectContaining({ context: "wrapper-payload", executable: "wc" }),
    ]);
    const [wrappedEcho, wrappedWc] = explanation.nestedCommands;
    expect(source.slice(wrappedEcho?.span.startIndex, wrappedEcho?.span.endIndex)).toBe("echo hi");
    expect(source.slice(wrappedWc?.span.startIndex, wrappedWc?.span.endIndex)).toBe("wc -c");
    expect(explanation.shapes).toContain("pipeline");
    expectRisk(explanation.risks, {
      kind: "shell-wrapper",
      executable: "bash",
      flag: "-lc",
      payload: "echo hi | wc -c",
      span: expect.objectContaining({ startIndex: 0, endIndex: source.length }),
    });

    const command = "timeout 1 bash -lc 'id'";
    const wrapped = await expectSourceRisk(command, { kind: "shell-wrapper-through-carrier" });
    const wrappedId = wrapped.nestedCommands.find((step) => step.executable === "id");
    expect(wrappedId?.context).toBe("wrapper-payload");
    expect(command.slice(wrappedId?.span.startIndex, wrappedId?.span.endIndex)).toBe("id");
  });

  it.each([
    ["\\150", "h"],
    ["\\U00110000", "\\U00110000"],
    ["\\uZ", "uZ"],
  ])("decodes ANSI-C numeric escape %s", async (escape, expected) => {
    const explanation = await explainShellCommand(`printf $'${escape}'`);
    expect(explanation.topLevelCommands[0]?.argv).toEqual(["printf", expected]);
  });

  it.each([
    [String.raw`bash -c "printf \"a b\""`, ["printf", "a b"], String.raw`printf \"a b\"`],
    [
      String.raw`bash -c $'printf \u03bb\U0001F980'`,
      ["printf", "λ🦀"],
      String.raw`printf \u03bb\U0001F980`,
    ],
    ["bash -c 'printf λ🦀'", ["printf", "λ🦀"], "printf λ🦀"],
    ['bash -c "printf a\\\nb"', ["printf", "ab"], "printf a\\\nb"],
    ["bash -c 'cat <<EOF\nλ🦀\nEOF'", ["cat"], "cat"],
  ])("preserves decoded argv and wrapper source spans: %s", async (source, argv, rawCommand) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.ok).toBe(true);
    expectCommand(explanation.nestedCommands, argv);
    const command = explanation.nestedCommands[0]!;
    expect(source.slice(command.span.startIndex, command.span.endIndex)).toBe(rawCommand);
    expect(command.span.startIndex).toBe(source.indexOf(rawCommand));
    expect(command.span.startPosition).toEqual({ row: 0, column: source.indexOf(rawCommand) });
  });

  it("rejects CRLF shell text rather than normalizing it as a continuation", async () => {
    await expect(explainShellCommand('bash -c "printf a\\\r\nb"')).rejects.toThrow(
      "unsupported control characters",
    );
  });

  it.each([
    [" \n \\ # note\ntrue", "\\ ", 1, 1],
    ["true λ🦀  \\\t# note", "\\\t", 0, 10],
    ["bash -c $'sh -c \\x27true \\\\ # note\\x27'", "\\\\ ", 0, 25],
    ["sh -c 'true '\"\\ \"'# note'", "\\ ", 0, 14],
    ["sh -c ' true \\ # note' 'true \\ # note'", "\\ ", 0, 13],
    ["timeout 1 sh -c ' true \\ # note' 'true \\ # note'", "\\ ", 0, 23],
  ] as const)(
    "locates unparsed source in the original command: %s",
    async (source, text, row, column) => {
      const explanation = await explainShellCommand(source);
      const startIndex = source.indexOf(text);
      expect(explanation.ok).toBe(true);
      expectRisk(explanation.risks, {
        kind: "unparsed-source",
        span: {
          startIndex,
          endIndex: startIndex + text.length,
          startPosition: { row, column },
          endPosition: { row, column: column + text.length },
        },
      });
      expect(
        [...explanation.topLevelCommands, ...explanation.nestedCommands].at(-1)?.executable,
      ).toBe("true");
    },
  );

  it.each([
    ["true \\ label", ["true", " label"], "\\ label"],
    ["true \\ \\ label", ["true", "  label"], "\\ \\ label"],
    ["true \\  label", ["true", " ", "label"], "\\ "],
    ["true a\\\tb", ["true", "a\tb"], "a\\\tb"],
    ["true label\\ ", ["true", "label "], "label\\ "],
    ["sh -c 'true label\\  '", ["true", "label "], "label\\ "],
    ["true \\ 'two words'", ["true", " two words"], "\\ 'two words'"],
    ["sh -c 'true \\\tword'", ["true", "\tword"], "\\\tword"],
    ["bash -c $'sh -c \\x27true \\\\ word\\x27'", ["true", " word"], "\\\\ word"],
    ["sh -c 'true '\"\\ \"'word'", ["true", " word"], "\\ \"'word"],
  ] as const)("binds literal whitespace to its source word in %s", async (source, argv, raw) => {
    const explanation = await explainShellCommand(source);
    const step = [...explanation.topLevelCommands, ...explanation.nestedCommands].at(-1);
    expect(step?.argv).toEqual(argv);
    const span = step?.argvSpans?.[1];
    expect(source.slice(span?.startIndex, span?.endIndex)).toBe(raw);
    expect(explanation.risks.map((risk) => risk.kind)).not.toContain("unparsed-source");
  });

  it("preserves literal controls and source positions when recovering whitespace", async () => {
    const explanation = await explainShellCommand("true 'text\rvalue' \\ label");
    expectCommand(explanation.topLevelCommands, ["true", "text\rvalue", " label"]);
    expect(explanation.topLevelCommands[0]?.argvSpans?.[2]?.startPosition).toEqual({
      row: 0,
      column: 18,
    });
  });

  it.each(["env -S", "env -iS", "env --split-string=", "timeout 1 env -S", "env LANG=C env -S"])(
    "keeps the nested executable span when %s splits its argument",
    async (prefix) => {
      const source = prefix + (prefix.endsWith("=") ? "" : " ") + "'sh -c \"echo hi\" demo'";
      const explanation = await explainShellCommand(source);
      expectCommand(explanation.nestedCommands, ["echo", "hi"]);
      const span = explanation.nestedCommands[0]?.executableSpan;
      expect(source.slice(span?.startIndex, span?.endIndex)).toBe("echo");
    },
  );

  it.each(["env -S ", "env --split-string=", "env LANG=C env -iS "])(
    "locates the payload token among repeated split arguments in %s",
    async (prefix) => {
      const source = prefix + "\"TAG='true \\ # note' sh -c 'true \\ # note' 'true \\ # note'\"";
      const explanation = await explainShellCommand(source);
      const startIndex = source.indexOf("\\ ", source.indexOf(" -c "));
      expectRisk(explanation.risks, {
        kind: "unparsed-source",
        span: {
          startIndex,
          endIndex: startIndex + 2,
          startPosition: { row: 0, column: startIndex },
          endPosition: { row: 0, column: startIndex + 2 },
        },
      });
    },
  );

  it.each([
    ["env -S 'env -S \"sh -c true demo\"'", ["true"]],
    ["env -S '-S \"sh -c true demo\"'", ["true"]],
    ["env --split-string='env -S \"sh -c true true\"'", ["true"]],
    ["env -S 'env -S \"sh -c\"' 'echo sample'", ["echo", "sample"]],
    ["env -S 'sh -c \"echo hi # note\\\\ \"'", ["echo", "hi"]],
    ["env -S 'sh -c \"echo item\\\\ \"'", ["echo", "item "]],
  ] as const)("highlights the decoded split command in %s", async (source, argv) => {
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.nestedCommands, [...argv]);
    const startIndex = source.indexOf(argv[0], source.indexOf("sh -c"));
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + argv[0].length,
    });
  });

  it.each([
    [
      "env -S 'TAG=ok\\c sh -c ignored' sh -c 'true'",
      ["sh", "-c", "true"],
      ["sh", "-c", "ignored", "sh", "-c", "true"],
    ],
    ["env -S 'TAG=ok\\c sh -c ignored' true", ["true"], ["sh", "-c", "ignored", "true"]],
    ["env -S 'sh -c true\\_demo'", ["sh", "-c", "true", "demo"], ["sh", "-c", "true_demo"]],
  ] as const)(
    "aligns split carrier warnings with inspection and preserves transport in %s",
    async (source, expected, transport) => {
      const explanation = await explainShellCommand(source);
      const argv = explanation.topLevelCommands[0]?.argv ?? [];
      const script = expected[2] ?? null;
      expect(resolveShellWrapperTransportArgv(argv)).toEqual(transport);
      expect(resolveCarrierCommandArgv(argv)).toEqual(expected);
      expect(extractShellWrapperInlineCommand(argv)).toBe(script);
      expect(inspectShellWrapperSource(argv).wrapper?.payload ?? null).toBe(script);
      expect(explanation.risks.some((risk) => risk.kind === "shell-wrapper-through-carrier")).toBe(
        script !== null,
      );
      expect(explanation.nestedCommands.map((step) => step.argv)).toEqual(script ? [[script]] : []);
    },
  );

  it.each([
    ["env -S 'sh -c true\\ntrue'", "true\ntrue", [["true"], ["true"]]],
    ["env --split-string='sh -c \"true\\ntrue\"'", "true\ntrue", [["true"], ["true"]]],
    ["env -S 'sh -c true\\tdemo'", "true\tdemo", [["true", "demo"]]],
    ["env -S 'sh -c \"true\\_demo\"'", "true demo", [["true", "demo"]]],
  ] as const)(
    "counts commands after decoding split whitespace in %s",
    async (source, script, commands) => {
      const explanation = await explainShellCommand(source);
      const argv = explanation.topLevelCommands[0]?.argv ?? [];
      expect(explanation.nestedCommands.map((step) => step.argv)).toEqual(commands);
      expect(extractShellWrapperInlineCommand(argv)).toBe(script);
      expect(resolveCarrierCommandArgv(argv)).toEqual(["sh", "-c", script]);
      const summary = await resolveCommandAnalysisSummaryForDisplay({
        host: "gateway",
        commandText: source,
      });
      expect(summary?.nestedCommandCount).toBe(commands.length);
      expect(formatCommandSpans(explanation)).toEqual([{ startIndex: 0, endIndex: 3 }]);
      for (const step of explanation.nestedCommands) {
        expect(source.slice(step.executableSpan.startIndex, step.executableSpan.endIndex)).toBe(
          "true",
        );
      }
    },
  );

  it.each([
    "env -S 'TAG=one\\ntwo sh -c true'",
    "env --split-string='TAG=\"one\\ntwo\" sh -c true'",
    "env -S 'env TAG=one\\ntwo sh -c true'",
    "env --split-string='env TAG=\"one\\ntwo\" sh -c true'",
  ])("keeps the shell after a decoded assignment newline in %s", async (source) => {
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.nestedCommands, ["true"]);
    const argv = explanation.topLevelCommands[0]?.argv ?? [];
    expect(resolveShellWrapperTransportArgv(argv)).toEqual(["sh", "-c", "true"]);
    expect(extractShellWrapperInlineCommand(argv)).toBe("true");
    const startIndex = source.indexOf("true");
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + 4,
    });
    const summary = await resolveCommandAnalysisSummaryForDisplay({
      host: "gateway",
      commandText: source,
    });
    expect(summary?.nestedCommandCount).toBe(1);
    expect(summary?.riskKinds).toContain("shell-wrapper-through-carrier");
  });

  it("retains incomplete input after a decoded assignment newline", async () => {
    const source = "env -S 'TAG=one\\ntwo sh -c \"true \\\\ # note\"'";
    await expectSourceRisk(source, { kind: "unparsed-source" }, "\\\\ ");
  });

  it.each([
    ["env -S 'TAG=ok\\c python3 -c pass' sh -c true", false],
    ["env -S 'TAG=ok\\c python3 -c pass' true", false],
    ["env -S 'TAG=ok\\c sh -c ignored' python3 -c pass", true],
    ["timeout 1 env -S 'TAG=ok\\c sh -c ignored' python3 -c pass", true],
  ] as const)(
    "bases the inline split warning on the retained command in %s",
    async (source, inline) => {
      const summary = await resolveCommandAnalysisSummaryForDisplay({
        host: "gateway",
        commandText: source,
      });
      expect(summary?.riskKinds.includes("inline-eval")).toBe(inline);
    },
  );

  it.each([
    ["env -S 'TAG=ok\\c pwsh -Command ignored' sh -c true", ["env", "true"]],
    ["env -S 'TAG=ok\\c sh -c ignored' pwsh -Command true", []],
  ] as const)("bases split highlights on the retained shell in %s", async (source, words) => {
    const explanation = await explainShellCommand(source);
    expect(
      formatCommandSpans(explanation).map(({ startIndex, endIndex }) =>
        source.slice(startIndex, endIndex),
      ),
    ).toEqual(words);
  });

  it.each([
    "env -S 'sh -c echo\\rdemo'",
    "env -S 'sh -c echo\\fdemo'",
    "env -S 'sh -c echo\\vdemo'",
    "env --split-string='sh -c \"echo\\rdemo\"'",
  ])("keeps an opaque split executable out of the command list in %s", async (source) => {
    const explanation = await expectSourceRisk(source, { kind: "shell-wrapper-through-carrier" });
    expect(formatCommandSpans(explanation)).toEqual([{ startIndex: 0, endIndex: 3 }]);
    expect(explanation.nestedCommands).toEqual([]);
  });

  it("retains recognized commands on either side of an opaque split executable", async () => {
    const source = "env -S 'sh -c \"true; echo\\rdemo; true\"'";
    const explanation = await explainShellCommand(source);
    expectExecutables(explanation.nestedCommands, ["true", "true"]);
  });

  it.each([
    "env -S 'sh -c echo\\_demo'",
    "env --split-string='sh -c echo\\_demo'",
    "env -S 'sh -c \"echo\\_demo\"'",
    "env -S 'env -S \"sh -c echo\\\\_demo\"'",
    "env -S 'sh -c echo\\tdemo'",
    "env --split-string='sh -c \"echo\\ndemo\"'",
    "env -S 'sh -c echo\\cdemo'",
  ])("omits the nested highlight for an unsupported split separator in %s", async (source) => {
    const explanation = await expectSourceRisk(source, { kind: "shell-wrapper-through-carrier" });
    expect(formatCommandSpans(explanation)).toEqual([{ startIndex: 0, endIndex: 3 }]);
  });

  it("keeps an ordinary underscore highlighted before a separate split separator", async () => {
    const source = "env -S 'sh -c echo_demo other\\_word'";
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.nestedCommands, ["echo_demo"]);
    const startIndex = source.indexOf("echo_demo");
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + "echo_demo".length,
    });
  });

  it.each([
    ["env -S \"sh -c 'echo\\_demo'\"", "echo\\_demo"],
    ["env -S 'sh -c echo\\\\_demo'", "echo\\\\_demo"],
    ["env -S \"sh -c 'echo\\cdemo'\"", "echo\\cdemo"],
    ["env -S 'sh -c echo\\\\cdemo'", "echo\\\\cdemo"],
    ["env -S \"sh -c 'echo\\tdemo'\"", "echo\\tdemo"],
    ["env -S 'sh -c echo\\\\tdemo'", "echo\\\\tdemo"],
    ["env -S \"sh -c 'echo\\rdemo'\"", "echo\\rdemo"],
    ["env -S 'sh -c echo\\\\fdemo'", "echo\\\\fdemo"],
  ])("keeps a literal backslash distinct from a split separator in %s", async (source, word) => {
    const explanation = await explainShellCommand(source);
    const startIndex = source.indexOf(word);
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + word.length,
    });
  });

  it.each([
    "env -S 'sh -c true\\_\"label \\\\ # note\"'",
    "env --split-string='sh -c true\\_\"label \\\\ # note\"'",
    "env -S 'sh -c \\_true\\_demo'",
    "env -S 'sh -c \\_ true'",
    "env -S 'env -S \"sh -c true\\\\_demo\"'",
  ])("inspects only the script at an unquoted split boundary in %s", async (source) => {
    const explanation = await expectSourceRisk(source, { kind: "shell-wrapper-through-carrier" });
    expectCommand(explanation.nestedCommands, ["true"]);
    expect(explanation.risks.map((risk) => risk.kind)).not.toContain("unparsed-source");
    const span = explanation.nestedCommands[0]?.executableSpan;
    expect(source.slice(span?.startIndex, span?.endIndex)).toBe("true");
  });

  it.each([
    'env -S \'TAG=ok\\c sh -c "echo \\"hi\\""\' true',
    "env -S 'TAG=ok\\c sh -c \"true \\\\ # note\"' true",
    "env -S 'sh -c \"\"\\_true'",
  ])("keeps discarded split text out of the explanation in %s", async (source) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.nestedCommands).toEqual([]);
    expect(explanation.risks.map((risk) => risk.kind)).not.toContain("unparsed-source");
    expect(formatCommandSpans(explanation)).toEqual([{ startIndex: 0, endIndex: 3 }]);
  });

  it.each([
    "env -S 'TAG=ok\\c' sh -c 'true'",
    "env -S 'TAG=ok\\c sh -c ignored' sh -c 'true'",
    "env -S '\\c sh -c ignored' sh -c 'true'",
  ])("keeps outer trailing arguments after an unquoted terminator in %s", async (source) => {
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.nestedCommands, ["true"]);
    const startIndex = source.indexOf("true");
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + 4,
    });
  });

  it.each([
    "env -S 'sh -c \"true \\\\ # note\"\\_demo'",
    "env -S 'sh -c \"true \\\\ # note\"\\cdemo'",
    "env -S 'sh -c \"true \\\\ # note\"\\rdemo'",
  ])(
    "retains incomplete input and command inspection before a split separator in %s",
    async (source) => {
      const explanation = await expectSourceRisk(source, { kind: "unparsed-source" }, "\\\\ ");
      expectCommand(explanation.nestedCommands, ["true"]);
      const startIndex = source.indexOf("true");
      expect(formatCommandSpans(explanation)).toContainEqual({
        startIndex,
        endIndex: startIndex + 4,
      });
    },
  );

  it("keeps an empty split script separate from its positional arguments", async () => {
    const split = 'sh -c "" "echo \\"hi\\""';
    const source = "env -S '" + split + "'";
    const explanation = await explainShellCommand(source);
    expect(explanation.nestedCommands).toEqual([]);
    expect(formatCommandSpans(explanation)).toEqual([{ startIndex: 0, endIndex: 3 }]);
    expect(parseEnvInvocationPrelude(["env", "-S", split])?.splitArgv).toEqual([
      "sh",
      "-c",
      "",
      'echo "hi"',
    ]);
  });

  it("keeps split argument positions after a quoted empty word", async () => {
    const split = "sh -c 'echo hi' ''";
    expect(parseEnvInvocationPrelude(["env", "-S", split])?.splitArgv).toEqual([
      "sh",
      "-c",
      "echo hi",
      "",
    ]);
    const source = 'env -S "' + split + '"';
    const explanation = await explainShellCommand(source);
    expectCommand(explanation.nestedCommands, ["echo", "hi"]);
    const startIndex = source.indexOf("echo");
    expect(formatCommandSpans(explanation)).toContainEqual({
      startIndex,
      endIndex: startIndex + 4,
    });
  });

  it("maps a decoded split argument gap back to both original backslashes", async () => {
    const source = "env -S 'sh -c \"true \\\\ # note\"'";
    const explanation = await expectSourceRisk(source, { kind: "unparsed-source" }, "\\\\ ");
    expectCommand(explanation.nestedCommands, ["true"]);
  });

  it("maps nested arguments after a long wrapper line", async () => {
    const inner = "true " + "word ".repeat(128) + "\\ label";
    const line = 'sh -c "' + inner + '"';
    const source = "bash -c '#" + "x".repeat(4096) + "\n" + line + "'";
    const explanation = await explainShellCommand(source);
    const words = explanation.nestedCommands.at(-1)?.argvSpans;
    expect(words).toHaveLength(130);
    expect(words?.at(-1)).toMatchObject({
      startIndex: source.indexOf("\\ "),
      startPosition: { row: 1, column: line.indexOf("\\ ") },
      endPosition: { row: 1, column: line.indexOf("label") + 5 },
    });
  });

  it("normalizes static shell words before classifying commands", async () => {
    for (const [source, argv] of [
      ["e'c'ho a\\ b \"c d\"", ["echo", "a b", "c d"]],
      ["$'ec\\x68o' hi", ["echo", "hi"]],
    ] as const) {
      expectCommand((await explainShellCommand(source)).topLevelCommands, [...argv]);
    }
  });

  it.each`
    source                                                   | executable | payload                          | flag           | opaque
    ${'bash -euxc "echo hi"'}                                | ${"bash"}  | ${"echo hi"}                     | ${"-euxc"}     | ${false}
    ${'bash -c"echo hi"'}                                    | ${"bash"}  | ${"echo hi"}                     | ${"-cecho hi"} | ${false}
    ${"pwsh -ExecutionPolicy Bypass -Command Get-ChildItem"} | ${"pwsh"}  | ${"Get-ChildItem"}               | ${"-Command"}  | ${false}
    ${'bash -lc "$CMD"'}                                     | ${"bash"}  | ${"$CMD"}                        | ${"-lc"}       | ${true}
    ${'pwsh -Command "Get-ChildItem | Select Name"'}         | ${"pwsh"}  | ${"Get-ChildItem | Select Name"} | ${"-Command"}  | ${true}
    ${"b'a'sh -lc 'echo hi'"}                                | ${"bash"}  | ${"echo hi"}                     | ${"-lc"}       | ${false}
  `("classifies wrapper $source", async ({ source, executable, payload, flag, opaque }) => {
    const fields = { kind: "shell-wrapper", executable, payload, flag };
    const explanation = await expectSourceRisk(source, fields);
    if (opaque) {
      expect(explanation.nestedCommands).toStrictEqual([]);
    }
  });

  it("does not normalize dynamic executable names into trusted commands", async () => {
    await expectDynamicExecutable("e${CMD}ho hi", "e${CMD}ho");
    await expectDynamicExecutable('"${CMD}" hi', '"${CMD}"');
    await expectDynamicExecutable("./ec* hi", "./ec*");
    await expectDynamicExecutable("./{echo,printf} hi", "./{echo,printf}");

    const dynamicArgument = await explainShellCommand("echo ./ec*");
    expectCommand(dynamicArgument.topLevelCommands, ["echo", "./ec*"]);
    expectRisk(dynamicArgument.risks, { kind: "dynamic-argument", command: "echo", text: "./ec*" });

    await expectSourceRisk("bash $FLAGS id", {
      kind: "dynamic-argument",
      command: "bash",
      text: "$FLAGS",
    });

    const lineContinuation = await explainShellCommand("ec\\\nho hi");
    expect(lineContinuation.topLevelCommands).toStrictEqual([]);
    expectRisk(lineContinuation.risks, { kind: "line-continuation" });
    expectRisk(lineContinuation.risks, { kind: "dynamic-executable" });

    const continuedArgument = await explainShellCommand("pnpm test \\\n --filter foo");
    expectCommand(continuedArgument.topLevelCommands, ["pnpm", "test", "--filter", "foo"]);
    expectRisk(continuedArgument.risks, { kind: "line-continuation" });

    const escapedWordBoundary = await expectSourceRisk(
      "tr x\n\\id",
      { kind: "line-continuation" },
      "\n\\id",
    );
    expectCommand(escapedWordBoundary.topLevelCommands, ["tr", "x", "\nid"]);
  });

  it.each(["bash -lc 'echo &&'", "e'c'h'o hi"])("rejects invalid syntax: %s", async (source) => {
    const explanation = await expectSourceRisk(source, { kind: "syntax-error" });
    expect(explanation.ok).toBe(false);
  });

  it.each`
    source                                               | fields
    ${'find . -name "*.ts" -exec grep -n TODO {} +'}     | ${{ kind: "command-carrier", command: "find", flag: "-exec" }}
    ${'printf "%s\\n" a b | xargs -I{} sh -c "echo {}"'} | ${{ kind: "command-carrier", command: "xargs" }}
    ${"env -S 'sh -c \"id\"'"}                           | ${{ kind: "command-carrier", command: "env", flag: "-S" }}
    ${"env -iS 'sh -c \"id\"'"}                          | ${{ kind: "command-carrier", command: "env", flag: "-S" }}
    ${'env python -c "print(1)"'}                        | ${{ kind: "inline-eval", command: "python", flag: "-c" }}
    ${'eval "$OPENCLAW_CMD"'}                            | ${{ kind: "eval" }}
    ${"builtin eval 'echo hi'"}                          | ${{ kind: "eval" }}
    ${". ./some-script.sh"}                              | ${{ kind: "source", command: "." }}
    ${"alias ll='ls -l'"}                                | ${{ kind: "alias" }}
    ${'sudo sh -c "id && whoami"'}                       | ${{ kind: "shell-wrapper-through-carrier" }}
    ${"command bash -lc 'id && whoami'"}                 | ${{ kind: "shell-wrapper-through-carrier" }}
    ${'sudo bash -euxc "id && whoami"'}                  | ${{ kind: "shell-wrapper-through-carrier" }}
  `("detects risks in $source", async ({ source, fields }) => {
    await expectSourceRisk(source, fields);
  });

  it.each`
    source                          | argv                              | nested                                                    | risk
    ${"diff <(ls a) <(ls b)"}       | ${["diff", "<(ls a)", "<(ls b)"]} | ${["process-substitution:ls", "process-substitution:ls"]} | ${{ kind: "process-substitution" }}
    ${"ls() { echo hi; }; ls /tmp"} | ${["ls", "/tmp"]}                 | ${["function-definition:echo"]}                           | ${{ kind: "function-definition", name: "ls" }}
  `("separates nested command context: $source", async ({ source, argv, nested, risk }) => {
    const explanation = await expectSourceRisk(source, risk);
    expectCommand(explanation.topLevelCommands, argv);
    expect(explanation.topLevelCommands[0]?.context).toBe("top-level");
    expect(explanation.nestedCommands.map((step) => `${step.context}:${step.executable}`)).toEqual(
      nested,
    );
  });

  it("marks redirects heredocs and here-strings as risks", async () => {
    const source = "echo hi > out.txt";
    const redirect = await explainShellCommand(source);
    const redirectRisks = redirect.risks.filter((risk) => risk.kind === "redirect");
    expect(redirectRisks).toHaveLength(1);
    const span = redirectRisks[0]?.span;
    expect(source.slice(span?.startIndex, span?.endIndex)).toBe("> out.txt");

    await expectSourceRisk("cat <<EOF\nhello\nEOF", { kind: "heredoc" });
    await expectSourceRisk('cat <<< "hello"', { kind: "here-string" });
  });

  it.each([
    ["x=$((y)); :", true],
    ["x=${z:y}; :", true],
    ["x=${!y}; :", true],
    ['x="${y@P}"; :', true],
    ["x=(${arr[y]}); :", true],
    ["x[y]=1; :", true],
    ["x=([y]=1); :", true],
    ["x=([y]+=1); :", true],
    ["x+=([y]=1); :", true],
    ["x=([0]=1); :", true],
    ["x=(one two); :", false],
    ["x=$HOME; :", false],
    ["x='$((y))'; :", false],
    ["x=$((y)) env", false],
    ["declare x=${y:z}", false],
  ])("marks recursively evaluated standalone assignments: %s", async (source, flagged) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.risks.some((risk) => risk.kind === "dynamic-assignment")).toBe(flagged);
  });

  it.each`
    name                       | source                                                                     | executable
    ${"command substitutions"} | ${"$( ".repeat(5_000) + "/approve abc123 allow-once" + " )".repeat(5_000)} | ${"/approve"}
    ${"test expressions"}      | ${`[[ ${"! ".repeat(15_000)}x ]]`}                                         | ${"[["}
  `("walks deeply nested $name without overflowing", async ({ source, executable }) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.ok).toBe(true);
    expect([...explanation.topLevelCommands, ...explanation.nestedCommands]).toContainEqual(
      expect.objectContaining({ executable }),
    );
  });

  it("rejects syntax trees beyond the explanation work limit without returning partial data", async () => {
    const source = "$( ".repeat(11_000) + "echo hi" + " )".repeat(11_000);
    await expect(explainShellCommand(source)).rejects.toThrow(CommandExplanationWorkLimitError);
  });
});
