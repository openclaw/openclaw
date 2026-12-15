import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "vitest";
import { z } from "zod";
import {
  getWindowsCmdExePath,
  getWindowsPowerShellExePath,
} from "../infra/windows-install-roots.js";
import { decodeXml } from "../shared/xml.js";
import { execSchtasks } from "./schtasks-exec.js";
import { probeScheduledTaskExists } from "./schtasks-state-probe.js";
import { setScheduledTaskXmlEnabled } from "./schtasks-xml-enabled.js";
import type { GatewayServiceRuntime } from "./service-runtime.js";

const WAIT_INTERVAL_MS = 200;
const WAIT_TIMEOUT_MS = 30_000;
const TASK_STATE_READY = 3;

export const DIAGNOSTIC_TEXT_LIMIT = 16_384;
const DIAGNOSTIC_PROCESS_LIMIT = 32;
export const TASK_LOGON_S4U = 2;
const TASK_LOGON_INTERACTIVE_TOKEN = 3;
export const TASK_RUNLEVEL_LEAST_PRIVILEGE = 0;

const integer = z.number().refine(Number.isInteger);
const principalSchema = z.object({
  enabled: z.boolean(),
  lastRunTime: z.string(),
  lastTaskResult: integer,
  logonType: integer,
  runLevel: integer,
  taskState: integer,
});
export type ScheduledTaskPrincipal = z.infer<typeof principalSchema>;

export type WindowsProcessDiagnostic = {
  Name?: string | null;
  CommandLine?: string | null;
  CreationDate?: string | null;
  UserModeTime?: number | string;
  KernelModeTime?: number | string;
  ReadOperationCount?: number | string;
  WriteOperationCount?: number | string;
  ParentProcessId?: number;
  ProcessId?: number;
};

type TaskDefinitionSnapshot = { exists: false; taskXml: null } | { exists: true; taskXml: string };

function inspectWithPowerShell(script: string, maxBuffer?: number, timeout = 5_000) {
  return spawnSync(
    getWindowsPowerShellExePath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { encoding: "utf8", timeout, windowsHide: true, maxBuffer },
  );
}

const PROCESS_PRIORITY_SOURCE = `using System; using System.Runtime.InteropServices;
public static class OpenClawProcessPriority {
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref int v, int l, out int r);
  [DllImport("kernel32.dll")] static extern bool GetProcessInformation(IntPtr h, int c, ref int v, int l);
  public static int Io(IntPtr h) { int v = 0, r; return NtQueryInformationProcess(h, 33, ref v, 4, out r) == 0 ? v : -1; }
  public static int Memory(IntPtr h) { int v = 0; return GetProcessInformation(h, 0, ref v, 4) ? v : -1; }
}`;

