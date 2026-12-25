import path from "node:path";
import { explainShellCommand } from "./extract.js";
import type { CommandExplanation, CommandRisk, CommandShape, CommandStep } from "./types.js";

const HARMLESS_RISKS = new Set<CommandRisk["kind"]>([
  "redirect",
  "heredoc",
  "here-string",
  "line-continuation",
  "shell-wrapper",
  "dynamic-argument",
]);

const CONDITIONAL_SHAPES = new Set<CommandShape>([
  "or",
  "if",
  "for",
  "while",
  "case",
  "background",
]);

const BAT_VALUE_OPTIONS = new Set([
  "-l",
  "-H",
  "-m",
  "-r",
  "--language",
  "--highlight-line",
  "--file-name",
  "--diff-context",
  "--tabs",
  "--wrap",
  "--terminal-width",
  "--color",
  "--italic-text",
  "--decorations",
  "--paging",
  "--pager",
  "--map-syntax",
  "--ignored-suffix",
  "--theme",
  "--style",
  "--line-range",
]);

const VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
  head: new Set(["-n", "-c", "--lines", "--bytes"]),
  tail: new Set(["-n", "-c", "-s", "--lines", "--bytes", "--sleep-interval", "--pid"]),
  nl: new Set([
    ..."bdfhilnsvw".split("").map((flag) => `-${flag}`),
    "--body-numbering",
    "--section-delimiter",
    "--footer-numbering",
    "--header-numbering",
    "--line-increment",
    "--join-blank-lines",
    "--number-format",
    "--number-separator",
    "--starting-line-number",
    "--number-width",
  ]),
  bat: BAT_VALUE_OPTIONS,
  batcat: BAT_VALUE_OPTIONS,
  less: new Set([
    ..."bhjkoOpPtTxyz".split("").map((flag) => `-${flag}`),
    "--buffers",
    "--max-back-scroll",
    "--jump-target",
    "--log-file",
    "--LOG-FILE",
    "--pattern",
    "--prompt",
    "--tag",
    "--tag-file",
    "--tabs",
    "--max-forw-scroll",
    "--window",
  ]),
  sed: new Set(["-e", "-f", "-l", "--expression", "--file", "--line-length"]),
};

const READ_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "nl",
  "less",
  "more",
  "bat",
  "batcat",
  "sed",
]);

export type ShellSyntax = "posix" | "powershell" | "cmd";

const POWERSHELL_READERS = new Set(["get-content", "gc", "type", "cat"]);
const WINDOWS_UNSAFE_CHARACTERS = /[;|&<>()$`{}*?[\]%!^,@#\r\n]/;

function splitWindowsWords(command: string, singleQuotes: boolean): string[] | undefined {
  if (WINDOWS_UNSAFE_CHARACTERS.test(command)) {
    return undefined;
  }
  const words: string[] = [];
  const pattern = singleQuotes ? /"([^"]*)"|'([^']*)'|([^\s"']+)/g : /"([^"]*)"|([^\s"']+)/g;
  let end = 0;
  for (const match of command.matchAll(pattern)) {
    if (match.index > 0 && (match.index === end || command.slice(end, match.index).trim())) {
      return undefined;
    }
    end = match.index + match[0].length;
    words.push(match.slice(1).find((group) => group !== undefined) ?? "");
  }
  return command.slice(end).trim() ? undefined : words;
}

function findPowerShellReads(command: string): string[] {
  const [name, ...args] = splitWindowsWords(command, true) ?? [];
  if (!name || !POWERSHELL_READERS.has(name.toLowerCase())) {
    return [];
  }
  const paths: string[] = [];
  let pathOption = false;
  for (const arg of args) {
    const option = arg.toLowerCase();
    if (pathOption) {
      paths.push(arg);
      pathOption = false;
    } else if (option === "-path" || option === "-literalpath") {
      pathOption = true;
    } else if (option === "-raw") {
      continue;
    } else if (arg.startsWith("-")) {
      return [];
    } else {
      paths.push(arg);
    }
  }
  return !pathOption && paths.length === 1 ? paths : [];
}

function findCmdReads(command: string): string[] {
  const [name, ...paths] = splitWindowsWords(command, false) ?? [];
  return name?.toLowerCase() === "type" && paths.every((arg) => !arg.startsWith("/"))
    ? [...new Set(paths)]
    : [];
}

function isLiteralPath(value: string): boolean {
  return value.length > 0 && value !== "-" && !/[$`~*?[\]{}]/.test(value);
}

