import { lstat } from "node:fs/promises";
import path from "node:path";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveProgramFile } from "./command-analysis/inline-eval.js";
import { detectInlineEvalArgv, detectInlineEvalInSegments } from "./command-analysis/risks.js";
import {
  explainShellCommand,
  windowsBashPatternOffset,
  windowsShellInspectionSource,
} from "./command-explainer/extract.js";
import type {
  CommandExplanation,
  CommandOperator,
  CommandRisk,
  CommandStep,
} from "./command-explainer/types.js";
import { isDispatchWrapperExecutable } from "./dispatch-wrapper-resolution.js";
import {
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  resolveCommandResolutionFromArgv,
  type ShellChainOperator,
} from "./exec-approvals-analysis.js";
import {
  findUnanalyzableRisk,
  hasBlockingRisk,
  hasUnquotedShellExpansionSource,
  NON_REUSABLE_RISKS,
  riskInsideStep,
  shellWrapperPreludeReasons,
  stepReasons,
} from "./exec-authorization-risks.js";
import type { ShellLauncher } from "./exec-command-resolution.js";
import {
  extractBindableShellWrapperInlineCommand,
  normalizeExecutableToken,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import {
  hasPosixInteractiveStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeScript,
  isDirectShellPositionalCarrierCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveShellPositionalCarrier,
} from "./shell-inline-command.js";
import {
  hasPosixShellStartupBeforeInlineCommand,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
} from "./shell-wrapper-resolution.js";
import { resolvePosixShellScriptOperand } from "./system-run-shell-file-operand.js";

type ExecAuthorizationDialect = "argv" | "posix-shell" | "windows-cmd" | "powershell";

type ExecAuthorizationRelationship = "simple" | "pipeline";

type ExecAuthorizationTransport =
  | { kind: "direct" }
  | {
      kind: "shell-wrapper";
      wrapperSegment: ExecCommandSegment;
      wrapperStep?: CommandStep;
      wrapperArgv: string[];
      inlineCommand: string;
    };

type ExecAuthorizationTrustMode = "executable" | "exact-command" | "prompt-only";

export type ExecAuthorizationCandidate = {
  sourceSegment: ExecCommandSegment;
  sourceStep: CommandStep;
  transport: ExecAuthorizationTransport;
  trustMode: ExecAuthorizationTrustMode;
  allowAlways: boolean;
  reasons: string[];
};

type ExecAuthorizationGroup = {
  candidates: ExecAuthorizationCandidate[];
};

export type ExecAuthorizationPlan =
  | {
      ok: true;
      dialect: ExecAuthorizationDialect;
      originalCommand: string;
      groups: ExecAuthorizationGroup[];
      nestedSteps?: CommandStepWithSegment[];
      operators: CommandOperator[];
    }
  | {
      ok: false;
      dialect: ExecAuthorizationDialect;
      originalCommand: string;
      reason: string;
      inspection?: ExecCommandSegment[] | "incomplete";
      inspectionSteps?: CommandStep[];
      loginOperand?: ExecCommandSegment;
      reviewPlan?: ExecAuthorizationPlan;
      groups: [];
      operators: [];
    };

type CommandStepWithSegment = {
  step: CommandStep;
  segment: ExecCommandSegment;
  functionCall?: "local" | "possible";
};

type PlanningContext = {
  cwd?: string;
  preparedDispatch?: ReadonlyMap<string, ShellLauncher>;
  env?: NodeJS.ProcessEnv;
  unknownInheritedEnv?: boolean;
  localFileBinding?: boolean;
  shellArgv?: readonly string[];
  platform?: string | null;
};

const POWERSHELL_NAMES = new Set(["powershell", "pwsh"]);
const WINDOWS_CMD_NAMES = new Set(["cmd", "cmd.exe"]);
const SHELL_WRAPPER_PRELUDE_REASON = "shell-env-assignment";
function normalizePlanningPlatform(platform?: string | null): NodeJS.Platform | undefined {
  switch (platform) {
    case "aix":
    case "android":
    case "cygwin":
    case "darwin":
    case "freebsd":
    case "haiku":
    case "linux":
    case "netbsd":
    case "openbsd":
    case "sunos":
    case "win32":
      return platform;
    default:
      return undefined;
  }
}

function isExactShellPath(token: string | undefined, source?: string): token is string {
  return (
    token !== undefined &&
    token.length > 0 &&
    token === token.trim() &&
    !(source && token.startsWith("~") && hasUnquotedShellExpansionSource(source))
  );
}

export async function resolveShellScriptPath(
  token: string | undefined,
  cwd?: string,
  source?: string,
): Promise<string | undefined> {
  if (!isExactShellPath(token, source)) {
    return undefined;
  }
  const base = cwd || process.cwd();
  if (token.includes("/..")) {
    let prefix = path.parse(token).root || base;
    for (const part of token.split("/")) {
      if (part === ".." && !(await lstat(prefix).catch(() => null))?.isDirectory()) {
        return undefined;
      }
      prefix = path.join(prefix, part);
    }
  }
  return path.resolve(base, token);
}

async function commandSegmentFromStep(
  step: CommandStep,
  context: PlanningContext,
): Promise<ExecCommandSegment> {
  const assignment = step.assignmentContext;
  const {
    argv,
    dispatchChain: chain,
    wrapperChain,
    shellWrapperExecutable,
    shellInlineCommand,
  } = resolveExecWrapperTrustPlan(step.argv);
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const zshEquals = Boolean(assignment && step.zshEquals);
  const sourceAt = (index: number) => step.argvSource?.[index];
  const offset = step.argv.length - argv.length;
  const mawkSegment =
    shell === "mawk" &&
    (!context.unknownInheritedEnv || (context.localFileBinding && path.isAbsolute(argv[0] ?? "")))
      ? await commandSegmentFromArgv(step.argv, context)
      : undefined;
  const selection = resolveProgramFile(argv, shell, {
    resolvedExecutable: path.basename(mawkSegment?.resolution?.execution.resolvedRealPath ?? ""),
    changedAwkPath: step.changedAwkPath,
    expands: (index) =>
      hasUnquotedShellExpansionSource(sourceAt(offset + index) ?? "", step.zshEquals),
    sourceArgv: step.argv,
    prelude: wrapperPrefixForStep(step),
    env: context.env,
    unknownInheritedEnv: context.unknownInheritedEnv,
  });
  const multiplePrograms = selection === "multiple" && !assignment;
  const programIndex = multiplePrograms
    ? null
    : typeof selection === "string"
      ? selection
      : (selection?.index ?? null);
  const positional =
    shellInlineCommand && isDirectShellPositionalCarrierCommand(shellInlineCommand);
  const scriptIndex =
    programIndex ??
    (POSIX_PARSEABLE_SHELL_WRAPPERS.has(shell) && (assignment || step.text.includes("~"))
      ? positional
        ? argv.findIndex((word, i) => word.startsWith("~/") && sourceAt(offset + i) === word)
        : (resolvePosixShellScriptOperand(argv, shell)?.index ?? null)
      : null);
  const index = typeof scriptIndex === "number" && scriptIndex >= 0 ? offset + scriptIndex : -1;
  const script = step.argv[index];
  const source = sourceAt(index);
  const home = context.unknownInheritedEnv || assignment?.home ? undefined : context.env?.HOME;
  const homeScript =
    script !== undefined &&
    script.startsWith("~/") &&
    source === script &&
    !hasUnquotedShellExpansionSource(script.slice(2)) &&
    home &&
    path.isAbsolute(home) &&
    !hasCommandPrelude(step) &&
    !(context.shellArgv && hasPosixShellStartupBeforeInlineCommand([...context.shellArgv]));
  const segment = homeScript
    ? await commandSegmentFromArgv(step.argv.with(index, home + script.slice(1)), context, {
        sourceArgv: step.argv,
      })
    : (mawkSegment ?? (await commandSegmentFromArgv(step.argv, context)));
  segment.raw = step.text;
  if (step.unresolvedHandler) {
    segment.nestedInlineEval = {
      executable: "trap",
      normalizedExecutable: "trap",
      flag: "<program>",
      argv: step.argv,
    };
  }
  if (step.assignment) {
    segment.shellBinding = "unverified";
  }
  const executable = step.executable;
  const resolved = segment.resolution?.execution.resolvedPath;
  const homeExecutable =
    executable.startsWith("~/") &&
    step.text.startsWith(executable) &&
    !hasUnquotedShellExpansionSource(executable.slice(2)) &&
    home &&
    path.isAbsolute(home) &&
    resolved === path.join(home, executable.slice(2));
  const expansion =
    assignment || positional
      ? step.argv.findIndex((_, position) => {
          const word = sourceAt(position);
          if (!word) {
            return hasUnquotedShellExpansionSource(step.text, zshEquals);
          }
          const resolvedHome =
            (homeScript && position === index) || (homeExecutable && position === 0);
          return hasUnquotedShellExpansionSource(resolvedHome ? word.slice(1) : word, zshEquals);
        })
      : -1;
  let blocked =
    (expansion >= 0 && expansion <= Math.max(offset, index)) ||
    (programIndex !== null &&
      !homeScript &&
      (!source || hasUnquotedShellExpansionSource(source, step.zshEquals)));
  for (const invocation of chain ?? [step.argv, argv]) {
    const [token] = invocation;
    const nodeLauncher =
      context.preparedDispatch &&
      segment.resolution?.dispatch?.some((entry) => entry.argv.length === invocation.length);
    if (
      !isExactShellPath(token) ||
      (token.startsWith("~") &&
        !(homeExecutable && token === executable && !/\/\.\.(?:\/|$)/u.test(token))) ||
      (token.includes("/..") &&
        (nodeLauncher
          ? !context.preparedDispatch?.has(JSON.stringify(invocation))
          : !(await resolveShellScriptPath(token, context.cwd))))
    ) {
      blocked = true;
      break;
    }
  }
  if (blocked) {
    segment.shellBinding = selection === "search" ? "program-search" : "unverified";
    if (segment.resolution) {
      segment.resolution.policyBlocked = true;
    }
    return segment;
  }
  if (!homeScript && script !== undefined && !isExactShellPath(script, step.text)) {
    segment.shellBinding = "unverified";
  }
  if (homeExecutable) {
    segment.sourceArgv = step.argv;
    segment.argv = [resolved, ...segment.argv.slice(1)];
  }
  if (
    !segment.shellBinding &&
    !segment.resolution?.policyBlocked &&
    !chain &&
    wrapperChain.length &&
    wrapperChain.every((name) => name === "command" || name === "exec" || name === "builtin") &&
    (!assignment || assignment.kind === "inert") &&
    (multiplePrograms ||
      typeof programIndex === "number" ||
      (assignment && programIndex === null && !shellWrapperExecutable && resolved && expansion < 0))
  ) {
    segment.shellBinding = "dispatch";
  }
  if (assignment) {
    const verifiedDispatch = chain || segment.shellBinding === "dispatch";
    if (assignment.path && !chain?.every(([program]) => program?.startsWith("/"))) {
      segment.shellBinding = "changed-path";
    } else if (
      assignment.kind === "opaque" ||
      (assignment.home &&
        POSIX_PARSEABLE_SHELL_WRAPPERS.has(shell) &&
        (shell === "zsh"
          ? !(argv[1] === "-f" && argv[2] && !/^[+-]/u.test(argv[2]))
          : hasPosixLoginStartupBeforeScript(argv))) ||
      (!verifiedDispatch &&
        !(assignment.kind === "inert" && expansion < 0 && isLoginShell(step.argv))) ||
      (step.pipeInput && shellWrapperExecutable) ||
      (expansion !== -1 && assignment.kind !== "inert")
    ) {
      segment.shellBinding = "unverified";
    }
  }
  if (expansion > 0) {
    segment.firstExpansion = expansion;
  }
  return segment;
}

function isLoginShell(argv: readonly string[]): boolean {
  return (
    isShellExecutable(argv) &&
    hasPosixLoginStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS) &&
    !hasPosixInteractiveStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS)
  );
}

