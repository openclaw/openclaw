import { isRecord } from "@openclaw/normalization-core/record-coerce";

const phases = [
  "connect-start",
  "socket-open",
  "hello-sent",
  "hello-frame-received",
  "hello-ok-received",
  "turn-runtime-imported",
  "prompt-tools-ready",
  "turn-admit-sent",
] as const;

/** Keep bootstrap diagnostics independent of the application/file-logging runtime. */
export function logWorkerStartupPhase(phase: (typeof phases)[number], bytes?: number): void {
  process.stderr.write(
    `${JSON.stringify({ level: "debug", type: "worker-startup", phase, atMs: Date.now(), pid: process.pid, ...(bytes === undefined ? {} : { bytes }) })}\n`,
  );
}

/** Only fixed phase metadata may cross from worker stderr into the node's logs. */
export function parseWorkerStartupPhase(line: string) {
  if (line.length > 256 || !line.startsWith('{"level":"debug","type":"worker-startup"')) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== (value.phase === "hello-frame-received" ? 6 : 5) ||
    value.level !== "debug" ||
    value.type !== "worker-startup" ||
    typeof value.atMs !== "number" ||
    !Number.isSafeInteger(value.atMs) ||
    value.atMs < 0 ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0
  ) {
    return undefined;
  }
  if (value.phase === "hello-frame-received") {
    return typeof value.bytes === "number" && Number.isSafeInteger(value.bytes) && value.bytes >= 0
      ? { phase: "hello-frame-received", atMs: value.atMs, pid: value.pid, bytes: value.bytes }
      : undefined;
  }
  const phase = phases.find((name) => value.phase === name);
  return phase ? { phase, atMs: value.atMs, pid: value.pid } : undefined;
}