function splitOptions(step: CommandStep): { options: string[]; operands: string[] } {
  const valueOptions = VALUE_OPTIONS[step.executable];
  const options: string[] = [];
  const operands: string[] = [];
  const args = step.argv.slice(1);
  let optionValue = false;
  for (const [index, arg] of args.entries()) {
    if (optionValue) {
      options.push(arg);
      optionValue = false;
      continue;
    }
    if (arg === "--") {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (arg.length > 1 && (arg.startsWith("-") || arg.startsWith("+"))) {
      options.push(arg);
      optionValue = valueOptions?.has(arg) === true;
      continue;
    }
    operands.push(arg);
  }
  return { options, operands };
}

function hasShortFlag(options: readonly string[], flag: string): boolean {
  return options.some((option) => /^-[a-zA-Z]+$/.test(option) && option.includes(flag));
}

function readOperands(step: CommandStep): string[] {
  const { options, operands } = splitOptions(step);
  if (step.executable !== "sed") {
    return operands;
  }
  const quiet =
    hasShortFlag(options, "n") || options.includes("--quiet") || options.includes("--silent");
  const inPlace =
    hasShortFlag(options, "i") || options.some((option) => option.startsWith("--in-place"));
  if (!quiet || inPlace) {
    return [];
  }
  const scriptGiven = options.some((option) =>
    ["-e", "-f", "--expression", "--file"].some(
      (flag) => option === flag || option.startsWith(`${flag}=`),
    ),
  );
  return scriptGiven ? operands : operands.slice(1);
}

function hasOnlyHarmlessRisks(explanation: CommandExplanation): boolean {
  return explanation.risks.every(
    (risk) =>
      HARMLESS_RISKS.has(risk.kind) || (risk.kind === "inline-eval" && risk.command === "sed"),
  );
}

function collectReads(
  steps: readonly CommandStep[],
  reads: Set<string>,
  startDir: string | undefined,
  trackCd: boolean,
): void {
  let dir = startDir;
  for (const step of steps) {
    if (step.executable === "cd") {
      const target = step.argv.length === 2 ? step.argv[1] : undefined;
      dir =
        trackCd && target !== undefined && isLiteralPath(target)
          ? path.posix.isAbsolute(target)
            ? target
            : dir === undefined
              ? undefined
              : path.posix.join(dir, target)
          : undefined;
      continue;
    }
    if (!READ_COMMANDS.has(step.executable)) {
      continue;
    }
    for (const operand of readOperands(step)) {
      if (!isLiteralPath(operand)) {
        continue;
      }
      if (path.posix.isAbsolute(operand)) {
        reads.add(operand);
      } else if (dir !== undefined) {
        reads.add(dir ? path.posix.join(dir, operand) : operand);
      }
    }
  }
}

function hasMaskedAndChain(explanation: CommandExplanation): boolean {
  let sawAnd = false;
  for (const { kind } of explanation.operators ?? []) {
    if (kind === "and") {
      sawAnd = true;
    } else if (sawAnd && (kind === "sequence" || kind === "newline-sequence")) {
      return true;
    }
  }
  return false;
}

export async function findShellCommandFileReads(
  command: string,
  syntax: ShellSyntax = "posix",
): Promise<string[]> {
  if (syntax === "powershell") {
    return findPowerShellReads(command);
  }
  if (syntax === "cmd") {
    return findCmdReads(command);
  }
  let explanation: CommandExplanation;
  try {
    explanation = await explainShellCommand(command);
  } catch {
    return [];
  }
  if (
    !explanation.ok ||
    !hasOnlyHarmlessRisks(explanation) ||
    hasMaskedAndChain(explanation) ||
    explanation.shapes.some((shape) => CONDITIONAL_SHAPES.has(shape))
  ) {
    return [];
  }
  const reads = new Set<string>();
  const trackCd = !explanation.shapes.includes("subshell");
  collectReads(explanation.topLevelCommands, reads, "", trackCd);
  collectReads(
    explanation.nestedCommands.filter((step) => step.context === "wrapper-payload"),
    reads,
    undefined,
    trackCd,
  );
  return [...reads];
}
