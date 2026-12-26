import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { note } from "../../packages/terminal-core/src/note.js";
import {
  detectRepointedWorkspaceAlias,
  inspectWorkspaceAliasMove,
  rebindRepointedWorkspaceAlias,
  type RepointedWorkspaceAliasFacts,
} from "../agents/workspace-alias-rebind.js";
import { listWorkspaceStateDirs } from "../agents/workspace-state-dirs.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveProfileGatewayPort } from "../cli/profile-utils.js";
import { collectConfigRuntimeEnvVars, envSnapshotKey } from "../config/config-env-values.js";
import { createConfigRuntimeEnvBase } from "../config/config-env-vars.js";
import { readConfigFileSnapshot } from "../config/io.js";
import {
  coerceConfig,
  containsConfigIncludeDirective,
  parseConfigJson5,
} from "../config/io.read-helpers.js";
import { parseGatewayPortEnvValue, resolveConfigPath, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadGlobalRuntimeDotEnvFilesCore } from "../infra/dotenv-global-core.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveRequiredHomeDir, resolveRequiredOsHomeDir } from "../infra/home-dir.js";
import {
  getActiveOpenClawStateDatabaseReadSnapshotAsync,
  isArtifactPreservingStateRead,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import { shortenHomePath } from "../utils.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

async function configuredWorkspaceDirs(cfg: OpenClawConfig): Promise<string[]> {
  return listWorkspaceStateDirs({
    cfg,
    env: process.env,
    homedir: os.homedir,
    stateDir: resolveStateDir(),
  });
}

function describeRepointedWorkspaceAlias(facts: RepointedWorkspaceAliasFacts): string {
  return `Workspace path ${shortenHomePath(facts.aliasPath)} now resolves to ${shortenHomePath(facts.currentWorkspacePath)}, but its saved setup records belong to ${shortenHomePath(facts.storedWorkspacePath)}.`;
}

export type WorkspaceAliasFinding = {
  checkId: string;
  severity: "warning";
  category: "fix-now";
  docsUrl: string;
  message: string;
  fixHint: string;
};

const WORKSPACE_ALIAS_CHECK_ID = "core/doctor/workspace-alias";
const REBIND_MESSAGES: Record<
  Exclude<Awaited<ReturnType<typeof rebindRepointedWorkspaceAlias>>, "rebound">,
  string
> = {
  "no-repoint": "The alias no longer needs repair.",
  "repoint-changed":
    "The workspace changed after inspection. Nothing was transferred; rerun doctor to inspect it again.",
  "current-target-owns-state":
    "The destination already owns workspace records. Nothing was merged or deleted. Restore the original link, or configure that destination directly if you intended to switch workspaces.",
  "original-workspace-exists":
    "The original workspace still exists. This repair only moves records after the original folder has moved; restore the link if the move was not intended.",
  "target-directory-missing":
    "The destination is not an existing directory. Restore the moved folder before repairing the link.",
  "configured-workspace-conflict":
    "Another workspace path still refers to the original location. Update the links for the moved workspace, then rerun doctor; no records were transferred.",
};

function comparablePath(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function matchesDotEnv(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  const { dotenvPresentKeys } = loadGlobalRuntimeDotEnvFilesCore({
    env: { OPENCLAW_HOME: resolveRequiredHomeDir(env), OPENCLAW_STATE_DIR: resolveStateDir(env) },
    entryFilter: (key, value) => keys.includes(envSnapshotKey(key)) && process.env[key] === value,
  });
  return dotenvPresentKeys.length > 0;
}

function matchesConfigEnv(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  const filePath = resolveConfigPath(env);
  let raw: string;
  try {
    const { buffer } = readRegularFileSync({
      filePath: fs.realpathSync(filePath),
      maxBytes: 1024 * 1024,
    });
    raw = buffer.toString("utf8");
  } catch {
    return false;
  }
  const result = parseConfigJson5(raw);
  const alternate = comparablePath(filePath) !== comparablePath(resolveConfigPath());
  if (!result.ok) {
    return alternate;
  }
  if (alternate && containsConfigIncludeDirective(result.parsed)) {
    return true;
  }
  const vars = collectConfigRuntimeEnvVars(coerceConfig(result.parsed));
  return Object.entries(vars).some(
    ([key, value]) => keys.includes(envSnapshotKey(key)) && process.env[key] === value,
  );
}

function matchesBootstrapEnv(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  return matchesDotEnv(env, keys) || matchesConfigEnv(env, keys);
}

function canReplaySelection(fix: string, cfg: OpenClawConfig): boolean {
  const container = fix.includes(" --container ");
  if (!container && !fix.includes(" --profile ")) {
    return true;
  }
  const env = cfg.env ? createConfigRuntimeEnvBase(cfg) : process.env;
  const home = resolveRequiredHomeDir(env);
  const osHome = resolveRequiredOsHomeDir(env);
  const standard = { OPENCLAW_PROFILE: env.OPENCLAW_PROFILE, OPENCLAW_HOME: home };
  const osProfile = { ...standard, OPENCLAW_HOME: osHome };
  const defaultProfile = { OPENCLAW_HOME: osHome };
  if (container) {
    if (env.OPENCLAW_CLI_CONTAINER_BYPASS !== "1" || !env.OPENCLAW_CONTAINER_HINT?.trim()) {
      return false;
    }
    const markers = ["OPENCLAW_CONTAINER_HINT", "OPENCLAW_CLI_CONTAINER_BYPASS"];
    const seen = new Set<string>();
    for (const candidate of [env, standard, osProfile, defaultProfile]) {
      const state = comparablePath(resolveStateDir(candidate));
      if (!seen.has(state) && matchesBootstrapEnv(candidate, markers)) {
        return false;
      }
      seen.add(state);
    }
    return true;
  }
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  const port = env.OPENCLAW_GATEWAY_PORT?.trim();
  if (
    !profile ||
    env.OPENCLAW_PROFILE?.trim() !== profile ||
    !env.OPENCLAW_STATE_DIR?.trim() ||
    !env.OPENCLAW_CONFIG_PATH?.trim() ||
    (profile === "dev" && !port)
  ) {
    return false;
  }
  const state = comparablePath(resolveStateDir(standard));
  const config = comparablePath(resolveConfigPath(standard));
  for (const selection of [env, process.env]) {
    if (
      comparablePath(resolveStateDir(selection)) !== state ||
      comparablePath(resolveConfigPath(selection)) !== config
    ) {
      return false;
    }
  }
  const keys = ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"];
  if (profile === "dev" && parseGatewayPortEnvValue(port) !== resolveProfileGatewayPort(profile)) {
    if (matchesConfigEnv(standard, ["OPENCLAW_GATEWAY_PORT"])) {
      return false;
    }
    keys.push("OPENCLAW_GATEWAY_PORT");
  }
  if (matchesDotEnv(standard, keys)) {
    return false;
  }
  const selectors = [...keys, "OPENCLAW_HOME"];
  if (
    comparablePath(osHome) !== comparablePath(home) &&
    matchesBootstrapEnv(osProfile, [...selectors, "HOME", "USERPROFILE"])
  ) {
    return false;
  }
  return (
    profile.toLowerCase() === "default" ||
    !matchesBootstrapEnv(defaultProfile, [...selectors, "OPENCLAW_PROFILE"])
  );
}

function formatWorkspaceAliasRepairHint(cfg: OpenClawConfig): string {
  try {
    const fix = formatRecoveryCommand("openclaw doctor --fix");
    if (canReplaySelection(fix, cfg)) {
      const force = formatRecoveryCommand("openclaw doctor --fix --force");
      return `If the same workspace moved, run \`${fix}\` and confirm the move, or use \`${force}\`. Otherwise restore the original link or configure the intended workspace directly.`;
    }
  } catch {}
  return "If the same workspace moved, rerun with the same selection and environment using `doctor --fix` and confirm the move, or use `doctor --fix --force`. Otherwise restore the original link or configure the intended workspace directly.";
}

export async function collectRepointedWorkspaceAliasFindings(
  cfg: OpenClawConfig,
): Promise<WorkspaceAliasFinding[]> {
  const workspaceDirs = await configuredWorkspaceDirs(cfg);
  const collect = () => {
    const findings: WorkspaceAliasFinding[] = [];
    let fixHint: string | undefined;
    for (const workspaceDir of workspaceDirs) {
      let message: string;
      try {
        const facts = detectRepointedWorkspaceAlias(workspaceDir);
        if (!facts) {
          continue;
        }
        message = `${describeRepointedWorkspaceAlias(facts)} Incoming messages cannot use this workspace until it is repaired.`;
      } catch (error) {
        message = `Workspace alias inspection failed for ${shortenHomePath(workspaceDir)}: ${formatErrorMessage(error)}`;
      }
      fixHint ??= formatWorkspaceAliasRepairHint(cfg);
      findings.push({
        checkId: WORKSPACE_ALIAS_CHECK_ID,
        severity: "warning",
        category: "fix-now",
        docsUrl: "https://docs.openclaw.ai/cli/doctor/state-migrations",
        message,
        fixHint,
      });
    }
    return findings;
  };
  if (!isArtifactPreservingStateRead()) {
    return collect();
  }
  return withOpenClawStateDatabaseReadSnapshot(async () => {
    await getActiveOpenClawStateDatabaseReadSnapshotAsync();
    return collect();
  });
}

async function maybeRepairRepointedWorkspaceAliases(params: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<void> {
  if (!params.prompter.shouldRepair) {
    return;
  }
  const workspaceDirs = await configuredWorkspaceDirs(params.cfg);
  const configuration = await readConfigFileSnapshot();
  const verifyConfiguration = async () => {
    const current = await readConfigFileSnapshot();
    if (current.readError || !isDeepStrictEqual(current.sourceConfig, configuration.sourceConfig)) {
      throw new Error(
        "Workspace configuration changed during repair. No records were transferred; rerun doctor to inspect the current workspace owners.",
      );
    }
  };
  for (const workspaceDir of workspaceDirs) {
    try {
      const facts = detectRepointedWorkspaceAlias(workspaceDir);
      if (!facts) {
        continue;
      }
      const description = describeRepointedWorkspaceAlias(facts);
      const inspection = inspectWorkspaceAliasMove(workspaceDir, facts, workspaceDirs);
      if (inspection.kind === "blocked") {
        note(`${description} ${REBIND_MESSAGES[inspection.outcome]}`, "Workspace");
        continue;
      }
      const confirmation = {
        message: `${description} Confirm only if this is the same workspace after a folder move. Transfer its saved setup and file-verification history without changing workspace files?`,
        initialValue: false,
      };
      const approved = params.prompter.shouldForce
        ? await params.prompter.confirmAggressiveAutoFix(confirmation)
        : await params.prompter.confirmRuntimeRepair({
            ...confirmation,
            requiresInteractiveConfirmation: true,
          });
      if (!approved) {
        note(
          `${description} No records were transferred. ${formatWorkspaceAliasRepairHint(params.cfg)}`,
          "Workspace",
        );
        continue;
      }
      const outcome = await rebindRepointedWorkspaceAlias(
        workspaceDir,
        facts,
        {},
        workspaceDirs,
        verifyConfiguration,
      );
      note(
        outcome === "rebound"
          ? `Rebound workspace state for ${shortenHomePath(facts.aliasPath)} to ${shortenHomePath(facts.currentWorkspacePath)}. Workspace files were not changed.`
          : `${description} ${REBIND_MESSAGES[outcome]}`,
        "Workspace",
      );
    } catch (error) {
      note(
        `Workspace repair was not applied for ${shortenHomePath(workspaceDir)}: ${formatErrorMessage(error)}`,
        "Workspace",
      );
    }
  }
}

export function createWorkspaceAliasMigrationRepair(
  prompter: DoctorPrompter | undefined,
): ((cfg: OpenClawConfig) => Promise<void>) | undefined {
  if (!prompter?.shouldRepair) {
    return undefined;
  }
  return async (cfg) => {
    if ((await collectRepointedWorkspaceAliasFindings(cfg)).length === 0) {
      return;
    }
    await maybeRepairRepointedWorkspaceAliases({ cfg, prompter });
    const unresolved = await collectRepointedWorkspaceAliasFindings(cfg);
    if (unresolved.length > 0) {
      throw new Error(
        unresolved.map((finding) => `${finding.message} ${finding.fixHint}`).join("\n"),
      );
    }
  };
}
