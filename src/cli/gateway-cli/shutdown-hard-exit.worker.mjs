import { writeSync } from "node:fs";
import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";

const { armedAtMs, delayMs } = workerData ?? {};
if (!parentPort || typeof armedAtMs !== "number" || typeof delayMs !== "number") {
  throw new Error("Shutdown watchdog requires its start time and delay");
}

const port = parentPort;
let pending = workerData.pending;
let cancelled = false;
const receive = (message) => {
  if (message === "cancel") {
    cancelled = true;
    clearTimeout(timer);
    port.close();
  } else if (typeof message === "string") {
    pending = message;
  }
};
const remainingMs = Math.max(0, delayMs - Math.max(0, Date.now() - armedAtMs));
const timer = setTimeout(() => {
  // A deadline spent starting this worker can run before its queued cancellation event.
  for (let next = receiveMessageOnPort(port); next; next = receiveMessageOnPort(port)) {
    receive(next.message);
  }
  if (!cancelled) {
    try {
      writeSync(
        2,
        `hard-exit watchdog deadline reached; pending close steps: ${pending}; forcing SIGKILL\n`,
      );
    } finally {
      process.kill(process.pid, "SIGKILL");
    }
  }
}, remainingMs);
port.on("message", receive);
