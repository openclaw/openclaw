import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { extractEnvAssignmentKeysFromDispatchWrappers } from "./dispatch-wrapper-resolution.js";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  advancePosixInlineOptionScan,
  createPosixShellOptionNormalizer,
  isShellScriptOptionTerminator,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "./shell-inline-command.js";
import {
  POSIX_SHELL_WRAPPERS,
  POSIX_SHELLS_WITH_PLUS_OPTIONS,
} from "./shell-wrapper-resolution.js";

const POSIX_SHELL_CODE_LOADING_OPTIONS = new Set(["--init-file", "--rcfile", "--startup-script"]);

function normalizeOptionFlag(token: string): string {
  return normalizeLowercaseStringOrEmpty(parseInlineOptionToken(token).name);
}

function isPosixShellOptionToken(token: string, supportsPlusOptions: boolean): boolean {
  return token.startsWith("-") || (supportsPlusOptions && token.startsWith("+"));
}

function isPosixShellStdinOption(token: string): boolean {
  if (token === "--stdin") {
    return true;
  }
  return (
    token.startsWith("-") && !token.startsWith("--") && !token.includes("=") && token.includes("s")
  );
}

export function resolvePosixShellScriptOperandIndex(
  argv: string[],
  executable: string,
): number | null {
  const supportsPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(executable);
  if (
    resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
      allowCombinedC: true,
      isOptionToken: (token) => isPosixShellOptionToken(token, supportsPlusOptions),
      stopAtFirstNonOption: true,
    }).valueTokenIndex !== null
  ) {
    return null;
  }
  let afterDoubleDash = false;
  const normalizeOption = createPosixShellOptionNormalizer(argv);
  for (let i = 1; i < argv.length; i += 1) {
    const token = normalizeOption(argv[i] ?? "", i);
    if (!token || token !== token.trim()) {
      return i;
    }
    if (!afterDoubleDash && isShellScriptOptionTerminator(token, executable)) {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (token === "-" || isPosixShellStdinOption(token))) {
      return null;
    }
    if (!afterDoubleDash && isPosixShellOptionToken(token, supportsPlusOptions)) {
      const flag = normalizeOptionFlag(token);
      if (POSIX_SHELL_CODE_LOADING_OPTIONS.has(flag)) {
        if (!token.includes("=")) {
          i += 1;
        }
        continue;
      }
      i += advancePosixInlineOptionScan(token, executable) - 1;
      continue;
    }
    return i;
  }
  return null;
}

export function hasPosixShellCodeLoadingOption(argv: string[], executable: string): boolean {
  if (!POSIX_SHELL_WRAPPERS.has(executable)) {
    return false;
  }
  const supportsPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(executable);
  const normalizeOption = createPosixShellOptionNormalizer(argv);
  for (let i = 1; i < argv.length; i += 1) {
    const token = normalizeOption(argv[i]?.trim() ?? "", i);
    if (!token) {
      continue;
    }
    if (token === "--" || !isPosixShellOptionToken(token, supportsPlusOptions)) {
      return false;
    }
    if (POSIX_SHELL_CODE_LOADING_OPTIONS.has(normalizeOptionFlag(token))) {
      return true;
    }
    if (isPosixShellStdinOption(token)) {
      return true;
    }
    if (
      token === "--interactive" ||
      token === "-i" ||
      (/^-[^-]*i/u.test(token) && !token.includes("="))
    ) {
      return true;
    }
    i += advancePosixInlineOptionScan(token, executable) - 1;
  }
  return false;
}

export function hasPosixShellStartupEnvironment(params: {
  argv: string[];
  executable: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!POSIX_SHELL_WRAPPERS.has(params.executable)) {
    return false;
  }
  if (params.env?.BASH_ENV?.trim() || params.env?.ENV?.trim()) {
    return true;
  }
  return (
    params.argv.some((token) => /^(?:BASH_ENV|ENV)=/u.test(token.trim())) ||
    extractEnvAssignmentKeysFromDispatchWrappers(params.argv).some(
      (key) => key === "BASH_ENV" || key === "ENV",
    )
  );
}
