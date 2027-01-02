import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  MAX_DISPATCH_WRAPPER_DEPTH,
  hasDispatchEnvManipulation,
  unwrapKnownDispatchWrapperInvocation,
} from "./dispatch-wrapper-resolution.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import {
  hasFishAttachedCommandOption,
  hasFishInitCommandOption,
  hasPowerShellProfileStartupBeforeInlineCommand,
  hasPosixInteractiveStartupBeforeInlineCommand,
  hasPosixLoginProfileStartup,
  hasPosixLoginStartupBeforeInlineCommand,
  isPowerShellInlineEncodedCommandFlag,
  isPowerShellInlineFileCommandFlag,
  NUSHELL_INLINE_COMMAND_FLAGS,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
  resolvePowerShellInlineCommandMatch,
  trimShellBoundaryWhitespace,
} from "./shell-inline-command.js";

const POSIX_SHELL_WRAPPER_NAMES = [
  "ash",
  "bash",
  "csh",
  "dash",
  "elvish",
  "fish",
  "ksh",
  "mksh",
  "nu",
  "osh",
  "sh",
  "tcsh",
  "xonsh",
  "yash",
  "zsh",
] as const;
const POSIX_PARSEABLE_SHELL_WRAPPER_NAMES = [
  "ash",
  "bash",
  "dash",
  "fish",
  "ksh",
  "mksh",
  "sh",
  "yash",
  "zsh",
] as const;
const WINDOWS_CMD_WRAPPER_NAMES = ["cmd"] as const;
const POWERSHELL_WRAPPER_NAMES = ["powershell", "pwsh"] as const;
const SHELL_MULTIPLEXER_WRAPPER_NAMES = ["busybox", "toybox"] as const;
const NUSHELL_STARTUP_OPTIONS_WITH_VALUE = new Set([
  "--config",
  "--env-config",
  "--plugin-config",
  "--plugins",
]);
const OPAQUE_STARTUP_FILE_SHELL_WRAPPERS = new Set(["csh", "osh", "tcsh"]);
function withWindowsExeAliases(names: readonly string[]): string[] {
  return names.flatMap((name) => [name, `${name}.exe`]);
}

export const POSIX_SHELLS_WITH_PLUS_OPTIONS = new Set([
  "ash",
  "bash",
  "dash",
  "ksh",
  "mksh",
  "osh",
  "sh",
  "yash",
  "zsh",
]);

export const POSIX_SHELL_WRAPPERS = new Set(withWindowsExeAliases(POSIX_SHELL_WRAPPER_NAMES));
export const POSIX_PARSEABLE_SHELL_WRAPPERS = new Set(
  withWindowsExeAliases(POSIX_PARSEABLE_SHELL_WRAPPER_NAMES),
);
export const POWERSHELL_WRAPPERS = new Set(withWindowsExeAliases(POWERSHELL_WRAPPER_NAMES));

const POSIX_SHELL_WRAPPER_CANONICAL = new Set<string>(POSIX_SHELL_WRAPPER_NAMES);
const WINDOWS_CMD_WRAPPER_CANONICAL = new Set<string>(WINDOWS_CMD_WRAPPER_NAMES);
const POWERSHELL_WRAPPER_CANONICAL = new Set<string>(POWERSHELL_WRAPPER_NAMES);
const SHELL_MULTIPLEXER_WRAPPER_CANONICAL = new Set<string>(SHELL_MULTIPLEXER_WRAPPER_NAMES);
const SHELL_WRAPPER_CANONICAL = new Set<string>([
  ...POSIX_SHELL_WRAPPER_NAMES,
  ...WINDOWS_CMD_WRAPPER_NAMES,
  ...POWERSHELL_WRAPPER_NAMES,
]);

type ShellWrapperKind = "posix" | "cmd" | "powershell";

type ShellWrapperCommand = {
  isWrapper: boolean;
  command: string | null;
};

