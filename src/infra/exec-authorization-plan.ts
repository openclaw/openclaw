import { lstat } from "node:fs/promises";
import path from "node:path";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveProgramFile } from "./command-analysis/inline-eval.js";
import {
  detectInlineEvalArgv,
  detectInlineEvalInSegments,
  inspectInlineEvalArgv,
  isDispatchLauncher,
} from "./command-analysis/risks.js";
import { explainShellCommand } from "./command-explainer/extract.js";
import type {
  CommandExplanation,
  CommandOperator,
  CommandRisk,
  CommandStep,
} from "./command-explainer/types.js";
import {
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  resolveCommandResolutionFromArgv,
  type ShellChainOperator,
} from "./exec-approvals-analysis.js";
import {
  wrapperCoversBlockingSyntax,
  hasBlockingRisk,
  hasUnquotedShellExpansionSource,
  NON_REUSABLE_RISKS,
  riskInsideStep,
  shellWrapperPreludeReasons,
  stepReasons,
} from "./exec-authorization-risks.js";
import {
  isInstalledCommand,
  isPosixScriptShell,
  resolveLiteralExecutable,
} from "./exec-command-resolution.js";
import {
  extractBindableShellWrapperInlineCommand,
  normalizeExecutableToken,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import {
  hasPosixInteractiveStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeScript,
  parseShellPositionalCarrier,
  resolvePosixInlineCommand,
  POSIX_INLINE_COMMAND_FLAGS,
} from "./shell-inline-command.js";
import {
  hasPosixShellStartupBeforeInlineCommand,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  POWERSHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
} from "./shell-wrapper-resolution.js";
import {
  hasPosixShellCodeLoadingOption,
  resolvePosixShellScriptOperand,
} from "./system-run-shell-file-operand.js";

type ExecAuthorizationDialect = "argv" | "posix-shell" | "windows-cmd" | "powershell";

type ExecAuthorizationRelationship = "simple" | "pipeline";

type ExecAuthorizationTransport =
  | { kind: "direct" }
  | {
      kind: "shell-wrapper";
      wrapperSegment: ExecCommandSegment;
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
      operators: CommandOperator[];
    }
  | {
      ok: false;
      dialect: ExecAuthorizationDialect;
      originalCommand: string;
      reason: string;
      inspection?: ExecCommandSegment[] | "incomplete";
      loginOperand?: ExecCommandSegment;
      groups: [];
      operators: [];
    };

type CommandStepWithSegment = {
  step: CommandStep;
  segment: ExecCommandSegment;
};

type PlanningContext = {
  remote?: boolean;
  matchesPreparedPayload?: (wrapper: ExecCommandSegment, child: ExecCommandSegment) => boolean;
  cwd?: string;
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

export async function commandSegmentFromStep(
  step: CommandStep,
  context: PlanningContext,
): Promise<ExecCommandSegment> {
  const assignment = step.assignmentContext;
  const {
    argv,
    dispatchChain: chain,
    wrapperChain,
    shellWrapperExecutable,
  } = resolveExecWrapperTrustPlan(step.argv);
  const shell = normalizeExecutableToken(argv[0] ?? "");
  const sourceAt = (index: number) => step.argvSource?.[index];
  const expands = (word: string) =>
    hasUnquotedShellExpansionSource(word, step.zshEquals, step.zshExpansion);
  const offset = step.argv.length - argv.length;
  const mawkSegment =
    shell === "mawk" &&
    (!context.unknownInheritedEnv || (context.localFileBinding && path.isAbsolute(argv[0] ?? "")))
      ? await commandSegmentFromArgv(step.argv, context)
      : undefined;
  const selection = resolveProgramFile(argv, shell, {
    resolvedExecutable: path.basename(mawkSegment?.resolution?.execution.resolvedRealPath ?? ""),
    changedAwkPath: step.changedAwkPath,
    expands: (index) => expands(sourceAt(offset + index) ?? ""),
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
  const scriptIndex =
    programIndex ??
    (POSIX_PARSEABLE_SHELL_WRAPPERS.has(shell) && (assignment || step.text.includes("~"))
      ? (resolvePosixShellScriptOperand(argv, shell)?.index ?? null)
      : null);
  const index = typeof scriptIndex === "number" ? offset + scriptIndex : -1;
  const script = step.argv[index];
  const source = sourceAt(index);
  const home = context.unknownInheritedEnv || assignment?.home ? undefined : context.env?.HOME;
  const executable = step.executable;
  const homePath = (word: string | undefined, position: number) =>
    word?.startsWith("~/") &&
    sourceAt(position) === word &&
    !hasUnquotedShellExpansionSource(word.slice(2)) &&
    home &&
    path.isAbsolute(home) &&
    !hasCommandPrelude(step) &&
    !(context.shellArgv && hasPosixShellStartupBeforeInlineCommand([...context.shellArgv]))
      ? home + word.slice(1)
      : undefined;
  const homeScript = homePath(script, index);
  const homeExecutable = homePath(executable, 0);
  const resolvedArgv = homeScript ? step.argv.with(index, homeScript) : step.argv;
  const segment =
    homeExecutable || homeScript
      ? await commandSegmentFromArgv(
          homeExecutable ? resolvedArgv.with(0, homeExecutable) : resolvedArgv,
          context,
          step.argv,
        )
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
  const resolved = segment.resolution?.execution.resolvedPath;
  const resolvedHome = (position: number) =>
    (homeScript && position === index) || (homeExecutable && position === 0);
  let expansion = step.expansionIndices?.find((position) => !resolvedHome(position)) ?? -1;
  if (step.zshEquals && (assignment || step.zshExpansion)) {
    const uncertain = step.argv.findIndex((_, position) => {
      const word = sourceAt(position);
      return word === undefined || expands(resolvedHome(position) ? word.slice(1) : word);
    });
    if (uncertain >= 0 && (expansion < 0 || uncertain < expansion)) {
      expansion = uncertain;
    }
  }
  let blocked =
    (Boolean(assignment || homeExecutable || homeScript) &&
      expansion >= 0 &&
      expansion <= Math.max(offset, index)) ||
    (programIndex !== null && !homeScript && (!source || expands(source)));
  for (const [token] of chain ?? [step.argv, argv]) {
    if (
      !assignment &&
      !wrapperChain.length &&
      token === executable &&
      step.expansionIndices?.[0] !== 0 &&
      segment.resolution?.execution.resolvedRealPath
    ) {
      continue;
    }
    if (
      !isExactShellPath(token) ||
      (token.startsWith("~") &&
        !(homeExecutable && token === executable && !/\/\.\.(?:\/|$)/u.test(token))) ||
      (token.includes("/..") && !(await resolveShellScriptPath(token, context.cwd)))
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
  if (
    !homeScript &&
    script !== undefined &&
    (!isExactShellPath(script, step.text) ||
      (assignment &&
        script.includes("/..") &&
        !(await resolveShellScriptPath(script, context.cwd))))
  ) {
    segment.shellBinding = "unverified";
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
    } else if (expansion > 0) {
      segment.firstExpansion = expansion;
    }
  } else if (expansion >= 0) {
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

export async function detectResolvedInlineEval(
  argv: string[],
  context: Pick<PlanningContext, "cwd" | "env">,
  realPath?: string,
) {
  if (process.platform === "win32") {
    return detectInlineEvalArgv(argv);
  }
  const inspection = inspectInlineEvalArgv(argv, false, { realPath });
  let step = inspection.next();
  while (!step.done) {
    const receiver = await resolveLiteralExecutable(step.value[0] ?? "", {
      cwd: context.cwd,
      env: context.env,
      useCache: false,
    });
    step = inspection.next(receiver.resolvedRealPath);
  }
  return step.value;
}

async function commandSegmentFromArgv(
  argv: string[],
  context: PlanningContext,
  sourceArgv?: string[],
): Promise<ExecCommandSegment> {
  const segment: ExecCommandSegment = {
    raw: argv.join(" "),
    argv,
    sourceArgv,
    resolution: await resolveCommandResolutionFromArgv(
      argv,
      context.cwd,
      context.env,
      normalizePlanningPlatform(context.platform),
      { retained: context.remote ? "remote" : "local" },
    ),
  };
  const effective = segment.resolution?.effectiveArgv ?? argv;
  const real = segment.resolution?.execution.resolvedRealPath;
  const dispatched = segment.resolution?.wrapperChain?.some(isDispatchLauncher);
  if (
    !context.remote &&
    context.platform !== "win32" &&
    (dispatched ||
      isDispatchLauncher(effective[0] ?? "") ||
      (real && isDispatchLauncher(real)) ||
      isShellExecutable(effective) ||
      (real && isPosixScriptShell(real)))
  ) {
    segment.nestedInlineEval =
      (await detectResolvedInlineEval(
        dispatched ? argv : effective,
        context,
        dispatched ? undefined : real,
      )) ?? undefined;
  }
  return segment;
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
): boolean {
  const firstExecutable = segments[0]?.argv[0]?.trim() ?? "";
  if (!firstExecutable) {
    return false;
  }
  if (segments.some((segment) => isPathScopedExecutableToken(segment.argv[0]?.trim() ?? ""))) {
    return false;
  }
  return !segments.some((segment) =>
    normalizeExecutableToken(segment.argv[0] ?? "").endsWith("-wrapper"),
  );
}

function isShellExecutable(argv: readonly string[]): boolean {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  return POSIX_PARSEABLE_SHELL_WRAPPERS.has(executable);
}

export function canDelegateShell(
  argv: string[],
  target: string | undefined,
  lookup = argv[0],
): boolean {
  const token = argv[0] ?? "";
  const shell = normalizeExecutableToken(token);
  if (
    !target ||
    path.posix.basename(token) !== shell ||
    (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(shell) && !POWERSHELL_WRAPPERS.has(shell)) ||
    hasPosixShellCodeLoadingOption(argv, shell) ||
    (shell === "zsh" && resolvePosixInlineCommand(argv).changesQuoting)
  ) {
    return false;
  }
  if (shell === "sh" && isInstalledCommand("sh", lookup) && isInstalledCommand("busybox", target)) {
    return true;
  }
  const actual = path.posix.basename(target);
  if (actual !== shell && !(shell === "sh" && POSIX_PARSEABLE_SHELL_WRAPPERS.has(actual))) {
    return false;
  }
  if (isInstalledCommand(actual, target)) {
    return true;
  }
  if (actual === "pwsh") {
    return /^\/(?:opt|usr\/local)\/microsoft\/powershell\/7(?:-preview)?\/pwsh$/u.test(target);
  }
  const installed =
    /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/([^/]+)\/[0-9][^/]*\/bin\/[^/]+$/u.exec(target);
  return installed?.[1] === actual;
}

function hasLiteralWrapperInvocation(
  segment: ExecCommandSegment,
  inspectAbsolute = false,
): boolean {
  if (segment.firstExpansion !== undefined) {
    return false;
  }
  const argv = segment.argv;
  const token = argv[0]?.trim() ?? "";
  if (
    segment.resolution?.policyBlocked ||
    (isPathScopedExecutableToken(token) && !(inspectAbsolute && path.isAbsolute(token)))
  ) {
    return false;
  }
  return isShellExecutable(argv) && extractBindableShellWrapperInlineCommand(argv) !== null;
}

function canUseWrapperShellInvocation(segment: ExecCommandSegment): boolean {
  return canDelegateShell(
    segment.argv,
    segment.resolution?.execution.resolvedRealPath,
    segment.resolution?.execution.resolvedPath,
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

export function effectiveExpansionIndex(segment: ExecCommandSegment): number | undefined {
  if (segment.firstExpansion === undefined) {
    return undefined;
  }
  const effective = segment.resolution?.effectiveArgv ?? segment.argv;
  return segment.firstExpansion - (segment.argv.length - effective.length);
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
    params.segment.resolution?.policyBlocked ||
    preludeReasons.length > 0 ||
    (effectiveExpansionIndex(params.segment) ?? Infinity) <= 0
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
      params.segment.firstExpansion === undefined &&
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

async function wrapperPayloadPlan(params: {
  context: PlanningContext;
  explanation: CommandExplanation;
  blockingRisk: ReturnType<typeof hasBlockingRisk>;
  topLevelSteps: CommandStepWithSegment[];
  nestedSteps: CommandStepWithSegment[];
}): Promise<ExecAuthorizationGroup[] | null> {
  const wrapper = params.topLevelSteps[0];
  if (
    !wrapper ||
    hasCommandPrelude(wrapper.step) ||
    !hasLiteralWrapperInvocation(wrapper.segment, true) ||
    resolvePosixInlineCommand(wrapper.segment.argv).valueTokenIndex !==
      wrapper.segment.argv.length - 1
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
      !params.context.remote &&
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
  if (parseShellPositionalCarrier(wrapperRisk.payload)) {
    return null;
  }
  const nestedStepsForWrapper = wrapper.step.id
    ? params.nestedSteps.filter((entry) => entry.step.parentCommandId === wrapper.step.id)
    : params.nestedSteps;
  const payloadSegments = nestedStepsForWrapper.map((entry) => entry.segment);
  if (
    isPathScopedExecutableToken(wrapper.segment.argv[0] ?? "") ||
    params.topLevelSteps.length !== 1 ||
    !canUseReusableWrapperPayloadCandidates(payloadSegments)
  ) {
    return null;
  }
  if (params.context.remote) {
    const [child] = payloadSegments;
    if (
      !child ||
      payloadSegments.length !== 1 ||
      !params.context.matchesPreparedPayload?.(wrapper.segment, child)
    ) {
      return null;
    }
  } else if (!canUseWrapperShellInvocation(wrapper.segment)) {
    if (!wrapper.segment.shellBinding && !wrapper.segment.inspection) {
      wrapper.segment.shellBinding = "parsed";
      wrapper.segment.inspection = payloadSegments;
    }
    return null;
  }
  const transport: ExecAuthorizationTransport = {
    kind: "shell-wrapper",
    wrapperSegment: wrapper.segment,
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
  loginOperand?: ExecCommandSegment;
}): ExecAuthorizationPlan {
  return {
    ok: false,
    dialect: params.dialect,
    originalCommand: params.command,
    reason: params.reason,
    inspection: params.inspection,
    loginOperand: params.loginOperand,
    groups: [],
    operators: [],
  };
}

async function planFromExplanation(params: {
  command: string;
  explanation: CommandExplanation;
  context: PlanningContext;
}): Promise<ExecAuthorizationPlan> {
  const blockingRisk = hasBlockingRisk(params.explanation);
  const { topLevelCommands } = params.explanation;
  const [topLevelStep] = topLevelCommands;
  const canFallBackToExactWrapper =
    blockingRisk &&
    !params.explanation.shapes.includes("top-level-special-assignment") &&
    (topLevelCommands.length === 1 ||
      blockingRisk === "dynamic-argument" ||
      blockingRisk === "ambiguous-token-separator") &&
    topLevelCommands.some(
      (step) =>
        shellWrapperRiskForStep(step, params.explanation.risks) &&
        wrapperCoversBlockingSyntax(params.explanation, step, hasCommandPrelude(step)),
    );
  if (!params.explanation.ok || !topLevelStep || (blockingRisk && !canFallBackToExactWrapper)) {
    const inspection: ExecCommandSegment[] = [];
    for (const step of [
      ...params.explanation.topLevelCommands,
      ...params.explanation.nestedCommands,
    ]) {
      if (step.functionInvoked !== false) {
        inspection.push(await commandSegmentFromStep(step, params.context));
      }
    }
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason:
        blockingRisk ??
        (params.explanation.ok ? "no commands to authorize" : "unable to parse command"),
      inspection,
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
  const payloadPlan = await wrapperPayloadPlan({
    context: params.context,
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
  return {
    ok: true,
    dialect: "posix-shell",
    originalCommand: params.command,
    groups,
    operators: params.explanation.operators ?? [],
  };
}

export async function planShellAuthorization(
  params: PlanningContext & { command: string; remotePaths?: "caller" | "node" },
): Promise<ExecAuthorizationPlan> {
  if (params.platform === "win32") {
    return unanalyzablePlan({
      dialect: "windows-cmd",
      command: params.command,
      reason: "non-POSIX shell command",
    });
  }
  try {
    const shellArgv =
      params.shellArgv &&
      (resolveShellWrapperTransportArgv([...params.shellArgv]) ?? params.shellArgv);
    const context = { ...params, shellArgv, remote: params.remotePaths !== undefined };
    const explanation = await explainShellCommand(params.command, context);
    return await planFromExplanation({ command: params.command, explanation, context });
  } catch (error) {
    return unanalyzablePlan({
      dialect: "posix-shell",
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
    if (
      inlineCommand &&
      wrapperSegment &&
      hasLiteralWrapperInvocation(wrapperSegment) &&
      canUseWrapperShellInvocation(wrapperSegment)
    ) {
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
              segment.sourceArgv,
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
