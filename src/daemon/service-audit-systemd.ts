import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveStateDir } from "../config/paths.js";
import { decodeShellText } from "../infra/command-explainer/shell-text.js";
import { hasErrnoCode } from "../infra/errno.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { isWSL } from "../infra/wsl.js";
import { EXEC_CGROUP_CONTROLLERS } from "../process/linux-exec-cgroup-controllers.js";
import { parseKeyValueOutput } from "./runtime-parse.js";
import {
  isInstallerServiceDescription,
  serviceDefinitionPreserved,
  serviceDefinitionUnknown,
} from "./service-audit-preservation.js";
import type {
  GatewayServiceCommand,
  ServiceConfigIssue,
  ServiceDefinitionDrift,
} from "./service-audit-types.js";
import { withServiceInspectionBudget } from "./service-inspection-budget.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import {
  resolveManagedGatewayServiceCommand,
  type GatewayServiceMallocArenaMaxUnset,
} from "./service-types.js";
import { SYSTEMD_DIRECTIVES } from "./systemd-directives.js";
import { isMallocArenaMaxUnset } from "./systemd-environment-files.js";
import { execSystemctl, execSystemctlUser } from "./systemd-exec.js";
import {
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
  resolveSystemdEnvironmentFilePath,
} from "./systemd-service-files.js";
import { parseSystemdTimeSpanMs, SYSTEMD_DEFAULT_STOP_TIMEOUT_MS } from "./systemd-time-span.js";
import {
  parseSystemdEnvAssignments,
  splitSystemdEnvironmentWords,
  splitSystemdLogicalLines,
  SYSTEMD_FIXED_POLICY,
  renderSystemdEnvironmentFile,
} from "./systemd-unit.js";

export const SYSTEMD_SERVICE_AUDIT_CODES = {
  systemdAfterNetworkOnline: "systemd-after-network-online",
  systemdRestartSec: "systemd-restart-sec",
  systemdWantsNetworkOnline: "systemd-wants-network-online",
  systemdKillModeProcessOrNone: "systemd-kill-mode-process-or-none",
  systemdKillModeControlGroup: "systemd-kill-mode-control-group",
  systemdUnitBackupUnsafe: "systemd-unit-backup-unsafe",
  systemdStopTimeout: "systemd-stop-timeout",
  systemdUserManagerStopTimeout: "systemd-user-manager-stop-timeout",
  systemdExecDelegation: "systemd-exec-delegation",
} as const;

const SYSTEMD_AUDIT_TIMEOUT_MS = 10_000;

type UnitDirective = { section: string; key: string; value: string };

async function missingExecControllers(
  group: string,
  required: readonly string[] = EXEC_CGROUP_CONTROLLERS,
): Promise<string[] | undefined> {
  const file = path.join("/sys/fs/cgroup", group, "cgroup.controllers");
  const contents = await fs.readFile(file, "utf8").catch(() => undefined);
  if (contents === undefined) {
    return undefined;
  }
  const available = contents.trim().split(/\s+/u);
  return required.filter((controller) => !available.includes(controller));
}