function resolveShellWrapperCandidate(
  inputArgv: string[],
  inspectEnv = false,
): {
  argv: string[];
  token0: string;
  hasEnvManipulation: boolean;
} | null {
  let argv = inputArgv;
  let hasEnvManipulation = false;
  for (let depth = 0; depth <= MAX_DISPATCH_WRAPPER_DEPTH; depth++) {
    const token0 = argv[0]?.trim();
    if (!token0) {
      return null;
    }
    const dispatch = unwrapKnownDispatchWrapperInvocation(argv);
    if (dispatch.kind === "unwrapped" && inspectEnv) {
      hasEnvManipulation ||= hasDispatchEnvManipulation(argv);
    }
    const wrapper =
      dispatch.kind === "not-wrapper" ? unwrapKnownShellMultiplexerInvocation(argv) : dispatch;
    if (wrapper.kind === "blocked") {
      return null;
    }
    if (wrapper.kind === "unwrapped") {
      argv = wrapper.argv;
      continue;
    }
    return { argv, token0, hasEnvManipulation };
  }
  return null;
}

function resolveShellWrapperPayload(
  argv: string[],
  inspectEnv = false,
): {
  argv: string[];
  wrapper: ShellWrapperKind;
  payload: string;
  baseExecutable: string;
  hasEnvManipulation: boolean;
} | null {
  const candidate = resolveShellWrapperCandidate(argv, inspectEnv);
  if (!candidate) {
    return null;
  }

  const baseExecutable = normalizeExecutableToken(candidate.token0);
  const wrapper = findShellWrapperKind(baseExecutable);
  if (!wrapper) {
    return null;
  }

  const payload = extractShellWrapperPayload(candidate.argv, wrapper, baseExecutable);
  if (!payload) {
    return null;
  }

  return { ...candidate, wrapper, payload, baseExecutable };
}

export function isShellWrapperExecutable(token: string): boolean {
  return SHELL_WRAPPER_CANONICAL.has(normalizeExecutableToken(token));
}

export function isShellWrapperInvocation(argv: string[]): boolean {
  const candidate = resolveShellWrapperCandidate(argv);
  return candidate ? isShellWrapperExecutable(candidate.token0) : false;
}

export function hasPosixShellStartupBeforeInlineCommand(argv: string[]): boolean {
  const candidate = resolveShellWrapperCandidate(argv);
  return Boolean(
    candidate &&
    POSIX_SHELL_WRAPPER_CANONICAL.has(normalizeExecutableToken(candidate.token0)) &&
    (hasPosixLoginStartupBeforeInlineCommand(candidate.argv, POSIX_INLINE_COMMAND_FLAGS) ||
      hasPosixInteractiveStartupBeforeInlineCommand(candidate.argv, POSIX_INLINE_COMMAND_FLAGS)),
  );
}

type ShellSegment = {
  argv: string[];
  resolution: {
    effectiveArgv?: string[];
    execution: { resolvedRealPath?: string };
    envCommand?: { argv: string[]; resolvedRealPath?: string };
  } | null;
};

export function hasSegmentLoginStartup(segment: ShellSegment): boolean {
  return hasPosixLoginStartup(resolveSegmentShell(segment).argv);
}

export function resolveSegmentShell({ argv, resolution }: ShellSegment) {
  const invocation = resolution?.envCommand?.argv ?? resolution?.effectiveArgv ?? argv;
  const selected = (resolution?.envCommand ?? resolution?.execution)?.resolvedRealPath;
  return selected &&
    POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(selected)) &&
    !POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(invocation[0] ?? ""))
    ? { argv: invocation.with(0, selected), alias: true }
    : { argv: invocation, alias: false };
}

export function hasPosixLoginStartup(argv: string[]): boolean {
  const candidate = resolveShellWrapperCandidate(argv);
  return Boolean(
    candidate &&
    POSIX_SHELL_WRAPPER_CANONICAL.has(normalizeExecutableToken(candidate.token0)) &&
    hasPosixLoginProfileStartup(candidate.argv) &&
    !hasPosixInteractiveStartupBeforeInlineCommand(candidate.argv, POSIX_INLINE_COMMAND_FLAGS),
  );
}

