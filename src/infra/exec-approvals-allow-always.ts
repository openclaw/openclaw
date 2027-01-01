import { sha256HexPrefixCore } from "./crypto-digest.js";
import {
  buildExecApprovalPolicyRuleKey,
  canonicalizeExecApprovalPolicyRules,
} from "./exec-approval-policy-snapshot.js";
import type { ExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
import {
  matchesWindowsDispatchScript,
  trustedCwdSegmentCount,
  resolveAllowAlwaysPatternEntries,
} from "./exec-approvals-allowlist.js";
import { LEGACY_DEFAULT_EXEC_APPROVALS_AGENT_ERROR } from "./exec-approvals-config.js";
import type {
  AllowAlwaysPersistenceDecision,
  AllowAlwaysPersistenceReason,
} from "./exec-approvals-contracts.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { resolveExecApprovalsFromFileInternal } from "./exec-approvals-resolver.js";
import type { ExecAllowlistEntry } from "./exec-approvals.types.js";
import type { ExecAuthorizationPlan } from "./exec-authorization-plan.js";
import {
  isCwdBoundHashedArgPattern,
  LOGIN_APPROVAL_PREFIX,
  matchAllowlist,
  requiresExecApprovalRenewal,
} from "./exec-command-resolution.js";
import {
  extractBindableShellWrapperInlineCommand,
  isShellWrapperInvocation,
} from "./exec-wrapper-resolution.js";
import {
  hasPosixInteractiveStartupBeforeInlineCommand,
  hasPosixLoginStartupBeforeInlineCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  canUsePowerShellScriptRule,
  resolvePowerShellFileOperand,
} from "./shell-inline-command.js";

export function hasDurableExecApproval(params: {
  analysisOk: boolean;
  segmentAllowlistEntries: Array<ExecAllowlistEntry | null>;
  allowlist?: readonly ExecAllowlistEntry[];
  commandText?: string | null;
}): boolean {
  return (
    hasExactCommandDurableExecApproval({
      allowlist: params.allowlist,
      commandText: params.commandText,
    }) ||
    (params.analysisOk &&
      params.segmentAllowlistEntries.length > 0 &&
      params.segmentAllowlistEntries.every((entry) => entry?.source === "allow-always"))
  );
}

function buildDurableCommandApprovalPattern(commandText: string): string {
  return `=command:${sha256HexPrefixCore(commandText, 16)}`;
}

export function matchLoginApproval(allowlist: readonly ExecAllowlistEntry[], operation: string) {
  const pattern = LOGIN_APPROVAL_PREFIX + operation;
  return allowlist.find(
    (entry) =>
      entry.source === "allow-always" &&
      entry.pattern === pattern &&
      entry.argPattern === undefined &&
      entry.commandText === undefined,
  );
}

export function matchBoundLoginRule(
  allowlist: readonly ExecAllowlistEntry[],
  argv: string[],
  execution: Parameters<typeof matchAllowlist>[1],
  cwd?: string,
) {
  if (!execution?.resolvedPath || !execution.resolvedRealPath) {
    return undefined;
  }
  const standardShell = argv[0] === "/bin/sh" && execution.resolvedPath === argv[0];
  const canonical = execution.resolvedPath === execution.resolvedRealPath;
  return allowlist.find(
    (entry) =>
      !entry.source &&
      entry.pattern === execution.resolvedRealPath &&
      entry.argPattern &&
      (isCwdBoundHashedArgPattern(entry.argPattern) ||
        ((canonical || standardShell) && entry.argPattern.includes("\x00"))) &&
      (matchAllowlist([entry], execution, argv, process.platform, cwd, true) ||
        (standardShell &&
          !canonical &&
          matchAllowlist([entry], execution, argv, process.platform, cwd))),
  );
}

export function hasWholeLoginRule(
  matches: readonly ExecAllowlistEntry[],
  argv: string[],
  execution?: Parameters<typeof matchAllowlist>[1],
  cwd?: string,
) {
  return (
    matches.some((entry) => !entry.source && !entry.argPattern && entry.pattern.trim() === "*") ||
    Boolean(execution && matchBoundLoginRule(matches, argv, execution, cwd))
  );
}

function buildNodeCommandApprovalPattern(commandText: string): string {
  return `=node-command:${sha256HexPrefixCore(commandText, 16)}`;
}

export function hasNodeCommandAllowAlwaysMarker(params: {
  allowlist?: readonly ExecAllowlistEntry[];
  commandText?: string | null;
}): boolean {
  const normalizedCommand = params.commandText?.trim();
  if (!normalizedCommand) {
    return false;
  }
  const commandPattern = buildNodeCommandApprovalPattern(normalizedCommand);
  return (params.allowlist ?? []).some(
    (entry) => entry.source === "allow-always" && entry.pattern === commandPattern,
  );
}

export function hasExactCommandDurableExecApproval(params: {
  allowlist?: readonly ExecAllowlistEntry[];
  commandText?: string | null;
}): boolean {
  const normalizedCommand = params.commandText?.trim();
  if (!normalizedCommand) {
    return false;
  }
  const commandPattern = buildDurableCommandApprovalPattern(normalizedCommand);
  return (params.allowlist ?? []).some(
    (entry) =>
      entry.source === "allow-always" &&
      !entry.pattern.startsWith(LOGIN_APPROVAL_PREFIX) &&
      (entry.pattern === commandPattern ||
        (typeof entry.commandText === "string" && entry.commandText.trim() === normalizedCommand)),
  );
}

type DurableExecApprovalRequirement = "exact-command" | "segment-allowlist";

export function resolveDurableExecApprovalRequirement(params: {
  durableApprovalRequired: boolean;
  allowlist?: readonly ExecAllowlistEntry[];
  commandText?: string | null;
}): DurableExecApprovalRequirement | null {
  if (!params.durableApprovalRequired) {
    return null;
  }
  return hasExactCommandDurableExecApproval({
    allowlist: params.allowlist,
    commandText: params.commandText,
  })
    ? "exact-command"
    : "segment-allowlist";
}

export function buildAllowlistEntryMatchKey(
  entry: Pick<ExecAllowlistEntry, "pattern" | "argPattern">,
): string {
  return JSON.stringify([entry.pattern, entry.argPattern ?? null]);
}

export function createExecApprovalPolicySnapshot(params: {
  file: ExecApprovalsFile;
  agentId: string | undefined;
}): ExecApprovalPolicySnapshot {
  const resolved = resolveExecApprovalsFromFileInternal({
    file: params.file,
    agentId: params.agentId,
  });
  return {
    security: resolved.agent.security,
    ask: resolved.agent.ask,
    askFallback: resolved.agent.askFallback,
    autoAllowSkills: resolved.agent.autoAllowSkills,
    ...(!resolved.agent.allowAlways ? { allowAlways: false } : {}),
    allowlistRules: canonicalizeExecApprovalPolicyRules(
      resolved.allowlist.map((entry) => {
        const rule: ExecApprovalPolicySnapshot["allowlistRules"][number] = {
          pattern: entry.pattern,
        };
        if (entry.argPattern !== undefined) {
          rule.argPattern = entry.argPattern;
        }
        if (entry.source === "allow-always") {
          rule.source = entry.source;
        }
        return rule;
      }),
    ),
  };
}

export function isExecApprovalPolicySnapshotCurrent(
  expected: ExecApprovalPolicySnapshot,
  current: ExecApprovalPolicySnapshot,
): boolean {
  const currentRuleKeys = new Set(current.allowlistRules.map(buildExecApprovalPolicyRuleKey));
  return (
    expected.security === current.security &&
    expected.ask === current.ask &&
    expected.askFallback === current.askFallback &&
    expected.autoAllowSkills === current.autoAllowSkills &&
    (expected.allowAlways ?? true) === (current.allowAlways ?? true) &&
    expected.allowlistRules.every((rule) => {
      const key = buildExecApprovalPolicyRuleKey(rule);
      if (currentRuleKeys.has(key)) {
        return true;
      }
      const promoted = { ...rule, source: "allow-always" as const };
      return (
        rule.source === undefined &&
        !requiresExecApprovalRenewal(promoted) &&
        currentRuleKeys.has(buildExecApprovalPolicyRuleKey(promoted))
      );
    })
  );
}

export async function resolveAllowAlwaysPatternCoverage(
  params: Parameters<typeof resolveAllowAlwaysPatternEntries>[0],
) {
  if (trustedCwdSegmentCount(params.segments) < params.segments.length) {
    return { complete: false, patterns: [] };
  }
  const byKey = new Map<
    string,
    Awaited<ReturnType<typeof resolveAllowAlwaysPatternEntries>>[number]
  >();
  let representedSegmentCount = 0;
  for (const segment of params.segments) {
    const segmentPatterns = await resolveAllowAlwaysPatternEntries({
      ...params,
      segments: [segment],
    });
    if (segmentPatterns.length === 0) {
      continue;
    }
    if (
      !isShellWrapperInvocation(segment.argv) ||
      (segment.resolution?.dispatch && params.platform === "win32" && params.transportArgv
        ? params.cwd &&
          matchesWindowsDispatchScript(segment, params.transportArgv, params.cwd, segmentPatterns)
        : canUsePowerShellScriptRule(
            resolvePowerShellFileOperand(
              segment.resolution?.effectiveArgv ?? segment.argv,
              params.platform,
            ),
            params.cwd,
          ))
    ) {
      representedSegmentCount += 1;
    }
    for (const pattern of segmentPatterns) {
      byKey.set(`${pattern.pattern}\x00${pattern.argPattern ?? ""}`, pattern);
    }
  }
  return {
    complete: params.segments.length > 0 && representedSegmentCount === params.segments.length,
    patterns: [...byKey.values()],
  };
}

function hasRuntimeShellPayload(argv: readonly string[]): boolean {
  const inlineCommand = extractBindableShellWrapperInlineCommand([...argv]);
  return Boolean(
    inlineCommand &&
    (/(?:\$[A-Za-z0-9_@*?#$!-]|\$\{|`|\$\()/u.test(inlineCommand) ||
      hasPosixInteractiveStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS) ||
      hasPosixLoginStartupBeforeInlineCommand(argv, POSIX_INLINE_COMMAND_FLAGS)),
  );
}

function resolvePlanPersistenceState(plan: ExecAuthorizationPlan | undefined): {
  reusablePatternsAllowed: boolean;
  reasons: AllowAlwaysPersistenceReason[];
} {
  if (!plan) {
    return { reusablePatternsAllowed: true, reasons: [] };
  }
  if (!plan.ok) {
    return { reusablePatternsAllowed: false, reasons: ["unplanned"] };
  }
  const reasons = new Set<AllowAlwaysPersistenceReason>();
  let reusablePatternsAllowed = true;
  const candidates = plan.groups.flatMap((group) => group.candidates);
  for (const candidate of candidates) {
    if (candidate.trustMode === "prompt-only") {
      reasons.add("prompt-only");
    }
    if (candidate.trustMode === "exact-command") {
      reasons.add("no-reusable-pattern");
    }
    if (candidate.trustMode === "executable" && !candidate.allowAlways) {
      reasons.add("no-reusable-pattern");
    }
    reusablePatternsAllowed = reusablePatternsAllowed && candidate.allowAlways;
    if (hasRuntimeShellPayload(candidate.sourceSegment.argv)) {
      reasons.add("runtime-payload");
    }
    if (
      candidate.transport.kind === "shell-wrapper" &&
      hasRuntimeShellPayload(candidate.transport.wrapperArgv)
    ) {
      reasons.add("runtime-payload");
    }
  }
  return {
    reusablePatternsAllowed,
    reasons: [...reasons],
  };
}

export async function resolveAllowAlwaysPersistenceDecision(
  params: Parameters<typeof resolveAllowAlwaysPatternCoverage>[0] & {
    agentId?: string | null;
    commandText?: string | null;
    loginOperation?: string;
    authorizationPlan?: ExecAuthorizationPlan;
    runtimePayload?: boolean;
    uncertainCwd?: boolean;
    preparedCoverage?: Awaited<ReturnType<typeof resolveAllowAlwaysPatternCoverage>> | null;
    unverifiedCompanion?: boolean;
  },
): Promise<AllowAlwaysPersistenceDecision> {
  if (params.agentId === "default") {
    return { kind: "one-shot", reasons: ["prompt-only"] };
  }
  if (params.uncertainCwd || trustedCwdSegmentCount(params.segments) < params.segments.length) {
    return { kind: "one-shot", reasons: ["no-reusable-pattern"] };
  }
  const planPersistence = resolvePlanPersistenceState(params.authorizationPlan);
  const reasons = new Set<AllowAlwaysPersistenceReason>(planPersistence.reasons);
  if (params.runtimePayload === true) {
    reasons.add("runtime-payload");
  }
  const commandText = params.commandText?.trim();
  const hardReasons = [...reasons].filter((reason) => reason !== "no-reusable-pattern");
  if (hardReasons.length > 0) {
    return { kind: "one-shot", reasons: hardReasons };
  }

  if (params.unverifiedCompanion) {
    return { kind: "one-shot", reasons: ["companion-upgrade-required"] };
  }
  if (
    params.preparedCoverage?.patterns.some((pattern) =>
      requiresExecApprovalRenewal({ ...pattern, source: "allow-always" }, params.platform),
    )
  ) {
    return { kind: "one-shot", reasons: ["node-upgrade-required"] };
  }
  if (params.loginOperation) {
    if (!params.agentId) {
      return { kind: "one-shot", reasons: ["no-reusable-pattern"] };
    }
    return {
      kind: "patterns",
      patterns: [{ pattern: LOGIN_APPROVAL_PREFIX + params.loginOperation }],
    };
  }
  if (params.preparedCoverage?.complete === true && params.preparedCoverage.patterns.length > 0) {
    return {
      kind: "patterns",
      patterns: params.preparedCoverage.patterns,
      ...(commandText ? { commandText } : {}),
    };
  }

  if (planPersistence.reusablePatternsAllowed) {
    const coverage = await resolveAllowAlwaysPatternCoverage(params);
    if (coverage.patterns.length > 0) {
      return {
        kind: "patterns",
        patterns: coverage.patterns,
        ...(commandText && coverage.complete ? { commandText } : {}),
      };
    }
  }

  reasons.add("no-reusable-pattern");
  return { kind: "one-shot", reasons: [...reasons] };
}

export function applyAllowAlwaysDecision(params: {
  file: ExecApprovalsFile;
  agentId: string | undefined;
  decision: Exclude<AllowAlwaysPersistenceDecision, { kind: "one-shot" }>;
}): ExecApprovalsFile | null {
  if (!resolveExecApprovalsFromFileInternal(params).agent.allowAlways) {
    throw new Error("Allow always is disabled by host policy");
  }
  const entries: Array<Pick<ExecAllowlistEntry, "pattern" | "argPattern">> =
    params.decision.kind === "patterns" ? [...params.decision.patterns] : [];
  const commandText = params.decision.commandText?.trim();
  if (commandText) {
    entries.push({
      pattern:
        params.decision.kind === "exact-command"
          ? buildDurableCommandApprovalPattern(commandText)
          : buildNodeCommandApprovalPattern(commandText),
    });
  }
  if (!params.agentId) {
    throw new Error("Exec allowlist update requires an explicit agent id.");
  }
  if (params.agentId === "default") {
    throw new Error(LEGACY_DEFAULT_EXEC_APPROVALS_AGENT_ERROR);
  }
  const generatedPatterns = new Set(
    entries
      .filter((entry) => isCwdBoundHashedArgPattern(entry.argPattern))
      .map((entry) => entry.pattern),
  );
  const existingAgent = params.file.agents?.[params.agentId];
  const existingAllowlist = existingAgent?.allowlist ?? [];
  let allowlist = existingAllowlist.filter(
    (entry) =>
      !(
        generatedPatterns.has(entry.pattern) &&
        entry.source === "allow-always" &&
        !isCwdBoundHashedArgPattern(entry.argPattern)
      ),
  );
  let changed = allowlist.length !== existingAllowlist.length;
  for (const entry of entries) {
    const pattern = entry.pattern.trim();
    if (!pattern) {
      continue;
    }
    const argPattern = entry.argPattern === "" ? undefined : entry.argPattern;
    const matches = (candidate: ExecAllowlistEntry) =>
      candidate.pattern === pattern && (candidate.argPattern ?? undefined) === argPattern;
    const existingEntry = allowlist.find(matches);
    if (existingEntry?.source === "allow-always") {
      continue;
    }
    const lastUsedAt = Date.now();
    if (existingEntry) {
      allowlist = allowlist.map((candidate) =>
        matches(candidate)
          ? { ...candidate, argPattern, source: "allow-always", lastUsedAt }
          : candidate,
      );
    } else {
      allowlist.push({
        id: crypto.randomUUID(),
        pattern,
        argPattern,
        source: "allow-always",
        lastUsedAt,
      });
    }
    changed = true;
  }
  return changed
    ? {
        ...params.file,
        agents: { ...params.file.agents, [params.agentId]: { ...existingAgent, allowlist } },
      }
    : null;
}
