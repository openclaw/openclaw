import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  readConfigFileSnapshot,
  resolveConfigPath,
  resolveOAuthDir,
  resolveStateDir,
} from "../config/config.js";
import { formatConfigIssueSummary } from "../config/issue-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withoutFileLogging } from "../logging/state.js";
import type { RuntimeEnv } from "../runtime.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { buildCleanupPlan } from "./cleanup-utils.js";

function buildCleanupPlanForConfig(cfg: OpenClawConfig, configInputPaths?: readonly string[]) {
  const stateDir = resolveStateDir();
  const configPath = resolveConfigPath();
  const oauthDir = resolveOAuthDir();
  const plan = buildCleanupPlan({ cfg, stateDir, configPath, oauthDir });
  return { cfg, stateDir, configPath, oauthDir, configInputPaths, ...plan };
}

export async function resolveCleanupPlanForDryRun(runtime: RuntimeEnv) {
  return withoutFileLogging(async () => {
    const snapshot = await readConfigFileSnapshot({
      observe: false,
      pluginValidation: "core-only",
    });
    const readIssues = snapshot.issues.filter(
      (issue) =>
        issue.errorCode === "CONFIG_READ_FAILED" || issue.errorCode === "CONFIG_SOURCE_INVALID",
    );
    if (readIssues.length > 0) {
      runtime.error(
        terminalText`Config preview (${[...new Set(readIssues.map((issue) => issue.errorCode))].join(", ")}): ${formatConfigIssueSummary(readIssues)}. Preview uses the available source configuration.`,
      );
    }
    // Preview remains available for invalid legacy configuration; validation
    // must not discard its authored workspace paths or activate plugins.
    return buildCleanupPlanForConfig(
      snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
      snapshot.includedPaths,
    );
  });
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
  return buildCleanupPlanForConfig(snapshot.runtimeConfig, snapshot.includedPaths);
}
