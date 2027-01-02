import fs from "node:fs/promises";
import path from "node:path";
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
  LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES,
  resolveGatewayProfileSuffix,
  resolveGatewayServiceDescription,
  resolveLegacyGatewayProfileUnit,
} from "./constants.js";
import { formatLine, writeFormattedLines } from "./output.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import {
  hasEnvironmentFileSource,
  hasInlineEnvironmentSource,
  isEnvironmentFileOnlySource,
  isProcessLocalServiceEnv,
  normalizeServiceEnvKey,
  normalizeServiceEnvKeys,
  readEnvironmentValueSource,
  readManagedServiceEnvKeysFromEnvironment,
} from "./service-managed-env.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import { publishServiceFile, removeReconcileBackups } from "./service-stage.js";
import {
  hasGatewayServiceLauncherOverride,
  resolveManagedGatewayServiceCommand,
  type GatewayServiceEnv,
  type GatewayServiceInstallArgs,
  type GatewayServiceManageArgs,
  type GatewayServiceUninstallResult,
} from "./service-types.js";
import {
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";
import {
  assertSystemdInstallAllowed,
  withSystemdDefinitionMutation,
} from "./systemd-definition-mutation.js";
import {
  expandSystemdSpecifier,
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
import { uninstallUserSystemdGatewayUnit } from "./systemd-lifecycle.js";
import {
  assertNoSystemGatewayOwnership,
  findSystemdGatewayScope,
  resolveLegacySystemdInstallEnvironment,
  resolveLegacySystemdInstallUnit,
  resolveLegacySystemdUninstallTarget,
} from "./systemd-scope.js";
import {
  isNodeSystemdEnvironment,
  readSystemdServiceExecStart,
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
  replaceSystemdServiceExecStart,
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
      if (!snapshot || snapshot.requiresRegeneration) {
        return false;
      }
      const previous = snapshot.contents.toString("utf8");
      const refreshed = removeLegacyGatewayVersionMetadata(previous);
      if (refreshed === previous) {
        return false;
      }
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

async function withSystemdInstall<T>(
  args: GatewayServiceInstallArgs,
  install: (selected: GatewayServiceInstallArgs) => Promise<T>,
  stagedUnit?: string,
): Promise<T> {
  const target = await withGatewayServiceInstallationRecovery(
    async () => {
      await assertSystemdAvailable(args.env);
      const legacy = await resolveLegacySystemdInstallUnit(args.env);
      if (!legacy) {
        await assertSystemdInstallAllowed(args.env);
      }
      return legacy;
    },
    async () => false,
  );
  if (!target) {
    return await install(args);
  }
  const env = { ...args.env, OPENCLAW_SYSTEMD_UNIT: target.unitName };
  return await withGatewayServiceOperationLock(env, async (assertCurrent) => {
    const environment = await resolveLegacySystemdInstallEnvironment(
      target,
      env,
      args.environment,
      stagedUnit,
    );
    await assertSystemdInstallAllowed(env, stagedUnit);
    assertCurrent();
    return await install({ ...args, env, environment });
  });
}

async function writeSystemdUnit(
  {
    env,
    programArguments,
    workingDirectory,
    environment,
    environmentValueSources,
    description,
    definitionTransaction,
    warn,
    beforeRecovery,
  }: Omit<GatewayServiceInstallArgs, "stdout">,
  load?: (replacing: boolean, beforeAction?: (action: string) => void) => Promise<void>,
): Promise<{ unitPath: string; backedUp: boolean }> {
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
                      await mutation.assertRestoreAllowed();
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
      const publishUnit = async (unit: string) => {
        const stagedUnit = load ? undefined : definitionTransaction?.systemdUserUnit?.unitName;
        await assertSystemdInstallAllowed(env, stagedUnit);
        await mutation.publish(unitPath, unit, restrictSystemdArtifactMode(existingUnit?.mode));
        await assertSystemdInstallAllowed(env, stagedUnit);
      };
      const publish = async () => {
        if (definitionTransaction?.execStartOnly) {
          return await publishUnit(
            replaceSystemdServiceExecStart(
              existingUnit?.contents.toString("utf8") ?? "",
              programArguments,
              (word) => expandSystemdSpecifier(word, env),
            ),
          );
        }
        const prior = resolveManagedGatewayServiceCommand(await readSystemdServiceExecStart(env));
        const priorManagedKeys = readManagedServiceEnvKeysFromEnvironment(prior?.environment);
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
        const managedKeysToDrop = normalizeServiceEnvKeys([
          ...inlineManagedKeys,
          ...fileManagedKeys,
          ...priorManagedKeys,
          ...stateDirDotEnvVars.keys(),
          ...skippedShellReferenceKeys,
        ]);
        if (isNodeSystemdEnvironment(environment ?? env)) {
          if (environmentValueSources?.OPENCLAW_INCLUDE_ROOTS === "inline") {
            stateDirDotEnvVars.delete("OPENCLAW_INCLUDE_ROOTS");
          } else if (
            !environment?.OPENCLAW_INCLUDE_ROOTS &&
            hasEnvironmentFileSource(prior?.environmentValueSources?.OPENCLAW_INCLUDE_ROOTS)
          ) {
            managedKeysToDrop.delete("OPENCLAW_INCLUDE_ROOTS");
          }
          if (environmentValueSources?.NODE_USE_SYSTEM_CA) {
            stateDirDotEnvVars.delete("NODE_USE_SYSTEM_CA");
          }
          if (environmentValueSources?.OPENCLAW_PROXY_URL) {
            managedKeysToDrop.add("OPENCLAW_PROXY_URL");
            stateDirDotEnvVars.delete("OPENCLAW_PROXY_URL");
          } else if (
            !environment?.OPENCLAW_PROXY_URL &&
            hasEnvironmentFileSource(prior?.environmentValueSources?.OPENCLAW_PROXY_URL)
          ) {
            managedKeysToDrop.delete("OPENCLAW_PROXY_URL");
          }
        }
        const { existing, literalShellReferenceKeys } = existingEnvironment;
        const operatorOnly = Object.fromEntries(
          Object.entries(existing).filter(([key, value]) => {
            if (isProcessLocalServiceEnv(existing, key, "linux")) {
              return false;
            }
            const normalized = normalizeServiceEnvKey(key);
            if (normalized && managedKeysToDrop.has(normalized)) {
              return false;
            }
            return literalShellReferenceKeys.has(key) || !isUnresolvedShellReference(value);
          }),
        );
        const merged = { ...operatorOnly, ...incoming };
        const hasGeneratedValues = Object.keys(merged).length > 0;
        const environmentKeys = normalizeServiceEnvKeys(Object.keys(merged));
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
              (key === "OPENCLAW_HOME" ||
                key === "OPENCLAW_STATE_DIR" ||
                key === "MALLOC_ARENA_MAX" ||
                value.trim() !== stateDirDotEnvVars.get(key)?.trim())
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
        await publishUnit(unit);
      };
      if (definitionTransaction) {
        await publish();
      } else {
        await withGatewayServiceInstallationRecovery(publish, restore);
      }
      if (load) {
        if (recovery) {
          await withGatewayServiceInstallationRecovery(
            () => load(existingUnit !== null, recovery.beforeAction),
            restore,
          );
        } else {
          await load(existingUnit !== null);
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

export async function stageSystemdService(
  input: GatewayServiceInstallArgs,
): Promise<{ unitPath: string }> {
  return await withSystemdInstall(
    input,
    async (args) => {
      const { unitPath, backedUp } = await writeSystemdUnit(args);
      await reloadSystemdUserManager(args.env, undefined, args.assertCurrent);
      reportSystemdServicePublication(args.stdout, "Staged systemd service", unitPath, backedUp);
      return { unitPath };
    },
    input.definitionTransaction?.systemdUserUnit?.unitName,
  );
}

export async function installSystemdService(
  input: GatewayServiceInstallArgs,
): Promise<{ unitPath: string }> {
  return await withSystemdInstall(input, installSelectedSystemdService);
}

async function installSelectedSystemdService(args: GatewayServiceInstallArgs) {
  const load = async (replacing: boolean, beforeAction?: (action: string) => void) => {
    const { env, preserveAutoStart } = args;
    const unitName = `${resolveSystemdServiceName(env)}.service`;
    await assertSystemdInstallAllowed(env);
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
  warn = (message: string) => stdout.write(`${message}\n`),
}: GatewayServiceManageArgs): Promise<GatewayServiceUninstallResult> {
  await assertSystemdAvailable(env);
  const installed = await findSystemdGatewayScope(env, "user");
  let selectedName = `${resolveSystemdServiceName(env)}.service`;
  let fragmentPath = "";
  const candidates = new Set([selectedName, installed?.unitName ?? selectedName]);
  for (const unitName of candidates) {
    const fragment = await execSystemctlUser(
      env,
      ["show", "--property=FragmentPath", "--value", unitName],
      5000,
    );
    if (
      fragment.code !== 0 &&
      !(
        fragment.termination === "exit" && isSystemdUnitMissingDetail(readSystemctlDetail(fragment))
      )
    ) {
      throw systemdInspectionError(
        fragment,
        "The systemd service file could not be inspected.",
        "user",
      );
    }
    selectedName = unitName;
    fragmentPath = fragment.code === 0 ? fragment.stdout.trim() : "";
    if (fragmentPath) {
      break;
    }
  }
  const implicitGateway = !env.OPENCLAW_SYSTEMD_UNIT?.trim() && !isNodeSystemdEnvironment(env);
  const defaultProfile = !resolveGatewayProfileSuffix(env.OPENCLAW_PROFILE);
  const profileUnit =
    implicitGateway && !fragmentPath && (!installed || defaultProfile)
      ? defaultProfile
        ? "openclaw.service"
        : resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE)
      : undefined;
  const legacy = profileUnit && (await resolveLegacySystemdUninstallTarget(env, profileUnit));
  if (typeof legacy === "string") {
    throw new Error(
      `OpenClaw left the old service unchanged. Check it with systemctl --user status ${profileUnit}`,
    );
  }
  const unitName = legacy?.unitName ?? selectedName;
  const unitPath =
    path.posix.basename(fragmentPath) === unitName
      ? fragmentPath
      : (legacy?.unitPath ??
        (installed?.unitName === unitName ? installed.unitPath : resolveSystemdUnitPath(env)));
  const command =
    installed && isNodeSystemdEnvironment(env)
      ? await readSystemdServiceExecStart(env, { systemdReadTarget: installed }).catch(
          (error: unknown) => {
            assertServiceInspectionFallbackAllowed(error);
            return null;
          },
        )
      : null;
  await disableSystemdUserUnitForRemoval(env, unitName);

  let removed = false;
  try {
    await fs.unlink(unitPath);
    removed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await fs.unlink(`${unitPath}.bak`).catch(ignoreMissingPath);
  await removeNodeSystemdManagedEnvironmentKeys(env);
  if (command) {
    await removeNodeSystemdManagedEnvironmentKeys(mergeGatewayServiceEnv(env, command));
  }
  if (removed) {
    stdout.write(`${formatLine("Removed systemd service", unitPath)}\n`);
    await reloadSystemdUserManager(env);
    await execSystemctlUser(env, ["reset-failed", unitName]);
  } else {
    warn(`Systemd service not found at ${unitPath}. Other services were left unchanged.`);
  }
  await removeReconcileBackups(unitPath);
  if (implicitGateway && defaultProfile) {
    for (const name of LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES) {
      const legacyName = `${name}.service`;
      const target = await resolveLegacySystemdUninstallTarget(env, legacyName);
      if (typeof target === "string") {
        const message =
          target === "running"
            ? "The old service is still running."
            : "The old service was left unchanged.";
        warn(`${message} To check it, run systemctl --user status ${legacyName}`);
        if (target === "running") {
          return "legacy-running";
        }
      } else if (target) {
        await uninstallUserSystemdGatewayUnit({
          env: {
            ...env,
            OPENCLAW_SYSTEMD_UNIT: target.unitName,
            XDG_CONFIG_HOME: path.resolve(target.unitPath, "../../.."),
          },
          stdout,
          target,
        });
      }
    }
  }
}
