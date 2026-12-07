/** Keep bootstrap diagnostics independent of the application/file-logging runtime. */
export function logWorkerStartupPhase(
  phase:
    | "connect-start"
    | "socket-open"
    | "hello-sent"
    | "hello-ok-received"
    | "turn-runtime-imported"
    | "prompt-tools-ready"
    | "turn-admit-sent",
): void {
  process.stderr.write(
    `${JSON.stringify({ level: "debug", type: "worker-startup", phase, atMs: Date.now(), pid: process.pid })}\n`,
  );
}