function findShellWrapperKind(baseExecutable: string): ShellWrapperKind | null {
  if (POSIX_SHELL_WRAPPER_CANONICAL.has(baseExecutable)) {
    return "posix";
  }
  if (WINDOWS_CMD_WRAPPER_CANONICAL.has(baseExecutable)) {
    return "cmd";
  }
  return POWERSHELL_WRAPPER_CANONICAL.has(baseExecutable) ? "powershell" : null;
}

type ShellMultiplexerUnwrapResult =
  | { kind: "not-wrapper" }
  | { kind: "blocked"; wrapper: string }
  | { kind: "unwrapped"; wrapper: string; argv: string[] };

export function unwrapKnownShellMultiplexerInvocation(
  argv: string[],
): ShellMultiplexerUnwrapResult {
  const token0 = argv[0]?.trim();
  if (!token0) {
    return { kind: "not-wrapper" };
  }
  const wrapper = normalizeExecutableToken(token0);
  if (!SHELL_MULTIPLEXER_WRAPPER_CANONICAL.has(wrapper)) {
    return { kind: "not-wrapper" };
  }

  let appletIndex = 1;
  if (argv[appletIndex]?.trim() === "--") {
    appletIndex += 1;
  }
  const applet = argv[appletIndex]?.trim();
  if (!applet || !isShellWrapperExecutable(applet)) {
    return { kind: "blocked", wrapper };
  }

  return { kind: "unwrapped", wrapper, argv: argv.slice(appletIndex) };
}

function extractPosixShellInlineCommand(argv: string[], baseExecutable: string): string | null {
  if (OPAQUE_STARTUP_FILE_SHELL_WRAPPERS.has(baseExecutable)) {
    return null;
  }
  if (baseExecutable === "nu") {
    if (hasNushellStartupOptionBeforeInlineCommand(argv)) {
      return null;
    }
    const attached = extractNushellAttachedInlineCommand(argv);
    if (attached !== null) {
      return attached.trim() || null;
    }
    return (
      resolveInlineCommandMatch(argv, NUSHELL_INLINE_COMMAND_FLAGS, {
        allowCombinedC: true,
      }).command?.trim() || null
    );
  }
  return resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, { allowCombinedC: true })
    .command;
}

function hasNushellStartupOptionBeforeInlineCommand(argv: string[]): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = normalizeLowercaseStringOrEmpty(argv[i]);
    if (!token || token === "--") {
      return false;
    }
    if (isNushellInlineCommandBoundary(token)) {
      return false;
    }
    for (const option of NUSHELL_STARTUP_OPTIONS_WITH_VALUE) {
      if (token === option || token.startsWith(`${option}=`)) {
        return true;
      }
    }
  }
  return false;
}

function extractNushellAttachedInlineCommand(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]?.trim() ?? "";
    if (!arg || arg === "--") {
      return null;
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex === -1) {
      continue;
    }
    const flag = normalizeLowercaseStringOrEmpty(arg.slice(0, equalsIndex));
    if (flag.startsWith("--") && NUSHELL_INLINE_COMMAND_FLAGS.has(flag)) {
      return arg.slice(equalsIndex + 1);
    }
  }
  return null;
}

function isNushellInlineCommandBoundary(arg: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(arg);
  if (NUSHELL_INLINE_COMMAND_FLAGS.has(normalized)) {
    return true;
  }
  const equalsIndex = normalized.indexOf("=");
  if (equalsIndex === -1) {
    return false;
  }
  const flag = normalized.slice(0, equalsIndex);
  return flag.startsWith("--") && NUSHELL_INLINE_COMMAND_FLAGS.has(flag);
}

