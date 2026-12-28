import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { hasErrnoCode, isMissingPathError } from "../infra/errno.js";
import { findExistingAncestor } from "../infra/fs-safe.js";
import { WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS } from "../infra/windows-powershell-spawn.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import {
  LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES,
  normalizeWindowsTaskIdentity,
  resolveGatewayLaunchAgentLabel,
} from "./constants.js";
import {
  collectServiceFiles,
  isLegacyLabel,
  isPotentialGatewayServiceName,
  scanSystemdDir,
  type ExtraGatewayService,
  type ServiceFileInspectionError,
} from "./inspect-files.js";
import {
  areSystemdCommandsMaintenance,
  hasGatewaySubcommandArg,
  hasGatewayServiceMarker,
  detectSystemdGatewayExecutionMarker,
  detectLaunchdGatewayExecutionMarker,
  isOpenClawGatewayTaskName,
  detectWindowsServiceExecutionMarker,
  detectLauncherGatewayMarker,
  classifyWindowsRecoveryTask,
  EXTRA_MARKERS,
  type Marker,
} from "./inspect-markers.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { decodeLaunchdPlistMetadata } from "./launchd-plist.js";
import { resolveDaemonHomeDir } from "./paths.js";
import type { WindowsGatewayInventoryTimeline } from "./schtasks-inventory-timeline.js";
import { resolveWindowsServiceCommandProfile } from "./service-env-merge.js";
import { listLoadedSystemdUnits } from "./systemd-loaded-unit-inventory.js";
import { resolveSystemdServiceName, resolveSystemdUnitPath } from "./systemd-service-files.js";
import {
  DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS,
  resolveSystemdUnitLoadDirectories,
} from "./systemd-unit-load-paths.js";

export type { ExtraGatewayService } from "./inspect-files.js";
export { renderGatewayServiceCleanupHints } from "./inspect-cleanup-hints.js";

export type FindExtraGatewayServicesOptions = {
  deep?: boolean;
};

type ObserveWindowsInventoryFailure = (
  stage: "scheduler-list" | "task-launcher",
  error: unknown,
) => void;

export type GatewayServiceInventory = {
  services: ExtraGatewayService[];
  errors: ServiceFileInspectionError[];
};

type ManagedGatewayService = ExtraGatewayService & {
  windowsProfile?: string;
};

type InspectedGatewayService = ManagedGatewayService & {
  extra: boolean;
  managedGateway: boolean;
};

function projectService({
  extra: _extra,
  managedGateway: _managed,
  windowsProfile: _windowsProfile,
  ...service
}: InspectedGatewayService): ExtraGatewayService {
  return service;
}

async function scanLaunchdDir(params: {
  dir: string;
  scope: "user" | "system";
  managedLabel?: string;
  selectedName?: string;
  errors?: GatewayServiceInventory["errors"];
}): Promise<InspectedGatewayService[]> {
  const results: InspectedGatewayService[] = [];
  const isPotentialName = (name: string) =>
    isPotentialGatewayServiceName(name, "darwin", params.selectedName);
  const candidates = await collectServiceFiles({
    dir: params.dir,
    extension: ".plist",
    isPotentialName,
    errors: params.errors,
  });

  for (const { name: labelFromName, fullPath, contents } of candidates) {
    const plist = await decodeLaunchdPlistMetadata(contents).catch((error: unknown) => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      const contentHint = normalizeLowercaseStringOrEmpty(
        contents.toString("utf8").replaceAll("\0", ""),
      );
      if (
        isPotentialName(labelFromName) ||
        EXTRA_MARKERS.some((marker) => contentHint.includes(marker))
      ) {
        params.errors?.push({ source: fullPath, message: "Service plist could not be inspected." });
      }
      return undefined;
    });
    if (!plist) {
      continue;
    }
    const label = typeof plist.Label === "string" && plist.Label ? plist.Label : labelFromName;
    const executionMarker = await detectLaunchdGatewayExecutionMarker(plist);
    const serviceMarker = hasGatewayServiceMarker(plist.EnvironmentVariables);
    const legacyLabel = isLegacyLabel(labelFromName) || isLegacyLabel(label);
    const marker =
      label === params.managedLabel || serviceMarker
        ? "openclaw"
        : (executionMarker ?? (legacyLabel ? "unverified" : null));
    if (!marker) {
      continue;
    }
    results.push({
      platform: "darwin",
      label,
      detail: `plist: ${fullPath}`,
      sourcePath: fullPath,
      scope: params.scope,
      marker: marker === "unverified" ? "clawdbot" : marker,
      legacy: marker === "clawdbot",
      managedGateway: marker === "openclaw" && (serviceMarker || executionMarker === "openclaw"),
      extra:
        params.scope === "system" ||
        (label !== resolveGatewayLaunchAgentLabel() &&
          !(marker === "openclaw" && label === params.selectedName) &&
          !(
            marker === "openclaw" &&
            (serviceMarker || (executionMarker === "openclaw" && label.startsWith("ai.openclaw.")))
          )),
    });
  }

  return results;
}

