import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs/promises";
import { resolvePositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { hasErrnoCode, isErrno } from "../infra/errno.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { getWindowsPowerShellExePath } from "../infra/windows-install-roots.js";
import { WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS } from "../infra/windows-powershell-spawn.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../shared/monotonic-time.js";
import { sleep } from "../utils.js";
import { awaitWithinDeadline } from "../utils/absolute-deadline.js";
import type { BulkInventoryObservation } from "./schtasks-inventory-timeline.js";
import {
  ServiceInspectionError,
  type ServiceInspectionDiagnostic,
} from "./service-inspection-error.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";

export type ScheduledTaskSnapshot = {
  taskPath?: string;
  actions?: Array<{ type: number; path: string; arguments: string; workingDirectory: string }>;
  state: number | null;
  enabled?: boolean;
  lastRunResult?: string;
  lastRunTime?: string;
};

type ScheduledTaskStateProbe =
  | ({ status: "found" } & ScheduledTaskSnapshot)
  | { status: "missing" }
  | {
      status: "unknown";
      detail: string;
      timeoutMs?: number;
      diagnostic: ServiceInspectionDiagnostic;
    };

export class ScheduledTaskInspectionError extends ServiceInspectionError {
  readonly timeoutMs?: number;

  constructor(probe: Extract<ScheduledTaskStateProbe, { status: "unknown" }>) {
    super("windows-task-inspection-failed", probe.diagnostic);
    this.name = "ScheduledTaskInspectionError";
    this.timeoutMs = probe.diagnostic.kind === "timeout" ? probe.diagnostic.timeoutMs : undefined;
  }
}

const READ_TASK_RUNTIME = [
  "try { $result.state=[int]$task.State } catch {}",
  "try { $enabled=$task.Enabled; if($enabled -is [bool]) { $result.enabled=$enabled } } catch {}",
  "try { $result.lastRunResult=[int]$task.LastTaskResult } catch {}",
  "try { $result.lastRunTime=$task.LastRunTime.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture) } catch {}",
];

export const READ_SCHEDULER_FOLDER =
  "function Read-Folder($folder) { foreach($task in $folder.GetTasks(1)) { Read-Task $task }; foreach($child in $folder.GetFolders(0)) { Read-Folder $child } }";

export function readSchedulerTaskScript(definitionsOnly = false): string {
  return [
    "function Read-Task($task) {",
    "$result=@{taskPath=[string]$task.Path;state=$null}",
    ...(definitionsOnly ? [] : READ_TASK_RUNTIME),
    "try { $result.actions=@(foreach($action in $task.Definition.Actions) { if([int]$action.Type -eq 0) { @{type=0;path=[string]$action.Path;arguments=[string]$action.Arguments;workingDirectory=[string]$action.WorkingDirectory} } else { @{type=[int]$action.Type;path='';arguments='';workingDirectory=''} } }) } catch {}",
    "$result }",
  ].join("; ");
}

function queryTaskScheduler(
  taskName: string | undefined,
  timeoutMs?: number,
  {
    checkUpdateAccess,
    deadline,
    definitionsOnly,
    observation,
  }: {
    checkUpdateAccess?: boolean;
    deadline?: number;
    definitionsOnly?: boolean;
    observation?: BulkInventoryObservation;
  } = {},
): { status: "ok"; value: unknown } | Exclude<ScheduledTaskStateProbe, { status: "found" }> {
  const expired = {
    status: "unknown",
    detail: "Scheduled Task inspection deadline expired.",
    timeoutMs: 0,
    diagnostic: { kind: "timeout", timeoutMs: 0 },
  } as const;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1)) {
    return expired;
  }
  let probeTimeoutMs = Math.min(
    resolvePositiveTimerTimeoutMs(timeoutMs, WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS),
    WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS,
  );
  const encodedTaskName = Buffer.from(taskName ?? "", "utf8").toString("base64");
  const observed = taskName === undefined ? observation : undefined;
  const emitList = observed
    ? "Mark-Inventory enumerated $tasks.Count; $json=ConvertTo-Json -InputObject $tasks -Depth 4 -Compress; Mark-Inventory encoded $tasks.Count; Write-Output $json; [Console]::Out.Flush(); Mark-Inventory output $tasks.Count"
    : "ConvertTo-Json -InputObject $tasks -Depth 4 -Compress";
  const readTask = checkUpdateAccess
    ? [
        "$identity=[Security.Principal.WindowsIdentity]::GetCurrent()",
        "$principal=[Security.Principal.WindowsPrincipal]::new($identity)",
        "$taskPrincipal=$task.Definition.Principal",
        "$result=@{callerSid=[string]$identity.User.Value;callerElevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);taskUserSid=$null;taskRunLevel=[int]$taskPrincipal.RunLevel}",
        "$userId=[string]$taskPrincipal.UserId",
        "if($userId) { try { $result.taskUserSid=if($userId -match '^S-1-\\d+(-\\d+)+$') { ([Security.Principal.SecurityIdentifier]::new($userId)).Value } else { ([Security.Principal.NTAccount]::new($userId)).Translate([Security.Principal.SecurityIdentifier]).Value } } catch {} }",
        "$result | ConvertTo-Json -Compress",
      ].join("; ")
    : "Read-Task $task | ConvertTo-Json -Depth 4 -Compress";
  const script = [
    "$ErrorActionPreference='Stop'",
    ...(observed
      ? [
          "$clock=[Diagnostics.Stopwatch]::StartNew()",
          "function Mark-Inventory($phase,$rows) { [Console]::Error.WriteLine(('OCINV1 {0} {1} {2}' -f $phase,$clock.ElapsedMilliseconds,$rows)); [Console]::Error.Flush() }",
          "Mark-Inventory entered 0",
        ]
      : []),
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    `$taskName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedTaskName}'))`,
    "$lookup=$false",
    readSchedulerTaskScript(definitionsOnly),
    "try { $service=New-Object -ComObject 'Schedule.Service'; $service.Connect() } catch { Write-Output $_.Exception.HResult; exit 2 }",
    ...(observed ? ["Mark-Inventory connected 0"] : []),
    taskName === undefined
      ? `${READ_SCHEDULER_FOLDER}; try { $tasks=@(Read-Folder ($service.GetFolder('\\'))); ${emitList}; exit 0 } catch { Write-Output $_.Exception.HResult; exit 2 }`
      : `try { $lookup=$true; $task=$service.GetFolder('\\').GetTask($taskName); $lookup=$false; ${readTask}; exit 0 } catch { $exception=$_.Exception; while($null -ne $exception.InnerException){$exception=$exception.InnerException}; Write-Output $exception.HResult; if($lookup){exit 1}; exit 2 }`,
  ].join("; ");
  let probe: SpawnSyncReturns<string>;
  let finish = observed?.timeline.start(`${observed.pass}Resolve`);
  let spawned = false;
  try {
    const executable = getWindowsPowerShellExePath(process.env, deadline);
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const env = resolveServiceManagerEnv();
    if (deadline !== undefined) {
      probeTimeoutMs = Math.min(probeTimeoutMs, Math.floor(remainingMonotonicMs(deadline)));
      if (probeTimeoutMs < 1) {
        finish?.(true);
        observed?.timeline.limit(`${observed.pass}Resolve`);
        return expired;
      }
    }
    finish?.();
    finish = observed?.timeline.start(`${observed.pass}Spawn`);
    spawned = true;
    probe = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env,
      encoding: "utf8",
      timeout: probeTimeoutMs,
      windowsHide: false,
    });
    const outcome = hasErrnoCode(probe.error, "ETIMEDOUT")
      ? "timeout"
      : hasErrnoCode(probe.error, "ENOBUFS")
        ? "outputLimit"
        : probe.error
          ? "spawnError"
          : probe.signal
            ? "signal"
            : probe.status === 0
              ? "ok"
              : "nonzero";
    observed?.timeline.recordNative(
      observed.pass,
      probeTimeoutMs,
      outcome,
      probe.stderr,
      probe.status,
      probe.stdout,
    );
    finish?.(outcome !== "ok");
    finish = undefined;
    if (probe.error) {
      throw probe.error;
    }
  } catch (error) {
    if (finish && observed) {
      if (spawned) {
        observed.timeline.recordNative(
          observed.pass,
          probeTimeoutMs,
          hasErrnoCode(error, "ETIMEDOUT") ? "timeout" : "spawnError",
          undefined,
        );
      }
      finish(true);
    }
    if (hasErrnoCode(error, "ETIMEDOUT")) {
      return {
        status: "unknown",
        detail: `Scheduled Task check timed out after ${probeTimeoutMs} ms (ETIMEDOUT).`,
        timeoutMs: probeTimeoutMs,
        diagnostic: { kind: "timeout", timeoutMs: probeTimeoutMs },
      };
    }
    return {
      status: "unknown",
      detail: error instanceof Error ? error.message : String(error),
      diagnostic: {
        kind: "spawn",
        ...(isErrno(error) && typeof error.errno === "number" && Number.isSafeInteger(error.errno)
          ? { errno: error.errno }
          : {}),
      },
    };
  }
  if (probe.status === 0) {
    try {
      return { status: "ok", value: JSON.parse(probe.stdout) };
    } catch {}
    return {
      status: "unknown",
      detail: "Scheduled Task check returned invalid JSON.",
      diagnostic: { kind: "invalid-response" },
    };
  }
  const hresult = Number(probe.stdout.trim());
  return probe.status === 1 && (hresult === -2147024894 || hresult === -2147024893)
    ? { status: "missing" }
    : {
        status: "unknown",
        detail: `Scheduled Task check failed (exit ${probe.status}): ${probe.stdout.trim() || probe.stderr.trim() || "no output from PowerShell."}`,
        diagnostic: {
          kind: "native",
          exitCode: probe.status,
          ...(/^-?\d+$/.test(probe.stdout.trim()) &&
          Number.isInteger(hresult) &&
          hresult >= -0x80000000 &&
          hresult <= 0x7fffffff
            ? { hresult }
            : {}),
        },
      };
}

