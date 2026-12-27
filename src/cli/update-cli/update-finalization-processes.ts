import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";

const MAX_CHILD_PROCESSES = 8;
const MAX_COMMAND_LENGTH = 64;

export function inspectUpdateFinalizationChildren() {
  const windows = process.platform === "win32";
  const inspector = windows
    ? path.win32.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      )
    : "/bin/ps";
  const args = windows
    ? [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2}" -f $_.ProcessId,$_.ParentProcessId,$_.Name }',
      ]
    : ["-axo", process.platform === "linux" ? "pid=,ppid=" : "pid=,ppid=,ucomm="];
  const result = spawnSync(inspector, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: resolveTimeoutMs(
      "cli.update-finalization-processes.inspect-update-finalization-children",
      1_000,
    ),
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !result.stdout) {
    return {
      childProcesses: [],
      childProcessInspection: "unavailable" as const,
      childProcessesTruncated: false,
    };
  }
  const processes = result.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(.+?))?\s*$/u.exec(line);
    if (!match) {
      return [];
    }
    const [, pid, parentPid, command = ""] = match;
    if (!pid || !parentPid || (process.platform !== "linux" && !command)) {
      return [];
    }
    return [{ pid: Number(pid), parentPid: Number(parentPid), command }];
  });
  const childrenByParent = groupRecords(processes, (child) => child.parentPid);
  const parents = new Set([process.pid]);
  const childProcesses: typeof processes = [];
  for (const parentPid of parents) {
    for (const child of childrenByParent.get(parentPid) ?? []) {
      if (parents.has(child.pid) || child.pid === result.pid) {
        continue;
      }
      parents.add(child.pid);
      childProcesses.push(child);
    }
  }
  return {
    childProcesses: childProcesses
      .toSorted((a, b) => a.pid - b.pid)
      .slice(0, MAX_CHILD_PROCESSES)
      .map((child) => {
        let executable = child.command;
        if (process.platform === "linux") {
          try {
            executable = readlinkSync(`/proc/${child.pid}/exe`);
          } catch {
            return { pid: child.pid, parentPid: child.parentPid, command: null };
          }
        }
        return {
          pid: child.pid,
          parentPid: child.parentPid,
          command: (windows ? path.win32 : path.posix)
            .basename(executable)
            .slice(0, MAX_COMMAND_LENGTH),
        };
      }),
    childProcessInspection: "complete" as const,
    childProcessesTruncated: childProcesses.length > MAX_CHILD_PROCESSES,
  };
}