function extractCmdInlineCommand(argv: string[]): string | null {
  const idx = argv.findIndex((item) => {
    const token = normalizeLowercaseStringOrEmpty(item);
    return token === "/c" || token === "/k" || token === "-c" || token === "-k";
  });
  if (idx === -1) {
    return null;
  }
  const cmd = argv
    .slice(idx + 1)
    .join(" ")
    .trim();
  return cmd.length > 0 ? cmd : null;
}

function hasCmdUnreviewedStartupBeforeInlineCommand(argv: string[]): boolean {
  let autoRunDisabled = false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = normalizeLowercaseStringOrEmpty(argv[index]);
    if (!token) {
      continue;
    }
    if (token === "/d") {
      autoRunDisabled = true;
      continue;
    }
    if (token === "/k") {
      return true;
    }
    if (token === "/c") {
      return !autoRunDisabled || !argv.slice(index + 1).some((value) => value.trim().length > 0);
    }
    if (
      token === "/s" ||
      token === "/q" ||
      token === "/a" ||
      token === "/u" ||
      /^\/t:[\da-f]{1,2}$/u.test(token) ||
      token === "/e:on" ||
      token === "/e:off" ||
      token === "/f:on" ||
      token === "/f:off" ||
      token === "/v:on" ||
      token === "/v:off"
    ) {
      continue;
    }
    return true;
  }
  return true;
}

function extractShellWrapperPayload(
  argv: string[],
  kind: ShellWrapperKind,
  baseExecutable: string,
): string | null {
  if (kind === "posix") {
    return extractPosixShellInlineCommand(argv, baseExecutable);
  }
  if (kind === "cmd") {
    return extractCmdInlineCommand(argv);
  }
  return resolvePowerShellInlineCommandMatch(argv).command;
}

function isLegacyShLoginInlineForm(argv: string[], baseExecutable: string): boolean {
  return baseExecutable === "sh" && argv[1]?.trim() === "-lc";
}

export function formatExecCommand(argv: string[]): string {
  return argv
    .map((arg) => {
      if (arg.length === 0) {
        return '""';
      }
      return /\s|"/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
    })
    .join(" ");
}

function startupWrapperRequiresFullArgv(params: {
  argv: string[];
  kind: ShellWrapperKind;
  baseExecutable: string;
  includeLegacyLoginInlineForm: boolean;
}): boolean {
  if (params.kind !== "posix") {
    return false;
  }
  if (params.baseExecutable === "fish" && hasFishInitCommandOption(params.argv)) {
    return true;
  }
  if (params.baseExecutable === "nu") {
    return hasNushellStartupBeforeInlineCommand(params.argv);
  }
  if (
    POSIX_SHELL_WRAPPER_CANONICAL.has(params.baseExecutable) &&
    hasPosixLoginStartupBeforeInlineCommand(params.argv, POSIX_INLINE_COMMAND_FLAGS)
  ) {
    return (
      params.includeLegacyLoginInlineForm ||
      !isLegacyShLoginInlineForm(params.argv, params.baseExecutable)
    );
  }
  return hasPosixInteractiveStartupBeforeInlineCommand(params.argv, POSIX_INLINE_COMMAND_FLAGS);
}

function hasNushellStartupBeforeInlineCommand(argv: string[]): boolean {
  let sawStartupMode = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]?.trim() ?? "";
    if (!arg || arg === "--") {
      return false;
    }
    const normalized = normalizeLowercaseStringOrEmpty(arg);
    if (
      normalized === "--login" ||
      normalized === "--interactive" ||
      (normalized.startsWith("-") &&
        !normalized.startsWith("--") &&
        /[li]/.test(normalized.slice(1)))
    ) {
      sawStartupMode = true;
    }
    if (isNushellInlineCommandBoundary(arg)) {
      return sawStartupMode;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) {
      return false;
    }
  }
  return false;
}

export function hasEnvManipulationBeforeShellWrapper(argv: string[]): boolean {
  return resolveShellWrapperPayload(argv, true)?.hasEnvManipulation ?? false;
}

