import fs from "node:fs/promises";
import path from "node:path";
import { getCommandPathWithRootOptions } from "../cli/argv.js";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { resolveStateDir } from "../config/paths.js";
import {
  isUnresolvedShellReference,
  readStateDirDotEnvFromStateDir,
} from "../config/state-dir-dotenv.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import {
  GATEWAY_SERVICE_KIND,
  GATEWAY_SERVICE_MARKER,
  resolveGatewayServiceDescription,
} from "./constants.js";
import { formatLine, writeFormattedLines } from "./output.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import { resolveServiceEntrypointIndex } from "./service-layout.js";
import {
  hasEnvironmentFileSource,
  hasInlineEnvironmentSource,
  isEnvironmentFileOnlySource,
  normalizeServiceEnvKey,
  normalizeServiceEnvKeys,
  readEnvironmentValueSource,
  readManagedServiceEnvKeysFromEnvironment,
} from "./service-managed-env.js";
import { publishServiceFile } from "./service-stage.js";
import {
  hasGatewayServiceLauncherOverride,
  resolveManagedGatewayServiceCommand,
  type GatewayServiceEnv,
  type GatewayServiceInstallArgs,
  type GatewayServiceManageArgs,
} from "./service-types.js";
import {
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";
import { withSystemdDefinitionMutation } from "./systemd-definition-mutation.js";
import {
  readSystemdEnvironmentFile,
  serializeSystemdEnvironmentFile,
} from "./systemd-environment-files.js";
import {
  assertSystemdAvailable,
  disableSystemdUserUnitForRemoval,
  execSystemctlUser,
  isSystemdUnitActive,
  isSystemdUnitMissingDetail,
  isSystemdUserScopeUnavailable,
  readSystemctlDetail,
  reloadSystemdUserManager,
  systemdInspectionError,
} from "./systemd-exec.js";
import {
  assertNoSystemGatewayOwnership,
  findSystemdGatewayScope,
  inspectSystemdGatewayCommandLayout,
  readSystemdGatewayCommand,
} from "./systemd-scope.js";
import {
  isNodeSystemdEnvironment,
  readSystemdServiceExecStart,
  resolveInstalledSystemdServiceNameCandidates,
  resolveLegacyNodeSystemdEnvironmentFilePath,
  resolveSystemdEnvironmentFilePath,
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
} from "./systemd-service-files.js";
import {
  buildSystemdUnit,
  preserveSystemdUnitPolicy,
  parseSystemdEnvAssignments,
  renderSystemdEnvAssignment,
  splitSystemdLogicalLines,
} from "./systemd-unit.js";

const SYSTEMD_GATEWAY_CREDENTIAL_KEYS = new Set([
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
]);

function restrictSystemdArtifactMode(mode: number | undefined): number {
  const ownerOnly = (mode ?? 0o600) & 0o700;
  return ownerOnly || 0o600;
}

function removeSystemdInlineEnvironmentKeys(content: string, keys: ReadonlySet<string>): string {
  const sanitizedLines: string[] = [];
  for (const rawLine of splitSystemdLogicalLines(content)) {
    const line = rawLine.trim();
    const separator = line.indexOf("=");
    if (separator < 0 || line.slice(0, separator).trim() !== "Environment") {
      sanitizedLines.push(rawLine);
      continue;
    }
    const assignments = parseSystemdEnvAssignments(line.slice(separator + 1).trim());
    const keptAssignments = assignments.filter(({ key }) => {
      const normalizedKey = normalizeServiceEnvKey(key);
      return !normalizedKey || !keys.has(normalizedKey);
    });
    if (keptAssignments.length === assignments.length) {
      sanitizedLines.push(rawLine);
      continue;
    }
    if (keptAssignments.length === 0) {
      continue;
    }
    const leadingWhitespace = rawLine.match(/^\s*/)?.[0] ?? "";
    sanitizedLines.push(
      `${leadingWhitespace}Environment=${keptAssignments
        .map(({ key, value }) => renderSystemdEnvAssignment(key, value))
        .join(" ")}`,
    );
  }
  return sanitizedLines.join("\n");
}

function removeLegacyGatewayVersionMetadata(content: string): string {
  const description =
    /^Description=OpenClaw Gateway \((?:(profile: [^,)\r\n]+), )?v([^)\r\n]+)\)$/mu.exec(content);
  if (!description) {
    return content;
  }
  const inlineEnvironment = new Map<string, string>();
  let inServiceSection = false;
  for (const rawLine of splitSystemdLogicalLines(content)) {
    const line = rawLine.trim();
    if (/^\[[^\]]+\]$/u.test(line)) {
      inServiceSection = line === "[Service]";
      continue;
    }
    if (!inServiceSection || !line.startsWith("Environment=")) {
      continue;
    }
    const rawAssignments = line.slice("Environment=".length).trim();
    if (!rawAssignments) {
      inlineEnvironment.clear();
      continue;
    }
    for (const assignment of parseSystemdEnvAssignments(rawAssignments)) {
      inlineEnvironment.set(assignment.key, assignment.value);
    }
  }
  if (
    inlineEnvironment.get("OPENCLAW_SERVICE_MARKER") !== GATEWAY_SERVICE_MARKER ||
    inlineEnvironment.get("OPENCLAW_SERVICE_KIND") !== GATEWAY_SERVICE_KIND ||
    inlineEnvironment.get("OPENCLAW_SERVICE_VERSION") !== description[2]
  ) {
    return content;
  }
  const replacement = description[1]
    ? `Description=OpenClaw Gateway (${description[1]})`
    : "Description=OpenClaw Gateway";
  const refreshed =
    content.slice(0, description.index) +
    replacement +
    content.slice(description.index + description[0].length);
  return removeSystemdInlineEnvironmentKeys(refreshed, new Set(["OPENCLAW_SERVICE_VERSION"]));
}