export function readProcessPriorities(
  pids: number[],
): Array<{ pid: number; cpu: string; io: number; memory: number }> {
  const source = Buffer.from(PROCESS_PRIORITY_SOURCE, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${source}')))`,
    `$rows=foreach($id in @(${pids.map((pid) => String(Math.trunc(pid))).join(",")})){$p=Get-Process -Id $id; [pscustomobject]@{pid=$id;cpu=[string]$p.PriorityClass;io=[OpenClawProcessPriority]::Io($p.Handle);memory=[OpenClawProcessPriority]::Memory($p.Handle)}}`,
    "[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @($rows)))",
  ].join("; ");
  const result = inspectWithPowerShell(script, undefined, 60_000);
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error(`Could not read process priorities: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout.trim());
}

export async function canBindLoopbackPort(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

export async function readTaskXml(taskName: string): Promise<string | null> {
  const result = await execSchtasks(["/Query", "/TN", taskName, "/XML"]);
  return result.code === 0
    ? result.stdout.replace(/^\uFEFF/u, "").replaceAll(String.fromCharCode(0), "")
    : null;
}

export async function captureTaskDefinition(taskName: string, restorePath: string) {
  const xml = await readTaskXml(taskName);
  assert.ok(xml);
  await fs.writeFile(restorePath, `\uFEFF${xml}`, "utf16le");
  return {
    xml,
    async restore() {
      assert.equal(
        (await execSchtasks(["/Create", "/F", "/TN", taskName, "/XML", restorePath])).code,
        0,
      );
      assert.equal(await readTaskXml(taskName), xml);
    },
  };
}

export async function readTaskDefinitionSnapshot(
  taskName: string,
): Promise<TaskDefinitionSnapshot> {
  const exists = probeScheduledTaskExists(taskName);
  if (exists === null) {
    throw new Error(`Could not determine whether Scheduled Task ${taskName} exists`);
  }
  if (!exists) {
    return { exists: false, taskXml: null };
  }
  const taskXml = await readTaskXml(taskName);
  if (!taskXml) {
    throw new Error(`Could not export Scheduled Task XML for ${taskName}`);
  }
  return { exists: true, taskXml };
}

export function disableScheduledTaskXmlForFixture(xml: string): string {
  return setScheduledTaskXmlEnabled(xml, false).replace(
    /(<Settings(?:\s[^>]*)?>)([\s\S]*?)(<\/Settings>)/iu,
    (_match, open: string, body: string, close: string) => {
      const field = /<AllowStartOnDemand>\s*(true|false)\s*<\/AllowStartOnDemand>/iu;
      const disabled = "<AllowStartOnDemand>false</AllowStartOnDemand>";
      return `${open}${field.test(body) ? body.replace(field, disabled) : `${disabled}${body}`}${close}`;
    },
  );
}

export function readTaskPrincipal(taskName: string): ScheduledTaskPrincipal {
  const encodedTaskName = Buffer.from(taskName, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$taskName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedTaskName}'))`,
    "$service=New-Object -ComObject 'Schedule.Service'",
    "$service.Connect()",
    "$task=$service.GetFolder('\\').GetTask($taskName)",
    "$principal=$task.Definition.Principal",
    "$result=@{enabled=[bool]$task.Enabled;logonType=[int]$principal.LogonType;runLevel=[int]$principal.RunLevel;taskState=[int]$task.State;lastTaskResult=[int64]$task.LastTaskResult;lastRunTime=$task.LastRunTime.ToUniversalTime().ToString('o')}",
    "[Console]::Out.Write(($result | ConvertTo-Json -Compress))",
  ].join("; ");
  const result = inspectWithPowerShell(script);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `Could not inspect Scheduled Task principal for ${taskName}: ${
        result.stderr.trim() || `PowerShell exited ${result.status ?? "without status"}`
      }`,
    );
  }
  const parsed = principalSchema.safeParse(JSON.parse(result.stdout.trim()));
  if (!parsed.success) {
    throw new Error(`Scheduled Task principal returned invalid data for ${taskName}`);
  }
  return parsed.data;
}

