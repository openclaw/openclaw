import { shellEscape as shellEscapeSingleArg } from "../shared/shell-quote.js";
import type { SourceSpan } from "./command-explainer/types.js";
import type { ExecSegmentSatisfiedBy } from "./exec-approvals-allowlist.js";
import { resolvePlannedSegmentArgv } from "./exec-approvals-analysis.js";
import type {
  ExecAuthorizationCandidate,
  ExecAuthorizationPlan,
} from "./exec-authorization-plan.js";
import { hasUnquotedShellExpansionSource } from "./exec-authorization-risks.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import type { SystemRunMutableFileBinding } from "./system-run-approval-binding.js";

type AuthorizedShellRenderMode = "safeBins" | "enforced";

type AuthorizedShellRenderResult = { ok: true; command: string } | { ok: false; reason: string };

type SourceReplacement = {
  startIndex: number;
  endIndex: number;
  text: string;
};

const SHELL_BARE_TOKEN_PATTERN = /^[A-Za-z0-9_@%+=:,./-]+$/u;

function renderBareShellToken(value: string): string {
  return value.length > 0 && SHELL_BARE_TOKEN_PATTERN.test(value)
    ? value
    : shellEscapeSingleArg(value);
}

function hasArgumentShellExpansionSource(
  candidate: ExecAuthorizationCandidate,
  homeIndex = -1,
): boolean {
  const executableEnd = Math.max(
    0,
    candidate.sourceStep.executableSpan.endIndex - candidate.sourceStep.span.startIndex,
  );
  const step = candidate.sourceStep;
  const span = step.argvSpans?.[homeIndex];
  if (span && sourceStepSlice({ candidate, span }) === step.argv[homeIndex]) {
    const offset = span.startIndex - step.span.startIndex;
    return hasUnquotedShellExpansionSource(
      step.text.slice(executableEnd, offset) + step.text.slice(offset + 1),
    );
  }
  return hasUnquotedShellExpansionSource(step.text.slice(executableEnd));
}

function validateSpan(params: {
  command: string;
  span: SourceSpan;
  expectedText: string;
}): AuthorizedShellRenderResult {
  const { span } = params;
  if (
    !Number.isInteger(span.startIndex) ||
    !Number.isInteger(span.endIndex) ||
    span.startIndex < 0 ||
    span.endIndex > params.command.length ||
    span.startIndex >= span.endIndex
  ) {
    return { ok: false, reason: "invalid source span" };
  }
  if (params.command.slice(span.startIndex, span.endIndex) !== params.expectedText) {
    return { ok: false, reason: "source span mismatch" };
  }
  return { ok: true, command: "" };
}

function validatedReplacement(
  command: string,
  span: SourceSpan,
  expectedText: string,
  text: string,
): AuthorizedShellRenderResult | SourceReplacement {
  const result = validateSpan({ command, span, expectedText });
  return result.ok ? { startIndex: span.startIndex, endIndex: span.endIndex, text } : result;
}

function sourceStepSlice(params: {
  candidate: ExecAuthorizationCandidate;
  span: SourceSpan;
}): string {
  const relativeStart = Math.max(
    0,
    params.span.startIndex - params.candidate.sourceStep.span.startIndex,
  );
  const relativeEnd = Math.max(
    relativeStart,
    params.span.endIndex - params.candidate.sourceStep.span.startIndex,
  );
  return params.candidate.sourceStep.text.slice(relativeStart, relativeEnd);
}