async function commandSegmentFromArgv(
  argv: string[],
  context: PlanningContext,
  options?: { sourceArgv?: string[]; literalArgv?: boolean },
): Promise<ExecCommandSegment> {
  return {
    raw: argv.join(" "),
    argv,
    sourceArgv: options?.sourceArgv,
    resolution: await resolveCommandResolutionFromArgv(
      argv,
      context.cwd,
      context.env,
      normalizePlanningPlatform(context.platform),
      { preparedDispatch: context.preparedDispatch, literalArgv: options?.literalArgv },
    ),
  };
}

type AuthorizationOperator = ShellChainOperator | "pipe";

const AUTHORIZATION_OPERATOR_BY_KIND: Record<CommandOperator["kind"], AuthorizationOperator> = {
  and: "&&",
  or: "||",
  pipe: "pipe",
  "stderr-pipe": "pipe",
  sequence: ";",
  "newline-sequence": ";",
  background: "&",
};

export function isPathScopedExecutableToken(token: string): boolean {
  return token.includes("/") || token.includes("\\");
}

function isUnresolvedPathScopedExecutable(segment: ExecCommandSegment): boolean {
  const execution = segment.resolution?.execution;
  return (
    isPathScopedExecutableToken(segment.argv[0]?.trim() ?? "") &&
    !(execution?.resolvedPath?.trim() || execution?.resolvedRealPath?.trim())
  );
}

