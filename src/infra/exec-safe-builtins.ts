import { isWindowsPlatform, type ExecCommandSegment } from "./exec-approvals-analysis.js";

const DEFAULT_SAFE_BUILTINS: ReadonlySet<string> = new Set([
  ":",
  "cd",
  "false",
  "pwd",
  "test",
  "true",
]);

const UNSAFE_PREDICATE_BUILTIN_OPERANDS: ReadonlySet<string> = new Set(["-v"]);

export function isSafeBuiltinSegment(params: {
  segment: ExecCommandSegment;
  platform?: string | null;
}): boolean {
  if (isWindowsPlatform(params.platform ?? process.platform)) {
    return false;
  }
  const head = params.segment.argv[0]?.trim();
  if (!head) {
    return false;
  }
  if (head === "[") {
    return isSafePredicateBuiltinArgv(params.segment.argv, {
      requiresClosingBracket: true,
      fallbackRawCheck: params.segment.raw,
      head,
    });
  }
  if (!DEFAULT_SAFE_BUILTINS.has(head)) {
    return false;
  }
  if (head === "test") {
    return isSafePredicateBuiltinArgv(params.segment.argv, {
      fallbackRawCheck: params.segment.raw,
      head,
    });
  }
  return true;
}

function isSafePredicateBuiltinArgv(
  argv: ReadonlyArray<string | undefined>,
  params: { requiresClosingBracket?: boolean; fallbackRawCheck: string; head: "test" | "[" },
): boolean {
  if (params.requiresClosingBracket) {
    if (argv.at(-1) !== "]" && !params.fallbackRawCheck.trim().endsWith("]")) {
      return false;
    }
  }
  if (argv.some((token) => UNSAFE_PREDICATE_BUILTIN_OPERANDS.has(token?.trim() ?? ""))) {
    return false;
  }
  const source = params.fallbackRawCheck.trim();
  const afterHead = source.slice(params.head.length);
  if (!source.startsWith(params.head) || (afterHead.length > 0 && !/^\s/u.test(afterHead))) {
    return false;
  }
  const operands = source.slice(params.head.length, params.requiresClosingBracket ? -1 : undefined);
  for (const char of operands) {
    if ("\\$`*?{}[]".includes(char)) {
      return false;
    }
  }
  return true;
}
