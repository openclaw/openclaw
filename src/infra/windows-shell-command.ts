import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ExecCommandAnalysis } from "./exec-command-analysis-types.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { resolvePowerShellInvocation } from "./shell-inline-command.js";

const WINDOWS_UNSUPPORTED_TOKENS = new Set([
  "&",
  "|",
  "<",
  ">",
  ";",
  "^",
  "(",
  ")",
  "%",
  "!",
  "`",
  "\n",
  "\r",
]);

const WINDOWS_ALWAYS_UNSAFE_TOKENS = new Set(["\n", "\r", "%", "`"]);

function findWindowsUnsupportedToken(command: string): string | null {
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "$") {
      const next = command[i + 1];
      if (next !== undefined && /[A-Za-z_{(?$]/.test(next)) {
        return "$";
      }
      continue;
    }
    if (WINDOWS_UNSUPPORTED_TOKENS.has(ch)) {
      if (inDouble && !WINDOWS_ALWAYS_UNSAFE_TOKENS.has(ch)) {
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        return "newline";
      }
      return ch;
    }
  }
  return null;
}

function tokenizeWindowsSegment(segment: string) {
  const tokens: string[] = [];
  let cmdLiteral = true;
  let buf = "";
  let quote: '"' | "'" | undefined;
  let wasQuoted = false;

  const pushToken = () => {
    if (buf.length > 0 || wasQuoted) {
      tokens.push(buf);
      buf = "";
    }
    wasQuoted = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment.charAt(i);
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      if (ch === "'" || segment[i - 1] === "\\" || (quote && segment[i + 1] === '"')) {
        cmdLiteral = false;
      }
      if (quote === "'" && segment[i + 1] === "'") {
        buf += "'";
        i += 1;
        continue;
      }
      if (!quote) {
        wasQuoted = true;
      }
      quote = quote ? undefined : ch;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (ch !== " " && ch !== "\t") {
        cmdLiteral = false;
      }
      pushToken();
      continue;
    }
    buf += ch;
  }

  if (quote) {
    return null;
  }
  pushToken();
  return tokens.length > 0 ? { argv: tokens, cmdLiteral } : null;
}

function stripWindowsShellWrapper(command: string): string {
  const maxDepth = 5;
  let result = command;
  for (let i = 0; i < maxDepth; i++) {
    const previous = result;
    result = stripWindowsShellWrapperOnce(result.trim());
    if (result === previous) {
      break;
    }
  }
  return result;
}

const POWERSHELL_FLAGS =
  /(?:-(?!c(?:ommand)?\b|-command\b)\w+(?:\s+(?!-)(?:"[^"]*(?:""[^"]*)*"|'[^']*(?:''[^']*)*'|\S+))?\s+)*/i
    .source;
const POWERSHELL_INVOKE_PREFIX = `^(?:powershell|pwsh)(?:\\.exe)?\\s+${POWERSHELL_FLAGS}(?:-command|-c|--command)\\s+`;
const POWERSHELL_INVOKE_PATTERNS = ['"', "'", ""].map((quote) => ({
  quote,
  pattern: new RegExp(`${POWERSHELL_INVOKE_PREFIX}${quote}(.+)${quote}$`, "is"),
}));

function stripWindowsShellWrapperOnce(command: string): string {
  const psCallMatch = command.match(/^&\s+(.+)$/s);
  if (psCallMatch?.[1]) {
    return psCallMatch[1];
  }

  for (const { quote, pattern } of POWERSHELL_INVOKE_PATTERNS) {
    const match = command.match(pattern);
    if (match?.[1]) {
      if (
        resolvePowerShellInvocation(tokenizeWindowsSegment(command)?.argv ?? [], "win32")?.kind !==
        "inline"
      ) {
        return command;
      }
      return quote ? match[1].replaceAll(quote + quote, quote) : match[1];
    }
  }
  return command;
}

export async function analyzeWindowsShellCommand(params: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): Promise<ExecCommandAnalysis> {
  const effective = stripWindowsShellWrapper(params.command.trim());
  const unsupported = findWindowsUnsupportedToken(effective);
  if (unsupported) {
    return {
      ok: false,
      reason: `unsupported windows shell token: ${unsupported}`,
      segments: [],
    };
  }
  const parsed = tokenizeWindowsSegment(effective);
  if (!parsed) {
    return { ok: false, reason: "unable to parse windows command", segments: [] };
  }
  const { argv, cmdLiteral } = parsed;
  const resolution = await resolveCommandResolutionFromArgv(
    argv,
    params.cwd,
    params.env,
    (params.platform ?? undefined) as NodeJS.Platform | undefined,
  );
  if (
    resolution &&
    (!cmdLiteral || effective !== params.command.trim()) &&
    resolvePowerShellInvocation(resolution.effectiveArgv ?? argv, "win32")?.kind === "file"
  ) {
    resolution.policyBlocked = true;
  }
  return { ok: true, segments: [{ raw: params.command, argv, resolution }] };
}

export function isWindowsPlatform(platform?: string | null): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(platform ?? process.platform);
  return normalized.startsWith("win");
}

export function windowsEscapeArg(value: string): { ok: true; escaped: string } | { ok: false } {
  if (value === "") {
    return { ok: true, escaped: '""' };
  }
  const escaped = value.replace(/"/g, '""');
  if (findWindowsUnsupportedToken(`"${escaped}"`)) {
    return { ok: false };
  }
  if (/^[a-zA-Z0-9_./:~\\=-]+$/.test(value)) {
    return { ok: true, escaped: value };
  }
  return { ok: true, escaped: `"${escaped}"` };
}

type ShellSegmentRenderResult = { ok: true; rendered: string } | { ok: false; reason: string };

type RebuiltShellCommandResult = {
  ok: boolean;
  command?: string;
  reason?: string;
  segmentCount?: number;
};

export function rebuildWindowsShellCommandFromSource(params: {
  command: string;
  renderSegment: (rawSegment: string, segmentIndex: number) => ShellSegmentRenderResult;
}): RebuiltShellCommandResult {
  const source = stripWindowsShellWrapper(params.command.trim());
  if (!source) {
    return { ok: false, reason: "empty command" };
  }
  const unsupported = findWindowsUnsupportedToken(source);
  if (unsupported) {
    return { ok: false, reason: `unsupported windows shell token: ${unsupported}` };
  }
  const rendered = params.renderSegment(source, 0);
  if (!rendered.ok) {
    return { ok: false, reason: rendered.reason };
  }
  return { ok: true, command: `& ${rendered.rendered}`, segmentCount: 1 };
}