export function canUseReusableWrapperPayloadCandidates(
  segments: readonly ExecCommandSegment[],
  options?: { allowAbsolutePaths?: boolean },
): boolean {
  const firstExecutable = segments[0]?.argv[0]?.trim() ?? "";
  if (!firstExecutable) {
    return false;
  }
  return segments.every((segment) => {
    const token = segment.argv[0]?.trim() ?? "";
    return (
      (!isPathScopedExecutableToken(token) ||
        (options?.allowAbsolutePaths === true && path.isAbsolute(token))) &&
      !normalizeExecutableToken(token).endsWith("-wrapper")
    );
  });
}

function isShellExecutable(argv: readonly string[]): boolean {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  return POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable);
}

function canUseWrapperShellInvocation(
  segment: ExecCommandSegment,
  inspectAbsolute = false,
): boolean {
  const argv = segment.argv;
  const token = argv[0]?.trim() ?? "";
  if (
    segment.resolution?.policyBlocked ||
    (isPathScopedExecutableToken(token) && !(inspectAbsolute && path.isAbsolute(token)))
  ) {
    return false;
  }
  return (
    isShellExecutable(argv) &&
    !hasPosixInteractiveStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS) &&
    !hasPosixLoginStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS)
  );
}

function wrapperPrefixForStep(step: CommandStep): string {
  const executableStart = Math.max(0, step.executableSpan.startIndex - step.span.startIndex);
  return step.text.slice(0, executableStart);
}

