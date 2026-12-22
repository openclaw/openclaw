import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { CommandExplanation, CommandRisk, CommandStep } from "./command-explainer/types.js";

const PROMPT_ONLY_RISKS = new Set<CommandRisk["kind"]>([
  "eval",
  "source",
  "alias",
  "shell-wrapper-through-carrier",
  "command-carrier",
]);
export const NON_REUSABLE_RISKS = new Set<CommandRisk["kind"]>([
  "inline-eval",
  "dynamic-assignment",
  "heredoc",
  "here-string",
]);

const UNANALYZABLE_RISKS = new Set<CommandRisk["kind"]>([
  "command-substitution",
  "dynamic-executable",
  "dynamic-assignment",
  "line-continuation",
  "ambiguous-token-separator",
  "heredoc",
  "here-string",
  "process-substitution",
  "redirect",
  "syntax-error",
  "function-definition",
]);

const UNSUPPORTED_DIRECT_SHELL_TOPOLOGY_SHAPES = new Set<CommandExplanation["shapes"][number]>([
  "background",
  "standalone-assignment",
  "if",
  "for",
  "while",
  "case",
  "subshell",
  "group",
]);

export function riskInsideStep(risk: CommandRisk, step: CommandStep): boolean {
  return risk.span.startIndex >= step.span.startIndex && risk.span.endIndex <= step.span.endIndex;
}

function riskBeforeStepExecutable(risk: CommandRisk, step: CommandStep): boolean {
  return riskInsideStep(risk, step) && risk.span.endIndex <= step.executableSpan.startIndex;
}

export function stepReasons(
  step: CommandStep,
  risks: readonly CommandRisk[],
  kinds: ReadonlySet<CommandRisk["kind"]> = PROMPT_ONLY_RISKS,
): string[] {
  const reasons: string[] = [];
  for (const risk of risks) {
    if (kinds.has(risk.kind) && riskInsideStep(risk, step)) {
      reasons.push(risk.kind);
    }
  }
  return uniqueStrings(reasons);
}

export function hasUnquotedShellExpansionSource(value: string, zsh = false): boolean {
  let quote: "single" | "double" | "ansi" | null = null;
  let escaped = false;
  let atWordStart = true;
  let assignmentLike = false;
  let previousUnescapedDollar = false;
  for (const char of value) {
    if (escaped) {
      escaped = false;
      previousUnescapedDollar = false;
      atWordStart ||= assignmentLike && char === ":";
      continue;
    }
    if (quote !== "single" && char === "\\") {
      escaped = true;
      previousUnescapedDollar = false;
      continue;
    }
    if (quote === "single" || quote === "ansi") {
      if (char === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === "double") {
      if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (char === "'") {
      quote = previousUnescapedDollar ? "ansi" : "single";
      previousUnescapedDollar = false;
      continue;
    }
    previousUnescapedDollar = char === "$" && !previousUnescapedDollar;
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (/\s/u.test(char)) {
      atWordStart = true;
      assignmentLike = false;
      continue;
    }
    if (atWordStart && (char === "~" || (zsh && char === "="))) {
      return true;
    }
    if (
      char === "{" ||
      char === "*" ||
      char === "?" ||
      char === "[" ||
      (zsh && (char === "#" || char === "^"))
    ) {
      return true;
    }
    assignmentLike ||= zsh && char === "=";
    atWordStart = assignmentLike && (char === "=" || char === ":");
  }
  return false;
}

function isShellExpansionDynamicArgument(risk: CommandRisk): boolean {
  return (
    risk.kind === "dynamic-argument" &&
    /(?:\$[A-Za-z0-9_@*?#$!-]|\$\{|`|\$\(|\$\[|[<>]\()/u.test(risk.text)
  );
}

function riskInsidePromptOnlyStep(risk: CommandRisk, explanation: CommandExplanation): boolean {
  return [...explanation.topLevelCommands, ...explanation.nestedCommands].some(
    (step) =>
      step.argvSpans?.includes(risk.span) &&
      explanation.risks.some(
        (entry) => entry.span === step.span && PROMPT_ONLY_RISKS.has(entry.kind),
      ),
  );
}

export function wrapperCoversBlockingSyntax(
  explanation: CommandExplanation,
  step: CommandStep,
  promptOnlyPrelude: boolean,
): boolean {
  return (
    !(explanation.outerShapes ?? explanation.shapes).some((shape) =>
      UNSUPPORTED_DIRECT_SHELL_TOPOLOGY_SHAPES.has(shape),
    ) &&
    explanation.risks.every((risk) => {
      if (!UNANALYZABLE_RISKS.has(risk.kind) && !isShellExpansionDynamicArgument(risk)) {
        return true;
      }
      if (!risk.inWrapperPayload) {
        return promptOnlyPrelude && riskBeforeStepExecutable(risk, step);
      }
      return (
        riskInsideStep(risk, step) &&
        (risk.kind !== "dynamic-executable" || explanation.topLevelCommands.length === 1)
      );
    })
  );
}

export function hasBlockingRisk(
  explanation: CommandExplanation,
): CommandRisk["kind"] | CommandExplanation["shapes"][number] | null {
  const risk = explanation.risks.find((entry) => UNANALYZABLE_RISKS.has(entry.kind));
  if (risk) {
    return risk.kind;
  }
  const unsupportedShape = explanation.shapes.find(
    (shape) =>
      UNSUPPORTED_DIRECT_SHELL_TOPOLOGY_SHAPES.has(shape) && shape !== "standalone-assignment",
  );
  if (unsupportedShape) {
    return unsupportedShape;
  }
  const dynamicArgument = explanation.risks.find(
    (entry) =>
      isShellExpansionDynamicArgument(entry) && !riskInsidePromptOnlyStep(entry, explanation),
  );
  if (dynamicArgument) {
    return dynamicArgument.kind;
  }
  return explanation.shapes.includes("standalone-assignment") &&
    explanation.risks.some((entry) => entry.kind === "shell-wrapper")
    ? "standalone-assignment"
    : null;
}

export function shellWrapperPreludeReasons(params: {
  step: CommandStep;
  risks: readonly CommandRisk[];
}): string[] {
  const reasons = params.risks
    .filter(
      (risk) => UNANALYZABLE_RISKS.has(risk.kind) && riskBeforeStepExecutable(risk, params.step),
    )
    .map((risk) => risk.kind);
  return uniqueStrings(reasons);
}