function readUnitDirectives(content: string): UnitDirective[] {
  const directives: UnitDirective[] = [];
  let section = "";
  for (const raw of splitSystemdLogicalLines(content)) {
    const line = raw.trim();
    if (!line || /^[#;]/u.test(line)) {
      continue;
    }
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    const separator = line.indexOf("=");
    const key = separator > 0 ? line.slice(0, separator).trim() : "unsupported syntax";
    directives.push({ section, key, value: line.slice(separator + 1).trim() });
  }
  return directives;
}

function parseSystemdUnit(directives: UnitDirective[]) {
  const after = new Set<string>();
  const wants = new Set<string>();
  let restartSec: string | undefined;
  let killMode: string | undefined;
  let delegate: string | undefined;
  let delegateSubgroup: string | undefined;
  let stopTimeoutMs = SYSTEMD_DEFAULT_STOP_TIMEOUT_MS;
  for (const { section, key, value } of directives) {
    if (key === "TimeoutStopSec" && section === "[Service]") {
      const parsed = parseSystemdTimeSpanMs(value);
      if (!value) {
        stopTimeoutMs = SYSTEMD_DEFAULT_STOP_TIMEOUT_MS;
      } else if (parsed !== undefined) {
        stopTimeoutMs = parsed === 0 ? Infinity : parsed;
      }
    }
    if (section === "[Service]" && key === "Delegate") {
      delegate = value;
    } else if (section === "[Service]" && key === "DelegateSubgroup") {
      delegateSubgroup = value;
    }
    if (!value) {
      continue;
    }
    if (section === "[Unit]" && (key === "After" || key === "Wants")) {
      const dependencies = key === "After" ? after : wants;
      for (const entry of value.split(/\s+/)) {
        if (entry) {
          dependencies.add(entry);
        }
      }
    } else if (section === "[Service]" && key === "RestartSec") {
      restartSec = value;
    } else if (section === "[Service]" && key === "KillMode") {
      killMode = value;
    }
  }

  return { after, wants, restartSec, killMode, stopTimeoutMs, delegate, delegateSubgroup };
}

export type SystemdInheritedMallocArenaMaxState = "inherited" | "absent" | "unavailable";

function decodeSystemdShowEnvironmentValue(raw: string): string {
  const value = raw.replace(/\r$/u, "");
  if (value.length >= 3 && value.startsWith("$'") && value.endsWith("'")) {
    return decodeShellText(value, "ansi-c");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return decodeShellText(value, "double");
  }
  return decodeShellText(value, "unquoted");
}

export async function readInheritedSystemdMallocArenaMaxState(
  env: Record<string, string | undefined>,
  unset: GatewayServiceMallocArenaMaxUnset | undefined,
  timeoutMs?: number,
): Promise<SystemdInheritedMallocArenaMaxState> {
  let manager;
  try {
    manager = await withServiceInspectionBudget(() =>
      execSystemctlUser(
        env,
        ["show-environment"],
        timeoutMs && timeoutMs > 0 ? timeoutMs : SYSTEMD_AUDIT_TIMEOUT_MS,
      ),
    );
  } catch (error) {
    assertServiceInspectionFallbackAllowed(error);
    return "unavailable";
  }
  if (
    manager.termination !== "exit" ||
    manager.code !== 0 ||
    (manager.stdoutTruncatedBytes ?? 0) > 0
  ) {
    return "unavailable";
  }
  const raw = manager.stdout.match(/^MALLOC_ARENA_MAX=(.*)$/mu)?.[1];
  if (raw === undefined) {
    return "absent";
  }
  return isMallocArenaMaxUnset(unset, decodeSystemdShowEnvironmentValue(raw))
    ? "absent"
    : "inherited";
}

export function isUnmanagedSystemdDefinition(
  env: Record<string, string | undefined>,
  command: GatewayServiceCommand | undefined,
): boolean {
  return (
    command?.sourcePath !== undefined &&
    path.resolve(command.sourcePath) !== path.resolve(resolveSystemdUnitPath(env))
  );
}

function isMallocArenaMaxOnlyUnsetDirective(values: readonly string[] | undefined): boolean {
  if (!values?.length) {
    return false;
  }
  return values.every((value) => {
    const words = splitSystemdEnvironmentWords(value);
    return (
      words.length > 0 &&
      words.every((word) => word === "MALLOC_ARENA_MAX" || word.startsWith("MALLOC_ARENA_MAX="))
    );
  });
}

export async function auditSystemdUnit(
  env: Record<string, string | undefined>,
  issues: ServiceConfigIssue[],
  timeoutMs?: number,
  command?: GatewayServiceCommand,
  definitionDrift?: ServiceDefinitionDrift[],
  inspectRewrite = false,
  options?: {
    canPreserveMallocArenaMaxDropInUnset?: () => Promise<boolean>;
    onCustomUnitDescription?: () => void;
  },
) {
  const unitPath = resolveSystemdUnitPath(env);
  const backupInspectionError = await auditSystemdUnitBackup(unitPath, issues);
  let definitionDriftError =
    definitionDrift && isUnmanagedSystemdDefinition(env, command)
      ? "Systemd definition inspection skipped: the selected service is outside the managed user-unit path."
      : backupInspectionError;
  let content;
  try {
    content = await fs.readFile(unitPath, "utf8");
  } catch (error) {
    return (
      definitionDriftError ??
      (definitionDrift && (command || !hasErrnoCode(error, "ENOENT"))
        ? "Systemd definition inspection could not be completed."
        : undefined)
    );
  }
  const directives = readUnitDirectives(content);
  const nodeService =
    (resolveManagedGatewayServiceCommand(command ?? null)?.environment ?? env)
      .OPENCLAW_SERVICE_KIND === "node";
  if (definitionDrift && !definitionDriftError) {
    try {
      const definitions = new Map([[unitPath, directives]]);
      for (const file of command?.definitionPaths ?? []) {
        if (file !== unitPath) {
          definitions.set(file, readUnitDirectives(await fs.readFile(file, "utf8")));
        }
      }
      const released: Record<string, readonly string[]> = {
        "Unit.StartLimitBurst": ["5"],
        "Unit.StartLimitIntervalSec": ["60"],
        "Service.TimeoutStopSec": ["30"],
        "Service.KillMode": ["control-group", "process"],
      };
      const same = (key: string, value: string, expected: string) =>
        key.endsWith("Sec")
          ? parseSystemdTimeSpanMs(value) !== undefined &&
            parseSystemdTimeSpanMs(value) === parseSystemdTimeSpanMs(expected)
          : value === expected;
      const environment = resolveManagedGatewayServiceCommand(command ?? null)?.environment;
      const environmentFile = renderSystemdEnvironmentFile(
        resolveSystemdEnvironmentFilePath({
          stateDir: resolveStateDir({ ...env, ...environment }),
          environment,
        }),
      );
      const preserved = new Set([
        "Unit.Description",
        "Service.ExecStart",
        "Service.WorkingDirectory",
        "Service.Environment",
      ]);
      for (const [sourcePath, entries] of definitions) {
        const values = new Map<string, string[]>();
        for (const { section, key, value } of entries) {
          const name = `${section.slice(1, -1)}.${key}`;
          values.set(name, [...(values.get(name) ?? []), value]);
        }
        const keys =
          sourcePath === unitPath
            ? new Set([...Object.keys(SYSTEMD_FIXED_POLICY), ...values.keys()])
            : values.keys();
        for (const key of keys) {
          if (nodeService && key.startsWith("Service.Delegate")) {
            continue;
          }
          const expected = SYSTEMD_FIXED_POLICY[key];
          const current = values.get(key);
          if (
            sourcePath === unitPath &&
            key === "Unit.Description" &&
            current?.some((value) => !isInstallerServiceDescription(value, env))
          ) {
            options?.onCustomUnitDescription?.();
            if (inspectRewrite) {
              definitionDrift.push(
                serviceDefinitionUnknown(
                  key,
                  "The installer would replace custom service metadata.",
                  sourcePath,
                ),
              );
            }
          }
          const inspectedDropInEnvironmentOverride =
            sourcePath !== unitPath &&
            Boolean(
              command?.managedDefinition &&
              command.managedOverrides &&
              command.managedOverrides.environment !== true &&
              !command.reloadPending,
            );
          if (
            preserved.has(key) ||
            (key === "Service.EnvironmentFile" &&
              (current?.every((value) => value === environmentFile) ||
                inspectedDropInEnvironmentOverride)) ||
            (key === "Service.UnsetEnvironment" &&
              !nodeService &&
              inspectedDropInEnvironmentOverride &&
              isMallocArenaMaxOnlyUnsetDirective(current) &&
              (await options?.canPreserveMallocArenaMaxDropInUnset?.()))
          ) {
            continue;
          }
          if (expected !== undefined && current?.every((value) => same(key, value, expected))) {
            continue;
          }
          const recognized =
            expected !== undefined &&
            (current === undefined ||
              (sourcePath === unitPath &&
                current.every((value) =>
                  [expected, ...(released[key] ?? [])].some((known) => same(key, value, known)),
                )));
          definitionDrift.push(
            recognized
              ? {
                  kind: "outdated",
                  key,
                  current: current?.at(-1) ?? null,
                  expected,
                  sourcePath,
                  message: `Systemd ${key} differs from the installer value ${expected}.`,
                }
              : sourcePath === unitPath && expected !== undefined
                ? serviceDefinitionPreserved(key, sourcePath)
                : {
                    kind: "unknown-edit",
                    key,
                    sourcePath,
                    reason:
                      sourcePath !== unitPath
                        ? "Operator drop-in overrides installer policy."
                        : "The installer would replace a custom directive in the managed unit.",
                    message:
                      SYSTEMD_DIRECTIVES.has(key) || /(?:^|\.)X-/.test(key)
                        ? `Custom systemd ${key}; not changed.`
                        : `Systemd ${key} contains an unrecognized setting.`,
                  },
          );
        }
      }
      if (!command?.definitionPaths?.length || command.reloadPending) {
        definitionDriftError =
          "Systemd drop-in paths could not be fully inspected or a daemon reload is pending; definition audit is incomplete.";
      }
    } catch (error) {
      assertServiceInspectionFallbackAllowed(error);
      definitionDriftError = "Systemd definition and drop-in inspection could not be completed.";
    }
  }

  const manager = await withServiceInspectionBudget(() =>
    execSystemctlUser(
      env,
      [
        "show",
        `${resolveSystemdServiceName(env)}.service`,
        "--no-page",
        "--property",
        "After,Wants,RestartUSec,KillMode,LoadState,ActiveState,TimeoutStopUSec,ControlGroup,Delegate,DelegateSubgroup",
      ],
      timeoutMs && timeoutMs > 0 ? timeoutMs : SYSTEMD_AUDIT_TIMEOUT_MS,
    ),
  );
  const entries = manager.code === 0 ? parseKeyValueOutput(manager.stdout, "=") : undefined;
  const loadState = normalizeLowercaseStringOrEmpty(entries?.loadstate);
  if (loadState && loadState !== "loaded") {
    return definitionDriftError;
  }
  const parsed = entries
    ? {
        after: new Set(entries.after?.split(/\s+/).filter(Boolean)),
        wants: new Set(entries.wants?.split(/\s+/).filter(Boolean)),
        restartSec: entries.restartusec,
        killMode: entries.killmode,
        delegate: entries.delegate,
        delegateSubgroup: entries.delegatesubgroup,
        stopTimeoutMs:
          parseSystemdTimeSpanMs(entries.timeoutstopusec ?? "") ?? SYSTEMD_DEFAULT_STOP_TIMEOUT_MS,
      }
    : parseSystemdUnit(directives);
  const report = (code: string, message: string, detail = unitPath) => {
    issues.push({ code, message, detail, level: "recommended" });
  };
  const delegated = parsed.delegate?.trim().toLowerCase();
  const hasDelegation = Boolean(delegated && !["no", "false", "off", "0"].includes(delegated));
  const group = entries?.controlgroup;
  const userManager = group?.match(/^.*\/user@\d+\.service(?=\/|$)/u)?.[0];
  const managerUnit = userManager && path.posix.basename(userManager);
  const missing =
    !nodeService && entries?.activestate === "active" && group
      ? ((await missingExecControllers(group)) ?? [])
      : [];
  const needsSettings = !hasDelegation || parsed.delegateSubgroup !== "gateway";
  if (!nodeService && (needsSettings || missing.length)) {
    const hostUpgrade =
      entries &&
      parsed.delegateSubgroup === undefined &&
      parseSystemdUnit(directives).delegateSubgroup === "gateway";
    const managerControllers =
      missing.length && userManager
        ? await missingExecControllers(userManager, missing)
        : undefined;
    const upstream = managerControllers ?? [];
    const advice = [];
    if (missing.length) {
      advice.push(
        `Agent exec isolation is unavailable (Gateway controllers missing: ${missing.join(", ")}). Disk-heavy commands can compete with the Gateway; shared sampled memory protection remains.`,
      );
    }
    if (upstream.length) {
      advice.push(
        `${managerUnit} lacks ${upstream.join(", ")}. A Gateway service drop-in cannot supply them. Check host controller support and enclosing slice policy. On stock Ubuntu, if the packaged user manager omits io, add a system-level drop-in at /etc/systemd/system/${managerUnit}.d/override.conf with [Service] Delegate=pids memory cpu io. Run sudo systemctl daemon-reload and recheck delegation. If the controller is still absent despite host support and the new policy, reboot during planned downtime.`,
      );
    } else if (missing.length && !needsSettings) {
      advice.push(
        managerControllers
          ? `${managerUnit} lists ${missing.join(", ")}, but the Gateway service does not. If you just changed delegation, run systemctl --user daemon-reexec, then restart the Gateway. Otherwise, or if the controller is still missing, inspect the Gateway unit and enclosing slices for controller restrictions such as DisableControllers=.`
          : "Inspect controller delegation in the service, its enclosing slices, and the user manager rather than reinstalling the Gateway.",
      );
    }
    if (hostUpgrade) {
      advice.push(
        "Agent exec resource isolation needs systemd 254+ with DelegateSubgroup=gateway. Upgrade systemd to enable it; the Gateway continues without cgroup isolation.",
      );
    } else if (needsSettings && !upstream.length) {
      advice.push(
        "Agent exec resource isolation needs Delegate=yes and DelegateSubgroup=gateway (systemd 254+). Run openclaw doctor --fix for a managed unit, or inspect custom unit and drop-in policy; the Gateway continues without cgroup isolation.",
      );
    }
    issues.push({
      code: SYSTEMD_SERVICE_AUDIT_CODES.systemdExecDelegation,
      message: advice.join(" "),
      detail: unitPath,
      level: "recommended",
      ...(hostUpgrade || upstream.length || !needsSettings ? { repair: "host" as const } : {}),
    });
  }
  if (parsed.stopTimeoutMs > 0 && parsed.stopTimeoutMs < GATEWAY_SERVICE_STOP_TIMEOUT_MS) {
    report(
      SYSTEMD_SERVICE_AUDIT_CODES.systemdStopTimeout,
      `TimeoutStopSec=${GATEWAY_SERVICE_STOP_TIMEOUT_MS / 1_000} or longer is required for the Gateway drain and final cleanup; inspect unit and drop-in overrides.`,
      `${unitPath}: ${parsed.stopTimeoutMs / 1_000}s (${entries ? "systemd manager" : "base unit; manager unavailable"})`,
    );
  }
  if (managerUnit) {
    const host = await withServiceInspectionBudget(() =>
      execSystemctl(
        ["show", managerUnit, "--no-page", "--property", "LoadState,TimeoutStopUSec"],
        env,
        timeoutMs && timeoutMs > 0 ? timeoutMs : SYSTEMD_AUDIT_TIMEOUT_MS,
      ),
    ).catch(() => undefined);
    const hostEntries = host?.code === 0 ? parseKeyValueOutput(host.stdout, "=") : undefined;
    const hostTimeout =
      hostEntries?.loadstate === "loaded"
        ? parseSystemdTimeSpanMs(hostEntries.timeoutstopusec ?? "")
        : undefined;
    if (
      hostTimeout !== undefined &&
      hostTimeout > 0 &&
      hostTimeout < SYSTEMD_DEFAULT_STOP_TIMEOUT_MS
    ) {
      const wslAdvice = (await isWSL())
        ? " On WSL 2.6.2+, also set initTimeout under [boot] in /etc/wsl.conf to match TimeoutStopSec in milliseconds (default 10000). Windows may stop the VM sooner."
        : "";
      issues.push({
        code: SYSTEMD_SERVICE_AUDIT_CODES.systemdUserManagerStopTimeout,
        message: `Host shutdown or reboot limits the Gateway drain to ${hostTimeout / 1_000}s; set TimeoutStopSec=90 or longer in /etc/systemd/system/${managerUnit}.d/zz-openclaw-stop-timeout.conf (330 preserves the full drain).${wslAdvice} Reinstalling the Gateway cannot change this host setting.`,
        detail: `${managerUnit}: ${hostTimeout / 1_000}s (system manager)`,
        level: "recommended",
        repair: "host",
      });
    }
  }
  if (!parsed.after.has("network-online.target")) {
    report(
      SYSTEMD_SERVICE_AUDIT_CODES.systemdAfterNetworkOnline,
      "Missing systemd After=network-online.target",
    );
  }
  if (!parsed.wants.has("network-online.target")) {
    report(
      SYSTEMD_SERVICE_AUDIT_CODES.systemdWantsNetworkOnline,
      "Missing systemd Wants=network-online.target",
    );
  }
  const restartSec = parsed.restartSec;
  const restartMs = restartSec ? parseSystemdTimeSpanMs(restartSec) : undefined;
  if (restartMs === undefined || !(Math.abs(restartMs - 5_000) < 10)) {
    report(
      SYSTEMD_SERVICE_AUDIT_CODES.systemdRestartSec,
      "RestartSec does not match the recommended 5s",
    );
  }
  const killMode = normalizeLowercaseStringOrEmpty(parsed.killMode) || "control-group";
  if (killMode !== "mixed") {
    report(
      killMode === "process" || killMode === "none"
        ? SYSTEMD_SERVICE_AUDIT_CODES.systemdKillModeProcessOrNone
        : SYSTEMD_SERVICE_AUDIT_CODES.systemdKillModeControlGroup,
      "KillMode=mixed is required to drain active turns before final service child cleanup; inspect unit and drop-in overrides.",
      `${unitPath}: ${killMode}`,
    );
  }
  return definitionDriftError;
}

async function auditSystemdUnitBackup(unitPath: string, issues: ServiceConfigIssue[]) {
  const backupPath = `${unitPath}.bak`;
  let stat;
  try {
    stat = await fs.lstat(backupPath);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      return `Systemd service backup could not be inspected; check ${backupPath} and retry the service audit.`;
    }
    return undefined;
  }
  const mode = stat.mode & 0o777;
  const embeddedKeys = new Set<string>();
  let unreadable = false;
  if (stat.isFile()) {
    const content = await fs.readFile(backupPath, "utf8").catch(() => {
      unreadable = true;
      return "";
    });
    for (const rawLine of splitSystemdLogicalLines(content)) {
      const line = rawLine.trim();
      const separator = line.indexOf("=");
      if (separator < 0 || line.slice(0, separator).trim() !== "Environment") {
        continue;
      }
      for (const { key, value } of parseSystemdEnvAssignments(line.slice(separator + 1).trim())) {
        const normalizedKey = key.toUpperCase();
        if (
          value &&
          (normalizedKey === "OPENCLAW_GATEWAY_TOKEN" ||
            normalizedKey === "OPENCLAW_GATEWAY_PASSWORD")
        ) {
          embeddedKeys.add(normalizedKey);
        }
      }
    }
  }
  if (stat.isFile() && !unreadable && embeddedKeys.size === 0 && (mode & 0o077) === 0) {
    return undefined;
  }
  const detail = [
    backupPath,
    !stat.isFile() ? "not a regular file" : undefined,
    unreadable ? "unreadable" : undefined,
    embeddedKeys.size > 0 ? `embedded keys: ${[...embeddedKeys].toSorted().join(", ")}` : undefined,
    (mode & 0o077) !== 0 ? `mode: ${mode.toString(8).padStart(3, "0")}` : undefined,
  ]
    .filter(Boolean)
    .join("; ");
  issues.push({
    code: SYSTEMD_SERVICE_AUDIT_CODES.systemdUnitBackupUnsafe,
    message:
      embeddedKeys.size > 0
        ? "Systemd service backup exposes gateway credentials; reinstall the service and rotate the embedded credentials."
        : "Systemd service backup is unsafe; reinstall the service to replace it.",
    detail,
    level: "recommended",
  });
  return undefined;
}
