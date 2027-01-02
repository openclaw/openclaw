import path from "node:path";
import { coerceErrorMessage as formatPackageReadFailure } from "@openclaw/normalization-core/error-coercion";
import { note, noteCommandBlock } from "../../packages/terminal-core/src/note.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { getSelectedCliProfile } from "../cli/profile.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { normalizePathForComparison, resolveStateDir } from "../config/paths.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { loadParsedDotEnvFiles, readDotEnvFileCore } from "../infra/dotenv-global-core.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  resolveDefaultPluginExtensionsDir,
  resolveDefaultPluginNpmDir,
} from "../plugins/install-paths.js";
import {
  loadInstalledPluginIndexInstallRecords,
  readPersistedInstalledPluginIndexInstallRecordsAsync,
  type InstalledPluginIndexRecordStoreOptions,
} from "../plugins/installed-plugin-index-records.js";
import { listManagedPluginNpmRootsForInstallRecords } from "../plugins/installed-plugin-npm-roots.js";
import { listManagedPluginNpmRootsSync } from "../plugins/npm-project-roots.js";
import {
  auditOpenClawPeerDependenciesInManagedNpmRoot,
  reconcileRegisteredOpenClawHostLinks,
  repairInstalledOpenClawHostLinks,
} from "../plugins/plugin-peer-link.js";
import { shortenHomePath } from "../utils.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

type PluginHostLinkDoctorParams = InstalledPluginIndexRecordStoreOptions & {
  prompter: Pick<DoctorPrompter, "shouldRepair">;
  installRecords?: Record<string, PluginInstallRecord>;
  gatewayStart?: boolean;
  beforePersistentEffect?: () => void | Promise<void>;
};

type PluginPackageReadFailure = {
  packageDir: string;
  reason: string;
};

function resolveRegisteredPluginExtensionsRoot(
  params: InstalledPluginIndexRecordStoreOptions,
): string {
  return params.stateDir
    ? path.join(params.stateDir, "extensions")
    : resolveDefaultPluginExtensionsDir(params.env);
}

export function resolveDoctorPluginNpmRoots(
  params: InstalledPluginIndexRecordStoreOptions,
): string[] {
  const npmRoot = params.stateDir
    ? path.join(params.stateDir, "npm")
    : resolveDefaultPluginNpmDir(params.env);
  return listManagedPluginNpmRootsSync(npmRoot);
}

async function loadHostLinkInstallRecords(params: InstalledPluginIndexRecordStoreOptions) {
  let records;
  try {
    records = await readPersistedInstalledPluginIndexInstallRecordsAsync(params);
  } catch (error) {
    if (
      !["EACCES", "EPERM", "EIO", "SQLITE_CANTOPEN", "SQLITE_IOERR"].some((code) =>
        hasErrnoCode(error, code),
      )
    ) {
      throw error;
    }
    return null;
  }
  return records ?? (await loadInstalledPluginIndexInstallRecords(params));
}

function resolveHostLinkNpmRoots(
  params: InstalledPluginIndexRecordStoreOptions,
  installRecords: Awaited<ReturnType<typeof loadHostLinkInstallRecords>>,
) {
  return listManagedPluginNpmRootsForInstallRecords({
    npmRoot: params.stateDir
      ? path.join(params.stateDir, "npm")
      : resolveDefaultPluginNpmDir(params.env),
    installRecords,
    env: params.env,
  });
}

export async function listPluginOpenClawHostLinkIssues(
  params: InstalledPluginIndexRecordStoreOptions,
) {
  const installRecords = await loadHostLinkInstallRecords(params);
  const packageReadFailures: PluginPackageReadFailure[] = [];
  const registeredPackageReadFailures: PluginPackageReadFailure[] = [];
  const recordReadFailure =
    (failures: PluginPackageReadFailure[]) => (error: unknown, packageDir: string) => {
      failures.push({ packageDir, reason: formatPackageReadFailure(error) });
    };
  const audits = await Promise.all(
    resolveHostLinkNpmRoots(params, installRecords).map((npmRoot) =>
      auditOpenClawPeerDependenciesInManagedNpmRoot({
        npmRoot,
        onPackageReadError: recordReadFailure(packageReadFailures),
      }),
    ),
  );
  const registeredAudit = await reconcileRegisteredOpenClawHostLinks({
    installRecords: installRecords ?? {},
    extensionsDir: resolveRegisteredPluginExtensionsRoot(params),
    env: params.env,
    mode: "audit",
    onPackageReadError: recordReadFailure(registeredPackageReadFailures),
  });
  return {
    peerLinkIssues: audits.flatMap((audit) => audit.issues),
    packageReadFailures,
    registeredPeerLinkIssues: registeredAudit.issues,
    registeredPackageReadFailures,
  };
}

function resolveReplayProfileStateDir(profile: string, env: NodeJS.ProcessEnv): string {
  const replayEnv: NodeJS.ProcessEnv = { ...env, OPENCLAW_PROFILE: profile };
  delete replayEnv.OPENCLAW_STATE_DIR;
  delete replayEnv.OPENCLAW_CONFIG_PATH;
  const stateEnvPath = path.join(resolveStateDir(replayEnv), ".env");
  const parsed = readDotEnvFileCore({ filePath: stateEnvPath });
  loadParsedDotEnvFiles(parsed ? [parsed] : [], replayEnv);
  return resolveStateDir(replayEnv);
}