export function probeScheduledTaskUpdateAccess(
  taskName: string,
  timeoutMs?: number,
):
  | { status: "allowed" | "elevation-required" }
  | Exclude<ScheduledTaskStateProbe, { status: "found" }> {
  const result = queryTaskScheduler(taskName, timeoutMs, { checkUpdateAccess: true });
  if (result.status !== "ok") {
    return result;
  }
  const facts = asOptionalRecord(result.value);
  const { callerSid, callerElevated, taskUserSid, taskRunLevel } = facts ?? {};
  const sid = /^S-1-\d+(?:-\d+)+$/u;
  if (
    typeof callerSid !== "string" ||
    !sid.test(callerSid) ||
    typeof callerElevated !== "boolean" ||
    (taskUserSid !== null && (typeof taskUserSid !== "string" || !sid.test(taskUserSid))) ||
    (taskRunLevel !== 0 && taskRunLevel !== 1)
  ) {
    return {
      status: "unknown",
      detail: "Scheduled Task access check returned invalid facts.",
      diagnostic: { kind: "invalid-response" },
    };
  }
  return !callerElevated &&
    (taskRunLevel === 1 || (taskUserSid !== null && taskUserSid !== callerSid))
    ? { status: "elevation-required" }
    : { status: "allowed" };
}

