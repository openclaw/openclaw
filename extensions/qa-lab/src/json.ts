import {
  isRecord as isJsonRecord,
  truncateUtf16Safe,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export function safeParseQaJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

const ANSI_ESCAPE_PATTERN = new RegExp(String.raw`\x1B\[[0-?]*[ -/]*[@-~]`, "g");

function parseBalancedJsonPayloadStart(text: string) {
  // Candidates have already been restricted to lines starting with { or [.
  const stack = [text[0] === "{" ? "}" : "]"];
  let inString = false;
  let escaping = false;
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaping) {
        escaping = false;
      } else if (char === "\\") {
        escaping = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      stack.push(char === "{" ? "}" : "]");
    } else if (char === "}" || char === "]") {
      if (stack.pop() !== char) {
        return undefined;
      }
      if (stack.length === 0) {
        try {
          return JSON.parse(text.slice(0, index + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function isStructuredDiagnosticJson(value: unknown) {
  if (!isJsonRecord(value)) {
    return false;
  }
  const level = value.level ?? value.logLevel ?? value.severity;
  if (typeof level !== "string") {
    return false;
  }
  return (
    typeof value.message === "string" ||
    typeof value.msg === "string" ||
    typeof value.time === "string" ||
    typeof value.timestamp === "string"
  );
}

export function parseQaCliJsonOutput(text: string, args: readonly string[]) {
  const cleaned = text.replace(ANSI_ESCAPE_PATTERN, "").trim();
  if (!cleaned) {
    return {};
  }
  try {
    return JSON.parse(cleaned) as unknown;
  } catch {
    // Some startup repair logs are emitted on stdout before command JSON.
    const lines = cleaned.split(/\r?\n/);
    const candidates: unknown[] = [];
    for (const [index, line] of lines.entries()) {
      const candidate = line.trimStart();
      if (candidate !== line || (!candidate.startsWith("{") && !candidate.startsWith("["))) {
        continue;
      }
      const jsonTail = lines.slice(index).join("\n");
      const balanced = parseBalancedJsonPayloadStart(jsonTail);
      if (balanced !== undefined) {
        candidates.push(balanced);
      }
    }
    const expectedPayload = candidates.find((value) => {
      if (!args.includes("--json") || args[0] !== "memory") {
        return false;
      }
      if (args[1] === "search") {
        return isJsonRecord(value) && Array.isArray(value.results);
      }
      return (
        args[1] === "status" &&
        (Array.isArray(value) ||
          (isJsonRecord(value) && value.command === "memory" && value.subcommand === "status"))
      );
    });
    if (expectedPayload !== undefined) {
      return expectedPayload;
    }
    if (candidates.length > 0) {
      const payload = candidates.findLast((value) => !isStructuredDiagnosticJson(value));
      return payload !== undefined ? payload : candidates.at(-1);
    }

    // Keep a line-oriented fallback for compact payloads followed by diagnostics.
    for (const line of lines.toReversed()) {
      const candidate = line.trim();
      if (!candidate.startsWith("{") && !candidate.startsWith("[")) {
        continue;
      }
      try {
        return JSON.parse(candidate) as unknown;
      } catch {
        // Keep looking for the actual payload line.
      }
    }
    throw new Error(`qa cli returned non-JSON stdout: ${truncateUtf16Safe(cleaned, 240)}`);
  }
}
