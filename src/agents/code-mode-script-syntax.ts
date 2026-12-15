import { lineBreak, parse, type Position, type Program } from "acorn";

type AcornSyntaxError = SyntaxError & { loc: Position; pos: number };

type CodeModeScriptParseResult =
  | { ok: true; program: Program }
  | { ok: false; message: string; line: number; column: number; endsEarly: boolean };

export function buildCodeModeScriptParseSource(code: string): {
  source: string;
  codeOffset: number;
} {
  const prefix = "(async () => {\n";
  return { source: `${prefix}${code}\n})`, codeOffset: prefix.length };
}

function syntaxFailure(error: unknown, lineOffset: number, endsEarly = false) {
  const syntaxError = error as AcornSyntaxError;
  return {
    ok: false as const,
    message: syntaxError.message.replace(/ \(\d+:\d+\)$/u, ""),
    line: syntaxError.loc.line - lineOffset,
    column: syntaxError.loc.column,
    endsEarly,
  };
}

export function parseCodeModeScriptSyntax(code: string): CodeModeScriptParseResult {
  const { source } = buildCodeModeScriptParseSource(code);
  try {
    return {
      ok: true,
      program: parse(source, { ecmaVersion: "latest" }),
    };
  } catch (error) {
    const failure = syntaxFailure(error, 1);
    if (failure.line <= code.split(lineBreak).length) {
      return failure;
    }
    try {
      parse(code, {
        ecmaVersion: "latest",
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
      });
    } catch (direct) {
      if ((direct as AcornSyntaxError).pos < code.length) {
        return syntaxFailure(direct, 0);
      }
      const lines = code.trimEnd().split(lineBreak);
      return {
        ...syntaxFailure(direct, 0, true),
        line: lines.length,
        column: lines.at(-1)?.length ?? 0,
      };
    }
    return failure;
  }
}
