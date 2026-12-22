import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveExecutionTargetResolution,
  type ExecCommandSegment,
} from "./exec-approvals-analysis.js";
import {
  isShellWrapperExecutable,
  normalizeExecutableToken,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POSIX_SHELL_WRAPPERS,
  POWERSHELL_WRAPPERS,
} from "./exec-wrapper-resolution.js";
import { expandHomePrefix } from "./home-dir.js";
import {
  advancePosixInlineOptionScan,
  POSIX_INLINE_COMMAND_FLAGS,
} from "./shell-inline-command.js";
import { POSIX_SHELLS_WITH_PLUS_OPTIONS } from "./shell-wrapper-resolution.js";
function hasSegmentExecutableMatch(
  segment: ExecCommandSegment,
  predicate: (token: string) => boolean,
): boolean {
  const execution = resolveExecutionTargetResolution(segment.resolution);
  const candidates = [execution?.executableName, execution?.rawExecutable, segment.argv[0]];
  return candidates.some((candidate) => {
    const trimmed = normalizeOptionalString(candidate);
    return trimmed ? predicate(trimmed) : false;
  });
}

export function isShellWrapperSegment(segment: ExecCommandSegment): boolean {
  return hasSegmentExecutableMatch(segment, isShellWrapperExecutable);
}

export function isOpaquePosixShellWrapperSegment(segment: ExecCommandSegment): boolean {
  return hasSegmentExecutableMatch(segment, (token) => {
    const wrapper = normalizeExecutableToken(token);
    return POSIX_SHELL_WRAPPERS.has(wrapper) && !POSIX_PARSEABLE_SHELL_WRAPPERS.has(wrapper);
  });
}

const SHELL_WRAPPER_OPTIONS_WITH_VALUE = new Set(["-c", "--command", "-o", "-O", "+O", "+o"]);

const SHELL_WRAPPER_DISQUALIFYING_SCRIPT_OPTIONS = [
  "--rcfile",
  "--init-file",
  "--startup-file",
] as const;

function hasDisqualifyingShellWrapperScriptOption(token: string): boolean {
  return SHELL_WRAPPER_DISQUALIFYING_SCRIPT_OPTIONS.some(
    (option) => token === option || token.startsWith(`${option}=`),
  );
}

const POWERSHELL_OPTIONS_WITH_VALUE_RE =
  /^-(?:executionpolicy|ep|windowstyle|w|workingdirectory|wd|inputformat|outputformat|settingsfile|configurationfile|version|v|psconsolefile|pscf|encodedcommand|en|enc|encodedarguments|ea)$/i;

export function resolveShellWrapperScriptCandidatePath(params: {
  segment: ExecCommandSegment;
  absoluteOnly?: boolean;
  cwd?: string;
}): string | undefined {
  if (!isShellWrapperSegment(params.segment) || isOpaquePosixShellWrapperSegment(params.segment)) {
    return undefined;
  }

  const argv = params.segment.argv;
  if (!Array.isArray(argv) || argv.length < 2) {
    return undefined;
  }

  const wrapperName = normalizeExecutableToken(argv[0] ?? "");
  const isPowerShell = POWERSHELL_WRAPPERS.has(wrapperName);
  const supportsPosixPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(wrapperName);

  let idx = 1;
  while (idx < argv.length) {
    const token = argv[idx]?.trim() ?? "";
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      idx += 1;
      break;
    }
    if (!isPowerShell && POSIX_INLINE_COMMAND_FLAGS.has(token)) {
      return undefined;
    }
    if (!isPowerShell && /^-[^-]*c[^-]*$/i.test(token)) {
      return undefined;
    }
    if (token === "-s" || (!isPowerShell && /^-[^-]*s[^-]*$/i.test(token))) {
      return undefined;
    }
    if (hasDisqualifyingShellWrapperScriptOption(token)) {
      return undefined;
    }
    // fish runs `+x` as the script and `-f`/`-o` take attached values; do not model its options.
    if (wrapperName === "fish" && (token.startsWith("-") || token.startsWith("+"))) {
      return undefined;
    }
    if (
      isPowerShell &&
      (SHELL_WRAPPER_OPTIONS_WITH_VALUE.has(token) || POWERSHELL_OPTIONS_WITH_VALUE_RE.test(token))
    ) {
      idx += 2;
      continue;
    }
    if (
      !isPowerShell &&
      (token.startsWith("-") || (supportsPosixPlusOptions && token.startsWith("+")))
    ) {
      idx += advancePosixInlineOptionScan(token, wrapperName);
      continue;
    }
    if (token.startsWith("-") || token.startsWith("+")) {
      idx += 1;
      continue;
    }
    break;
  }

  const scriptToken = argv[idx]?.trim();
  if (!scriptToken || (params.absoluteOnly && scriptToken !== argv[idx])) {
    return undefined;
  }
  if (path.isAbsolute(scriptToken)) {
    return scriptToken;
  }

  if (params.absoluteOnly) {
    return undefined;
  }
  const expanded = scriptToken.startsWith("~") ? expandHomePrefix(scriptToken) : scriptToken;
  const base = params.cwd && params.cwd.trim().length > 0 ? params.cwd : process.cwd();
  return path.resolve(base, expanded);
}
