import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  BUN_UNBINDABLE_APPROVAL_OPTIONS,
  DENO_UNBINDABLE_APPROVAL_OPTIONS,
} from "./system-run-mutable-file-options.js";

function hasListedOption(argv: string[], options: ReadonlySet<string>): boolean {
  return argv
    .slice(1)
    .some((token) =>
      options.has(normalizeLowercaseStringOrEmpty(parseInlineOptionToken(token).name)),
    );
}

function isPhpFileOption(token: string | undefined): boolean {
  return token === "-f" || token === "--file";
}

export function phpScriptOperandIndex(argv: string[], literal: boolean): number | undefined {
  let index = 1;
  if (literal) {
    while (argv[index] === "-n" || argv[index] === "--no-php-ini") {
      index++;
    }
    if (isPhpFileOption(argv[index])) {
      return index + 1;
    }
  }
  const token = argv[index];
  return token && !token.startsWith("-") ? index : undefined;
}

function hasPhpUnbindableOption(argv: string[], scriptIndex?: number): boolean {
  const separator = scriptIndex === undefined ? -1 : argv.indexOf("--", scriptIndex + 1);
  const checkAttachedIni = scriptIndex === undefined || isPhpFileOption(argv[scriptIndex - 1]);
  return argv.slice(1, separator === -1 ? undefined : separator).some((token) => {
    const normalized = token.trim().toLowerCase();
    return (
      (checkAttachedIni && token.startsWith("-c")) ||
      normalized === "-c" ||
      normalized.startsWith("-c=") ||
      normalized === "--php-ini" ||
      normalized.startsWith("--php-ini=") ||
      normalized.startsWith("-d")
    );
  });
}

export function hasUnbindableRuntimeApprovalOption(params: {
  argv: string[];
  executable: string;
  phpScriptIndex?: number;
}): boolean {
  if (params.executable === "bun") {
    return hasListedOption(params.argv, BUN_UNBINDABLE_APPROVAL_OPTIONS);
  }
  if (params.executable === "deno") {
    return hasListedOption(params.argv, DENO_UNBINDABLE_APPROVAL_OPTIONS);
  }
  return params.executable === "php" && hasPhpUnbindableOption(params.argv, params.phpScriptIndex);
}

export function hasPerlUnsafeApprovalFlag(argv: string[]): boolean {
  for (let i = 1; i < argv.length; i += 1) {
    const token = normalizeNullableString(argv[i]) ?? "";
    if (!token) {
      continue;
    }
    if (token === "--") {
      return false;
    }
    if (
      token === "-S" ||
      token.startsWith("-I") ||
      token.startsWith("-M") ||
      token.startsWith("-m")
    ) {
      return true;
    }
  }
  return false;
}
