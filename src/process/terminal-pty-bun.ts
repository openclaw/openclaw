import { constants } from "node:os";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  signalTerminalPtyTree,
  type TerminalPtyHandle,
  type TerminalPtySpawnParams,
} from "./terminal-pty.js";

const OUTPUT_EOF_GRACE_MS = 200;

type BunTerminal = {
  write(data: string | Uint8Array): number;
  resize(cols: number, rows: number): void;
  close(): void;
  pause?(): void;
  resume?(): void;
};

type BunTerminalRuntime = {
  spawn(
    argv: string[],
    options: {
      cwd?: string;
      env: Record<string, string>;
      terminal: {
        cols: number;
        rows: number;
        name: string;
        data(terminal: BunTerminal, data: Uint8Array): void;
        exit(terminal: BunTerminal): void;
      };
    },
  ): {
    readonly pid: number;
    readonly exited: Promise<number>;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    readonly terminal?: BunTerminal;
    kill(signal?: NodeJS.Signals): void;
  };
};

type TerminalPtyExit = { exitCode: number; signal?: number };

export function spawnBunTerminalPty(
  params: TerminalPtySpawnParams & { env: Record<string, string>; name: string },
): TerminalPtyHandle {
  // SAFETY: the Gateway checks Terminal.pause; the helper never pauses and blocks on its pipe.
  const bun = (globalThis as typeof globalThis & { Bun?: BunTerminalRuntime }).Bun;
  if (!bun) {
    throw new Error("Bun's native terminal is unavailable in this runtime");
  }
  const decoder = new TextDecoder();
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(event: TerminalPtyExit) => void>();
  let pending: string[] = [];
  let delivered = 0;
  let flushing = false;
  let paused = false;
  let tearingDown = false;
  let outputEnded = false;
  let exitDue = false;
  let processExit: TerminalPtyExit | undefined;
  let exited: TerminalPtyExit | undefined;
  let eofGrace: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    if (flushing) {
      return;
    }
    flushing = true;
    try {
      for (;;) {
        const chunk = pending[delivered];
        if ((paused && !tearingDown) || dataListeners.size === 0 || chunk === undefined) {
          break;
        }
        delivered += 1;
        for (const listener of dataListeners) {
          listener(chunk);
        }
      }
    } finally {
      flushing = false;
    }
    if (delivered > 0 && delivered * 2 >= pending.length) {
      pending = pending.slice(delivered);
      delivered = 0;
    }
    if (exitDue && processExit && !(paused && pending.length > 0 && !tearingDown)) {
      exitDue = false;
      exited = processExit;
      pending = [];
      delivered = 0;
      terminal.close();
      for (const listener of exitListeners) {
        listener(exited);
      }
    }
  };
  const deliver = (chunk: string) => {
    if (chunk) {
      pending.push(chunk);
    }
    flush();
  };
  const finish = () => {
    if (exited || exitDue || !processExit) {
      return;
    }
    clearTimeout(eofGrace);
    eofGrace = undefined;
    exitDue = true;
    deliver(decoder.decode());
  };
  const armEofGrace = () => {
    if (!processExit || outputEnded || exited || eofGrace || (paused && !tearingDown)) {
      return;
    }
    eofGrace = setTimeout(
      finish,
      resolveTimeoutMs("process.output-eof-grace", OUTPUT_EOF_GRACE_MS),
    );
  };

  const child = bun.spawn([params.file, ...params.args], {
    cwd: params.cwd,
    env: params.env,
    terminal: {
      cols: params.cols,
      rows: params.rows,
      name: params.name,
      data: (_terminal, data) => deliver(decoder.decode(data, { stream: true })),
      exit: () => {
        outputEnded = true;
        finish();
      },
    },
  });
  if (!child.terminal) {
    child.kill("SIGKILL");
    throw new Error("Bun did not attach a terminal to the spawned process");
  }
  const terminal = child.terminal;
  void child.exited.then(() => {
    processExit = child.signalCode
      ? { exitCode: 0, signal: constants.signals[child.signalCode] }
      : { exitCode: child.exitCode ?? 0 };
    if (outputEnded) {
      finish();
    } else {
      armEofGrace();
    }
  });

  const resume = () => {
    paused = false;
    terminal.resume?.();
    flush();
    armEofGrace();
  };
  return {
    pid: child.pid,
    write: (data) => void terminal.write(data),
    resize: (cols, rows) => terminal.resize(cols, rows),
    pause: () => {
      paused = true;
      if (!tearingDown) {
        terminal.pause?.();
        clearTimeout(eofGrace);
        eofGrace = undefined;
      }
    },
    resume,
    onData: (listener) => {
      dataListeners.add(listener);
      flush();
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      if (exited) {
        listener(exited);
      }
      return { dispose: () => exitListeners.delete(listener) };
    },
    kill: (signal) => {
      signalTerminalPtyTree(child.pid, signal, (direct) => child.kill(direct));
      if (exited || (signal !== undefined && signal !== "SIGKILL" && signal !== "SIGTERM")) {
        return;
      }
      tearingDown = true;
      terminal.resume?.();
      flush();
      armEofGrace();
    },
  };
}
