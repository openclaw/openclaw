import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { parseInlineOptionToken } from "./inline-option-token.js";
import {
  BUN_UNBINDABLE_APPROVAL_OPTIONS,
  DENO_UNBINDABLE_APPROVAL_OPTIONS,
} from "./system-run-mutable-file-options.js";

const PHP_REFLECTION_OPTION = /^--r(?:[fcezi]|function|class|extension|zendextension|extinfo)$/u;

function hasListedOption(argv: string[], options: ReadonlySet<string>): boolean {
  return argv
    .slice(1)
    .some((token) =>
      options.has(normalizeLowercaseStringOrEmpty(parseInlineOptionToken(token).name)),
    );
}

export function resolveRuntimeFile(
  argv: string[],
  executable: string,
): { index: number; file: string } | "diagnostic" | "unsafe" | null {
  if (executable === "bun") {
    return hasListedOption(argv, BUN_UNBINDABLE_APPROVAL_OPTIONS) ? "unsafe" : null;
  }
  if (executable === "deno") {
    return hasListedOption(argv, DENO_UNBINDABLE_APPROVAL_OPTIONS) ? "unsafe" : null;
  }
  if (!/^php(?:\d+(?:\.\d+)?)?$/u.test(executable)) {
    return null;
  }
  let entry: { index: number; file: string } | null = null;
  let diagnostic = false;
  let lint = false;
  let positional = true;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--") {
      break;
    }
    if (token === "-") {
      lint = false;
      break;
    }
    if (!token.startsWith("-")) {
      return entry ?? (positional ? { index, file: token } : null);
    }
    const option = token.replace(/^-[?CeHhilmnqsvw]+/u, "-");
    lint ||= option === "--syntax-check" || (option === "-" && token.includes("l"));
    if (
      option === "--help" ||
      option === "--usage" ||
      option === "--ini" ||
      option === "--ini=diff" ||
      option === "--info" ||
      option === "--modules" ||
      option === "--version" ||
      (option === "-" && /[?himv]/u.test(token))
    ) {
      diagnostic = true;
      continue;
    }
    const long = option.startsWith("--");
    const name = long ? parseInlineOptionToken(option).name : option.slice(0, 2);
    if (["-c", "--php-ini", "-d", "--define", "-z", "--zend-extension"].includes(name)) {
      return "unsafe";
    }
    const fileOption = ["-f", "--file", "-F", "--process-file"].includes(name);
    const reflection = PHP_REFLECTION_OPTION.test(name);
    if (!fileOption && !reflection && name !== "-t" && name !== "--docroot") {
      if (!/^(?:-[BrRES]|--(?:process-begin|run|process-code|process-end|server))$/u.test(name)) {
        continue;
      }
      positional = false;
    }
    const attached = option.slice(name.length + (long ? 1 : 0));
    const value = attached ? attached.replace(/^=/u, "") : argv[++index];
    if (reflection) {
      diagnostic = Boolean(value);
    } else if (fileOption) {
      if (!value || entry) {
        return "unsafe";
      }
      entry = { index, file: value };
    }
  }
  return entry ?? ((diagnostic || lint) && positional ? "diagnostic" : null);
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
