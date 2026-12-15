import { shellEscape as shellEscapeSingleArg } from "../shared/shell-quote.js";
import { decodeShellText } from "./command-explainer/shell-text.js";
import type { SourceSpan } from "./command-explainer/types.js";
import type { ExecSegmentSatisfiedBy } from "./exec-approvals-allowlist.js";
import { resolvePlannedSegmentArgv } from "./exec-approvals-analysis.js";
import type {
  ExecAuthorizationCandidate,
  ExecAuthorizationPlan,
} from "./exec-authorization-plan.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import type { SystemRunMutableFileBinding } from "./system-run-approval-binding.js";

type AuthorizedShellRenderMode = "safeBins" | "enforced" | "node";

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

function hasUnquotedShellExpansionSource(value: string): boolean {
  let quote: "single" | "double" | "ansi" | null = null;
  let escaped = false;
  let atWordStart = true;
  let previousUnescapedDollar = false;
  for (const char of value) {
    if (escaped) {
      escaped = false;
      previousUnescapedDollar = false;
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
      continue;
    }
    if (char === "~" && atWordStart) {
      return true;
    }
    if (char === "{" || char === "*" || char === "?" || char === "[") {
      return true;
    }
    atWordStart = false;
  }
  return false;
}

function hasArgumentShellExpansionSource(candidate: ExecAuthorizationCandidate): boolean {
  const executableEnd = Math.max(
    0,
    candidate.sourceStep.executableSpan.endIndex - candidate.sourceStep.span.startIndex,
  );
  return hasUnquotedShellExpansionSource(candidate.sourceStep.text.slice(executableEnd));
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

export function requiresEnforcedShellRender(candidate: ExecAuthorizationCandidate): boolean {
  return candidate.requiredCwd !== undefined || candidate.pinExecutable === true;
}

function replacementForCandidate(params: {
  command: string;
  candidate: ExecAuthorizationCandidate;
  mode: AuthorizedShellRenderMode;
  satisfiedBy: ExecSegmentSatisfiedBy | undefined;
  requiresEnforcedRender: boolean;
  node: boolean;
}): AuthorizedShellRenderResult | SourceReplacement | null {
  const { candidate } = params;
  const step = candidate.sourceStep;
  // A manual executable-only rule leaves argument expansion to the node shell.
  const manualNode =
    params.node && candidate.unrestrictedManualArgs && params.satisfiedBy === "allowlist";
  // Replace only the carrier prefix, never the original argument source.
  const operandIndex = candidate.commandOperandIndex;
  if (manualNode && candidate.pinExecutable && operandIndex !== undefined) {
    const operand = step.argvSpans?.[operandIndex];
    const planned = resolvePlannedSegmentArgv(candidate.sourceSegment);
    if (
      operand &&
      planned?.[0] &&
      planned.length === step.argv.length - operandIndex &&
      operand.endIndex <= step.span.endIndex &&
      operand.startIndex >= step.executableSpan.endIndex
    ) {
      const prefix = { ...step.span, endIndex: operand.endIndex };
      return validatedReplacement(
        params.command,
        prefix,
        sourceStepSlice({ candidate, span: prefix }),
        renderBareShellToken(planned[0]),
      );
    }
  }
  // Direct steps already replace only the executable span. The directory
  // guard wraps that replacement and the untouched shell argument tail.
  const manualDirect = manualNode && !candidate.sourceSegment.resolution?.wrapperChain?.length;
  if (params.mode === "enforced" && !manualDirect && hasArgumentShellExpansionSource(candidate)) {
    return { ok: false, reason: "shell expansion in enforced arguments" };
  }
  const shouldRewrite =
    params.mode === "enforced"
      ? params.satisfiedBy !== "safeBuiltins"
      : params.satisfiedBy === "safeBins" || params.satisfiedBy === "inlineChain";
  if (!shouldRewrite) {
    return null;
  }
  const plannedArgv = resolvePlannedSegmentArgv(params.candidate.sourceSegment);
  if (!plannedArgv) {
    return { ok: false, reason: "segment execution plan unavailable" };
  }
  if (params.satisfiedBy === "safeBins" && hasArgumentShellExpansionSource(params.candidate)) {
    return { ok: false, reason: "shell expansion in safe-bin arguments" };
  }
  if (
    params.mode === "enforced" &&
    params.candidate.transport.kind === "shell-wrapper" &&
    (!params.requiresEnforcedRender || !params.candidate.transport.payloadSpan)
  ) {
    return { ok: false, reason: "shell quoting required in wrapper payload" };
  }
  if (params.candidate.sourceSegment.resolution?.wrapperChain?.length) {
    return validatedReplacement(
      params.command,
      params.candidate.sourceStep.span,
      params.candidate.sourceStep.text,
      plannedArgv.map(renderBareShellToken).join(" "),
    );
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

  const transport = candidates[0]?.transport;
  if (
    transport?.kind === "shell-wrapper" &&
    params.mode !== "safeBins" &&
    candidates.some(requiresEnforcedShellRender)
  ) {
    const span = transport.payloadSpan;
    const original = params.plan.originalCommand;
    const payload = transport.inlineCommand;
    if (!span || candidates.some((candidate) => candidate.transport !== transport)) {
      return { ok: false, reason: "wrapper payload span unavailable" };
    }
    const raw = original.slice(span.startIndex, span.endIndex);
    const offsets: number[] = [];
    const single = raw === "'" + payload + "'";
    if (
      !single &&
      (!/^"(?:[^"$`\\]|\\["\\])*"$/u.test(raw) ||
        decodeShellText(raw, "double", offsets) !== payload)
    ) {
      return { ok: false, reason: "wrapper payload is not a static quoted argument" };
    }
    // Spans refer to outer shell source. Only replace exact decoded boundaries.
    const decoded = new Map(offsets.map((offset, index) => [offset, index]));
    const localIndex = (index: number) =>
      single ? index - span.startIndex - 1 : decoded.get(index - span.startIndex);
    const mapSpan = (source: SourceSpan): SourceSpan | null => {
      const startIndex = localIndex(source.startIndex);
      const endIndex = localIndex(source.endIndex);
      if (
        startIndex === undefined ||
        endIndex === undefined ||
        startIndex < 0 ||
        endIndex > payload.length ||
        endIndex <= startIndex
      ) {
        return null;
      }
      return { ...source, startIndex, endIndex };
    };
    const nested: ExecAuthorizationCandidate[] = [];
    for (const candidate of candidates) {
      const step = candidate.sourceStep;
      const stepSpan = mapSpan(step.span);
      const executableSpan = mapSpan(step.executableSpan);
      if (!stepSpan || !executableSpan) {
        return { ok: false, reason: "replacement outside wrapper payload" };
      }
      const argvSpans = [executableSpan];
      const operandIndex = candidate.commandOperandIndex;
      if (
        params.mode === "node" &&
        candidate.unrestrictedManualArgs &&
        operandIndex !== undefined
      ) {
        const source = step.argvSpans?.[operandIndex];
        const operand = source && mapSpan(source);
        if (!operand) {
          return { ok: false, reason: "operand outside wrapper payload" };
        }
        argvSpans[operandIndex] = operand;
      }
      nested.push({
        ...candidate,
        sourceStep: { ...step, span: stepSpan, executableSpan, argvSpans },
      });
    }
    const inner = renderCandidates(payload, nested, params.mode, segmentSatisfiedBy);
    if (!inner.ok) {
      return inner;
    }
    return applyReplacements({
      command: original,
      replacements: [
        {
          startIndex: span.startIndex,
          endIndex: span.endIndex,
          text: shellEscapeSingleArg(inner.command),
        },
      ],
    });
  }
  return renderCandidates(params.plan.originalCommand, candidates, params.mode, segmentSatisfiedBy);
}

function renderCandidates(
  command: string,
  candidates: ExecAuthorizationCandidate[],
  mode: AuthorizedShellRenderMode,
  segmentSatisfiedBy: readonly ExecSegmentSatisfiedBy[],
): AuthorizedShellRenderResult {
  const replacements: SourceReplacement[] = [];
  const requiresEnforcedRender = candidates.some(requiresEnforcedShellRender);
  for (const [index, candidate] of candidates.entries()) {
    // Node policy historically leaves manually allowlisted shell arguments intact.
    // Only promote steps that actually require a launch guard or executable pin.
    const stepMode =
      mode === "node" ? (requiresEnforcedShellRender(candidate) ? "enforced" : "safeBins") : mode;
    const replacement = replacementForCandidate({
      command,
      candidate,
      mode: stepMode,
      node: mode === "node",
      satisfiedBy: segmentSatisfiedBy[index],
      requiresEnforcedRender,
    });
    if (!replacement) {
      continue;
    }
    if ("ok" in replacement) {
      return replacement;
    }
    const required = candidate.requiredCwd;
    if (required) {
      const step = candidate.sourceStep;
      if (
        stepMode !== "enforced" ||
        replacement.startIndex !== step.span.startIndex ||
        !required.startsWith("/")
      ) {
        return { ok: false, reason: "cannot enforce working directory" };
      }
      // Preserve trailing newlines in physical paths using a sentinel. Keep the
      // check and command in the same shell group, including inside pipelines.
      const guard = `command test "$(command pwd -P && command printf .)" = ${shellEscapeSingleArg(required + "\n.")} || exit 126`;
      const tail = command.slice(replacement.endIndex, step.span.endIndex);
      const guarded = validatedReplacement(
        command,
        step.span,
        step.text,
        `{ ${guard}; ${replacement.text}${tail}; }`,
      );
      if ("ok" in guarded) {
        return guarded;
      }
      replacements.push(guarded);
    } else {
      replacements.push(replacement);
    }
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