function resolveHostLinkRepairCommand(env: NodeJS.ProcessEnv, inspectedStateDir?: string): string {
  const selected = getSelectedCliProfile();
  if (selected) {
    return formatRecoveryCommand("openclaw doctor --fix", {
      ...env,
      OPENCLAW_PROFILE: selected,
    });
  }
  const command = formatRecoveryCommand("openclaw doctor --fix", {
    ...env,
    OPENCLAW_PROFILE: undefined,
  });
  const inheritedProfile = normalizeProfileName(env.OPENCLAW_PROFILE);
  if (!inheritedProfile || command !== "openclaw doctor --fix") {
    return command;
  }
  const inspected = inspectedStateDir ?? resolveStateDir(env);
  const preserveStateDir =
    normalizePathForComparison(inspected) !==
    normalizePathForComparison(resolveReplayProfileStateDir(inheritedProfile, env))
      ? inspected
      : undefined;
  if (process.platform === "win32") {
    if (!preserveStateDir) {
      return [
        "PowerShell:",
        `  & { $previous=$env:OPENCLAW_PROFILE; try { $env:OPENCLAW_PROFILE=${quotePowerShellArg(inheritedProfile)}; ${command} } finally { $env:OPENCLAW_PROFILE=$previous } }`,
        "Command Prompt:",
        `  cmd /c "set OPENCLAW_PROFILE=${inheritedProfile}&& ${command}"`,
      ].join("\n");
    }
    const powershell = `  & { $previous=$env:OPENCLAW_PROFILE; $previousStateDir=$env:OPENCLAW_STATE_DIR; try { $env:OPENCLAW_PROFILE=${quotePowerShellArg(inheritedProfile)}; $env:OPENCLAW_STATE_DIR=${quotePowerShellArg(preserveStateDir)}; ${command} } finally { $env:OPENCLAW_PROFILE=$previous; $env:OPENCLAW_STATE_DIR=$previousStateDir } }`;
    if (/[\r\n%!"&|<>^()]/u.test(preserveStateDir)) {
      return [
        "PowerShell:",
        powershell,
        'Command Prompt: unavailable for paths containing % ! " & | < > ^ ( ) or line breaks; use PowerShell.',
      ].join("\n");
    }
    return [
      "PowerShell:",
      powershell,
      "Command Prompt:",
      `  cmd /c "set OPENCLAW_PROFILE=${inheritedProfile}&& set "OPENCLAW_STATE_DIR=${preserveStateDir}"&& ${command}"`,
    ].join("\n");
  }
  if (preserveStateDir) {
    return `env OPENCLAW_PROFILE=${quoteCliArg(inheritedProfile)} OPENCLAW_STATE_DIR=${quoteCliArg(preserveStateDir)} ${command}`;
  }
  return `env OPENCLAW_PROFILE=${quoteCliArg(inheritedProfile)} ${command}`;
}

export async function maybeRepairPluginOpenClawHostLinks(
  params: PluginHostLinkDoctorParams,
): Promise<boolean> {
  if (!params.prompter.shouldRepair) {
    const audit = await listPluginOpenClawHostLinkIssues(params);
    const reportLinks = (
      issues: readonly { packageName: string; reason: string }[],
      label: string,
      packages: string,
    ) => {
      if (issues.length > 0) {
        note(
          [
            `${label} need repair:`,
            ...issues.map((issue) => `- ${issue.packageName}: ${issue.reason}`),
            `Repair with the following command to relink ${packages} plugin packages:`,
          ].join("\n"),
          "Plugin registry",
        );
        noteCommandBlock(resolveHostLinkRepairCommand(params.env ?? process.env, params.stateDir));
      }
    };
    reportLinks(audit.peerLinkIssues, "Managed npm OpenClaw host peer links", "managed npm");
    for (const [label, failures] of [
      ["Managed npm plugin", audit.packageReadFailures],
      ["Registered plugin", audit.registeredPackageReadFailures],
    ] as const) {
      if (failures.length > 0) {
        note(
          [
            `${label} packages could not be inspected:`,
            ...failures.map(
              (failure) => `- ${shortenHomePath(failure.packageDir)}: ${failure.reason}`,
            ),
          ].join("\n"),
          "Plugin registry",
        );
      }
    }
    reportLinks(
      audit.registeredPeerLinkIssues,
      "Registered plugin OpenClaw host links",
      "registered",
    );
    return false;
  }

  const installRecords = params.installRecords ?? (await loadHostLinkInstallRecords(params));
  const npmRoots = resolveHostLinkNpmRoots(params, installRecords);

  const warnings: string[] = [];
  const logger = {
    info() {},
    warn: (message: string) => warnings.push(`- ${message}`),
  };
  const repair = await repairInstalledOpenClawHostLinks({
    managedNpmRoots: npmRoots,
    installRecords: installRecords ?? {},
    extensionsDir: resolveRegisteredPluginExtensionsRoot(params),
    env: params.env,
    stateDir: params.stateDir,
    filePath: params.filePath,
    gatewayStart: params.gatewayStart,
    logger,
    onPackageReadError: (error, packageDir, kind) => {
      logger.warn(
        `Could not inspect ${kind} package ${shortenHomePath(packageDir)}: ${formatPackageReadFailure(error)}`,
      );
    },
    beforePersistentEffect: params.beforePersistentEffect,
  });

  for (const [count, kind] of [
    [repair.managedRepaired, "managed npm"],
    [repair.registeredRepaired, "registered"],
  ] as const) {
    if (count > 0) {
      note(
        `Repaired OpenClaw host peer link(s) for ${count} ${kind} plugin package(s).`,
        "Plugin registry",
      );
    }
  }
  if (warnings.length > 0) {
    note(["OpenClaw host peer link warnings:", ...warnings].join("\n"), "Plugin registry");
  }

  return repair.managedRepaired > 0 || repair.registeredRepaired > 0;
}