function hasCommandPrelude(step: CommandStep): boolean {
  if (
    step.context === "top-level" &&
    step.assignmentContext &&
    step.assignmentContext.kind !== "inert"
  ) {
    return true;
  }
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(wrapperPrefixForStep(step).trimStart());
}

function createCandidate(params: {
  step: CommandStep;
  segment: ExecCommandSegment;
  relationship: ExecAuthorizationRelationship;
  transport: ExecAuthorizationTransport;
  risks: readonly CommandRisk[];
}): ExecAuthorizationCandidate {
  const isDirectShellWrapper =
    params.transport.kind === "direct" &&
    extractBindableShellWrapperInlineCommand(params.segment.argv);
  const stepPromptReasons = stepReasons(params.step, params.risks);
  const stepNonReusableReasons = stepReasons(params.step, params.risks, NON_REUSABLE_RISKS);
  const preludeReasons = hasCommandPrelude(params.step)
    ? shellWrapperPreludeReasons({ step: params.step, risks: params.risks })
    : [];
  if (hasCommandPrelude(params.step) && preludeReasons.length === 0) {
    preludeReasons.push(SHELL_WRAPPER_PRELUDE_REASON);
  }
  const reasons = uniqueStrings([
    ...stepPromptReasons,
    ...stepNonReusableReasons,
    ...preludeReasons,
  ]);
  const trustMode: ExecAuthorizationTrustMode =
    params.segment.resolution?.policyBlocked === true
      ? "prompt-only"
      : preludeReasons.length > 0
        ? "prompt-only"
        : isDirectShellWrapper
          ? "exact-command"
          : stepPromptReasons.length > 0
            ? "prompt-only"
            : "executable";
  return {
    sourceSegment:
      params.transport.kind === "shell-wrapper"
        ? { ...params.segment, shellWrapper: params.transport.wrapperSegment }
        : params.segment,
    sourceStep: params.step,
    transport: params.transport,
    trustMode,
    allowAlways:
      stepNonReusableReasons.length === 0 &&
      trustMode === "executable" &&
      !(params.relationship === "pipeline" && isShellExecutable(params.segment.argv)),
    reasons,
  };
}

function groupsFromSteps(params: {
  steps: CommandStepWithSegment[];
  operators?: readonly CommandOperator[];
  transport: ExecAuthorizationTransport;
  risks: readonly CommandRisk[];
}): ExecAuthorizationGroup[] {
  const finalizeGroup = (steps: CommandStepWithSegment[]): ExecAuthorizationGroup => {
    const transport = params.transport;
    const risks = params.risks;
    const relationship = steps.length > 1 ? "pipeline" : "simple";
    return {
      candidates: steps.map((entry) =>
        createCandidate({
          step: entry.step,
          segment: entry.segment,
          relationship,
          transport,
          risks,
        }),
      ),
    };
  };
  const sorted = params.steps.toSorted(
    (left, right) => left.step.span.startIndex - right.step.span.startIndex,
  );
  const groups: ExecAuthorizationGroup[] = [];
  let current: CommandStepWithSegment[] = [];
  const operatorByFromCommandId = new Map<string, AuthorizationOperator>();
  for (const operator of params.operators ?? []) {
    operatorByFromCommandId.set(
      operator.fromCommandId,
      AUTHORIZATION_OPERATOR_BY_KIND[operator.kind],
    );
  }

  for (const entry of sorted) {
    const previous = current[current.length - 1];
    if (!previous) {
      current = [entry];
      continue;
    }
    const previousCommandId = previous.step.id;
    const operator = previousCommandId ? operatorByFromCommandId.get(previousCommandId) : undefined;
    if (entry.step.pipeInput || operator === "pipe" || operatorByFromCommandId.size === 0) {
      current.push(entry);
      continue;
    }
    groups.push(finalizeGroup(current));
    current = [entry];
  }

  if (current.length > 0) {
    groups.push(finalizeGroup(current));
  }

  return groups;
}