function replacementForCandidate(params: {
  command: string;
  candidate: ExecAuthorizationCandidate;
  mode: AuthorizedShellRenderMode;
  satisfiedBy: ExecSegmentSatisfiedBy | undefined;
}): AuthorizedShellRenderResult | SourceReplacement | null {
  const segment = params.candidate.sourceSegment;
  const homeIndex =
    segment.sourceArgv?.findIndex(
      (word, index) => index > 0 && word.startsWith("~/") && word !== segment.argv[index],
    ) ?? -1;
  if (params.mode === "enforced" && hasArgumentShellExpansionSource(params.candidate, homeIndex)) {
    return { ok: false, reason: "shell expansion in enforced arguments" };
  }
  const shouldRewrite =
    params.mode === "enforced"
      ? params.satisfiedBy !== "safeBuiltins"
      : params.satisfiedBy === "safeBins" || params.satisfiedBy === "inlineChain";
  if (!shouldRewrite) {
    return null;
  }
  const plannedArgv = resolvePlannedSegmentArgv(params.candidate.sourceSegment, {
    safeBin: params.satisfiedBy === "safeBins",
  });
  if (!plannedArgv) {
    return { ok: false, reason: "segment execution plan unavailable" };
  }
  if (params.satisfiedBy === "safeBins" && hasArgumentShellExpansionSource(params.candidate)) {
    return { ok: false, reason: "shell expansion in safe-bin arguments" };
  }
  if (params.mode === "enforced" && params.candidate.transport.kind === "shell-wrapper") {
    return { ok: false, reason: "shell quoting required in wrapper payload" };
  }
  if (homeIndex > 0 || segment.resolution?.wrapperChain?.length) {
    const { sourceStep: step, transport } = params.candidate;
    const rendered = plannedArgv.map(renderBareShellToken);
    if (transport.kind === "shell-wrapper" && rendered.some((arg, i) => arg !== plannedArgv[i])) {
      return { ok: false, reason: "shell quoting required in wrapper payload" };
    }
    const start = segment.resolution?.dispatch
      ? step.argvSpans?.[step.argv.length - plannedArgv.length]
      : step.executableSpan;
    if (!start || start.startIndex < step.span.startIndex) {
      return { ok: false, reason: "dispatch source span mismatch" };
    }
    const prefix = step.text.slice(0, start.startIndex - step.span.startIndex);
    return validatedReplacement(params.command, step.span, step.text, prefix + rendered.join(" "));
  }
  const executable = plannedArgv[0];
  if (!executable) {
    return { ok: false, reason: "segment execution plan unavailable" };
  }
  const renderedExecutable = renderBareShellToken(executable);
  if (
    params.satisfiedBy === "safeBins" &&
    params.candidate.transport.kind === "shell-wrapper" &&
    renderedExecutable !== executable
  ) {
    return { ok: false, reason: "shell quoting required in wrapper payload" };
  }
  const span = params.candidate.sourceStep.executableSpan;
  return validatedReplacement(
    params.command,
    span,
    sourceStepSlice({ candidate: params.candidate, span }),
    renderedExecutable,
  );
}

function applyReplacements(params: {
  command: string;
  replacements: readonly SourceReplacement[];
}): AuthorizedShellRenderResult {
  const sorted = params.replacements.toSorted((left, right) => left.startIndex - right.startIndex);
  let previousEnd = -1;
  for (const replacement of sorted) {
    if (replacement.startIndex < previousEnd) {
      return { ok: false, reason: "overlapping replacement ranges" };
    }
    previousEnd = replacement.endIndex;
  }

  let command = params.command;
  for (const replacement of sorted.toReversed()) {
    command =
      command.slice(0, replacement.startIndex) +
      replacement.text +
      command.slice(replacement.endIndex);
  }
  return { ok: true, command };
}

export function buildAuthorizedShellCommandFromPlan(params: {
  plan: ExecAuthorizationPlan;
  mode: AuthorizedShellRenderMode;
  segmentSatisfiedBy?: readonly ExecSegmentSatisfiedBy[];
}): AuthorizedShellRenderResult {
  if (!params.plan.ok) {
    return { ok: false, reason: params.plan.reason };
  }
  if (params.plan.dialect !== "posix-shell") {
    return { ok: false, reason: "unsupported command dialect" };
  }

  const candidates = params.plan.groups.flatMap((group) => group.candidates);
  const segmentSatisfiedBy = params.segmentSatisfiedBy ?? [];
  if (segmentSatisfiedBy.length !== candidates.length) {
    return { ok: false, reason: "segment metadata mismatch" };
  }

  const replacements: SourceReplacement[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const replacement = replacementForCandidate({
      command: params.plan.originalCommand,
      candidate,
      mode: params.mode,
      satisfiedBy: segmentSatisfiedBy[index],
    });
    if (!replacement) {
      continue;
    }
    if ("ok" in replacement) {
      return replacement;
    }
    replacements.push(replacement);
  }
  return applyReplacements({
    command: params.plan.originalCommand,
    replacements,
  });
}

