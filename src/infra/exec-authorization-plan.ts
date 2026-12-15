import { realpath } from "node:fs/promises";
import path from "node:path";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveCarrierCommandArgv } from "./command-carriers.js";
import { explainShellCommand } from "./command-explainer/extract.js";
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
  resolvePlannedSegmentArgv,
  type ShellChainOperator,
} from "./exec-approvals-analysis.js";
import {
  findUnanalyzableRisk,
  hasBlockingRisk,
  NON_REUSABLE_RISKS,
  riskInsideStep,
  shellWrapperPreludeReasons,
  stepReasons,
} from "./exec-authorization-risks.js";
import { isSafeBuiltinSegment } from "./exec-safe-builtins.js";
import {
  extractBindableShellWrapperInlineCommand,
  normalizeExecutableToken,
} from "./exec-wrapper-resolution.js";
import {
  hasPosixInteractiveStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeInlineCommand,
  isDirectShellPositionalCarrierCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "./shell-inline-command.js";
import { POSIX_PARSEABLE_SHELL_WRAPPERS } from "./shell-wrapper-resolution.js";

type ExecAuthorizationDialect = "argv" | "posix-shell" | "windows-cmd" | "powershell";

type ExecAuthorizationRelationship = "simple" | "pipeline";

type ExecAuthorizationTransport =
  | { kind: "direct" }
  | {
      kind: "shell-wrapper";
      wrapperSegment: ExecCommandSegment;
      wrapperArgv: string[];
      inlineCommand: string;
      payloadSpan?: CommandStep["span"];
    };

type ExecAuthorizationTrustMode = "executable" | "exact-command" | "prompt-only";

export type ExecAuthorizationCandidate = {
  sourceSegment: ExecCommandSegment;
  sourceStep: CommandStep;
  transport: ExecAuthorizationTransport;
  trustMode: ExecAuthorizationTrustMode;
  allowAlways: boolean;
  requiredCwd?: string;
  pinExecutable?: true;
  commandOperandIndex?: number;
  unrestrictedManualArgs?: true;
  effectiveCwd?: string | null;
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
      groups: [];
      operators: [];
    };

type CommandStepWithSegment = {
  step: CommandStep;
  segment: ExecCommandSegment;
};

type PlanningContext = {
  nodeDirectory?: "prepared" | "execution";
  remoteExecution?: boolean;
  deferDirectoryEvaluation?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

const POWERSHELL_NAMES = new Set(["powershell", "pwsh"]);
const WINDOWS_CMD_NAMES = new Set(["cmd", "cmd.exe"]);
const POSITIONAL_CARRIER_BLOCKED_EXECUTABLES = new Set(["find", "xargs"]);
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

async function commandSegmentFromStep(
  step: CommandStep,
  context: PlanningContext,
): Promise<ExecCommandSegment> {
  const segment = await commandSegmentFromArgv(step.argv, context);
  segment.raw = step.text;
  return segment;
}

async function commandSegmentFromArgv(
  argv: string[],
  context: PlanningContext,
  sourceArgv?: string[],
): Promise<ExecCommandSegment> {
  return {
    raw: argv.join(" "),
    argv,
    sourceArgv,
    resolution: await resolveCommandResolutionFromArgv(
      argv,
      context.cwd,
      context.env,
      context.platform,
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

function canUseWrapperShellInvocation(segment: ExecCommandSegment): boolean {
  const argv = segment.argv;
  if (isPathScopedExecutableToken(argv[0]?.trim() ?? "")) {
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
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(wrapperPrefixForStep(step).trimStart());
}

async function positionalCarrierSteps(params: {
  wrapper: CommandStepWithSegment;
  context: PlanningContext;
}): Promise<CommandStepWithSegment[] | null> {
  const inlineMatch = resolveInlineCommandMatch(
    params.wrapper.segment.argv,
    POSIX_INLINE_COMMAND_FLAGS,
    { allowCombinedC: true },
  );
  if (inlineMatch.valueTokenIndex === null || !inlineMatch.command) {
    return null;
  }
  if (!canUseWrapperShellInvocation(params.wrapper.segment)) {
    return null;
  }
  if (!isDirectShellPositionalCarrierCommand(inlineMatch.command)) {
    return null;
  }
  const carriedArgv = params.wrapper.segment.argv
    .slice(inlineMatch.valueTokenIndex + 1)
    .filter((token) => token.trim().length > 0);
  if (carriedArgv.length === 0) {
    return null;
  }
  const carriedName = normalizeExecutableToken(carriedArgv[0] ?? "");
  if (
    isDispatchWrapperExecutable(carriedName) ||
    POSITIONAL_CARRIER_BLOCKED_EXECUTABLES.has(carriedName) ||
    POSIX_PARSEABLE_SHELL_WRAPPERS.has(carriedName) ||
    carriedName.endsWith("-wrapper")
  ) {
    return null;
  }
  const raw = carriedArgv.join(" ");
  const carriedSpan = {
    startIndex: params.wrapper.step.span.endIndex,
    endIndex: params.wrapper.step.span.endIndex,
    startPosition: params.wrapper.step.span.endPosition,
    endPosition: params.wrapper.step.span.endPosition,
  };
  const step: CommandStep = {
    context: "wrapper-payload",
    executable: carriedArgv[0] ?? "",
    argv: carriedArgv,
    text: raw,
    span: carriedSpan,
    executableSpan: carriedSpan,
  };
  return [
    {
      step,
      segment: await commandSegmentFromArgv(
        carriedArgv,
        params.context,
        params.wrapper.segment.sourceArgv,
      ),
    },
  ];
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
    sourceSegment: params.segment,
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
    if (operator === "pipe") {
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

async function wrapperPayloadPlan(params: {
  context: PlanningContext;
  allowNestedPayload: boolean;
  topLevelSteps: CommandStepWithSegment[];
  nestedSteps: CommandStepWithSegment[];
  operators: readonly CommandOperator[];
  risks: readonly CommandRisk[];
}): Promise<ExecAuthorizationGroup[] | null> {
  const wrapper = params.topLevelSteps[0];
  if (!wrapper) {
    return null;
  }
  const wrapperRisk = shellWrapperRiskForStep(wrapper.step, params.risks);
  if (!wrapperRisk) {
    return null;
  }
  if (hasCommandPrelude(wrapper.step)) {
    return null;
  }
  if (!canUseWrapperShellInvocation(wrapper.segment)) {
    return null;
  }
  if (!params.allowNestedPayload) {
    return null;
  }
  const carriedSteps = await positionalCarrierSteps({ wrapper, context: params.context });
  const nestedStepsForWrapper = wrapper.step.id
    ? params.nestedSteps.filter((entry) => entry.step.parentCommandId === wrapper.step.id)
    : params.nestedSteps;
  if (
    !carriedSteps &&
    (params.topLevelSteps.length !== 1 ||
      !canUseReusableWrapperPayloadCandidates(nestedStepsForWrapper.map((entry) => entry.segment)))
  ) {
    return null;
  }
  const payloadIndex = resolveInlineCommandMatch(wrapper.segment.argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  }).valueTokenIndex;
  const transport: ExecAuthorizationTransport = {
    kind: "shell-wrapper",
    payloadSpan: payloadIndex === null ? undefined : wrapper.step.argvSpans?.[payloadIndex],
    wrapperSegment: wrapper.segment,
    wrapperArgv: wrapper.segment.argv,
    inlineCommand: wrapperRisk.payload,
  };
  const operatorsForWrapper = wrapper.step.id
    ? params.operators.filter((operator) => operator.parentCommandId === wrapper.step.id)
    : params.operators;
  const groups = groupsFromSteps({
    steps: carriedSteps ?? nestedStepsForWrapper,
    operators: carriedSteps ? undefined : operatorsForWrapper,
    transport,
    risks: params.risks,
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
}): ExecAuthorizationPlan {
  return {
    ok: false,
    dialect: params.dialect,
    originalCommand: params.command,
    reason: params.reason,
    groups: [],
    operators: [],
  };
}

// undefined means the original request; null means multiple or unknown directories.
type Directory = string | null | undefined;

// Parse options once for both dot-only no-ops and absolute destinations.
// Only accept static spellings; argv supplies the decoded operand.
function parseLiteralCd(step: CommandStep): DirectoryEffect {
  let index = 1;
  while (/^-[LP]+$/u.test(step.argv[index] ?? "")) {
    index++;
  }
  if (step.argv[index] === "--") {
    index++;
  }
  const target = step.argv[index];
  if (!target || index + 1 !== step.argv.length) {
    return "unknown";
  }
  if (/^\.(?:\/+\.)*\/*$/u.test(target) && !/[$`]/u.test(step.text)) {
    return "unchanged";
  }
  // Builtin dispatch already verified the decoded name, including quoted cd.
  // Validate only the option and operand source after that token.
  const args = step.text.slice(step.executableSpan.endIndex - step.span.startIndex);
  if (
    !/^(?:[ \t]+-[LP]+)*(?:[ \t]+--)?[ \t]+(?:'[^']*'|"[^"$`\\]*"|[a-zA-Z0-9_./-]+)$/u.test(
      args.trimEnd(),
    )
  ) {
    return "unknown";
  }
  // A plain builtin failure keeps the input directory even when the
  // successful destination depends on live shell state.
  if (
    !path.posix.isAbsolute(target) ||
    target.split("/").includes("..") ||
    target.startsWith("//")
  ) {
    return { destination: null };
  }
  return { destination: path.posix.resolve(target) };
}

async function resolveCdDirectory(
  normalized: string,
  context: PlanningContext,
): Promise<Directory> {
  // Node admission may only preserve the location established by preparation.
  // The remote evaluator never resolves a path against the Gateway filesystem.
  if (context.nodeDirectory && normalized !== context.cwd) {
    return null;
  }
  if (context.remoteExecution) {
    return context.nodeDirectory === "prepared" ? normalized : null;
  }
  const physical = await realpath(normalized).catch(() => null);
  // Preserve an alias of the request directory as an explicit destination:
  // the renderer still verifies the physical path before using the grant.
  return physical === normalized || physical === context.cwd ? physical : null;
}

type DirectoryEffect = "unchanged" | { destination: string | null } | "unknown";

function directoryEffect(
  candidate: ExecAuthorizationCandidate,
  builtin: boolean,
  context: PlanningContext,
): DirectoryEffect {
  const step = candidate.sourceStep;
  const head = step.argv[0];
  if (head === "cd") {
    if (!builtin && !context.remoteExecution) {
      // Only preserve the parent directory if dispatch pins the external target.
      const target = resolvePlannedSegmentArgv(candidate.sourceSegment)?.[0];
      if (target && path.posix.isAbsolute(target)) {
        candidate.pinExecutable = true;
        return "unchanged";
      }
      return "unknown";
    }
    const effect = parseLiteralCd(step);
    if (effect === "unchanged") {
      return effect;
    }
    candidate.allowAlways = false;
    return step.indirectStatus ? "unknown" : effect;
  }
  if (head !== "command") {
    return head === "pushd" || head === "popd" || head === "builtin" ? "unknown" : "unchanged";
  }
  if (!builtin && candidate.sourceSegment.resolution?.wrapperChain?.length) {
    const target = resolvePlannedSegmentArgv(candidate.sourceSegment)?.[0];
    const pinned = !context.remoteExecution && context.nodeDirectory !== "prepared";
    const carried = resolveCarrierCommandArgv(step.argv);
    const operand = carried?.[0];
    const explicit =
      operand &&
      path.posix.isAbsolute(operand) &&
      operand === candidate.sourceSegment.resolution.effectiveArgv?.[0];
    if ((pinned || explicit) && target && path.posix.isAbsolute(target)) {
      if (pinned && context.nodeDirectory === "execution" && !explicit) {
        candidate.pinExecutable = true;
        // The first carrier can lead to another transparent wrapper. Pin the
        // final operand only when its entire argv is an exact source suffix.
        const effective = candidate.sourceSegment.resolution.effectiveArgv;
        if (effective?.length) {
          const index = step.argv.length - effective.length;
          if (
            index > 0 &&
            effective.every((token, offset) => step.argv[index + offset] === token)
          ) {
            candidate.commandOperandIndex = index;
          }
        }
      }
      return "unchanged";
    }
  }
  return "unknown";
}

export async function applyDirectoryContext(
  groups: ExecAuthorizationGroup[],
  operators: CommandOperator[],
  context: PlanningContext,
  visit?: (candidate: ExecAuthorizationCandidate) => Promise<boolean>,
) {
  const links = new Map(operators.map((op) => [op.fromCommandId, op.kind]));
  const mergeDirectory = (a: Directory, b: Directory): Directory => {
    if (a === b) {
      return a;
    }
    // Keep the explicit destination so the renderer checks even a same-path join.
    if (
      context.cwd &&
      (a === undefined ? context.cwd : a) === (b === undefined ? context.cwd : b)
    ) {
      return context.cwd;
    }
    return null;
  };
  let success: Directory;
  let failure: Directory;
  let link: CommandOperator["kind"] | undefined;
  for (const group of groups) {
    // && and || have equal precedence. Retain the skipped branch for later joins.
    const input: Directory =
      link === "and" ? success : link === "or" ? failure : mergeDirectory(success, failure);
    let passed: Directory = input;
    let failed: Directory = input;
    for (const candidate of group.candidates) {
      if (input !== undefined) {
        candidate.allowAlways = false;
        candidate.effectiveCwd = input;
      }
      const builtin = visit
        ? await visit(candidate)
        : isSafeBuiltinSegment({ segment: candidate.sourceSegment, platform: context.platform });
      // A command carrier only needs a directory-tracking pin if another
      // group can consume its result. Keep independent launch guards intact.
      if (candidate.sourceStep.argv[0] === "command" && group === groups.at(-1)) {
        continue;
      }
      const effect = directoryEffect(candidate, builtin, context);
      // Non-final stages run outside the parent. A no-op preserves both
      // outcomes even when the shell runs the final stage in the parent.
      if (effect === "unchanged" || candidate !== group.candidates.at(-1)) {
        continue;
      }
      if (typeof effect === "object" && group.candidates.length === 1) {
        passed =
          effect.destination === null
            ? null
            : await resolveCdDirectory(effect.destination, context);
      } else {
        passed = null;
        failed = null;
      }
    }
    success = link === "or" ? mergeDirectory(success, passed) : passed;
    failure = link === "and" ? mergeDirectory(failure, failed) : failed;
    const id = group.candidates.at(-1)?.sourceStep.id;
    link = id ? links.get(id) : undefined;
  }
}

async function planFromExplanation(params: {
  command: string;
  explanation: CommandExplanation;
  context: PlanningContext;
}): Promise<ExecAuthorizationPlan> {
  const topLevelSteps: CommandStepWithSegment[] = [];
  for (const step of params.explanation.topLevelCommands) {
    topLevelSteps.push({ step, segment: await commandSegmentFromStep(step, params.context) });
  }
  const nestedSteps: CommandStepWithSegment[] = [];
  for (const step of params.explanation.nestedCommands) {
    if (step.context === "wrapper-payload") {
      nestedSteps.push({ step, segment: await commandSegmentFromStep(step, params.context) });
    }
  }
  const blockingRisk = hasBlockingRisk(params.explanation);
  const unanalyzableRisk = findUnanalyzableRisk(params.explanation);
  const topLevelStep = topLevelSteps[0]?.step;
  const canFallBackToExactWrapper =
    topLevelSteps.length === 1 &&
    Boolean(
      topLevelStep &&
      shellWrapperRiskForStep(topLevelStep, params.explanation.risks) &&
      (!unanalyzableRisk || riskInsideStep(unanalyzableRisk, topLevelStep)),
    );
  if (!params.explanation.ok || (blockingRisk && !canFallBackToExactWrapper)) {
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason: blockingRisk ?? "unable to parse command",
    });
  }

  const payloadPlan = await wrapperPayloadPlan({
    context: params.context,
    allowNestedPayload: !blockingRisk,
    topLevelSteps,
    nestedSteps,
    operators: params.explanation.operators ?? [],
    risks: params.explanation.risks,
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
  if (groups.length === 0) {
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason: "no commands to authorize",
    });
  }
  if (!params.context.deferDirectoryEvaluation) {
    await applyDirectoryContext(groups, params.explanation.operators ?? [], params.context);
  }
  return {
    ok: true,
    dialect: "posix-shell",
    originalCommand: params.command,
    groups,
    operators: params.explanation.operators ?? [],
  };
}

export async function planShellAuthorization(params: {
  remoteExecution?: boolean;
  deferDirectoryEvaluation?: boolean;
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): Promise<ExecAuthorizationPlan> {
  if (params.platform === "win32") {
    return unanalyzablePlan({
      dialect: "windows-cmd",
      command: params.command,
      reason: "non-POSIX shell command",
    });
  }
  try {
    const explanation = await explainShellCommand(params.command);
    return await planFromExplanation({
      command: params.command,
      explanation,
      context: {
        remoteExecution: params.remoteExecution,
        deferDirectoryEvaluation: params.deferDirectoryEvaluation,
        cwd: params.cwd,
        env: params.env,
        platform: normalizePlanningPlatform(params.platform),
      },
    });
  } catch (error) {
    return unanalyzablePlan({
      dialect: "posix-shell",
      command: params.command,
      reason: error instanceof Error ? error.message : "unable to parse command",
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