export async function findSystemGatewayServices(
  includeEntry?: (entry: string) => boolean,
  checkDeadline?: () => void,
): Promise<ExtraGatewayService[]> {
  if (process.platform !== "linux") {
    return [];
  }

  const results: ExtraGatewayService[] = [];
  try {
    for (const dir of DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS) {
      const services = await scanSystemdDir({ dir, scope: "system", includeEntry, checkDeadline });
      results.push(...services.map(projectService));
    }
  } catch {
    return [];
  }

  return results;
}

async function scanWindowsStartupEntries(
  env: Record<string, string | undefined>,
  errors: GatewayServiceInventory["errors"],
  deadline: number,
  timeline?: WindowsGatewayInventoryTimeline,
): Promise<InspectedGatewayService[]> {
  const deadlineExpired = () => {
    if (performance.now() < deadline) {
      return false;
    }
    timeline?.limit("startup");
    return true;
  };
  const {
    readScheduledTaskCommand,
    readStartupEntryCommand,
    resolveStartupEntryPath,
    resolveStartupEntryPaths,
    resolveTaskName,
  } = await import("./schtasks-layout.js");
  let directory: string;
  let selected: Set<string>;
  try {
    directory = path.dirname(resolveStartupEntryPath(env));
    selected = new Set(
      resolveStartupEntryPaths(env).map((entry) => path.win32.normalize(entry).toLowerCase()),
    );
  } catch {
    errors.push({ source: "startup", message: "Windows Startup folder could not be located." });
    return [];
  }
  let entries: string[];
  try {
    const found = await awaitWithinDeadline(
      async () => {
        try {
          return await fs.readdir(directory);
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT") || deadlineExpired()) {
            throw error;
          }
          const ancestor = await findExistingAncestor(directory);
          if (
            !ancestor ||
            ancestor === path.resolve(directory) ||
            deadlineExpired() ||
            !(await fs.stat(ancestor)).isDirectory()
          ) {
            throw error;
          }
          return [];
        }
      },
      deadline,
      () => performance.now(),
    );
    if (found === ABSOLUTE_DEADLINE_EXPIRED) {
      timeline?.limit("startup");
      throw new Error("Startup inventory deadline expired.");
    }
    entries = found;
  } catch {
    errors.push({ source: directory, message: "Windows Startup folder could not be inspected." });
    return [];
  }
  const selectedStartupEntries = new Set<string>();
  if (
    entries.some((entry) =>
      selected.has(path.win32.normalize(path.join(directory, entry)).toLowerCase()),
    )
  ) {
    try {
      const command = await readScheduledTaskCommand(env, { requireLoaded: true, deadline });
      for (const entry of command?.startupEntryPaths ?? []) {
        selectedStartupEntries.add(path.win32.normalize(entry).toLowerCase());
      }
    } catch {
      errors.push({
        source: resolveTaskName(env),
        message: "Selected Gateway service could not be inspected.",
      });
    }
  }
  const services: InspectedGatewayService[] = [];
  for (const entry of entries.toSorted()) {
    if (deadlineExpired()) {
      errors.push({ source: directory, message: "Startup inventory deadline expired." });
      break;
    }
    if (!/\.(?:cmd|vbs)$/i.test(entry)) {
      continue;
    }
    const name = entry.slice(0, -4);
    const pathname = path.join(directory, entry);
    const pathIdentity = path.win32.normalize(pathname).toLowerCase();
    let gateway = /(?:openclaw|clawdbot).*gateway/i.test(name);
    let marker: Marker | undefined;
    try {
      const command = await readStartupEntryCommand(pathname, {
        deadline,
        onLauncherContent: (content) => {
          const hint = detectLauncherGatewayMarker(content);
          gateway ||= Boolean(hint);
          marker = hint ?? marker;
        },
      });
      const commandMarker = detectWindowsServiceExecutionMarker(
        command.programArguments,
        command.workingDirectory,
      );
      const serviceMarker = hasGatewayServiceMarker(command.environment);
      gateway = hasGatewaySubcommandArg(command.programArguments) || serviceMarker;
      marker = serviceMarker ? "openclaw" : (commandMarker ?? undefined);
      const profile = resolveWindowsServiceCommandProfile(command);
      const label = command.environment?.OPENCLAW_WINDOWS_TASK_NAME?.trim() || name;
      if (!marker || (!gateway && marker !== "clawdbot")) {
        continue;
      }
      services.push({
        platform: "win32",
        label,
        detail: `startup: ${pathname}`,
        scope: "user",
        marker,
        legacy: marker !== "openclaw",
        windowsStartupEntry: pathname,
        extra: marker !== "openclaw" || !selectedStartupEntries.has(pathIdentity),
        managedGateway: marker === "openclaw" && gateway,
        ...(profile.kind === "resolved" ? { windowsProfile: profile.profile } : {}),
      });
    } catch {
      const expired = deadlineExpired();
      if (expired || gateway || selected.has(pathIdentity)) {
        errors.push({ source: pathname, message: "Startup launcher could not be inspected." });
      }
      if (expired) {
        break;
      }
    }
  }
  return services;
}

