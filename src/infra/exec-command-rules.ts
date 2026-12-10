import path from "node:path";
import { compileExecAllowlistPattern } from "./exec-allowlist-pattern.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import type { ExecCommandRule } from "./exec-approvals.types.js";
import type { ExecCommandSegment } from "./exec-command-analysis-types.js";
import { normalizeExecutableToken } from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";

export type ExecCommandRulePolicy = Pick<ExecCommandRule, "pattern" | "argvPrefix" | "action">;

export function resolveExecCommandRules(
  file: ExecApprovalsFile,
  agentId: string | undefined,
): ExecCommandRule[] {
  const key = agentId ?? "default";
  return [
    ...(file.commandRules ?? []),
    ...(file.agents?.["*"]?.commandRules ?? []),
    ...(key === "*" ? [] : (file.agents?.[key]?.commandRules ?? [])),
  ];
}

export function execCommandRuleKey(rule: ExecCommandRulePolicy): string {
  return JSON.stringify([rule.pattern, rule.argvPrefix ?? [], rule.action]);
}

export function canonicalizeExecCommandRules(
  rules: readonly ExecCommandRulePolicy[],
): ExecCommandRulePolicy[] {
  const byKey = new Map(
    rules.map((rule) => [
      execCommandRuleKey(rule),
      {
        pattern: rule.pattern,
        ...(rule.argvPrefix?.length ? { argvPrefix: [...rule.argvPrefix] } : {}),
        action: rule.action,
      },
    ]),
  );
  return [...byKey.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, rule]) => rule);
}

export function evaluateExecCommandRules(params: {
  rules: readonly ExecCommandRule[];
  segments: readonly ExecCommandSegment[];
  analysisOk: boolean;
}): { action: ExecCommandRule["action"] | undefined; ruleIds: string[] } {
  if (!params.rules.length) {
    return { action: undefined, ruleIds: [] };
  }
  let unknown = !params.analysisOk || params.segments.length === 0;
  const matched = new Map<string, ExecCommandRule>();
  for (const segment of params.segments) {
    const resolution = segment.resolution?.execution;
    const resolvedPath = resolution?.resolvedRealPath ?? resolution?.resolvedPath;
    const source = resolveExecWrapperTrustPlan(segment.sourceArgv ?? segment.argv);
    const effective = segment.resolution?.effectiveArgv ?? segment.argv;
    const argv =
      normalizeExecutableToken(source.argv[0] ?? "") ===
      normalizeExecutableToken(effective[0] ?? "")
        ? source.argv
        : segment.argv;
    if (!resolvedPath || segment.resolution?.policyBlocked || source.policyBlocked) {
      unknown = true;
    }
    if (!resolvedPath) {
      continue;
    }
    for (const rule of params.rules) {
      const matches = compileExecAllowlistPattern(rule.pattern);
      const target =
        rule.pattern.includes("/") || rule.pattern.includes("\\") || rule.pattern.startsWith("~")
          ? resolvedPath
          : path.basename(resolvedPath);
      if (
        matches(target) &&
        (rule.argvPrefix ?? []).every((token, index) => argv[index + 1] === token)
      ) {
        matched.set(JSON.stringify([rule.id, execCommandRuleKey(rule)]), rule);
      }
    }
  }
  const matches = [...matched.values()];
  return {
    action: matches.some((rule) => rule.action === "deny")
      ? "deny"
      : unknown || matches.some((rule) => rule.action === "require-human-approval")
        ? "require-human-approval"
        : undefined,
    ruleIds: [...new Set(matches.map((rule) => rule.id))],
  };
}
