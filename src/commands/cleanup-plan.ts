import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import {
  createConfigIO,
  readConfigFileSnapshot,
  resolveConfigPath,
  resolveOAuthDir,
  resolveStateDir,
} from "../config/config.js";
import { formatConfigIssueSummary } from "../config/issue-format.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { loadDotEnv } from "../infra/dotenv.js";
import { withoutFileLogging } from "../logging/state.js";
import type { RuntimeEnv } from "../runtime.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { buildCleanupPlan } from "./cleanup-utils.js";

function buildCleanupPlanForConfig(
  cfg: OpenClawConfig,
  snapshot: ConfigFileSnapshot,
  env: NodeJS.ProcessEnv = process.env,
  configPath = resolveConfigPath(env),
) {
  const stateDir = resolveStateDir(env);
  const oauthDir = resolveOAuthDir(env, stateDir);
  const plan = buildCleanupPlan({ cfg, stateDir, configPath, oauthDir, env });
  return {
    cfg,
    stateDir,
    configPath,
    oauthDir,
    configInputPaths: snapshot.includedPaths,
    includedPaths: snapshot.includedPaths ?? [],
    configIssues: snapshot.issues,
    authoredConfig: snapshot.authoredConfig,
    ...plan,
    // Preview consumers must share the snapshot's private path context.
    ...(env === process.env ? {} : { env }),
  };
}

export async function resolveCleanupPlanForDryRun(runtime: RuntimeEnv) {
  return withoutFileLogging(async () => {
    const readEnv = cloneEnvWithPlatformSemantics(process.env);
    loadDotEnv({ env: readEnv });
    let effectiveEnv = readEnv;
    const snapshot = await createConfigIO({
      env: readEnv,
      observe: false,
      pluginValidation: "core-only",
    }).readConfigFileSnapshot({
      // Invalid config restores its applied env. Keep the read's path context
      // for preview without applying config or dotenv values to the process.
      onSourceEnvApplied: () => {
        effectiveEnv = cloneEnvWithPlatformSemantics(readEnv);
      },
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
      snapshot,
      effectiveEnv,
      snapshot.path,
    );
  });
}

/** Resolve destructive cleanup inputs without mutating the state being guarded. */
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
  return buildCleanupPlanForConfig(snapshot.runtimeConfig, snapshot);
}
