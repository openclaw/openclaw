import {
  WindowsJob,
  retainCurrentProcessJobUntilExit,
  spawnWindowsProcess,
} from "@openclaw/proc-safe/windows-job";
import { spawnProcess } from "../spawn-utils.js";

let retainedProcessJob = false;

export function retainWindowsProcessJobUntilExit(_legacyKoffi?: unknown): void {
  if (retainedProcessJob) {
    return;
  }
  const job = WindowsJob.create({ allowBreakaway: true });
  try {
    retainCurrentProcessJobUntilExit(job);
    retainedProcessJob = true;
  } finally {
    job.close();
  }
}

export const spawnOutsideRetainedProcessJob: typeof spawnProcess = (
  command,
  args,
  options,
  ...rest
) =>
  retainedProcessJob
    ? spawnWindowsProcess(command, args, { ...options, breakawayFromJob: true })
    : spawnProcess(command, args, options, ...rest);