/** Removes obsolete install-time version stamps without restarting the service. */
export async function refreshLegacySystemdServiceMetadata(
  env: GatewayServiceEnv,
  timeoutMs: number,
): Promise<boolean> {
  const deadlineAt = performance.now() + Math.max(1, timeoutMs);
  const remainingTimeoutMs = () => Math.max(1, deadlineAt - performance.now());
  const unitPath = resolveSystemdUnitPath(env);
  const current = await fs
    .readFile(unitPath, "utf8")
    .catch((error: unknown) => ignoreMissingPath(error) ?? null);
  if (current === null || removeLegacyGatewayVersionMetadata(current) === current) {
    return false;
  }

  await assertNoSystemGatewayOwnership(env, remainingTimeoutMs());
  return await withSystemdDefinitionMutation(
    env,
    env,
    async (mutation) => {
      const snapshot = mutation.snapshots.get(unitPath) ?? null;
      // Legacy unsafe modes need the full installer: back up and regenerate policy
      // together instead of publishing the same unit with only its version removed.
      if (!snapshot || snapshot.requiresRegeneration) {
        return false;
      }
      const previous = snapshot.contents.toString("utf8");
      const refreshed = removeLegacyGatewayVersionMetadata(previous);
      if (refreshed === previous) {
        return false;
      }
      // Ownership can change while the mutation snapshot is prepared. Recheck around
      // publication and restore if a system unit takes ownership during that window.
      await assertNoSystemGatewayOwnership(env, remainingTimeoutMs());
      await mutation.publish(unitPath, refreshed, snapshot.mode || 0o644);
      try {
        await assertNoSystemGatewayOwnership(env, remainingTimeoutMs());
        await reloadSystemdUserManager(env, remainingTimeoutMs());
      } catch (error) {
        await mutation.restore(unitPath, snapshot);
        throw error;
      }
      return true;
    },
    { timeoutMs: remainingTimeoutMs() },
  );
}

