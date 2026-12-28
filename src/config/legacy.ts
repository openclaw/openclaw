import { LEGACY_CONFIG_MIGRATION_RULES as LEGACY_CONFIG_RULES } from "../commands/doctor/shared/legacy-config-migrations.js";
import { setLegacyIssueDisplayMessage } from "./issue-format.js";
import { findLegacyConfigRuleIssues, type LegacyConfigRule } from "./legacy.shared.js";
import { resolveIsConfigReadOnly } from "./paths.js";
import { formatConfigRecoveryCommand } from "./recovery-command.js";
import type { LegacyConfigIssue } from "./types.js";

export function findLegacyConfigIssues(
  raw: unknown,
  sourceRaw?: unknown,
  extraRules: LegacyConfigRule[] = [],
): LegacyConfigIssue[] {
  const issues = findLegacyConfigRuleIssues(raw, LEGACY_CONFIG_RULES, sourceRaw);
  if (issues.length > 0 && !resolveIsConfigReadOnly()) {
    const doctor = formatConfigRecoveryCommand("openclaw doctor --fix");
    for (const issue of issues) {
      const message = issue.message.replaceAll("openclaw doctor --fix", doctor);
      if (message !== issue.message) {
        setLegacyIssueDisplayMessage(issue, message);
      }
    }
  }
  if (extraRules.length > 0) {
    issues.push(...findLegacyConfigRuleIssues(raw, extraRules, sourceRaw));
  }
  return issues;
}