function shellWrapperRiskForStep(
  step: CommandStep,
  risks: readonly CommandRisk[],
): Extract<CommandRisk, { kind: "shell-wrapper" }> | null {
  const risk = risks.find(
    (entry): entry is Extract<CommandRisk, { kind: "shell-wrapper" }> =>
      entry.kind === "shell-wrapper" && riskInsideStep(entry, step),
  );
  return risk ?? null;
}

function canInspectAssignment(explanation: CommandExplanation) {
  return (
    explanation.ok &&
    explanation.topLevelCommands.length === 1 &&
    !explanation.shapes.includes("pipeline") &&
    !hasBlockingRisk({
      ...explanation,
      risks: explanation.risks.filter((risk) => risk.kind !== "dynamic-assignment"),
    })
  );
}

async function inspectPositionalChild(segment: ExecCommandSegment, context: PlanningContext) {
  if (segment.shellBinding || segment.inspection || !canUseWrapperShellInvocation(segment, true)) {
    return;
  }
  const carrier = resolveShellPositionalCarrier(segment.argv, segment.firstExpansion);
  if (!carrier) {
    return;
  }
  if (!carrier.args) {
    segment.shellBinding = "unverified";
    return;
  }
  const name = normalizeExecutableToken(carrier.executable);
  if (
    isDispatchWrapperExecutable(name) ||
    POSIX_PARSEABLE_SHELL_WRAPPERS.has(name) ||
    name === "find" ||
    name === "xargs" ||
    name.endsWith("-wrapper")
  ) {
    return;
  }
  const child = await commandSegmentFromArgv([carrier.executable, ...carrier.args], context, {
    literalArgv: true,
  });
  child.firstExpansion = carrier.firstExpansion;
  segment.inspection = [child];
  segment.shellBinding = "parsed";
}

function wrapperPayloadPlan(params: {
  explanation: CommandExplanation;
  blockingRisk: ReturnType<typeof hasBlockingRisk>;
  topLevelSteps: CommandStepWithSegment[];
  nestedSteps: CommandStepWithSegment[];
}): ExecAuthorizationGroup[] | null {
  const wrapper = params.topLevelSteps[0];
  if (
    !wrapper ||
    hasCommandPrelude(wrapper.step) ||
    !canUseWrapperShellInvocation(wrapper.segment, true)
  ) {
    return null;
  }
  const { risks, operators = [] } = params.explanation;
  const wrapperRisk = shellWrapperRiskForStep(wrapper.step, risks);
  if (!wrapperRisk) {
    return null;
  }
  if (params.blockingRisk || wrapper.step.assignment) {
    if (
      params.blockingRisk === "dynamic-assignment" &&
      wrapper.step.assignment !== "opaque" &&
      canInspectAssignment(params.explanation) &&
      params.nestedSteps.length > 0 &&
      wrapper.segment.inspection?.length === params.nestedSteps.length &&
      params.nestedSteps.every(
        ({ step, segment }) =>
          step.parentCommandId === wrapper.step.id &&
          step.assignmentContext &&
          !segment.shellBinding &&
          !hasCommandPrelude(step),
      )
    ) {
      wrapper.segment.shellBinding = "parsed";
    }
    return null;
  }
  if (
    isPathScopedExecutableToken(wrapper.segment.argv[0] ?? "") ||
    params.topLevelSteps.length !== 1 ||
    isDirectShellPositionalCarrierCommand(wrapperRisk.payload)
  ) {
    return null;
  }
  const nestedStepsForWrapper = wrapper.step.id
    ? params.nestedSteps.filter((entry) => entry.step.parentCommandId === wrapper.step.id)
    : params.nestedSteps;
  if (
    !canUseReusableWrapperPayloadCandidates(nestedStepsForWrapper.map((entry) => entry.segment))
  ) {
    return null;
  }
  const transport: ExecAuthorizationTransport = {
    kind: "shell-wrapper",
    wrapperSegment: wrapper.segment,
    wrapperStep: wrapper.step,
    wrapperArgv: wrapper.segment.argv,
    inlineCommand: wrapperRisk.payload,
  };
  const operatorsForWrapper = wrapper.step.id
    ? operators.filter((operator) => operator.parentCommandId === wrapper.step.id)
    : operators;
  const groups = groupsFromSteps({
    steps: nestedStepsForWrapper,
    operators: operatorsForWrapper,
    transport,
    risks,
  });
  return groups.length > 0 ? groups : null;
}

function dialectForArgv(argv: readonly string[]): ExecAuthorizationDialect {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  if (POWERSHELL_NAMES.has(executable)) {
    return "powershell";
  }
  if (WINDOWS_CMD_NAMES.has(executable)) {
    return "windows-cmd";
  }
  return "argv";
}