function readTaskSnapshot(value: unknown): ScheduledTaskSnapshot | undefined {
  const snapshot = asOptionalRecord(value);
  if (!snapshot) {
    return undefined;
  }
  const { taskPath, actions, state, enabled, lastRunResult, lastRunTime } = snapshot;
  let parsedActions: ScheduledTaskSnapshot["actions"];
  if (Array.isArray(actions)) {
    parsedActions = [];
    for (const rawAction of actions) {
      const action = asOptionalRecord(rawAction);
      const { type, path, arguments: args, workingDirectory } = action ?? {};
      if (
        typeof type !== "number" ||
        typeof path !== "string" ||
        typeof args !== "string" ||
        typeof workingDirectory !== "string"
      ) {
        parsedActions = undefined;
        break;
      }
      parsedActions.push({ type, path, arguments: args, workingDirectory });
    }
  }
  return {
    ...(typeof taskPath === "string" && taskPath ? { taskPath } : {}),
    ...(parsedActions ? { actions: parsedActions } : {}),
    state:
      typeof state === "number" && Number.isInteger(state) && state >= 0 && state <= 4
        ? state
        : null,
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(typeof lastRunResult === "number" && Number.isInteger(lastRunResult)
      ? { lastRunResult: String(lastRunResult) }
      : {}),
    ...(typeof lastRunTime === "string" ? { lastRunTime } : {}),
  };
}

export function probeScheduledTaskState(
  taskName: string,
  timeoutMs?: number,
  deadline?: number,
): ScheduledTaskStateProbe {
  const result = queryTaskScheduler(taskName, timeoutMs, { deadline });
  if (result.status !== "ok") {
    return result;
  }
  const snapshot = readTaskSnapshot(result.value);
  return snapshot
    ? { status: "found", ...snapshot }
    : {
        status: "unknown",
        detail: "Scheduled Task check returned invalid JSON.",
        diagnostic: { kind: "invalid-response" },
      };
}

