export type StopOutcome = { status: "stopped" } | { status: "uncertain"; reason: string };

export type ProcessSignalResult = { result: "sent" | "gone" } | { failed: string };
export type ProcessSignalReservation = {
  startTime?: number;
  native?: true;
  signal?: "SIGTERM" | "SIGKILL";
  result?: ProcessSignalResult;
  stopping?: Promise<StopOutcome>;
  stopUncertain?: boolean;
};

export function sendProcessSignal(pid: number, name: "SIGTERM" | "SIGKILL"): ProcessSignalResult {
  try {
    process.kill(pid, name);
    return { result: "sent" };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : String(error);
    return code === "ESRCH" ? { result: "gone" } : { failed: `${name} failed (${code})` };
  }
}

export function sendReservedProcessSignal(
  pid: number,
  reservation: ProcessSignalReservation,
  signal: "SIGTERM" | "SIGKILL",
): ProcessSignalResult {
  if (reservation.signal === signal || reservation.signal === "SIGKILL") {
    return reservation.result!;
  }
  const result = sendProcessSignal(pid, signal);
  if ("result" in result) {
    reservation.signal = signal;
    reservation.result = result;
  }
  return result;
}