function unanalyzablePlan(params: {
  dialect: ExecAuthorizationDialect;
  command: string;
  reason: string;
  inspection?: ExecCommandSegment[] | "incomplete";
  inspectionSteps?: CommandStep[];
  loginOperand?: ExecCommandSegment;
  reviewPlan?: ExecAuthorizationPlan;
}): ExecAuthorizationPlan {
  return {
    ok: false,
    dialect: params.dialect,
    originalCommand: params.command,
    reason: params.reason,
    inspection: params.inspection,
    inspectionSteps: params.inspectionSteps,
    loginOperand: params.loginOperand,
    reviewPlan: params.reviewPlan,
    groups: [],
    operators: [],
  };
}

function canBindLocalizedOutput(explanation: CommandExplanation): boolean {
  const [step] = explanation.topLevelCommands;
  if (!step || explanation.topLevelCommands.length !== 1 || hasCommandPrelude(step)) {
    return false;
  }
  if (step.executable !== "echo") {
    const format = step.argv[1];
    if (
      step.executable !== "printf" ||
      !format ||
      format.startsWith("-") ||
      step.argvSource?.[1]?.startsWith('$"')
    ) {
      return false;
    }
  }
  return explanation.risks.every(
    (risk) => risk.kind === "dynamic-argument" && /^\$"[^"$`\\]*"$/u.test(risk.text),
  );
}

function leavesFunctionsIntact(step: CommandStep, explanation: CommandExplanation) {
  return (
    path.isAbsolute(step.executable) ||
    ([":", "echo", "printf", "true", "false", "pwd", "test", "["].includes(step.executable) &&
      !explanation.risks.some(
        (r) => r.kind === "function-definition" && r.name === step.executable,
      ))
  );
}

function preservesFunctionDefinition(
  command: string,
  explanation: CommandExplanation,
  definition: CommandRisk,
) {
  const { startIndex, endIndex } = definition.span;
  let cursor = startIndex;
  for (const step of explanation.nestedCommands) {
    if (
      step.context !== "function-definition" ||
      step.span.startIndex < startIndex ||
      step.span.endIndex > endIndex
    ) {
      continue;
    }
    const gap = command.slice(cursor, step.span.startIndex);
    if (cursor === startIndex ? !gap.trimEnd().endsWith("{") : !/^[;\s]*$/u.test(gap)) {
      return false;
    }
    if (!leavesFunctionsIntact(step, explanation)) {
      return false;
    }
    cursor = step.span.endIndex;
  }
  return cursor > startIndex && /^[;\s}]*$/u.test(command.slice(cursor, endIndex));
}

async function planFromExplanation(params: {
  command: string;
  explanation: CommandExplanation;
  context: PlanningContext;
}): Promise<ExecAuthorizationPlan> {
  const blockingRisk = hasBlockingRisk(params.explanation);
  if (params.explanation.risks.some((risk) => risk.kind === "ambiguous-token-separator")) {
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason: blockingRisk ?? "ambiguous-token-separator",
      inspection: "incomplete",
    });
  }
  const [topLevelStep] = params.explanation.topLevelCommands;
  const canFallBackToExactWrapper =
    params.explanation.topLevelCommands.length === 1 &&
    Boolean(
      topLevelStep &&
      shellWrapperRiskForStep(topLevelStep, params.explanation.risks) &&
      !params.explanation.shapes.includes("top-level-special-assignment") &&
      !findUnanalyzableRisk(params.explanation, topLevelStep),
    );
  const bindOutput =
    blockingRisk === "dynamic-argument" && canBindLocalizedOutput(params.explanation);
  if (
    !params.explanation.ok ||
    !topLevelStep ||
    (blockingRisk && !canFallBackToExactWrapper && !bindOutput)
  ) {
    const inspection: ExecCommandSegment[] = [];
    const inspectionSteps = [
      ...params.explanation.topLevelCommands,
      ...params.explanation.nestedCommands,
    ].filter((step) => step.functionInvoked !== false);
    for (const step of inspectionSteps) {
      inspection.push(await commandSegmentFromStep(step, params.context));
    }
    const transport = params.context.shellArgv;
    if (
      transport &&
      inspection.length === 0 &&
      isDirectShellPositionalCarrierCommand(params.command) &&
      extractBindableShellWrapperInlineCommand([...transport]) === params.command
    ) {
      inspection.push(
        await commandSegmentFromArgv([...transport], params.context, { literalArgv: true }),
      );
    }
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason:
        blockingRisk ??
        (params.explanation.ok ? "no commands to authorize" : "unable to parse command"),
      inspection,
      inspectionSteps,
      loginOperand:
        blockingRisk === "dynamic-assignment" &&
        params.context.shellArgv &&
        isLoginShell(params.context.shellArgv) &&
        topLevelStep?.assignmentContext?.kind === "inert" &&
        !hasCommandPrelude(topLevelStep) &&
        inspection.length === 1 &&
        canInspectAssignment(params.explanation)
          ? inspection[0]
          : undefined,
    });
  }

  const topLevelSteps: CommandStepWithSegment[] = [];
  const wrappers = new Map<string, { root: ExecCommandSegment; parent: ExecCommandSegment }>();
  for (const step of params.explanation.topLevelCommands) {
    const segment = await commandSegmentFromStep(step, params.context);
    topLevelSteps.push({ step, segment });
    if (step.id) {
      wrappers.set(step.id, { root: segment, parent: segment });
    }
  }
  const nestedSteps: CommandStepWithSegment[] = [];
  for (const step of params.explanation.nestedCommands) {
    const wrapper = step.parentCommandId && wrappers.get(step.parentCommandId);
    if (step.functionInvoked === false || (!wrapper && step.context !== "wrapper-payload")) {
      continue;
    }
    const segment = await commandSegmentFromStep(step, params.context);
    const loginPayload =
      wrapper && isLoginShell(wrapper.parent.argv) && step.assignmentContext?.kind === "inert";
    if (!loginPayload && !step.functionInvoked && step.context === "wrapper-payload") {
      nestedSteps.push({ step, segment });
    }
    if (wrapper) {
      const { root, parent } = wrapper;
      const inspectSegment =
        segment.shellBinding === "changed-path" ||
        (!loginPayload &&
          !step.functionInvoked &&
          (root.shellBinding ||
            (step.assignmentContext && (segment.shellBinding || !isLoginShell(root.argv))) ||
            step.context !== "wrapper-payload"));
      if (inspectSegment) {
        (root.inspection ??= []).push(segment);
      }
      if (parent !== root || !inspectSegment) {
        parent.nestedInlineEval ??= detectInlineEvalInSegments([segment]) ?? undefined;
        root.nestedInlineEval ??= parent.nestedInlineEval;
      }
      if (step.id) {
        wrappers.set(step.id, { root, parent: segment });
      }
    }
  }
  if (!blockingRisk) {
    for (const { step, segment } of topLevelSteps) {
      if (!step.assignment && !hasCommandPrelude(step)) {
        await inspectPositionalChild(segment, params.context);
      }
    }
  }
  const payloadPlan = wrapperPayloadPlan({
    explanation: params.explanation,
    blockingRisk,
    topLevelSteps,
    nestedSteps,
  });
  const groups =
    payloadPlan ??
    groupsFromSteps({
      steps: topLevelSteps,
      operators: (params.explanation.operators ?? []).filter(
        (operator) => operator.parentCommandId === undefined,
      ),
      transport: { kind: "direct" },
      risks: params.explanation.risks,
    });
  const plan: ExecAuthorizationPlan = {
    ok: true,
    dialect: "posix-shell",
    originalCommand: params.command,
    groups,
    operators: params.explanation.operators ?? [],
  };
  if (nestedSteps.length) {
    const projected = new Set(
      groups.flatMap((group) => group.candidates.map((candidate) => candidate.sourceStep)),
    );
    const nested = nestedSteps.filter(({ step }) => !projected.has(step));
    if (nested.length) {
      const simple = params.explanation.shapes.every(
        (shape) => shape === "sequence" || shape === "group",
      );
      for (const risk of params.explanation.risks) {
        if (risk.kind !== "function-definition") {
          continue;
        }
        const owner =
          params.explanation.nestedCommands.findLast((step) => riskInsideStep(risk, step)) ??
          topLevelStep;
        const stable =
          simple && preservesFunctionDefinition(params.command, params.explanation, risk);
        let cursor = risk.span.endIndex;
        for (const entry of nested) {
          const { step } = entry;
          if (step.parentCommandId !== owner.id || step.span.startIndex < risk.span.endIndex) {
            continue;
          }
          const known =
            simple && /^[;\s]*$/u.test(params.command.slice(cursor, step.span.startIndex));
          const callsFunction = step.executable === risk.name;
          if (callsFunction) {
            entry.functionCall = known ? "local" : "possible";
          }
          if (
            known &&
            (leavesFunctionsIntact(step, params.explanation) || (stable && callsFunction))
          ) {
            cursor = step.span.endIndex;
          }
        }
      }
      plan.nestedSteps = nested;
    }
  }
  if (bindOutput && !params.context.localFileBinding) {
    return unanalyzablePlan({
      dialect: plan.dialect,
      command: params.command,
      reason: blockingRisk,
      inspection: topLevelSteps.map(({ segment }) => segment),
      inspectionSteps: topLevelSteps.map(({ step }) => step),
      reviewPlan: plan,
    });
  }
  return plan;
}

export async function planShellAuthorization(
  params: PlanningContext & { command: string },
): Promise<ExecAuthorizationPlan> {
  const windows = params.platform === "win32";
  try {
    if (windows) {
      const shell = normalizeExecutableToken(params.shellArgv?.[0] ?? "");
      const direct = shell === "bash";
      const source = direct ? params.command : windowsShellInspectionSource(params.command);
      const inspection: ExecCommandSegment[] = [];
      if (
        (direct || POWERSHELL_NAMES.has(shell)) &&
        windowsBashPatternOffset(source, direct) !== undefined
      ) {
        const explanation = await explainShellCommand(source, {
          ...params,
          posixSource: direct,
        });
        for (const step of [...explanation.topLevelCommands, ...explanation.nestedCommands]) {
          if (step.functionInvoked !== false && detectInlineEvalArgv(step.argv)) {
            inspection.push({ raw: step.text, argv: step.argv, resolution: null });
          }
        }
      }
      return unanalyzablePlan({
        dialect: "windows-cmd",
        command: params.command,
        reason: "non-POSIX shell command",
        inspection,
      });
    }
    const explanation = await explainShellCommand(params.command, params);
    return await planFromExplanation({
      command: params.command,
      explanation,
      context: params,
    });
  } catch (error) {
    return unanalyzablePlan({
      dialect: windows ? "windows-cmd" : "posix-shell",
      command: params.command,
      reason: error instanceof Error ? error.message : "unable to parse command",
      inspection: "incomplete",
    });
  }
}

export async function planExecAuthorization(params: {
  analysis: ExecCommandAnalysis;
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ExecAuthorizationPlan> {
  const command =
    params.command ??
    params.analysis.segments
      .map((segment) => segment.raw)
      .join(params.analysis.chains ? " && " : " | ");
  if (!params.analysis.ok) {
    return unanalyzablePlan({
      dialect: "argv",
      command,
      reason: params.analysis.reason ?? "unable to parse command",
    });
  }

  const argv = params.analysis.segments[0]?.argv ?? [];
  const dialect = dialectForArgv(argv);
  if (dialect !== "argv") {
    return unanalyzablePlan({
      dialect,
      command,
      reason: "non-POSIX command wrapper",
    });
  }

  if (params.analysis.segments.length === 1) {
    const wrapperSegment = params.analysis.segments[0];
    const inlineCommand = extractBindableShellWrapperInlineCommand(argv);
    if (inlineCommand && wrapperSegment && canUseWrapperShellInvocation(wrapperSegment)) {
      const shellPlan = await planShellAuthorization({
        command: inlineCommand,
        shellArgv: argv,
        cwd: params.cwd,
        env: params.env,
      });
      if (shellPlan.ok) {
        const nestedSegments = shellPlan.groups.flatMap((group) =>
          group.candidates.map((candidate) => candidate.sourceSegment),
        );
        if (canUseReusableWrapperPayloadCandidates(nestedSegments)) {
          const persistNestedPayloads = !isUnresolvedPathScopedExecutable(wrapperSegment);
          const groups = shellPlan.groups.map((group) => ({
            ...group,
            candidates: group.candidates.map((candidate) => {
              const transport: ExecAuthorizationTransport = {
                kind: "shell-wrapper",
                wrapperSegment,
                wrapperArgv: wrapperSegment.argv,
                inlineCommand,
              };
              return {
                ...candidate,
                transport,
                allowAlways: persistNestedPayloads ? candidate.allowAlways : false,
              };
            }),
          }));
          return {
            ok: true,
            dialect: "argv",
            originalCommand: command,
            groups,
            operators: shellPlan.operators,
          };
        }
      }
    }
  }

  const steps: CommandStepWithSegment[] = [];
  for (const [index, segment] of params.analysis.segments.entries()) {
    steps.push({
      step: {
        context: "top-level" as const,
        executable: segment.argv[0] ?? "",
        argv: segment.argv,
        text: segment.raw,
        span: {
          startIndex: index,
          endIndex: index + segment.raw.length,
          startPosition: { row: 0, column: index },
          endPosition: { row: 0, column: index + segment.raw.length },
        },
        executableSpan: {
          startIndex: index,
          endIndex: index + (segment.argv[0]?.length ?? 0),
          startPosition: { row: 0, column: index },
          endPosition: { row: 0, column: index + (segment.argv[0]?.length ?? 0) },
        },
      },
      segment:
        segment.resolution === null
          ? await commandSegmentFromArgv(
              segment.argv,
              {
                cwd: params.cwd,
                env: params.env,
              },
              { sourceArgv: segment.sourceArgv },
            )
          : segment,
    });
  }
  const groups = groupsFromSteps({
    steps,
    transport: { kind: "direct" },
    risks: [],
  });
  return {
    ok: true,
    dialect: "argv",
    originalCommand: command,
    groups,
    operators: [],
  };
}
