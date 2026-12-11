import { readProcessIdentity, isSupported } from "@openclaw/proc-safe/identity";
import { isPidDefinitelyDeadAsync } from "../../shared/pid-alive.js";
import { sleep } from "../../utils/sleep.js";
import { readCommandProcessStartTime } from "../command-process-identity.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import { sendProcessSignal, type ProcessSignalResult } from "./process-signals.js";

export type ProcessTarget = {
  pid: number;
  startTime?: number | Promise<number | undefined>;
};
export function readProcessTargetStartTime(
  pid: number,
): number | undefined | Promise<number | undefined> {
  if (process.platform === "linux" || process.platform === "android") {
    return Promise.resolve(readCommandProcessStartTime(pid)).then((birth) => birth ?? undefined);
  }
  try {
    const identity = isSupported() ? readProcessIdentity(pid) : null;
    return identity && !identity.exited
      ? (identity.startTimeSinceBootMicros ?? identity.startTimeMicros)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined means inspection could not prove either the recorded process or its exit. */
export async function isSameLiveProcess(entry: ProcessTarget): Promise<boolean | undefined> {
  const startTime = await entry.startTime;
  if (await isPidDefinitelyDeadAsync(entry.pid)) {
    return false;
  }
  if (startTime === undefined) {
    return undefined;
  }
  const current = await readProcessTargetStartTime(entry.pid);
  return current === undefined ? undefined : current === startTime;
}

/** Stopping is confirmed only by observing that the recorded process identity is gone. */
export type StopOutcome = { status: "stopped" } | { status: "uncertain"; reason: string };

export const KILL_CONFIRM_TIMEOUT_MS = 2_000;

async function waitForExit(entry: ProcessTarget, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while ((await isSameLiveProcess(entry)) !== false && Date.now() < deadline) {
    await sleep(100);
  }
  return (await isSameLiveProcess(entry)) === false;
}

/** SIGTERM, then SIGKILL after the cancel grace; each signal re-checks process identity. */
export async function terminateProcessTarget(
  entry: ProcessTarget,
  send: (name: "SIGTERM" | "SIGKILL") => ProcessSignalResult = (name) =>
    sendProcessSignal(entry.pid, name),
): Promise<StopOutcome> {
  const signal = async (name: "SIGTERM" | "SIGKILL"): Promise<ProcessSignalResult> => {
    const live = await isSameLiveProcess(entry);
    if (live === false) {
      return { result: "gone" };
    }
    if (live === undefined) {
      return { failed: "process identity unavailable" };
    }
    try {
      return send(name);
    } catch (error) {
      return { failed: String(error) };
    }
  };
  const term = await signal("SIGTERM");
  if ("result" in term && term.result === "gone") {
    return { status: "stopped" };
  }
  if ("result" in term && (await waitForExit(entry, GRACEFUL_CANCEL_TIMEOUT_MS))) {
    return { status: "stopped" };
  }
  const kill = await signal("SIGKILL");
  if (
    ("result" in kill && kill.result === "gone") ||
    (await waitForExit(entry, KILL_CONFIRM_TIMEOUT_MS))
  ) {
    return { status: "stopped" };
  }
  const reason =
    "failed" in kill
      ? kill.failed
      : "failed" in term
        ? term.failed
        : "it did not exit after SIGKILL";
  return { status: "uncertain", reason };
}
