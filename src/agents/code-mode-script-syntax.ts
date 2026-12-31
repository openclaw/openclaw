import { parse, type Position, type Program } from "acorn";

type AcornSyntaxError = SyntaxError & { loc: Position; pos: number };

type CodeModeScriptParseResult =
  | { ok: true; program: Program }
  | { ok: false; message: string; line: number; column: number; endsEarly: boolean };

export const CODE_MODE_LINE_BREAK = /\r\n?|[\n\u2028\u2029]/u;

export function buildCodeModeScriptParseSource(code: string): {
  source: string;
  codeOffset: number;
} {
  const prefix = "(async () => {\n";
  return { source: `${prefix}${code}\n})`, codeOffset: prefix.length };
}

function readSyntaxError(error: unknown, lineOffset: number) {
  const syntaxError = error as AcornSyntaxError;
  return {
    failure: {
      ok: false as const,
      message: syntaxError.message.replace(/ \(\d+:\d+\)$/u, ""),
      line: syntaxError.loc.line - lineOffset,
      column: syntaxError.loc.column,
      endsEarly: false,
    },
    pos: syntaxError.pos,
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
    const { failure } = readSyntaxError(error, 1);
    if (failure.line <= code.split(CODE_MODE_LINE_BREAK).length) {
      return failure;
    }
    try {
      parse(code, {
        ecmaVersion: "latest",
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
      });
    } catch (directError) {
      const direct = readSyntaxError(directError, 0);
      if (direct.pos < code.length) {
        return direct.failure;
      }
      const lines = code.trimEnd().split(CODE_MODE_LINE_BREAK);
      return {
        ...direct.failure,
        line: lines.length,
        column: lines.at(-1)?.length ?? 0,
        endsEarly: true,
      };
    }
    return failure;
  }
}