export function renderBoundShellLaunchers(
  command: string,
  launchers: {
    step: ExecAuthorizationCandidate["sourceStep"];
    argv: string[];
    resolvedPath: string;
  }[],
  plan: ExecAuthorizationPlan,
): AuthorizedShellRenderResult {
  const replacements: SourceReplacement[] = [];
  for (const { step, argv, resolvedPath } of launchers) {
    const index = step.argv.length - argv.length;
    const span = step.argvSpans?.[index];
    const source = step.argvSource?.[index];
    let text = renderBareShellToken(resolvedPath);
    if (
      !span ||
      !source ||
      !resolvedPath.startsWith("/") ||
      !argv.every((token, offset) => token === step.argv[index + offset]) ||
      hasUnquotedShellExpansionSource(source) ||
      span.startIndex < step.span.startIndex ||
      span.endIndex > step.span.endIndex ||
      command.slice(step.span.startIndex, step.span.endIndex) !== step.text
    ) {
      return { ok: false, reason: "unbound shell launcher" };
    }
    if (step.context !== "top-level" && text !== resolvedPath) {
      const parents = plan.groups.flatMap(({ candidates }) =>
        candidates.flatMap((candidate) =>
          candidate.transport.kind === "shell-wrapper" && candidate.transport.wrapperStep
            ? [candidate.transport.wrapperStep, candidate.sourceStep]
            : [candidate.sourceStep],
        ),
      );
      if (plan.ok && plan.nestedSteps) {
        parents.push(...plan.nestedSteps.map((entry) => entry.step));
      } else if (!plan.ok && plan.inspectionSteps) {
        parents.push(...plan.inspectionSteps);
      }
      let inner = step;
      while (inner.context !== "top-level") {
        const parent = parents.find((entry) => entry.id && entry.id === inner.parentCommandId);
        const word =
          parent?.argvSpans?.findIndex(
            (arg) => arg.startIndex < inner.span.startIndex && arg.endIndex > inner.span.endIndex,
          ) ?? -1;
        const quoted = parent?.argvSource?.[word];
        const value = parent?.argv[word];
        if (!parent || !quoted || !value || inner.context !== "wrapper-payload") {
          return { ok: false, reason: "unverified containing shell" };
        }
        if (quoted === "'" + value + "'") {
          text = shellEscapeSingleArg(text).slice(1, -1);
        } else if (quoted === '"' + value + '"') {
          text = text.replaceAll(/["$\\`]/gu, "\\$&");
        } else {
          return { ok: false, reason: "nonliteral containing shell" };
        }
        inner = parent;
      }
    }
    const replacement = validatedReplacement(command, span, source, text);
    if ("ok" in replacement) {
      return replacement;
    }
    replacements.push(replacement);
  }
  return applyReplacements({ command, replacements });
}

export function buildReviewedShellCommandFromPlan(params: {
  plan: ExecAuthorizationPlan;
  binding: SystemRunMutableFileBinding;
  segmentSatisfiedBy?: readonly ExecSegmentSatisfiedBy[];
}): AuthorizedShellRenderResult {
  if (!params.plan.ok) {
    return { ok: false, reason: params.plan.reason };
  }
  if (params.plan.dialect !== "posix-shell") {
    return { ok: false, reason: "unsupported command dialect" };
  }
  const candidates = params.plan.groups.flatMap((group) => group.candidates);
  if (params.segmentSatisfiedBy && params.segmentSatisfiedBy.length !== candidates.length) {
    return { ok: false, reason: "segment metadata mismatch" };
  }
  const replacements: SourceReplacement[] = [];
  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (params.segmentSatisfiedBy?.[candidateIndex] === "safeBuiltins") {
      continue;
    }
    const { sourceSegment: segment, sourceStep: step } = candidate;
    const sourceArgv = segment.sourceArgv ?? segment.argv;
    const { dispatchChain } = resolveExecWrapperTrustPlan(sourceArgv);
    if (
      candidate.transport.kind !== "direct" ||
      segment.resolution?.policyBlocked ||
      !dispatchChain
    ) {
      return { ok: false, reason: "dispatch chain cannot be rendered" };
    }
    if (
      step.argvSpans?.length !== sourceArgv.length ||
      step.argv.length !== sourceArgv.length ||
      !step.argv.every((token, index) => token === sourceArgv[index])
    ) {
      return { ok: false, reason: "argument source spans unavailable" };
    }
    const stepSpanResult = validateSpan({
      command: params.plan.originalCommand,
      span: step.span,
      expectedText: step.text,
    });
    if (!stepSpanResult.ok) {
      return stepSpanResult;
    }
    for (const [index, argv] of dispatchChain.entries()) {
      const argvIndex = sourceArgv.length - argv.length;
      const span = step.argvSpans[argvIndex];
      if (
        !span ||
        !argv.every((token, offset) => token === sourceArgv[argvIndex + offset]) ||
        span.startIndex < step.span.startIndex ||
        span.endIndex > step.span.endIndex
      ) {
        return { ok: false, reason: "dispatch source span mismatch" };
      }
      const operandArgv = index === dispatchChain.length - 1 ? segment.argv : argv.slice(0, 1);
      const operand = params.binding.operands.find(
        (entry) =>
          entry.executable === true &&
          entry.snapshot.argvIndex === 0 &&
          entry.argv.length === operandArgv.length &&
          entry.argv.every((token, offset) => token === operandArgv[offset]),
      );
      if (!operand?.executable || !operand.invocationPath.startsWith("/")) {
        return { ok: false, reason: "bound executable unavailable" };
      }
      const replacement = validatedReplacement(
        params.plan.originalCommand,
        span,
        sourceStepSlice({ candidate, span }),
        shellEscapeSingleArg(operand.invocationPath),
      );
      if ("ok" in replacement) {
        return replacement;
      }
      replacements.push(replacement);
    }
  }
  if (replacements.length === 0) {
    return { ok: false, reason: "no dispatches to render" };
  }
  return applyReplacements({ command: params.plan.originalCommand, replacements });
}
