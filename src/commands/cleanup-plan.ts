import {
  readConfigFileSnapshot,
  resolveConfigPath,
  resolveOAuthDir,
  resolveStateDir,
} from "../config/config.js";
import { formatConfigIssueSummary } from "../config/issue-format.js";
import type { ConfigValidationIssue, OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { buildCleanupPlan } from "./cleanup-utils.js";

function buildCleanupPlanForConfig(
  cfg: OpenClawConfig,
  includedPaths: readonly string[] = [],
  configIssues: readonly ConfigValidationIssue[] = [],
) {
  const stateDir = resolveStateDir();
  const configPath = resolveConfigPath();
  const oauthDir = resolveOAuthDir();
  const plan = buildCleanupPlan({ cfg, stateDir, configPath, oauthDir });
  return { cfg, stateDir, configPath, oauthDir, includedPaths, configIssues, ...plan };
}

export async function resolveCleanupPlanForDryRun() {
  const snapshot = await readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });
  return buildCleanupPlanForConfig(
    snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
    snapshot.includedPaths,
    snapshot.issues,
  );
}

export async function resolveCleanupPlanForRemoval(runtime: RuntimeEnv) {
  const snapshot = await readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });
  const workspacePaths = new Set([
    "agents.defaults.workspace",
    ...Object.keys(snapshot.runtimeConfig.agents?.entries ?? {}).map(
      (agentId) => `${appendConfigPathSegment("agents.entries", agentId)}.workspace`,
    ),
  ]);
  const workspaceWarnings = snapshot.warnings.filter((issue) => workspacePaths.has(issue.path));
  if (!snapshot.valid || workspaceWarnings.length > 0) {
    const issues = snapshot.valid ? workspaceWarnings : snapshot.issues;
    const issueSummary = formatConfigIssueSummary(issues) ?? "configuration read failed";
    runtime.error(
      `Cannot safely remove OpenClaw state because workspace configuration could not be resolved: ${issueSummary}. Fix the configuration and retry.`,
    );
    return undefined;
  }
  return buildCleanupPlanForConfig(snapshot.runtimeConfig, snapshot.includedPaths, snapshot.issues);
}