async function writeSystemdUnit(
  {
    env: invocationEnv,
    programArguments,
    workingDirectory,
    environment: plannedEnvironment,
    environmentValueSources,
    description,
    definitionTransaction,
    warn,
    beforeRecovery,
  }: Omit<GatewayServiceInstallArgs, "stdout">,
  load?: (
    env: GatewayServiceEnv,
    replacing: boolean,
    beforeAction?: (action: string) => void,
  ) => Promise<void>,
): Promise<{ unitPath: string; backedUp: boolean }> {
  let env = invocationEnv;
  let environment = plannedEnvironment;
  await withGatewayServiceInstallationRecovery(
    async () => {
      await assertSystemdAvailable(env);
      await assertNoSystemGatewayOwnership(env);
    },
    async () => false,
  );

  const installed = await findSystemdGatewayScope(env, "user");
  const legacyNames = resolveInstalledSystemdServiceNameCandidates({
    ...env,
    OPENCLAW_SYSTEMD_UNIT: undefined,
  }).slice(1);
  if (installed && legacyNames.some((name) => installed.unitName === `${name}.service`)) {
    if (env.OPENCLAW_SERVICE_KIND !== "node") {
      const command = await readSystemdGatewayCommand(env, installed);
      if (command) {
        await inspectSystemdGatewayCommandLayout(command);
      }
      const entrypoint = command
        ? resolveServiceEntrypointIndex(command.programArguments)
        : undefined;
      const primary =
        command && entrypoint !== undefined
          ? getCommandPathWithRootOptions(
              ["node", ...command.programArguments.slice(entrypoint)],
              1,
            )[0]
          : undefined;
      if (
        primary !== "gateway" ||
        normalizeProfileName(command?.environment.OPENCLAW_PROFILE) !==
          normalizeProfileName(env.OPENCLAW_PROFILE)
      ) {
        throw new Error(
          `Cannot replace ${installed.unitName}: its Gateway service identity could not be verified.`,
        );
      }
    }
    env = { ...env, OPENCLAW_SYSTEMD_UNIT: installed.unitName };
    environment = { ...environment, OPENCLAW_SYSTEMD_UNIT: installed.unitName };
  }
  const unitPath = resolveSystemdUnitPath(env);
  return await withSystemdDefinitionMutation(
    env,
    environment ?? env,
    async (mutation) => {
      const stateDir = resolveStateDir({ ...env, ...environment });
      const environmentFilePath = resolveSystemdEnvironmentFilePath({ stateDir, environment });
      const existingUnit = mutation.snapshots.get(unitPath) ?? null;
      const backupPath = `${unitPath}.bak`;
      const existingBackup = mutation.snapshots.get(backupPath) ?? null;
      const recovery =
        load && !definitionTransaction
          ? await withGatewayServiceInstallationRecovery(
              async () => {
                // Capture native policy while the definition writer holds the original artifacts.
                const unit = `${resolveSystemdServiceName(env)}.service`;
                let enabled = "disabled";
                let running = false;
                if (existingUnit !== null) {
                  const enablement = await execSystemctlUser(env, ["is-enabled", unit]);
                  enabled = enablement.stdout.trim();
                  if (
                    enablement.termination !== "exit" ||
                    !["enabled", "enabled-runtime", "disabled", "static", "indirect"].includes(
                      enabled,
                    )
                  ) {
                    throw new Error(
                      `Cannot preserve the existing systemd enablement policy before replacing its definition; no service files were changed: ${readSystemctlDetail(enablement)}`,
                    );
                  }
                  const active = await isSystemdUnitActive(env, unit);
                  if (!active.ok) {
                    throw new Error(
                      `Cannot preserve the existing systemd running state before replacing its definition; no service files were changed: ${active.error}`,
                    );
                  }
                  running = active.value;
                }
                let activationAttempted = false;
                let restartAttempted = false;
                return {
                  beforeAction: (action: string) => {
                    activationAttempted = true;
                    restartAttempted ||= action === "restart";
                  },
                  async restore() {
                    if (!activationAttempted) {
                      return;
                    }
                    const run = async (args: string[]) => {
                      await assertNoSystemGatewayOwnership(env);
                      const result = await execSystemctlUser(env, args);
                      if (result.code !== 0) {
                        throw new Error(
                          `systemctl rollback ${args[0]} failed: ${readSystemctlDetail(result)}`,
                        );
                      }
                    };
                    if (enabled !== "enabled") {
                      await run(["disable", unit]);
                      if (enabled === "enabled-runtime") {
                        await run(["enable", "--runtime", unit]);
                      }
                    }
                    if (restartAttempted && beforeRecovery) {
                      // The hook runs only once the replacement has stopped, before the
                      // previous unit starts; a failing hook never skips the restart.
                      await run(["stop", unit]);
                      const hook = await beforeRecovery().then(
                        () => undefined,
                        (error: unknown) => ({ error }),
                      );
                      if (running) {
                        await run(["start", unit]);
                      }
                      if (hook) {
                        throw hook.error;
                      }
                    } else if (restartAttempted) {
                      await run([running ? "restart" : "stop", unit]);
                    }
                  },
                };
              },
              async () => false,
            )
          : null;
      const restore = async () => {
        const restored = await mutation.restoreAll();
        await recovery?.restore();
        return restored;
      };
      const publish = async () => {
        const priorManagedKeys = readManagedServiceEnvKeysFromEnvironment(
          resolveManagedGatewayServiceCommand(await readSystemdServiceExecStart(env))?.environment,
        );
        const { entries: stateDirDotEnvEntries, skippedShellReferenceKeys } =
          readStateDirDotEnvFromStateDir(stateDir);
        const stateDirDotEnvVars = new Map(
          Object.entries(stateDirDotEnvEntries).filter(([key, value]) => {
            const inlineValue = environment?.[key];
            return typeof inlineValue !== "string" || inlineValue.trim() === value.trim();
          }),
        );
        const inlineManagedKeys = readManagedServiceEnvKeysFromEnvironment(environment);
        const fileManagedKeys = normalizeServiceEnvKeys(
          Object.entries(environmentValueSources ?? {})
            .filter(([, source]) => isEnvironmentFileOnlySource(source))
            .map(([key]) => key),
        );
        for (const key of fileManagedKeys) {
          inlineManagedKeys.delete(key);
        }
        for (const [rawKey, value] of Object.entries(environment ?? {})) {
          // Clearing NODE_OPTIONS must also remove stale env-file flags that override inline values.
          if (
            typeof value !== "string" ||
            (!value.trim() && rawKey !== "NODE_OPTIONS" && rawKey !== "MALLOC_ARENA_MAX")
          ) {
            continue;
          }
          const key = normalizeServiceEnvKey(rawKey);
          if (!key) {
            continue;
          }
          const source = readEnvironmentValueSource(environmentValueSources, rawKey);
          if (hasInlineEnvironmentSource(source) && !hasEnvironmentFileSource(source)) {
            inlineManagedKeys.add(key);
          }
        }
        const existingEnvironment = await readSystemdGatewayEnvironmentFiles(stateDir, environment);

        const backupSource = existingUnit ?? existingBackup;
        if (backupSource) {
          // Recovery artifacts omit credentials and values moved to the generated env file.
          await mutation.publish(
            backupPath,
            removeSystemdInlineEnvironmentKeys(
              backupSource.contents.toString("utf8"),
              new Set([...fileManagedKeys, ...SYSTEMD_GATEWAY_CREDENTIAL_KEYS]),
            ),
            restrictSystemdArtifactMode(backupSource.mode),
          );
        }
        const incoming: Record<string, string> = {};
        for (const [rawKey, rawValue] of Object.entries(environment ?? {})) {
          if (typeof rawValue !== "string" || !rawValue.trim()) {
            continue;
          }
          const key = normalizeServiceEnvKey(rawKey);
          if (key && fileManagedKeys.has(key) && !isUnresolvedShellReference(rawValue)) {
            incoming[rawKey] = rawValue;
          }
        }
        for (const [key, value] of Object.entries(incoming)) {
          if (/[\r\n]/.test(value)) {
            throw new Error(
              `state-dir .env contains a multiline value for ${key}; systemd EnvironmentFile values must be single-line`,
            );
          }
        }
        // Deleted managed values remain managed. Drop their stale file copies so
        // EnvironmentFile precedence cannot shadow inline values or runtime .env edits.
        const managedKeysToDrop = normalizeServiceEnvKeys([
          ...inlineManagedKeys,
          ...fileManagedKeys,
          ...priorManagedKeys,
          ...stateDirDotEnvVars.keys(),
          ...skippedShellReferenceKeys,
        ]);
        const { existing, literalShellReferenceKeys } = existingEnvironment;
        const operatorOnly = Object.fromEntries(
          Object.entries(existing).filter(([key, value]) => {
            const normalized = normalizeServiceEnvKey(key);
            if (normalized && managedKeysToDrop.has(normalized)) {
              return false;
            }
            // Quoted/escaped $VAR is operator intent; bare references can be stale
            // values copied from the state-dir dotenv file.
            return literalShellReferenceKeys.has(key) || !isUnresolvedShellReference(value);
          }),
        );
        const merged = { ...operatorOnly, ...incoming };
        const hasGeneratedValues = Object.keys(merged).length > 0;
        const environmentKeys = normalizeServiceEnvKeys(Object.keys(merged));
        // Keep an existing empty file readable until the manager drops its reference.
        if (hasGeneratedValues || mutation.snapshots.has(environmentFilePath)) {
          const content = hasGeneratedValues ? `${serializeSystemdEnvironmentFile(merged)}\n` : "";
          await mutation.publish(environmentFilePath, content, 0o600);
        }
        const environmentSansDotEnvEntries = Object.fromEntries(
          Object.entries(environment ?? {}).filter(([key, value]) => {
            if (typeof value !== "string") {
              return false;
            }
            const source = readEnvironmentValueSource(environmentValueSources, key);
            const normalized = normalizeServiceEnvKey(key);
            const generated =
              normalized && environmentKeys.has(normalized) && !inlineManagedKeys.has(normalized);
            return (
              !(hasEnvironmentFileSource(source) && isUnresolvedShellReference(value)) &&
              !generated &&
              // glibc reads this at exec time, and inline defaults let operator drop-ins win.
              (key === "MALLOC_ARENA_MAX" || value.trim() !== stateDirDotEnvVars.get(key)?.trim())
            );
          }),
        );
        const unit = preserveSystemdUnitPolicy(
          buildSystemdUnit({
            description: resolveGatewayServiceDescription({ env, description }),
            programArguments,
            workingDirectory,
            environment: environmentSansDotEnvEntries,
            environmentFiles: hasGeneratedValues ? [environmentFilePath] : [],
          }),
          existingUnit?.contents.toString("utf8") ?? "",
          definitionTransaction?.preservePolicy,
          {
            preserveExecDelegation:
              isUpdateOwnedGatewayServiceCommand() ||
              isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS),
          },
        );
        await assertNoSystemGatewayOwnership(env);
        await mutation.publish(unitPath, unit, restrictSystemdArtifactMode(existingUnit?.mode));
        await assertNoSystemGatewayOwnership(env);
      };
      if (definitionTransaction) {
        await publish();
      } else {
        await withGatewayServiceInstallationRecovery(publish, restore);
      }
      if (load) {
        if (recovery) {
          await withGatewayServiceInstallationRecovery(
            () => load(env, existingUnit !== null, recovery.beforeAction),
            restore,
          );
        } else {
          await load(env, existingUnit !== null);
        }
      }
      return { unitPath, backedUp: existingUnit !== null };
    },
    { definitionTransaction, warn },
  );
}

