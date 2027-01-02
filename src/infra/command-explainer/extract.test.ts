import { describe, expect, it, vi } from "vitest";
import { Parser, Tree } from "web-tree-sitter";
import { CommandExplanationWorkLimitError, explainShellCommand } from "./extract.js";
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
        Array.from({ length: 4 }, (_, index) =>
          explainShellCommand(
            index % 2
              ? `bash -c 'sh -c "echo hello"'`
              : "sh -c 'echo one | cat | head\ntrue && echo ok'",
          ),
        ),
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

  it.each([
    ["echo one | cat | head\ntrue && echo ok", "and"],
    ["echo one |\ncat | head # true | echo\n# next\n  'true' || echo ok", "or"],
    ["echo one | cat | head\n\n  true && echo ok", "and"],
  ])("separates the next statement from the pipeline in %s", async (source, operator) => {
    const { ok, topLevelCommands, risks, operators } = await explainShellCommand(source);
    expect(ok).toBe(true);
    expect(risks).toEqual([]);
    expect(topLevelCommands.map((step) => step.argv)).toEqual([
      ["echo", "one"],
      ["cat"],
      ["head"],
      ["true"],
      ["echo", "ok"],
    ]);
    expect(operators?.map((entry) => entry.kind)).toEqual([
      "pipe",
      "pipe",
      "newline-sequence",
      operator,
    ]);
    for (const step of topLevelCommands) {
      expect(source.slice(step.span.startIndex, step.span.endIndex)).toBe(step.text);
      const lines = source.slice(0, step.span.startIndex).split("\n");
      expect(step.span.startPosition).toEqual({
        row: lines.length - 1,
        column: lines.at(-1)?.length,
      });
    }
  });

  it.each(["", " # note", " # &&"])(
    "separates a pipeline from a heredoc regardless of the trailing comment %j",
    async (comment) => {
      const source = `echo one | cat | head${comment}\ncat <<EOF\nheader\nEOF\nprintf ok`;
      const { topLevelCommands, operators, risks } = await explainShellCommand(source);
      expect(topLevelCommands.map((step) => step.argv)).toEqual([
        ["echo", "one"],
        ["cat"],
        ["head"],
        ["cat"],
        ["printf", "ok"],
      ]);
      expect(operators?.map((op) => op.kind)).toEqual([
        "pipe",
        "pipe",
        "newline-sequence",
        "newline-sequence",
      ]);
      expect(risks.map((risk) => risk.kind)).toEqual(["heredoc"]);
      expect(topLevelCommands[3]?.span.startPosition).toEqual({ row: 1, column: 0 });
    },
  );

  it("keeps the pipeline boundary when recovering a heredoc operand before a conditional", async () => {
    const source = "echo one | cat | head\ncat - <<EOF b && printf OK && printf done\nline\nEOF";
    const { topLevelCommands, operators, risks } = await explainShellCommand(source);
    expect(topLevelCommands.slice(2).map((step) => step.argv)).toEqual([
      ["head"],
      ["cat", "-", "b"],
      ["printf", "OK"],
      ["printf", "done"],
    ]);
    expect(operators?.map((op) => op.kind)).toEqual([
      "pipe",
      "pipe",
      "newline-sequence",
      "and",
      "and",
    ]);
    expect(risks.map((risk) => risk.kind)).toEqual(["heredoc"]);
    expect(topLevelCommands[3]?.span.startPosition).toEqual({ row: 1, column: 0 });
  });

  it("inspects a conditional after a pipeline and a heredoc without a stdin dash", async () => {
    const source =
      "echo one | cat | head # comment\ncat <<END other && bash +c -- '$0 \"$@\"' ./report 'one two' ''\nbody λ\nEND";
    const { topLevelCommands, operators, risks } = await explainShellCommand(source);
    expect(topLevelCommands.slice(2).map((step) => step.argv)).toEqual([
      ["head"],
      ["cat", "other"],
      ["bash", "+c", "--", '$0 "$@"', "./report", "one two", ""],
    ]);
    expect(operators?.map((op) => op.kind)).toEqual(["pipe", "pipe", "newline-sequence", "and"]);
    expect(risks.map((risk) => risk.kind)).toEqual(["heredoc", "shell-wrapper"]);
    const operand = topLevelCommands[3]!.argvSpans![1]!;
    expect(source.slice(operand.startIndex, operand.endIndex)).toBe("other");
  });

  it("keeps ordered stdin and the following literal command in a nested pipeline script", async () => {
    const source = String.raw`bash -c 'echo one | cat | head
cat first - <<EOF
header
EOF
printf "%s" '\''part*'\'''`;
    const { nestedCommands, operators, risks } = await explainShellCommand(source);
    expect(nestedCommands.map((step) => step.argv)).toEqual([
      ["echo", "one"],
      ["cat"],
      ["head"],
      ["cat", "first", "-"],
      ["printf", "%s", "part*"],
    ]);
    expect(operators?.map((op) => op.kind)).toEqual([
      "pipe",
      "pipe",
      "newline-sequence",
      "newline-sequence",
    ]);
    expect(risks.map((risk) => risk.kind)).toEqual(["shell-wrapper", "heredoc"]);
    const receiver = nestedCommands[3]!;
    expect(source.slice(receiver.span.startIndex, receiver.span.endIndex)).toBe("cat first -");
  });

  it("retains the enclosing argument and nested source across pipeline boundaries", async () => {
    const payload = "echo 🙂 | cat | head\ntrue && echo ok";
    const argument = "$(" + payload + ")";
    const source = 'echo "' + argument + '"';
    const explanation = await explainShellCommand(source);
    expect(explanation.topLevelCommands).toMatchObject([
      { text: source, argv: ["echo", argument], argvSource: ["echo", '"' + argument + '"'] },
    ]);
    expectExecutables(explanation.nestedCommands, ["echo", "cat", "head", "true", "echo"]);
    expect(explanation.nestedCommands.at(-1)?.span).toMatchObject({
      startPosition: { row: 1, column: 8 },
      endPosition: { row: 1, column: 15 },
    });
  });

  it("keeps redirect targets separate from the next command's arguments", async () => {
    const next = "node > output -e 'console.log(42)'";
    const source = "echo one | cat | head\n" + next + " && echo ok";
    const explanation = await expectSourceRisk(source, { kind: "inline-eval", command: "node" });
    const step = explanation.topLevelCommands[3];
    expect(step).toMatchObject({
      text: next,
      argv: ["node", "-e", "console.log(42)"],
      argvSource: ["node", "-e", "'console.log(42)'"],
    });
    expect(step?.argvSpans?.map((span) => source.slice(span.startIndex, span.endIndex))).toEqual(
      step?.argvSource,
    );
    expect(explanation.operators?.at(-1)?.kind).toBe("and");
  });

  it.each(["2>&- other", "2<&- other", "2>&1 other", "other 2>&-"])(
    "distinguishes descriptor redirection from command arguments in %s",
    async (tail) => {
      const source = "echo one | cat | head\ncat " + tail + " && echo ok";
      const explanation = await explainShellCommand(source);
      expect(explanation.topLevelCommands[3]).toMatchObject({
        argv: ["cat", "other"],
        text: "cat " + tail,
      });
      expect(explanation.operators?.at(-1)?.kind).toBe("and");
    },
  );

  it("keeps a descriptor close inside the command before a recovered shell payload", async () => {
    const left = "cat other 2>&-";
    const source = `${left} && bash -c 'echo one | cat | head\ncat - <<END && echo ok\nbody\nEND'`;
    const result = await explainShellCommand(source);
    const first = result.topLevelCommands[0]!;
    expect(first.argv).toEqual(["cat", "other"]);
    expect(source.slice(first.span.startIndex, first.span.endIndex)).toBe(left);
    expect(result.operators?.map((op) => op.kind)).toEqual([
      "and",
      "pipe",
      "pipe",
      "newline-sequence",
      "and",
    ]);
  });

  it.each([
    ["0<&-", []],
    ["2>&- 0<other last", ["last"]],
    ["0\\\n<other", []],
    ["0<<<data", []],
    ["0\\\n0 <other", ["00"]],
    ["0&>sink", ["0"]],
    ["0 <&-", ["0"]],
    ["'0'<other", ["0"]],
  ] as const)(
    "distinguishes input descriptors from arguments before a recovered pipeline in %s",
    async (tail, args) => {
      const left = `./report other ${tail}`;
      const source = `${left} && bash -c 'echo one | cat | head\ncat - <<END && echo ok\nbody\nEND'`;
      const result = await explainShellCommand(source);
      const first = result.topLevelCommands[0]!;
      expect(first.argv).toEqual(["./report", "other", ...args]);
      expect(first.argvSpans?.map((span) => source.slice(span.startIndex, span.endIndex))).toEqual(
        first.argvSource,
      );
      expect(source.slice(first.span.startIndex, first.span.endIndex)).toBe(left);
      expect(result.operators?.[0]?.kind).toBe("and");
    },
  );

  it("separates a continued comment from the following command", async () => {
    const explanation = await explainShellCommand(
      "echo one | cat | head \\\n# note\ntrue && echo ok",
    );
    expectExecutables(explanation.topLevelCommands, ["echo", "cat", "head", "true", "echo"]);
    expect(explanation.operators?.map((op) => op.kind)).toEqual([
      "pipe",
      "pipe",
      "newline-sequence",
      "and",
    ]);
    expectRisk(explanation.risks, { kind: "line-continuation" });
  });

  it("inspects earlier arguments when a nested pipeline becomes executable", async () => {
    const source = "cat > output input; sh -c 'echo one | cat | head\ntrue && echo ok'";
    const explanation = await explainShellCommand(source);
    expect(explanation.topLevelCommands[0]).toMatchObject({
      argv: ["cat", "input"],
      text: "cat > output input",
    });
    expectExecutables(explanation.nestedCommands, ["echo", "cat", "head", "true", "echo"]);
  });

  it("keeps a continued argument in the final pipeline stage", async () => {
    const explanation = await expectSourceRisk("echo one | cat | head \\\n-n 1 && echo ok", {
      kind: "line-continuation",
    });
    expect(explanation.topLevelCommands.map((step) => step.argv)).toEqual([
      ["echo", "one"],
      ["cat"],
      ["head", "-n", "1"],
      ["echo", "ok"],
    ]);
  });

  it.each(["[", "[["])("extracts %s test arguments", async (bracket) => {
    const source = `${bracket} -f package.json ${bracket === "[" ? "]" : "]]"}`;
    const explanation = await explainShellCommand(source);
    expectCommand(
      explanation.topLevelCommands,
      bracket === "[" ? ["[", "-f", "package.json", "]"] : ["[[", "-f", "package.json"],
    );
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
    [
      "sh -c ' \t\u00a0report input\u2003 '",
      ["\u00a0report", "input\u2003"],
      "\u00a0report input\u2003",
    ],
    ["sh -c '[ ]'", ["[", "]"], "[ ]"],
    ["sh -c '[ ok ]'", ["[", "ok", "]"], "[ ok ]"],
    ['sh -c true""', ["true"], "true"],
    ["sh -c \"true\"''", ["true"], "true"],
    ["sh -c 'printf'' %s ok'", ["printf", "%s", "ok"], "printf'' %s ok"],
    [
      String.raw`bash -c 'printf '\''[%s]\n'\'' "part*?"'`,
      ["printf", "[%s]\\n", "part*?"],
      String.raw`printf '\''[%s]\n'\'' "part*?"`,
    ],
    ["sh -c 'printf %s '\\$", ["printf", "%s", "$"], "printf %s '\\$"],
    ["sh -c 'printf %s '\"value\"", ["printf", "%s", "value"], "printf %s '\"value"],
    ['bash -c "printf a\\\nb"', ["printf", "ab"], "printf a\\\nb"],
    ["bash -c 'cat <<EOF\nλ🦀\nEOF'", ["cat"], "cat"],
    ["bash -c 'cat - - <<-EOF\n\tλ🦀\n\tEOF'", ["cat", "-", "-"], "cat - -"],
  ])("preserves decoded argv and wrapper source spans: %s", async (source, argv, rawCommand) => {
    const explanation = await explainShellCommand(source);
    expect(explanation.ok).toBe(true);
    expectCommand(explanation.nestedCommands, argv);
    const command = explanation.nestedCommands[0]!;
    const executable = command.executableSpan;
    expect(source.slice(executable.startIndex, executable.endIndex)).toBe(argv[0]);
    expect(source.slice(command.span.startIndex, command.span.endIndex)).toBe(rawCommand);
    expect(command.span.startIndex).toBe(source.indexOf(rawCommand));
    expect(command.span.startPosition).toEqual({ row: 0, column: source.indexOf(rawCommand) });
  });

  it("keeps trailing data on a wrapped heredoc line", async () => {
    const payload = "cat <<EOF\nline\nEOF ";
    await expectSourceRisk("sh -c '" + payload + "'", { kind: "shell-wrapper", payload });
  });

  it("keeps both executable boundaries across nested quote joins", async () => {
    const source = `sh -c 'sh -c "printf'' x | ''wc -c"'`;
    const { nestedCommands } = await explainShellCommand(source);
    expect(
      nestedCommands.map(({ executableSpan }) =>
        source.slice(executableSpan.startIndex, executableSpan.endIndex),
      ),
    ).toEqual(["sh", "printf", "wc"]);
  });

  it("rejects CRLF shell text rather than normalizing it as a continuation", async () => {
    await expect(explainShellCommand('bash -c "printf a\\\r\nb"')).rejects.toThrow(
      "unsupported control characters",
    );
  });

  it("normalizes static shell words before classifying commands", async () => {
    for (const [source, argv] of [
      ["true $ tail$ == =~ input", ["true", "$", "tail$", "==", "=~", "input"]],
      ["true 'left'\\$right", ["true", "left$right"]],
      ["cat 'v{1..3}'x \"v{a..z}\"x", ["cat", "v{1..3}x", "v{a..z}x"]],
      [`printf 'part'"*"$'?'`, ["printf", "part*?"]],
      ["[ a == a ]", ["[", "a", "==", "a", "]"]],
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

    for (const text of ["./ec*", "'part'*", "['ab']", "{a,'b'}"]) {
      const dynamicArgument = await explainShellCommand(`echo ${text}`);
      expectCommand(dynamicArgument.topLevelCommands, ["echo", text]);
      expectRisk(dynamicArgument.risks, { kind: "dynamic-argument", command: "echo", text });
    }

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

  it.each([
    ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "$0 $@"],
    ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", '$0 "$@"'],
  ])("maps Git Bash arguments back to the literal sent through %s", async (shell, payload) => {
    const prefix = "echo one | cat | head\ncat - <<EOF && printf suffix\n";
    const tail = "bash +c -- ''$0 \"$@\"'' /usr/bin/printf ''[%s]\\n'' ''part*'' ''''";
    const source = "bash.exe -c '" + prefix + "\\\\\nordinary\nEOF\n" + tail + "'";
    const result = await explainShellCommand(source, {
      posixSource: false,
      shellArgv: [shell, "-Command"],
    });
    expectCommand(result.topLevelCommands, [
      "bash.exe",
      "-c",
      prefix +
        "\\\nordinary\nEOF\nbash +c -- '" +
        payload +
        "' /usr/bin/printf '[%s]\\n' 'part*' ''",
    ]);
    expect(result.nestedCommands.map((step) => step.argv)).toEqual([
      ["echo", "one"],
      ["cat"],
      ["head"],
      ["cat", "-"],
      ["printf", "suffix"],
      ["bash", "+c", "--", payload, "/usr/bin/printf", "[%s]\\n", "part*", ""],
    ]);
    const last = result.nestedCommands.at(-1)!;
    expect(source.slice(last.span.startIndex, last.span.endIndex)).toBe(tail);
    expect(last.argvSpans?.map((span) => source.slice(span.startIndex, span.endIndex))).toEqual([
      "bash",
      "+c",
      "--",
      "''$0 \"$@\"''",
      "/usr/bin/printf",
      "''[%s]\\n''",
      "''part*''",
      "''''",
    ]);
    expect(result.risks.map((risk) => risk.kind)).not.toContain("ambiguous-token-separator");
  });

  it("inspects the alternate command after a single bracket in a PowerShell literal", async () => {
    const source = "bash.exe -c '[ a = ${HOME}# || node -e ''console.log(314)'' ]'";
    const result = await explainShellCommand(source, { posixSource: false });
    expect(result.nestedCommands.map((step) => step.argv)).toEqual([
      ["[", "a", "=", "${HOME}#"],
      ["node", "-e", "console.log(314)", "]"],
    ]);
    expect(result.operators?.map((op) => op.kind)).toEqual(["or"]);
    expectRisk(result.risks, { kind: "inline-eval", command: "node" });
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
    ["python3 -I - <<'END HERE' one 'two words'", ["-I", "-", "one", "'two words'"]],
    ["python3 - one <<'END HERE' two", ["-", "one", "two"]],
    ["python3 >out -I - <<'END HERE' after", ["-I", "-", "after"]],
    ["python3 - <<'END HERE' >out after 2>err last", ["-", "after", "last"]],
    ["python3 - <<'END HERE' 2>&- last", ["-", "last"]],
  ] as const)(
    "keeps stdin and positional arguments in source order for %s",
    async (line, words) => {
      const source = `true && ${line}\nprint('λ')\nEND HERE`;
      const result = await explainShellCommand(source);
      expect(result.risks.map((risk) => risk.kind)).not.toContain("ambiguous-token-separator");
      const step = result.topLevelCommands[1]!;
      expect(step.argv).toEqual(["python3", ...words.map((word) => word.replaceAll("'", ""))]);
      expect(step.argvSource).toEqual(["python3", ...words]);
      expect(
        step.argvSpans?.map(({ startIndex, endIndex }) => source.slice(startIndex, endIndex)),
      ).toEqual(step.argvSource);
      expect(step.text).toBe(line);
      expect(source.slice(step.span.startIndex, step.span.endIndex)).toBe(line);
    },
  );

  it.each([
    ["cat - <<END", "END", "&&", "and", "cat -"],
    ["cat - <<'END | HERE'", "END | HERE", "&&", "and", "cat -"],
    ["cat - <<'printf done || HERE'", "printf done || HERE", "&&", "and", "cat -"],
    ["cat - <<END 2>&-", "END", "&&", "and", "cat -"],
    ["cat - <<END 2>&- other", "END", "&&", "and", "cat - <<END 2>&- other"],
    ["! cat - <<END 2>&1", "END", "||", "or", "cat -"],
  ])("finds the conditional after %s", async (header, marker, op, kind, text) => {
    const payload = `${header} ${op} printf done\nline\n${marker}`;
    for (const source of [payload, `bash -c "${payload}"`]) {
      const result = await explainShellCommand(source);
      const [receiver, next] = source === payload ? result.topLevelCommands : result.nestedCommands;
      expect(result.operators).toMatchObject([{ kind, fromCommandId: receiver?.id }]);
      expect(receiver?.text).toBe(text);
      expect(receiver?.argv).toEqual(text.endsWith("other") ? ["cat", "-", "other"] : ["cat", "-"]);
      expect(
        receiver?.argvSpans?.map((span) => source.slice(span.startIndex, span.endIndex)),
      ).toEqual(receiver?.argv);
      expect(next?.argv).toEqual(["printf", "done"]);
    }
  });

  it.each([
    [["other"], ["other"], "&&", "and"],
    [["first", "'two words'"], ["first", "two words"], "||", "or"],
    [["123"], ["123"], "&&", "and"],
    [["'o'ther"], ["other"], "&&", "and"],
  ] as const)(
    "keeps the heredoc receiver and both conditionals after %j",
    async (words, argv, op, kind) => {
      const receiver = `cat - <<END ${words.join(" ")}`;
      const source = `${receiver} && printf first ${op} printf second\nbody\nEND`;
      const result = await explainShellCommand(source);
      expect(result.ok).toBe(true);
      const [cat, first] = result.topLevelCommands;
      expect(result.topLevelCommands.map((step) => step.argv)).toEqual([
        ["cat", "-", ...argv],
        ["printf", "first"],
        ["printf", "second"],
      ]);
      expect(cat?.text).toBe(receiver);
      expect(cat?.argvSpans?.map((span) => source.slice(span.startIndex, span.endIndex))).toEqual([
        "cat",
        "-",
        ...words,
      ]);
      expect(result.operators).toMatchObject([
        { kind: "and", fromCommandId: cat?.id },
        { kind, fromCommandId: first?.id },
      ]);
    },
  );

  it.each(["&&", "||"])("keeps enclosing argument text across a heredoc before %s", async (op) => {
    const substitution = `$(cat - <<'END HERE' first 'two words' ${op} printf done\nline\nEND HERE\n)`;
    const word = `"${substitution}"`;
    const result = await explainShellCommand(`echo ${word}`);
    expect(result.ok).toBe(true);
    expect(result.topLevelCommands[0]).toMatchObject({
      argv: ["echo", substitution],
      argvSource: ["echo", word],
    });
    expectRisk(result.risks, { kind: "dynamic-argument", text: word });
    expect(result.nestedCommands.map((step) => step.argv)).toEqual([
      ["cat", "-", "first", "two words"],
      ["printf", "done"],
    ]);
  });

  it.each([
    ["<<true", "\\\\\nordinary", [], []],
    ["<<true", "\\\\\ntr\\\nx\nprintf done", [], []],
    ["<<true input", "\\\\\nordinary", ["input"], []],
    ["<<-true", "\\\n\tordinary", [], []],
    ["<<true", "\\\nline\\\n$(printf data)", [], [["printf", "data"]]],
    ["<<true", "\\\\\nline\\\n$(printf data)", [], [["printf", "data"]]],
  ] as const)(
    "keeps continued heredoc data out of the conditional for %s and %j",
    async (opener, data, args, nested) => {
      const source = `cat - ${opener} && printf suffix\n${data}\ntrue`;
      const result = await expectSourceRisk(
        source,
        { kind: "heredoc" },
        source.slice(source.indexOf("<<")),
      );
      expect(result.ok).toBe(true);
      expect(result.risks.map((risk) => risk.kind)).not.toContain("ambiguous-token-separator");
      expect(result.topLevelCommands).toMatchObject([
        { argv: ["cat", "-", ...args], text: args.length ? "cat - <<true input" : "cat -" },
        { argv: ["printf", "suffix"], text: "printf suffix" },
      ]);
      expect(result.nestedCommands.map((step) => step.argv)).toEqual(nested);
      for (const step of [...result.topLevelCommands, ...result.nestedCommands]) {
        expect(source.slice(step.span.startIndex, step.span.endIndex)).toBe(step.text);
        expect(step.argvSpans?.map((s) => source.slice(s.startIndex, s.endIndex))).toEqual(
          step.argv,
        );
      }
      expect(result.operators?.map((operator) => operator.kind)).toEqual(["and"]);
    },
  );

  it.each([
    ["cat -", "", "\\\\"],
    ["cat -", " && printf suffix", "\\\\"],
    ["cat -", " && printf suffix", "\\"],
    ["cat", " && printf suffix", "\\\\"],
    ["cat", " && printf suffix", "\\"],
  ])(
    "keeps the leading escape out of argv for %s <<EOF%s with first line %j",
    async (command, tail, escape) => {
      const payload = `echo one | cat | head\n${command} <<EOF${tail}\n${escape}\nordinary\nEOF`;
      const source = `bash -c '${payload}'`;
      const { nestedCommands, operators, risks } = await explainShellCommand(source);
      expect(nestedCommands.map((step) => step.argv)).toEqual([
        ["echo", "one"],
        ["cat"],
        ["head"],
        command.split(" "),
        ...(tail ? [["printf", "suffix"]] : []),
      ]);
      expect(operators?.map((op) => op.kind)).toEqual([
        "pipe",
        "pipe",
        "newline-sequence",
        ...(tail ? ["and"] : []),
      ]);
      expect(risks.map((risk) => risk.kind)).not.toContain("ambiguous-token-separator");
      const last = nestedCommands.at(-1)!;
      expect(source.slice(last.span.startIndex, last.span.endIndex)).toBe(
        tail ? "printf suffix" : command,
      );
    },
  );

  it.each([
    ["cat -<<EOF", "hello", "EOF"],
    ["cat - <<EOF", "EOF data\nnext", "EOF"],
    ["cat - <<'END λ'", "λ🦀", "END λ"],
    ["cat - <<EOF", "\\$PWD", "EOF"],
    ["cat - <<EOF", "wrapped\\\nline", "EOF"],
  ])("keeps heredoc bytes out of argv for %s and %s", async (line, data, marker) => {
    const source = `${line}\n${data}\n${marker}`;
    const result = await expectSourceRisk(
      source,
      { kind: "heredoc" },
      source.slice(source.indexOf("<<")),
    );
    expect(result.ok).toBe(true);
    expect(result.risks.map((risk) => risk.kind)).not.toContain("ambiguous-token-separator");
    expectCommand(result.topLevelCommands, ["cat", "-"]);
    expect(result.topLevelCommands[0]?.text).toBe("cat -");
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
    ["x=(one two); :", true],
    ["x=$HOME; :", true],
    ["x='$((y))'; :", true],
    ["x=$((y)) env", false],
    ["declare x=${y:z}", false],
  ])("marks standalone assignments regardless of literal syntax: %s", async (source, flagged) => {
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
    const source =
      "echo one | cat | head\ntrue && echo ok\n" +
      "$( ".repeat(11_000) +
      "echo hi" +
      " )".repeat(11_000);
    await expect(explainShellCommand(source)).rejects.toThrow(CommandExplanationWorkLimitError);
  });
});