export async function isScheduledTaskDefinitionAbsent({
  taskName,
  resolveDefinitionPaths,
  deadline,
}: {
  taskName: string;
  resolveDefinitionPaths: () => readonly string[];
  deadline?: number;
}): Promise<boolean> {
  const remainingTimeout = () =>
    deadline === undefined ? undefined : deadline - performance.now();
  const expired = () => deadline !== undefined && performance.now() >= deadline;
  if (expired()) {
    return false;
  }
  const probe = probeScheduledTaskState(taskName, remainingTimeout(), deadline);
  if (probe.status === "unknown") {
    throw new ScheduledTaskInspectionError(probe);
  }
  if (probe.status !== "missing" || expired()) {
    return false;
  }
  for (const pathname of resolveDefinitionPaths()) {
    if (expired()) {
      return false;
    }
    const absent = await awaitWithinDeadline(
      async () => {
        try {
          await fs.lstat(pathname);
          return false;
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          return true;
        }
      },
      deadline,
      () => performance.now(),
    );
    if (absent !== true) {
      return false;
    }
  }
  if (expired()) {
    return false;
  }
  const current = probeScheduledTaskState(taskName, remainingTimeout(), deadline);
  if (current.status === "unknown") {
    throw new ScheduledTaskInspectionError(current);
  }
  return current.status === "missing" && !expired();
}

export function listScheduledTasks(
  timeoutMs?: number,
  options?: {
    deadline?: number;
    definitionsOnly?: boolean;
    observation?: BulkInventoryObservation;
  },
): ScheduledTaskSnapshot[] {
  const observation = options?.observation;
  const finish = observation?.timeline.start(observation.pass);
  const result = queryTaskScheduler(undefined, timeoutMs, options);
  if (result.status === "ok") {
    const batch = decodeScheduledTaskList(result.value);
    if (batch) {
      observation?.timeline.batch(observation.pass, batch);
      finish?.();
      return batch;
    }
  }
  if (result.status === "unknown" && result.diagnostic.kind === "timeout") {
    observation?.timeline.limit(observation.pass);
  }
  finish?.(true);
  if (result.status === "unknown") {
    throw new ScheduledTaskInspectionError(result);
  }
  throw new Error("Scheduled Task inventory could not be inspected.");
}

export function decodeScheduledTaskList(value: unknown): ScheduledTaskSnapshot[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rows = value.map(readTaskSnapshot);
  return rows.every((row): row is ScheduledTaskSnapshot => Boolean(row?.taskPath))
    ? rows
    : undefined;
}

export function probeScheduledTaskExists(taskName: string, timeoutMs?: number): boolean | null {
  const probe = probeScheduledTaskState(taskName, timeoutMs);
  return probe.status === "found" ? true : probe.status === "missing" ? false : null;
}

export function prepareScheduledTaskSettlement(taskName: string) {
  const initial = probeScheduledTaskState(taskName);
  const runTime = initial.status === "found" ? initial.lastRunTime : undefined;
  if (!runTime) {
    throw new Error(`Task ${taskName} identity unavailable; Gateway preserved.`);
  }
  return async (
    assertCurrent: () => void,
    end: () => Promise<void>,
  ): Promise<ScheduledTaskSettlement> => {
    let ended = false;
    const deadline = monotonicDeadlineAfter(GATEWAY_SERVICE_STOP_TIMEOUT_MS);
    for (;;) {
      const remaining = Math.max(1, remainingMonotonicMs(deadline));
      const task = probeScheduledTaskState(
        taskName,
        Math.min(WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS, remaining),
      );
      assertCurrent();
      if (task.status === "found" && task.lastRunTime) {
        if (task.lastRunTime !== runTime) {
          return { status: "replaced", taskName, ended, lastRunTime: task.lastRunTime };
        }
        const { state, lastRunResult } = task;
        if ((state === 1 || state === 3) && lastRunResult !== undefined) {
          return { status: "settled", taskName, lastRunResult, ended };
        }
        if (
          (state === 2 || state === 4) &&
          remainingMonotonicMs(deadline) <= (ended ? 0 : 135_000)
        ) {
          if (ended || remainingMonotonicMs(deadline) <= 0) {
            throw new Error(`Task ${taskName} did not settle; /Run refused.`);
          }
          await end();
          ended = true;
        }
      }
      if (remainingMonotonicMs(deadline) <= 0) {
        return { status: "unavailable", taskName, ended };
      }
      await sleep(Math.min(100, remainingMonotonicMs(deadline)));
    }
  };
}

export type ScheduledTaskSettlement = { taskName: string; ended: boolean } & (
  | { status: "settled"; lastRunResult: string }
  | { status: "replaced"; lastRunTime: string }
  | { status: "unavailable" }
);
