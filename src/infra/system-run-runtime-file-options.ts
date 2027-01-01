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

function hasPhpUnbindableOption(token: string) {
  const normalized = token.trim().toLowerCase();
  return (
    normalized === "-c" ||
    normalized.startsWith("-c=") ||
    normalized === "--php-ini" ||
    normalized.startsWith("--php-ini=") ||
    normalized.startsWith("-d")
  );
}

function resolvePhpFile(argv: string[]) {
  let program: { index: number; file: string } | null = null;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (!token.startsWith("-") || token === "--") {
      break;
    }
    const match = /^(?:--file(?:=(.*))?|-[nq]*f(.*))$/su.exec(token);
    if (match) {
      const file = match[1] ?? (match[2] || argv[++index]);
      if (program || !file || file === "-") {
        return "ambiguous" as const;
      }
      program = { index, file };
      continue;
    }
    if (!/^(?:-[nq]+|--no-php-ini)$/u.test(token)) {
      const rest = argv.slice(index);
      if (rest.some(hasPhpUnbindableOption)) {
        return "unsafe" as const;
      }
      if (rest.some((arg) => /^(-[^-]*[fF]|--(?:file|process-file)(?:=|$))/u.test(arg))) {
        return "ambiguous" as const;
      }
      break;
    }
  }
  return program;
}

export function resolveRuntimeFileOptions(argv: string[], executable: string) {
  if (executable === "php") {
    return resolvePhpFile(argv);
  }
  if (
    (executable === "bun" && hasListedOption(argv, BUN_UNBINDABLE_APPROVAL_OPTIONS)) ||
    (executable === "deno" && hasListedOption(argv, DENO_UNBINDABLE_APPROVAL_OPTIONS))
  ) {
    return "unsafe" as const;
  }
  return null;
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
