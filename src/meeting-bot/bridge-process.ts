import type { Writable } from "node:stream";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "../infra/errors.js";

type MeetingOutputWriteWaiter<TProcess> = {
  process: TProcess;
  release: () => void;
};

export class MeetingOutputProcessOwner<TProcess extends MeetingBridgeProcess> {
  readonly #waiters = new Set<MeetingOutputWriteWaiter<TProcess>>();
  readonly #retiredStops = new Set<Promise<void>>();

  constructor(private readonly graceMs: number) {}

  write(process: TProcess, stdin: Writable, audio: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        this.#waiters.delete(waiter);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const waiter = { process, release: () => finish() };
      this.#waiters.add(waiter);
      try {
        stdin.write(audio, (error) => finish(error ?? undefined));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(formatErrorMessage(error)));
        return;
      }
      if (stdin.destroyed || stdin.writableEnded) {
        finish(new Error("audio output stream is closed"));
      }
    });
  }

  release(process?: TProcess): void {
    for (const waiter of this.#waiters) {
      if (!process || waiter.process === process) {
        waiter.release();
      }
    }
  }

  retire(process: TProcess | undefined, initialSignal?: NodeJS.Signals): void {
    const stopped = terminateMeetingBridgeProcess(process, {
      graceMs: this.graceMs,
      initialSignal,
    });
    this.#retiredStops.add(stopped);
    void stopped.finally(() => this.#retiredStops.delete(stopped));
  }

  async stop(...processes: Array<TProcess | undefined>): Promise<void> {
    await Promise.all([
      ...processes.map((process) =>
        terminateMeetingBridgeProcess(process, { graceMs: this.graceMs }),
      ),
      ...this.#retiredStops,
    ]);
  }
}

export type MeetingBridgeProcess = {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
};

function hasExited(proc: MeetingBridgeProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function waitForExit(proc: MeetingBridgeProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(proc)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      proc.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timeout = setTimeout(() => finish(hasExited(proc)), timeoutMs);
    timeout.unref?.();
    proc.once("exit", onExit);
    if (hasExited(proc)) {
      finish(true);
    }
  });
}

export async function terminateMeetingBridgeProcess(
  proc: MeetingBridgeProcess | undefined,
  options: {
    graceMs: number;
    initialSignal?: NodeJS.Signals;
  },
): Promise<void> {
  if (!proc || hasExited(proc)) {
    return;
  }
  const initialSignal = options.initialSignal ?? "SIGTERM";
  try {
    if (!proc.kill(initialSignal)) {
      return;
    }
  } catch {
    return;
  }
  if (initialSignal === "SIGKILL") {
    await waitForExit(proc, resolveTimeoutMs("meeting-bot.bridge-process.wait-for-exit", 1_000));
    return;
  }
  if (await waitForExit(proc, options.graceMs)) {
    return;
  }
  try {
    if (!proc.kill("SIGKILL")) {
      return;
    }
  } catch {
    return;
  }
  await waitForExit(proc, resolveTimeoutMs("meeting-bot.bridge-process.wait-for-exit", 1_000));
}
