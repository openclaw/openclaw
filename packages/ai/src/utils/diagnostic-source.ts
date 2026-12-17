import { expectDefined } from "@openclaw/normalization-core";

const DIAGNOSTIC_FIELD_SEPARATOR_RE = /[^a-z0-9]/g;
const SYMBOLIC_TOKENIZER_VALUES: Readonly<Record<string, string>> = {
  padtoken: "<pad>",
  bostoken: "<bos>",
  eostoken: "<eos>",
  unktoken: "<unk>",
};
const SOURCE_TYPE_REFERENCE = String.raw`(?:int|float|str|bool|bytes|None|(?:np|numpy)\.ndarray)`;
const SOURCE_ANNOTATION_VALUE_RE = new RegExp(
  String.raw`^${SOURCE_TYPE_REFERENCE}(?:[ \t]*,[ \t]*[A-Za-z_]\w*[ \t]*:[ \t]*${SOURCE_TYPE_REFERENCE})*[ \t]*,?[ \t]*(?:\)[ \t]*(?:->[ \t]*${SOURCE_TYPE_REFERENCE})?[ \t]*:)?[ \t]*$`,
  "u",
);
const normalizedDiagnosticFieldNames = new Map<string, string>();
const NORMALIZED_DIAGNOSTIC_FIELD_NAMES_MAX_ENTRIES = 4_096;

export function normalizeDiagnosticFieldName(value: string): string {
  let normalized = normalizedDiagnosticFieldNames.get(value);
  if (normalized === undefined) {
    normalized = value.toLowerCase().replaceAll(DIAGNOSTIC_FIELD_SEPARATOR_RE, "");
    if (normalizedDiagnosticFieldNames.size >= NORMALIZED_DIAGNOSTIC_FIELD_NAMES_MAX_ENTRIES) {
      normalizedDiagnosticFieldNames.clear();
    }
    normalizedDiagnosticFieldNames.set(value, normalized);
  }
  return normalized;
}

export function isSymbolicTokenizerValue(name: string, value: unknown): boolean {
  return (
    typeof value === "string" &&
    SYMBOLIC_TOKENIZER_VALUES[normalizeDiagnosticFieldName(name)] === value
  );
}

type SourceLineContext = {
  start: number;
  parentAllowsAnnotation: boolean;
  parentOpensMapping: boolean;
  parameterStart: number;
  parameterEnd: number;
  firstMappingOpener: number;
};

function sourceLineContexts(text: string): SourceLineContext[] {
  const lines: SourceLineContext[] = [];
  const stack: Array<{ indentation: number; allowsAnnotation: boolean; opensMapping: boolean }> =
    [];
  let offset = 0;
  for (const original of text.split("\n")) {
    const line = original.replace(/\r$/u, "");
    const content = line.trim();
    const indentation = line.length - line.trimStart().length;
    if (content) {
      while ((stack.at(-1)?.indentation ?? -1) >= indentation) {
        stack.pop();
      }
    }
    const parent = stack.at(-1);
    const parameters = /^[ \t]*(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*\(/u.exec(line);
    const parameterStart = parameters ? parameters[0].length : -1;
    const closing = parameterStart < 0 ? -1 : line.indexOf(")", parameterStart);
    const mapping = /^[ \t]*(?:return\b|[A-Za-z_][\w.]*[ \t]*=)[^\r\n]*?[[{]/u.exec(line);
    lines.push({
      start: offset,
      parentAllowsAnnotation: parent?.allowsAnnotation ?? false,
      parentOpensMapping: parent?.opensMapping ?? false,
      parameterStart,
      parameterEnd: closing < 0 ? line.length : closing,
      firstMappingOpener: mapping ? mapping[0].length - 1 : Number.POSITIVE_INFINITY,
    });
    if (content) {
      stack.push({
        indentation,
        allowsAnnotation:
          /^[ \t]*(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*\([^)]*$/u.test(line) ||
          /^[ \t]*class[ \t]+[A-Za-z_]\w*\((?:typing\.)?NamedTuple\):[ \t]*$/u.test(line),
        opensMapping: /^[ \t]*(?:return\b|[A-Za-z_][\w.]*[ \t]*=)[ \t]*[[{][ \t]*$/u.test(line),
      });
    }
    offset += original.length + 1;
  }
  return lines;
}

function isSourceCredentialValue(
  text: string,
  offset: number,
  raw: string,
  lineAt: (text: string, offset: number) => SourceLineContext,
): boolean {
  const annotation = SOURCE_ANNOTATION_VALUE_RE.test(raw);
  const mapping =
    raw.trim() === "(" || /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\[[A-Za-z_]\w*\][ \t]*$/u.test(raw);
  if (!annotation && !mapping) {
    return false;
  }
  const line = lineAt(text, offset);
  const column = offset - line.start;
  return (
    (annotation &&
      (line.parentAllowsAnnotation ||
        (line.parameterStart >= 0 &&
          column >= line.parameterStart &&
          column <= line.parameterEnd))) ||
    (mapping && (line.parentOpensMapping || line.firstMappingOpener < column))
  );
}

// Callers supply a colon field's key offset, preserving its declaration or mapping context.
export function createDiagnosticSourceValuePredicate() {
  let sourceContext: { text: string; lines: SourceLineContext[] } | undefined;
  const lineAt = (text: string, offset: number) => {
    if (sourceContext?.text !== text) {
      sourceContext = { text, lines: sourceLineContexts(text) };
    }
    const lines = sourceContext.lines;
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (expectDefined(lines[middle], "source line").start <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return expectDefined(lines[low], "source line");
  };
  return (text: string, offset: number, raw: string) =>
    isSourceCredentialValue(text, offset, raw, lineAt);
}