export function normalizeShellCommandText(executable: string, value: string): string {
  return POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(executable))
    ? trimShellBoundaryWhitespace(value)
    : value.trim();
}

export function extractShellWrapperCommand(
  argv: string[],
  rawCommandInput?: string | null,
): ShellWrapperCommand {
  const candidate = resolveShellWrapperPayload(argv);
  if (!candidate) {
    return { isWrapper: false, command: null };
  }
  const { baseExecutable, wrapper, payload } = candidate;
  if (
    wrapper === "posix" &&
    baseExecutable === "fish" &&
    hasFishAttachedCommandOption(candidate.argv)
  ) {
    return { isWrapper: true, command: null };
  }
  const rawCommand = rawCommandInput && normalizeShellCommandText(baseExecutable, rawCommandInput);
  const rawMatchesPayload = rawCommand === normalizeShellCommandText(baseExecutable, payload);
  const rawMatchesCanonicalArgv = rawCommand === formatExecCommand(candidate.argv);
  const allowLegacyShLoginPayloadBinding =
    isLegacyShLoginInlineForm(candidate.argv, baseExecutable) &&
    (rawMatchesPayload || rawMatchesCanonicalArgv);
  if (
    startupWrapperRequiresFullArgv({
      argv: candidate.argv,
      kind: wrapper,
      baseExecutable,
      includeLegacyLoginInlineForm: !allowLegacyShLoginPayloadBinding,
    })
  ) {
    return { isWrapper: true, command: null };
  }

  return {
    isWrapper: true,
    command: !rawCommand || rawMatchesPayload || rawMatchesCanonicalArgv ? payload : rawCommand,
  };
}

export function resolveShellWrapperTransportArgv(argv: string[]): string[] | null {
  return resolveShellWrapperPayload(argv)?.argv ?? null;
}

export function extractShellWrapperInlineCommand(argv: string[]): string | null {
  return resolveShellWrapperPayload(argv)?.payload ?? null;
}

export function extractBindableShellWrapperInlineCommand(
  argv: string[],
  rawCommand?: string | null,
): string | null {
  return extractShellWrapperCommand(argv, rawCommand).command;
}

export function isBlockedShellWrapperCommand(argv: string[], rawCommand?: string | null): boolean {
  const candidate = resolveShellWrapperCandidate(argv);
  if (!candidate) {
    return false;
  }
  const baseExecutable = normalizeExecutableToken(candidate.token0);
  const wrapper = findShellWrapperKind(baseExecutable);
  if (!wrapper) {
    return false;
  }
  if (wrapper === "cmd" && hasCmdUnreviewedStartupBeforeInlineCommand(candidate.argv)) {
    return true;
  }
  if (wrapper === "powershell") {
    const { command, valueTokenIndex } = resolvePowerShellInlineCommandMatch(candidate.argv);
    if (
      hasPowerShellProfileStartupBeforeInlineCommand(candidate.argv, valueTokenIndex) ||
      (valueTokenIndex !== null &&
        (command === "-" ||
          isPowerShellInlineEncodedCommandFlag(candidate.argv[valueTokenIndex - 1] ?? "") ||
          isPowerShellInlineFileCommandFlag(candidate.argv[valueTokenIndex - 1] ?? "")))
    ) {
      return true;
    }
  }
  if (wrapper === "posix") {
    if (
      (baseExecutable === "fish" && hasFishInitCommandOption(candidate.argv)) ||
      (baseExecutable === "nu" && hasNushellStartupOptionBeforeInlineCommand(candidate.argv))
    ) {
      return true;
    }
  }
  if (wrapper === "posix" && OPAQUE_STARTUP_FILE_SHELL_WRAPPERS.has(baseExecutable)) {
    return true;
  }
  const extracted = extractShellWrapperCommand(argv, rawCommand);
  return extracted.isWrapper && extracted.command === null;
}