async function scanGatewayServices(
  env: Record<string, string | undefined>,
  opts: FindExtraGatewayServicesOptions,
  requireComplete = false,
  observeWindowsFailure?: ObserveWindowsInventoryFailure,
  timeline?: WindowsGatewayInventoryTimeline,
): Promise<{ services: InspectedGatewayService[]; errors: GatewayServiceInventory["errors"] }> {
  const results: InspectedGatewayService[] = [];
  const errors: GatewayServiceInventory["errors"] = [];
  const inventory = { services: results, errors };
  const seen = new Set<string>();
  const push = (svc: InspectedGatewayService) => {
    const key = `${svc.platform}:${svc.label}:${svc.detail}:${svc.scope}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    results.push(svc);
  };

  if (process.platform === "darwin") {
    try {
      const home = resolveDaemonHomeDir(env);
      const scan = async (dir: string, scope: "user" | "system", managedLabel?: string) => {
        for (const svc of await scanLaunchdDir({
          dir,
          scope,
          managedLabel,
          selectedName: resolveLaunchAgentLabel(env),
          errors,
        })) {
          push(svc);
        }
      };
      await scan(path.join(home, "Library", "LaunchAgents"), "user");
      if (opts.deep) {
        await scan(path.join(path.sep, "Library", "LaunchAgents"), "system");
        await scan(
          path.join(path.sep, "Library", "LaunchDaemons"),
          "system",
          resolveLaunchAgentLabel(env),
        );
      }
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      errors.push({ source: "launchd", message: "Gateway service discovery could not finish." });
    }
    return inventory;
  }

  if (process.platform === "linux") {
    try {
      const home = resolveDaemonHomeDir(env);
      const userDir = path.dirname(resolveSystemdUnitPath(env));
      const loadDirs = requireComplete
        ? resolveSystemdUnitLoadDirectories(env, home, process.geteuid?.())
        : undefined;
      if (loadDirs && !loadDirs.complete) {
        errors.push({
          source: "systemd",
          message: "Systemd unit load paths could not be verified.",
        });
      }
      const userServices: InspectedGatewayService[] = [];
      for (const dir of loadDirs?.userDirs ?? [userDir]) {
        userServices.push(
          ...(await scanSystemdDir({
            dir,
            scope: "user",
            selectedName: resolveSystemdServiceName(env),
            errors,
          })),
        );
      }
      for (const svc of userServices) {
        push(svc);
      }
      for (const name of LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES) {
        const label = `${name}.service`;
        if (userServices.some((service) => service.label === label)) {
          continue;
        }
        const unitPath = path.join(userDir, label);
        const backupPath = `${unitPath}.bak`;
        const backup = await fs.readFile(backupPath).catch((error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT")) {
            errors.push({ source: backupPath, message: "Service path could not be inspected." });
          }
          return null;
        });
        if (backup !== null) {
          try {
            await fs.lstat(unitPath);
            continue;
          } catch (error) {
            if (!isMissingPathError(error)) {
              errors.push({ source: unitPath, message: "Service path could not be inspected." });
              continue;
            }
          }
          push({
            platform: "linux",
            label,
            detail: `unit backup: ${backupPath}`,
            sourcePath: backupPath,
            scope: "user",
            marker: "clawdbot",
            legacy: true,
            extra: true,
            managedGateway: false,
          });
        }
      }
      if (opts.deep) {
        for (const dir of loadDirs?.systemDirs ?? DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS) {
          for (const svc of await scanSystemdDir({
            dir,
            scope: "system",
            selectedName: resolveSystemdServiceName(env),
            errors,
          })) {
            push(svc);
          }
        }
      }
      if (requireComplete) {
        for (const scope of ["user", "system"] as const) {
          try {
            for (const unit of await listLoadedSystemdUnits(scope, env)) {
              const name = unit.name.slice(0, -".service".length);
              const marker = detectSystemdGatewayExecutionMarker(unit.commands);
              const selected = isPotentialGatewayServiceName(
                name,
                "linux",
                resolveSystemdServiceName(env),
              );
              if (!marker && !selected) {
                continue;
              }
              if (!path.posix.isAbsolute(unit.fragmentPath)) {
                errors.push({
                  source: unit.name,
                  message: "Loaded systemd Gateway definition could not be inspected.",
                });
                continue;
              }
              if (!selected && areSystemdCommandsMaintenance(unit.commands)) {
                continue;
              }
              push({
                platform: "linux",
                label: unit.name,
                detail: `unit: ${unit.fragmentPath}`,
                sourcePath: unit.fragmentPath,
                scope,
                marker: marker ?? "openclaw",
                legacy: marker === "clawdbot",
                extra: true,
                managedGateway: marker !== "clawdbot",
              });
            }
          } catch (error) {
            if (hasCommandProcessCleanupError(error)) {
              throw error;
            }
            errors.push({
              source: scope === "user" ? "systemctl --user" : "systemctl --system",
              message: "Loaded systemd services could not be inspected.",
            });
          }
        }
      }
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      errors.push({ source: "systemd", message: "Gateway service discovery could not finish." });
    }
    return inventory;
  }

  if (process.platform === "win32") {
    if (!opts.deep) {
      return inventory;
    }
    const [
      { readScheduledTaskCommand, resolveTaskName },
      { listScheduledTasks },
      { observeScheduledTaskInventory },
      { openScheduledTaskDefinitionSession },
    ] = await Promise.all([
      import("./schtasks-layout.js"),
      import("./schtasks-state-probe.js"),
      import("./schtasks-inventory.js"),
      import("./schtasks-definition-session.js"),
    ]);
    const deadline = performance.now() + WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS;
    timeline?.admit(deadline, WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS);
    const expired = () => deadline - performance.now() < 1;
    const deadlineError = {
      source: "schtasks",
      message: "Scheduled Task inventory deadline expired; some services could not be inspected.",
    };
    const recordDeadline = () => {
      timeline?.limit("inventoryGuard");
      if (!errors.includes(deadlineError)) {
        errors.push(deadlineError);
      }
    };
    let tasks: ReturnType<typeof listScheduledTasks>;
    let opened: Awaited<ReturnType<typeof openScheduledTaskDefinitionSession>> | undefined;
    try {
      opened = requireComplete
        ? await openScheduledTaskDefinitionSession(deadline, timeline)
        : undefined;
      tasks = opened?.tasks ?? listScheduledTasks(deadline - performance.now(), { deadline });
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      observeWindowsFailure?.("scheduler-list", error);
      errors.push({ source: "schtasks", message: "Scheduled tasks could not be queried." });
      tasks = [];
    }
    await using session = opened;
    if (expired()) {
      recordDeadline();
      return inventory;
    }
    // A complete inventory checks all observed registrations together. Doctor's
    // best-effort scan can report each completed named look-up on a partial read.
    const registrations = session
      ? observeScheduledTaskInventory(tasks, session.readClosing, deadline, timeline)
      : undefined;
    const finishClassification = timeline?.start("classify");
    for (const task of tasks) {
      if (expired()) {
        recordDeadline();
        break;
      }
      const name = task.taskPath?.trim();
      if (!name) {
        if (requireComplete) {
          errors.push({
            source: "schtasks",
            message: "Scheduled Task identity could not be inspected.",
          });
        }
        continue;
      }
      const taskToRun =
        task.actions?.map((action) => `${action.path} ${action.arguments}`.trim()).join("; ") ?? "";
      const actionArgv =
        task.actions?.map((action) => [
          action.path,
          ...splitArgsPreservingQuotes(action.arguments, { escapeMode: "backslash-quote-only" }),
        ]) ?? [];
      const selected =
        normalizeWindowsTaskIdentity(name) === normalizeWindowsTaskIdentity(resolveTaskName(env));
      const knownTask = selected || isOpenClawGatewayTaskName(name) || isLegacyLabel(name);
      const launcherReference = actionArgv.some((argv) =>
        argv.some((arg) => /\.(?:bat|cmd|vbs)$/i.test(arg) && detectLauncherGatewayMarker(arg)),
      );
      if (!task.actions?.length) {
        if (knownTask || (requireComplete && !task.actions)) {
          errors.push({ source: name, message: "Scheduled Task action could not be inspected." });
        }
        continue;
      }
      const actionMarkers = actionArgv.map((argv, index) =>
        detectWindowsServiceExecutionMarker(argv, task.actions?.[index]?.workingDirectory),
      );
      const hasGatewayAction = actionArgv.some(
        (argv, index) => actionMarkers[index] === "openclaw" && hasGatewaySubcommandArg(argv),
      );
      const hasLauncherAction = actionArgv.some((argv) =>
        argv.some((arg) => /\.(?:bat|cmd|vbs)$/i.test(arg)),
      );
      if (
        requireComplete &&
        task.actions.length > 1 &&
        (hasGatewayAction || (hasLauncherAction && (knownTask || launcherReference)))
      ) {
        errors.push({
          source: name,
          message: "Multiple Scheduled Task actions could not be inspected as one Gateway.",
        });
        continue;
      }
      let marker = hasGatewayAction ? "openclaw" : (actionMarkers.find(Boolean) ?? null);
      let gateway = hasGatewayAction;
      let profile =
        actionArgv.length === 1
          ? resolveWindowsServiceCommandProfile({ programArguments: actionArgv[0]! })
          : undefined;
      let recognizableLauncher = launcherReference;
      if (launcherReference || hasLauncherAction) {
        try {
          const taskEnv = { ...env, OPENCLAW_WINDOWS_TASK_NAME: name, OPENCLAW_PROFILE: undefined };
          const onLauncherContent = (content: string) => {
            recognizableLauncher ||= Boolean(detectLauncherGatewayMarker(content));
          };
          const command = registrations
            ? await registrations.readCommand(taskEnv, onLauncherContent)
            : await readScheduledTaskCommand(taskEnv, {
                requireEffective: true,
                requireLoaded: true,
                profileScope: "registered",
                deadline,
                onLauncherContent,
              });
          if (!command && (knownTask || recognizableLauncher)) {
            throw new Error("Registered launcher disappeared during inspection.");
          }
          profile = command ? resolveWindowsServiceCommandProfile(command) : undefined;
          const serviceMarker = command?.environment?.OPENCLAW_SERVICE_MARKER;
          const serviceKind = command?.environment?.OPENCLAW_SERVICE_KIND;
          marker = command
            ? detectWindowsServiceExecutionMarker(
                command.programArguments,
                command.workingDirectory,
              )
            : null;
          gateway = Boolean(command && hasGatewaySubcommandArg(command.programArguments));
          if (
            serviceMarker === "openclaw" &&
            (serviceKind === "gateway" || serviceKind === "node")
          ) {
            marker = "openclaw";
            gateway = serviceKind === "gateway";
          }
        } catch (error) {
          observeWindowsFailure?.("task-launcher", error);
          if (expired()) {
            recordDeadline();
            break;
          }
          if (knownTask || recognizableLauncher) {
            errors.push({
              source: name,
              message: "Scheduled Task launcher could not be inspected.",
            });
          }
          continue;
        }
      }
      let missingRecoveryLauncher: string | undefined;
      if (!marker && !selected && !isOpenClawGatewayTaskName(name)) {
        const readRecovery = () => classifyWindowsRecoveryTask(task.actions, { deadline });
        const recovery = await (timeline?.measure("recovery", readRecovery) ?? readRecovery());
        if (recovery.status === "deadline") {
          recordDeadline();
          break;
        }
        if (recovery.status === "missing") {
          marker = "openclaw";
          missingRecoveryLauncher = recovery.path;
        } else if (recovery.status === "unreadable" || recovery.status === "unresolved") {
          errors.push({
            source: name,
            message:
              recovery.status === "unresolved"
                ? "Gateway recovery launcher path is unresolved, so it was not classified as missing."
                : "Gateway recovery launcher could not be inspected.",
          });
        }
      }
      if (!marker) {
        continue;
      }
      if (requireComplete && marker === "openclaw" && gateway && profile?.kind !== "resolved") {
        errors.push({ source: name, message: "Scheduled Task profile could not be inspected." });
        continue;
      }
      push({
        platform: "win32",
        label: name,
        detail: missingRecoveryLauncher
          ? `missing recovery launcher: ${missingRecoveryLauncher}`
          : taskToRun
            ? `task: ${name}, run: ${taskToRun}`
            : name,
        scope: "system",
        marker,
        legacy: marker !== "openclaw",
        extra: !(
          marker === "openclaw" &&
          gateway &&
          !isLegacyLabel(name) &&
          (selected || isOpenClawGatewayTaskName(name))
        ),
        managedGateway: marker === "openclaw" && gateway,
        ...(profile?.kind === "resolved" ? { windowsProfile: profile.profile } : {}),
      });
    }
    finishClassification?.(expired());
    if (expired()) {
      recordDeadline();
      return inventory;
    }
    try {
      await registrations?.verify();
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      observeWindowsFailure?.("scheduler-list", error);
      if (expired()) {
        recordDeadline();
      } else {
        errors.push({
          source: "schtasks",
          message: "Scheduled Task inventory could not be revalidated.",
        });
      }
    }
    if (expired()) {
      recordDeadline();
      return inventory;
    }
    // Startup entries are independent of Task Scheduler and may appear during
    // its closing COM enumeration. Keep their directory scan after that read.
    const errorsBeforeStartup = errors.length;
    const readStartup = () => scanWindowsStartupEntries(env, errors, deadline, timeline);
    for (const service of await (timeline?.measure(
      "startup",
      readStartup,
      () => errors.length > errorsBeforeStartup,
    ) ?? readStartup())) {
      push(service);
    }
    return inventory;
  }

  return inventory;
}

export async function findExtraGatewayServices(
  env: Record<string, string | undefined>,
  opts: FindExtraGatewayServicesOptions = {},
): Promise<GatewayServiceInventory> {
  const inventory = await scanGatewayServices(env, opts);
  return {
    services: inventory.services.filter((service) => service.extra).map(projectService),
    errors: inventory.errors,
  };
}

export async function listManagedOpenClawGatewayServices(
  env: Record<string, string | undefined>,
  observeWindowsFailure?: ObserveWindowsInventoryFailure,
  timeline?: WindowsGatewayInventoryTimeline,
): Promise<{ services: ManagedGatewayService[]; errors: GatewayServiceInventory["errors"] }> {
  const inventory = await scanGatewayServices(
    env,
    { deep: true },
    true,
    observeWindowsFailure,
    timeline,
  );
  return {
    services: inventory.services
      .filter((service) => service.managedGateway)
      .map(({ extra: _extra, managedGateway: _managed, ...service }) => service),
    errors: inventory.errors,
  };
}