export function readRelatedProcessDiagnostics(
  needles: string[],
  contextPids: number[] = [],
): {
  error: string | null;
  ok: boolean;
  ownedPids: number[];
  processes: WindowsProcessDiagnostic[];
  truncated: boolean;
} {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,UserModeTime,KernelModeTime,ReadOperationCount,WriteOperationCount,@{Name='CreationDate';Expression={if ($_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')}}} | ConvertTo-Json -Compress",
  ].join("; ");
  const result = inspectWithPowerShell(script, 1024 * 1024);
  const failed = (error: string) => ({
    error,
    ok: false,
    ownedPids: [],
    processes: [],
    truncated: false,
  });
  if (result.error) {
    return failed(result.error.message);
  }
  if (result.status !== 0) {
    return failed(result.stderr.trim() || `PowerShell exited ${result.status ?? "without status"}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim() || "[]");
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
  const entries = (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (entry): entry is WindowsProcessDiagnostic => typeof entry === "object" && entry !== null,
  );
  const normalizedNeedles = needles.map((needle) => needle.replaceAll("/", "\\").toLowerCase());
  const matching = entries.filter((entry) => {
    const commandLine = (entry.CommandLine ?? "").replaceAll("/", "\\").toLowerCase();
    return normalizedNeedles.some((needle) => commandLine.includes(needle));
  });
  const ids = (key: "ProcessId" | "ParentProcessId") =>
    new Set(
      matching.map((entry) => entry[key]).filter((pid): pid is number => typeof pid === "number"),
    );
  const matchingPids = ids("ProcessId");
  // Anchors and console hosts need not carry fixture paths in argv. Expand only
  // descendants of matching processes; context parents must not admit unrelated siblings.
  let descendantsAdded: boolean;
  do {
    descendantsAdded = false;
    for (const entry of entries) {
      if (
        typeof entry.ProcessId === "number" &&
        typeof entry.ParentProcessId === "number" &&
        matchingPids.has(entry.ParentProcessId) &&
        !matchingPids.has(entry.ProcessId)
      ) {
        matchingPids.add(entry.ProcessId);
        descendantsAdded = true;
      }
    }
  } while (descendantsAdded);
  const parentPids = new Set([...ids("ParentProcessId"), ...contextPids]);
  const processes = entries.filter(
    (entry) =>
      matching.includes(entry) ||
      (typeof entry.ProcessId === "number" &&
        (matchingPids.has(entry.ProcessId) || parentPids.has(entry.ProcessId))),
  );
  return {
    error: null,
    ok: true,
    ownedPids: [...matchingPids],
    processes: processes.slice(0, DIAGNOSTIC_PROCESS_LIMIT),
    truncated: processes.length > DIAGNOSTIC_PROCESS_LIMIT,
  };
}

export function sanitizeDiagnosticText(
  value: string | null | undefined,
  replacements: Array<[string, string]>,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const variantPlaceholders = new Map<string, string>();
  for (const [privateValue, placeholder] of replacements) {
    if (privateValue) {
      for (const variant of new Set([
        privateValue,
        privateValue.replaceAll("/", "\\"),
        privateValue.replaceAll("\\", "/"),
      ])) {
        variantPlaceholders.set(variant.toLowerCase(), placeholder);
      }
    }
  }
  const pattern = Array.from(variantPlaceholders.keys())
    .toSorted((left, right) => right.length - left.length)
    .map((variant) => variant.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("|");
  const sanitized = pattern
    ? value.replace(
        new RegExp(pattern, "giu"),
        (match) => variantPlaceholders.get(match.toLowerCase()) ?? match,
      )
    : value;
  return sanitized.length <= DIAGNOSTIC_TEXT_LIMIT
    ? sanitized
    : `${sanitized.slice(0, DIAGNOSTIC_TEXT_LIMIT)}\n[truncated]`;
}

export function sanitizeTaskXml(
  value: string | null,
  replacements: Array<[string, string]>,
): string | null {
  const identityRedacted =
    value?.replace(
      /<(UserId|Author)>([\s\S]*?)<\/\1>/giu,
      (_match, tag: string) => `<${tag}><task-user></${tag}>`,
    ) ?? null;
  if (identityRedacted === null) {
    return null;
  }
  return identityRedacted
    .split(/(<[^>]+>)/gu)
    .map((segment) =>
      segment.startsWith("<") ? segment : (sanitizeDiagnosticText(segment, replacements) ?? ""),
    )
    .join("");
}

function sanitizeVerboseQuery(value: string, replacements: Array<[string, string]>): string | null {
  return (
    sanitizeDiagnosticText(value, replacements)?.replace(
      /^(\s*(?:HostName|Run As User)\s*:\s*).*$/gimu,
      "$1<redacted>",
    ) ?? null
  );
}

export function resolveDiagnosticReplacements(params: {
  rootDir: string;
  stateDir: string;
}): Array<[string, string]> {
  const username = os.userInfo().username;
  const domain = process.env.USERDOMAIN?.trim();
  return [
    [os.userInfo().homedir, "<account-home>"],
    [params.rootDir, "<integration-root>"],
    [params.stateDir, "<state-dir>"],
    [domain && username ? `${domain}\\${username}` : "", "<task-user>"],
    [process.env.COMPUTERNAME?.trim() ?? "", "<host>"],
    [os.hostname(), "<host>"],
  ];
}

export function assertInteractiveLeastPrivilegeTask(params: {
  principal: ScheduledTaskPrincipal;
  taskXml: string;
}): void {
  expect(params.taskXml).toContain("<LogonType>InteractiveToken</LogonType>");
  expect(params.principal.logonType).toBe(TASK_LOGON_INTERACTIVE_TOKEN);
  assertLeastPrivilegeTask(params);
}

export function assertUnattendedLeastPrivilegeTask(params: {
  principal: ScheduledTaskPrincipal;
  taskXml: string;
  scriptPath: string;
}): void {
  expect(params.taskXml).toContain("<LogonType>S4U</LogonType>");
  expect(params.principal.logonType).toBe(TASK_LOGON_S4U);
  expect(params.taskXml).toMatch(/<BootTrigger(?:\s[^>]*)?\/?>/u);
  expect(params.taskXml).toMatch(/<LogonTrigger(?:\s[^>]*)?\/?>/u);
  const normalizePath = (value: string) => path.win32.normalize(value).toLowerCase();
  const field = (tag: string) =>
    decodeXml(params.taskXml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, "u"))?.[1] ?? "");
  expect({
    command: normalizePath(field("Command")),
    args: field("Arguments"),
    cwd: normalizePath(field("WorkingDirectory")),
  }).toEqual({
    command: normalizePath(getWindowsCmdExePath()),
    args: `/d /s /c ""${params.scriptPath}""`,
    cwd: normalizePath(path.win32.dirname(params.scriptPath)),
  });
  assertLeastPrivilegeTask(params);
}

function assertLeastPrivilegeTask(params: {
  principal: ScheduledTaskPrincipal;
  taskXml: string;
}): void {
  expect(params.principal.runLevel).toBe(TASK_RUNLEVEL_LEAST_PRIVILEGE);
  const exportedRunLevel = params.taskXml.match(/<RunLevel>([^<]+)<\/RunLevel>/u)?.[1];
  // Task Scheduler may omit the default LeastPrivilege node when exporting XML.
  // If present, it must agree with the effective COM principal checked above.
  expect(exportedRunLevel === undefined || exportedRunLevel === "LeastPrivilege").toBe(true);
}

/** Wait for the service owner to report the expected native runtime and identity. */
export async function waitForRuntimeStatus(
  readRuntime: () => Promise<GatewayServiceRuntime>,
  expected: "running" | "stopped",
  expectedPid?: number,
): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let last: GatewayServiceRuntime = {};
  while (Date.now() < deadline) {
    last = await readRuntime();
    if (last.status === expected && (expectedPid === undefined || last.pid === expectedPid)) {
      return;
    }
    await sleep(WAIT_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for Scheduled Task status=${expected}${
      expectedPid === undefined ? "" : ` pid=${expectedPid}`
    }; observed ${last.status ?? "unknown"}${last.pid === undefined ? "" : ` pid=${last.pid}`}: ${last.detail ?? ""}`,
  );
}

/** Wait for Scheduler to record the completed native invocation and exit code. */
export async function waitForCompletedScheduledTaskRun(
  taskName: string,
  exitCode: number,
): Promise<ScheduledTaskPrincipal> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let lastPrincipal: ScheduledTaskPrincipal | null = null;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      lastPrincipal = readTaskPrincipal(taskName);
      if (
        lastPrincipal.taskState === TASK_STATE_READY &&
        lastPrincipal.lastTaskResult === exitCode &&
        !Number.isNaN(Date.parse(lastPrincipal.lastRunTime)) &&
        Date.parse(lastPrincipal.lastRunTime) > 0
      ) {
        return lastPrincipal;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(WAIT_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for Scheduled Task ${taskName} to finish with exit ${exitCode}; ${
      lastPrincipal
        ? `observed state=${lastPrincipal.taskState} result=${lastPrincipal.lastTaskResult}`
        : `last inspection failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    }`,
  );
}

export type FailureDiagnosticSnapshot = {
  capturedAt: string;
  principal: ScheduledTaskPrincipal | null;
  principalError: string | null;
  processCapture: ReturnType<typeof readRelatedProcessDiagnostics>;
  taskXml: string | null;
  verboseQuery: {
    code: number;
    stdout: string | null;
    stderr: string | null;
  };
};

export type ExternalStopObservation = {
  method: string;
  gatewayPid: number;
  childPid: number;
  supervisorPid: number;
  ownedPids: number[];
  before: ReturnType<typeof readRelatedProcessDiagnostics>;
  failure?: {
    capturedAt: string;
    processCapture: ReturnType<typeof readRelatedProcessDiagnostics>;
    signalProbes: Array<{ pid: number; error: string | null }>;
  };
};

export async function readFailureDiagnosticSnapshot(params: {
  eventsPath: string;
  probePath: string;
  replacements: Array<[string, string]>;
  scriptPath: string;
  taskName: string;
}): Promise<FailureDiagnosticSnapshot> {
  const verboseQuery = await execSchtasks(["/Query", "/TN", params.taskName, "/V", "/FO", "LIST"]);
  const taskXml = await readTaskXml(params.taskName);
  let principal: ScheduledTaskPrincipal | null = null;
  let principalError: string | null = null;
  try {
    principal = readTaskPrincipal(params.taskName);
  } catch (error) {
    principalError = error instanceof Error ? error.message : String(error);
  }
  const processCapture = readRelatedProcessDiagnostics([
    params.scriptPath,
    params.probePath,
    params.eventsPath,
  ]);
  for (const process of processCapture.processes) {
    process.CommandLine = sanitizeDiagnosticText(process.CommandLine, params.replacements);
  }
  return {
    capturedAt: new Date().toISOString(),
    principal,
    principalError: sanitizeDiagnosticText(principalError, params.replacements),
    processCapture: {
      ...processCapture,
      error: sanitizeDiagnosticText(processCapture.error, params.replacements),
    },
    taskXml: sanitizeTaskXml(taskXml, params.replacements),
    verboseQuery: {
      code: verboseQuery.code,
      stdout: sanitizeVerboseQuery(verboseQuery.stdout, params.replacements),
      stderr: sanitizeDiagnosticText(verboseQuery.stderr, params.replacements),
    },
  };
}

export async function writeFailureDiagnostics(params: {
  externalStop?: ExternalStopObservation;
  cleanupEnd: { stdout: string; stderr: string; code: number } | null;
  postEnd: FailureDiagnosticSnapshot | null;
  postEndError: string | null;
  preCleanup: FailureDiagnosticSnapshot | null;
  preCleanupError: string | null;
  replacements: Array<[string, string]>;
  rootDir: string;
  serviceOutput: string;
}): Promise<void> {
  // Keep the pre-stop ownership/identity census even when extinction fails.
  for (const capture of [
    params.externalStop?.before,
    params.externalStop?.failure?.processCapture,
  ]) {
    if (capture) {
      capture.error = sanitizeDiagnosticText(capture.error, params.replacements);
      for (const entry of capture.processes) {
        entry.CommandLine = sanitizeDiagnosticText(entry.CommandLine, params.replacements);
      }
    }
  }
  await fs.writeFile(
    path.join(params.rootDir, "failure-diagnostics.json"),
    `${JSON.stringify(
      {
        externalStop: params.externalStop,
        preCleanup: params.preCleanup,
        preCleanupError: sanitizeDiagnosticText(params.preCleanupError, params.replacements),
        cleanupEnd: params.cleanupEnd
          ? {
              code: params.cleanupEnd.code,
              stdout: sanitizeDiagnosticText(params.cleanupEnd.stdout, params.replacements),
              stderr: sanitizeDiagnosticText(params.cleanupEnd.stderr, params.replacements),
            }
          : null,
        postEnd: params.postEnd,
        postEndError: sanitizeDiagnosticText(params.postEndError, params.replacements),
        serviceOutput: sanitizeDiagnosticText(params.serviceOutput, params.replacements),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}
