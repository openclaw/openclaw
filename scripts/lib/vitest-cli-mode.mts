import { createCLI } from "vitest/node";

const NON_RUN_VITEST_SUBCOMMANDS = new Set(["bench", "list", "related"]);
const VITEST_OPTION_TAKES_VALUE = (() => {
  const cli = createCLI();
  return new Map<string, boolean>(
    [cli.globalCommand, ...cli.commands].flatMap((command) =>
      command.options.flatMap((option) =>
        option.names.map(
          (name) =>
            [`${name.length === 1 ? "-" : "--"}${name}`, option.isBoolean !== true] as const,
        ),
      ),
    ),
  );
})();

export function vitestOptionConsumesNextArg(arg: string, nextArg?: string): boolean {
  const token = arg.replace(/[=]$/u, "");
  if (
    !arg.startsWith("-") ||
    /^-+no-/u.test(arg) ||
    token.includes("=") ||
    nextArg === undefined ||
    nextArg.startsWith("-")
  ) {
    return false;
  }
  const option = token.replace(
    /([a-z])-([a-z])/gu,
    (_, a: string, b: string) => a + b.toUpperCase(),
  );
  if (nextArg === "true" || nextArg === "false") {
    return true;
  }
  const takesValue = VITEST_OPTION_TAKES_VALUE.get(option);
  if (takesValue !== undefined) {
    return takesValue;
  }
  const dot = option.indexOf(".");
  return dot >= 0 && VITEST_OPTION_TAKES_VALUE.has(option.slice(0, dot));
}

export const VITEST_SUBCOMMANDS = new Set([
  "run",
  "watch",
  "dev",
  "bench",
  "list",
  "related",
  "init",
]);

function* vitestPositionals(argv: string[]) {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      break;
    }
    if (vitestOptionConsumesNextArg(arg, argv[index + 1])) {
      index++;
    } else if (!arg.startsWith("-")) {
      yield index;
    }
  }
}

export function getVitestSubcommandIndex(argv: string[]): number {
  const first = vitestPositionals(argv).next();
  return !first.done && VITEST_SUBCOMMANDS.has(argv[first.value]!) ? first.value : -1;
}

export function getVitestSubcommand(argv: string[]): string | undefined {
  const index = getVitestSubcommandIndex(argv);
  return index < 0 ? undefined : argv[index];
}

export function withoutVitestRunSubcommand(args: string[], command?: string): string[] {
  if (command !== "run") {
    return args;
  }
  const first = vitestPositionals(args).next();
  return !first.done && args[first.value] === "run"
    ? args.filter((_, index) => index !== first.value)
    : args;
}

export function hasNonRunVitestSubcommand(
  argv: string[],
  commands = NON_RUN_VITEST_SUBCOMMANDS,
): boolean {
  return commands.has(getVitestSubcommand(argv) ?? "");
}

export function collectVitestFileFilters(argv: string[]): string[] {
  const values = [...vitestPositionals(argv)].map((index) => argv[index]!);
  return values[0] && VITEST_SUBCOMMANDS.has(values[0]) ? values.slice(1) : values;
}

export function appendVitestFileFilters(args: string[], files: string[]): string[] {
  const separator = args.indexOf("--");
  const first = vitestPositionals(args).next();
  const insertion =
    !first.done && args[first.value] === "list"
      ? first.value + 1
      : separator < 0
        ? args.length
        : separator;
  return [...args.slice(0, insertion), ...files, ...args.slice(insertion)];
}

/** Native sharding, stateful options, and aggregate output need one process. */
export function canBatchVitestFileSelection(args: string[]): boolean {
  return !(
    hasNonRunVitestSubcommand(args) ||
    resolveExplicitVitestMode(args) === "watch" ||
    collectVitestFileFilters(args).some((filter) => /:\d+$/u.test(filter)) ||
    args.some(
      (arg, index) =>
        /^(?:-[rhv]|--(?:shard|changed|bail|coverage|mergeReports|outputFile|reporters?|project|root|dir|no-run|listTags|clearCache|standalone|help|version))(?:[.=]|$)/u.test(
          arg,
        ) ||
        arg === "--run=false" ||
        (arg === "--run" && args[index + 1] === "false"),
    )
  );
}

export function replaceVitestFileFilters(argv: string[], files: string[]): string[] {
  const indices = [...vitestPositionals(argv)];
  if (indices[0] !== undefined && VITEST_SUBCOMMANDS.has(argv[indices[0]]!)) {
    indices.shift();
  }
  const filters = new Set(indices);
  const result = argv.filter((_, index) => !filters.has(index));
  return appendVitestFileFilters(result, files);
}

export function resolveBooleanModeFlag(
  argv: string[],
  index: number,
  longName: string,
  shortName: string | null = null,
): { value: boolean; consumedNext: boolean } | null {
  const arg = argv[index];
  if (arg === undefined) {
    return null;
  }
  const parseValue = (rawValue: string): boolean => rawValue !== "false";
  const flags = shortName === null ? [`--${longName}`] : [`--${longName}`, shortName];
  for (const flag of flags) {
    if (arg === `--no-${longName}`) {
      return { value: false, consumedNext: false };
    }
    if (arg === flag || arg === `${flag}=`) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        return { value: parseValue(next), consumedNext: true };
      }
      return { value: true, consumedNext: false };
    }
    if (arg.startsWith(`${flag}=`)) {
      return { value: parseValue(arg.slice(flag.length + 1)), consumedNext: false };
    }
  }
  return null;
}

export function resolveExplicitVitestMode(argv: string[]): "run" | "watch" | null {
  let mode: "run" | "watch" | null = null;
  let sawPositional = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--") {
      break;
    }
    const watchFlag = resolveBooleanModeFlag(argv, index, "watch", "-w");
    if (watchFlag) {
      if (watchFlag.consumedNext) {
        index += 1;
      }
      if (watchFlag.value) {
        return "watch";
      }
      mode = "run";
      continue;
    }
    const runFlag = resolveBooleanModeFlag(argv, index, "run");
    if (runFlag) {
      if (runFlag.consumedNext) {
        index += 1;
      }
      if (runFlag.value) {
        mode = "run";
      }
      continue;
    }
    if (vitestOptionConsumesNextArg(arg, argv[index + 1])) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    if (mode !== null || sawPositional) {
      continue;
    }
    sawPositional = true;
    if (arg === "watch" || arg === "dev") {
      return "watch";
    }
    if (arg === "run") {
      mode = "run";
      continue;
    }
  }
  return mode;
}
