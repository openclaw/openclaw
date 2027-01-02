import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ExecCommandAnalysis, ExecCommandSegment } from "./exec-command-analysis-types.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { buildNodeShellCommand } from "./node-shell.js";
import { resolvePowerShellInvocation } from "./shell-inline-command.js";
import { formatExecCommand } from "./shell-wrapper-resolution.js";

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
const POWERSHELL_INVOKE_PATTERNS = [
  { quote: '"', body: '[^"]*(?:""[^"]*)*' },
  { quote: "'", body: "[^']*(?:''[^']*)*" },
  { quote: "", body: "[^\"']+" },
].map(({ quote, body }) => ({
  quote,
  pattern: new RegExp(`${POWERSHELL_INVOKE_PREFIX}${quote}(${body})${quote}$`, "is"),
}));

const POWERSHELL_CALL_OPERATOR = /^&\s+(.+)$/s;

export function isDirectWindowsShellPayload(command: string): boolean {
  const source = command.trim();
  return (
    stripWindowsShellWrapper(source) === (source.match(POWERSHELL_CALL_OPERATOR)?.[1] ?? source)
  );
}

export function isLiteralWindowsDispatch(
  command: string,
  segment: ExecCommandSegment,
  transport?: string[],
): boolean {
  const { argv, resolution } = segment;
  if (
    !resolution?.dispatch ||
    resolution.policyBlocked ||
    (transport && !isNodeCmdTransport(transport, command)) ||
    formatExecCommand(argv) !== command
  ) {
    return false;
  }
  const receiver = resolution.effectiveArgv;
  return argv.every((arg, index) => {
    if (/^[a-zA-Z0-9_./:\\=-]*$/u.test(arg)) {
      return true;
    }
    return Boolean(
      transport &&
      receiver &&
      index === argv.length - receiver.length &&
      arg === receiver[0] &&
      /^(?:[a-z]:)?[\\/][a-z0-9_.\\/ -]+[\\/]pwsh\.exe$/iu.test(arg) &&
      receiver[1]?.toLowerCase() === "-noprofile" &&
      receiver[2]?.toLowerCase() === "-file",
    );
  });
}

export function isNodeCmdTransport(argv: string[], command: string): boolean {
  const transport = buildNodeShellCommand(command, "win32");
  return argv.length === transport.length && transport.every((arg, index) => argv[index] === arg);
}

function stripWindowsShellWrapperOnce(command: string): string {
  const psCallMatch = command.match(POWERSHELL_CALL_OPERATOR);
  if (psCallMatch?.[1]) {
    return psCallMatch[1];
  }

  if (findWindowsUnsupportedToken(command)) {
    return command;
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