async function readSystemdGatewayEnvironmentFiles(
  stateDir: string,
  environment?: GatewayServiceEnv,
) {
  const existing: Record<string, string> = {};
  const literalShellReferenceKeys = new Set<string>();
  for (const sourcePath of [
    resolveLegacyNodeSystemdEnvironmentFilePath({ stateDir, environment }),
    resolveSystemdEnvironmentFilePath({ stateDir, environment }),
  ]) {
    if (!sourcePath) {
      continue;
    }
    try {
      const fromFile = await readSystemdEnvironmentFile(sourcePath);
      for (const [key, value] of Object.entries(fromFile.environment)) {
        existing[key] = value;
        literalShellReferenceKeys.delete(key);
        if (fromFile.literalShellReferenceKeys.has(key)) {
          literalShellReferenceKeys.add(key);
        }
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  return { existing, literalShellReferenceKeys };
}

async function removeNodeSystemdManagedEnvironmentKeys(env: GatewayServiceEnv): Promise<void> {
  if (!isNodeSystemdEnvironment(env)) {
    return;
  }
  const stateDir = resolveStateDir(env);
  const envFilePath = resolveSystemdEnvironmentFilePath({
    stateDir,
    environment: env,
  });
  let existingFile: Awaited<ReturnType<typeof readSystemdEnvironmentFile>>;
  try {
    existingFile = await readSystemdEnvironmentFile(envFilePath);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return;
  }
  const remaining = Object.fromEntries(
    Object.entries(existingFile.environment).filter(([key, value]) => {
      const normalized = normalizeServiceEnvKey(key);
      if (normalized && SYSTEMD_GATEWAY_CREDENTIAL_KEYS.has(normalized)) {
        return false;
      }
      return existingFile.literalShellReferenceKeys.has(key) || !isUnresolvedShellReference(value);
    }),
  );
  if (Object.keys(remaining).length === 0) {
    await fs.rm(envFilePath, { force: true });
    return;
  }
  const content = serializeSystemdEnvironmentFile(remaining);
  await publishServiceFile({ filePath: envFilePath, contents: `${content}\n`, mode: 0o600 });
}

function reportSystemdServicePublication(
  stdout: NodeJS.WritableStream,
  label: string,
  unitPath: string,
  backedUp: boolean,
): void {
  const lines = [{ label, value: unitPath }];
  if (backedUp) {
    lines.push({ label: "Previous unit backed up to", value: `${unitPath}.bak` });
  }
  writeFormattedLines(stdout, lines);
}

export async function stageSystemdService({
  stdout,
  ...args
}: GatewayServiceInstallArgs): Promise<{ unitPath: string }> {
  const { unitPath, backedUp } = await writeSystemdUnit(args);
  // Reloading the manager changes the next start's ExecStart without stopping a running unit.
  await reloadSystemdUserManager(args.env, undefined, args.assertCurrent);
  reportSystemdServicePublication(stdout, "Staged systemd service", unitPath, backedUp);
  return { unitPath };
}

export async function installSystemdService(
  args: GatewayServiceInstallArgs,
): Promise<{ unitPath: string }> {
  const load = async (
    env: GatewayServiceEnv,
    replacing: boolean,
    beforeAction?: (action: string) => void,
  ) => {
    const { preserveAutoStart } = args;
    const unitName = `${resolveSystemdServiceName(env)}.service`;
    // A system unit may appear after publication. Refuse before the user manager
    // can load a second supervisor for the same gateway name.
    await assertNoSystemGatewayOwnership(env);
    const runActivation = async (
      action: "daemon-reload" | "enable" | "restart",
      retryMissing = true,
    ): Promise<void> => {
      const activationArgs = action === "daemon-reload" ? [action] : [action, unitName];
      beforeAction?.(action);
      const result = await execSystemctlUser(env, activationArgs);
      if (result.code === 0) {
        return;
      }
      const detail = readSystemctlDetail(result);
      if (
        action !== "daemon-reload" &&
        retryMissing &&
        result.termination === "exit" &&
        isSystemdUnitMissingDetail(detail)
      ) {
        await runActivation("daemon-reload");
        return await runActivation(action, false);
      }
      if (isSystemdUserScopeUnavailable(detail)) {
        throw new Error(`systemctl --user unavailable: ${detail || "unknown error"}`.trim());
      }
      throw new Error(`systemctl ${action} failed: ${detail || "unknown error"}`.trim());
    };
    await runActivation("daemon-reload");
    if (!preserveAutoStart) {
      await runActivation("enable");
    }
    if (replacing) {
      // Replacing a broken ExecStart does not clear the old unit's start-limit counter.
      await execSystemctlUser(env, ["reset-failed", unitName]);
    }
    await runActivation("restart");
  };
  const { unitPath, backedUp } = await writeSystemdUnit(args, load);
  if (
    args.warn &&
    hasGatewayServiceLauncherOverride(
      await readSystemdServiceExecStart(args.env).catch((error: unknown) => {
        assertServiceInspectionFallbackAllowed(error);
        return null;
      }),
    )
  ) {
    args.warn(
      "Systemd drop-in overrides the managed service command or working directory; inspect, update, or remove the drop-in because reinstalling the base unit does not change the effective launcher.",
    );
  }
  reportSystemdServicePublication(args.stdout, "Installed systemd service", unitPath, backedUp);
  return { unitPath };
}

export async function uninstallSystemdService({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<void> {
  await assertSystemdAvailable(env);
  const installed = await findSystemdGatewayScope(env, "user");
  const unitName = installed?.unitName ?? `${resolveSystemdServiceName(env)}.service`;
  const fragment = await execSystemctlUser(
    env,
    ["show", "--property=FragmentPath", "--value", unitName],
    5000,
  );
  if (
    fragment.code !== 0 &&
    !(fragment.termination === "exit" && isSystemdUnitMissingDetail(readSystemctlDetail(fragment)))
  ) {
    throw systemdInspectionError(
      fragment,
      "The systemd service file could not be inspected.",
      "user",
    );
  }
  const fragmentPath = fragment.code === 0 ? fragment.stdout.trim() : "";
  const unitPath =
    path.posix.basename(fragmentPath) === unitName
      ? fragmentPath
      : (installed?.unitPath ?? resolveSystemdUnitPath(env));
  await disableSystemdUserUnitForRemoval(env, unitName);

  let removed = false;
  try {
    await fs.unlink(unitPath);
    removed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    // Unit file was already absent; still clean generated node env state below.
  }
  await fs.unlink(`${unitPath}.bak`).catch(ignoreMissingPath);
  await removeNodeSystemdManagedEnvironmentKeys(env);
  if (removed) {
    stdout.write(`${formatLine("Removed systemd service", unitPath)}\n`);
    // The manager keeps a deleted unit loaded until it reloads. A retry after a
    // failed reload finds no unit file and skips this; accepted, rare.
    await reloadSystemdUserManager(env);
  } else {
    stdout.write(`Systemd service not found at ${unitPath}\n`);
  }
}
