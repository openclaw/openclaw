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

function resolvePhpFile(argv: string[]) {
  let inline = false;
  let lint = false;
  let program: { index: number; file: string } | null = null;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--") {
      if (lint) {
        return "ambiguous" as const;
      }
      break;
    }
    if (!token.startsWith("-")) {
      if (lint && (program || inline || (index + 1 < argv.length && argv[index + 1] !== "--"))) {
        return "ambiguous" as const;
      }
      return program ?? (index > 1 && !inline ? { index, file: token } : null);
    }
    if (token === "--syntax-check" || /^-[nq]*l[nql]*$/u.test(token)) {
      lint = true;
      continue;
    }
    const match = /^(?:--file(?:=(.*))?|-([nql]*)f(.*))$/su.exec(token);
    if (match) {
      lint ||= match[2]?.includes("l") ?? false;
      const file = match[1] ?? (match[3] || argv[++index]);
      if (program || !file || file === "-") {
        return "ambiguous" as const;
      }
      program = { index, file };
      continue;
    }
    if (/^-[nq]*[rBER]/u.test(token)) {
      inline = true;
      if (/^-[nq]*[rBER]$/u.test(token)) {
        index++;
      }
      continue;
    }
    if (/^(?:-[nq]*[dc]|--(?:php-ini|define)(?:=|$))/u.test(token)) {
      return "unsafe" as const;
    }
    if (!/^(?:-[nqhvimsw]+|--(?:no-php-ini|version|help|info|modules))$/u.test(token)) {
      return "ambiguous" as const;
    }
  }
  return lint && (!program || inline) ? ("ambiguous" as const) : program;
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
