import { finished } from "node:stream/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { StdioBrokerGeneration } from "openclaw/plugin-sdk/process-runtime";
import { terminateCodexAppServerDescendants } from "./transport-process-containment.js";
import { waitForCodexAppServerProcessRegistrationCleanup } from "./transport-process-registration.js";

export type CodexTimeoutConfig = NonNullable<Parameters<typeof resolveTimeoutMs>[2]>;

export type CodexAppServerCloseResult =
  | { exited: true; cleanup: "closed" | "terminated" | "uncertain" }
  | { exited: false; cleanup: "uncertain" };

type ContainmentOutcome = "natural" | "graceful" | "contained" | "uncertain";
type StdioDrain = {
  drained: Promise<boolean>;
  retain: () => void;
  release: () => void;
};
type TransportClose = {
  closing: Promise<ContainmentOutcome>;
  naturalExit: boolean;
  wasForced: () => boolean;
  exitWaitReady: Promise<void>;
  drainStdio: () => StdioDrain;
};
const CODEX_APP_SERVER_TRANSPORT_CLOSES = new WeakMap<object, TransportClose>();

type TransportCloseOptions = {
  config?: CodexTimeoutConfig;
  forceKillDelayMs?: number;
  drainStdio?: boolean;
  gracefulExit?: boolean;
};

export function hasCodexAppServerNaturalExit(child: CodexAppServerTransport): boolean {
  return CODEX_APP_SERVER_TRANSPORT_CLOSES.get(child)?.naturalExit === true;
}

export type CodexAppServerTransport = {
  brokerGeneration?: StdioBrokerGeneration;
  closed?: boolean;
  exitError?: Error;
  startupFailure?: { error?: Error; complete(): void };
  waitForCleanup?: () => Promise<void>;
  maxFrameBytes?: number;
  stdin: {
    write: (data: string | Uint8Array, callback?: (error?: Error | null) => void) => unknown;
    end?: () => unknown;
    destroy?: () => unknown;
    unref?: () => unknown;
    on?: (event: "error", listener: (error: Error) => void) => unknown;
  };
  stdout: NodeJS.ReadableStream & {
    destroy?: () => unknown;
    unref?: () => unknown;
  };
  stderr: NodeJS.ReadableStream & {
    destroy?: () => unknown;
    unref?: () => unknown;
  };
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  killed?: boolean;
  kill?: (signal?: NodeJS.Signals) => unknown;
  unref?: () => unknown;
  once: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export function closeCodexAppServerTransport(
  child: CodexAppServerTransport,
  options: TransportCloseOptions = {},
): void {
  void beginCodexAppServerTransportClose(child, options).closing;
}

function beginCodexAppServerTransportClose(
  child: CodexAppServerTransport,
  options: TransportCloseOptions & { exitTimeoutMs?: number },
): TransportClose {
  const current = CODEX_APP_SERVER_TRANSPORT_CLOSES.get(child);
  if (current) {
    return current;
  }
  let forced = false;
  const exitWaitReady = createDeferred<void>();
  let drain: StdioDrain | undefined;
  const drainStdio = () =>
    (drain ??= ownStdioDrain(
      child,
      exitWaitReady.promise,
      options.exitTimeoutMs ??
        resolveTimeoutMs("plugin.codex.transport.exit", 2_000, options.config),
    ));
  if (options.drainStdio) {
    void drainStdio();
  }
  const forceKillDelayMs =
    options.forceKillDelayMs ??
    resolveTimeoutMs("plugin.codex.transport.force-kill", 1_000, options.config);
  const releaseUndrainedPipes = () => {
    if (!drain) {
      child.stdout.destroy?.();
      child.stderr.destroy?.();
    }
  };
  const forceKill = () => {
    forced = true;
    signalCodexAppServerTransport(child, "SIGKILL");
  };
  const closing: TransportClose["closing"] = (async () => {
    if (hasCodexAppServerTransportExited(child)) {
      return "natural";
    }
    if (options.gracefulExit) {
      child.stdin.end?.();
      child.stdout.resume();
      if (await waitForCodexAppServerTransportExit(child, forceKillDelayMs)) {
        return "graceful";
      }
    }
    if (process.platform === "win32" || !child.pid || !child.kill) {
      finishCodexAppServerTransportClose(child, forceKillDelayMs, forceKill, releaseUndrainedPipes);
      return "uncertain";
    }
    const contained = await terminateCodexAppServerDescendants(child, {
      startRecovery: () => {
        exitWaitReady.resolve();
        const retryMs =
          options.drainStdio && !options.gracefulExit ? forceKillDelayMs / 3 : forceKillDelayMs;
        return performance.now() + retryMs;
      },
    }).catch(() => undefined);
    if (contained === "exited") {
      return options.gracefulExit ? "graceful" : "natural";
    }
    try {
      finishCodexAppServerTransportClose(
        child,
        options.gracefulExit ? 0 : forceKillDelayMs,
        forceKill,
        releaseUndrainedPipes,
        contained?.resume,
      );
    } catch {
      forceKill();
    }
    return contained ? "contained" : "uncertain";
  })();
  const closure: TransportClose = {
    closing,
    naturalExit: false,
    wasForced: () => forced,
    exitWaitReady: exitWaitReady.promise,
    drainStdio,
  };
  void closing.then(() => exitWaitReady.resolve(), exitWaitReady.reject);
  CODEX_APP_SERVER_TRANSPORT_CLOSES.set(child, closure);
  return closure;
}

function finishCodexAppServerTransportClose(
  child: CodexAppServerTransport,
  forceKillDelayMs: number,
  killTransport: () => void,
  releaseUndrainedPipes: () => void,
  resumeRoot?: () => void,
): void {
  const forceKill = setTimeout(
    () => {
      if (hasCodexAppServerTransportExited(child)) {
        return;
      }
      killTransport();
    },
    Math.max(1, forceKillDelayMs),
  );
  forceKill.unref?.();
  child.once("exit", () => {
    clearTimeout(forceKill);
    releaseUndrainedPipes();
  });
  try {
    child.stdin.end?.();
    child.stdin.destroy?.();
  } finally {
    resumeRoot?.();
  }
  child.unref?.();
  child.stdout.unref?.();
  child.stderr.unref?.();
  child.stdin.unref?.();
}

export async function closeCodexAppServerTransportAndWait(
  child: CodexAppServerTransport,
  options: TransportCloseOptions & { exitTimeoutMs?: number } = {},
): Promise<CodexAppServerCloseResult> {
  const ownsDiagnosticClose =
    options.drainStdio && !options.gracefulExit && !CODEX_APP_SERVER_TRANSPORT_CLOSES.has(child);
  const closure = beginCodexAppServerTransportClose(child, options);
  const drain = options.drainStdio ? closure.drainStdio() : undefined;
  drain?.retain();
  let settled: boolean;
  try {
    await (ownsDiagnosticClose ? closure.closing : closure.exitWaitReady);
    settled = await waitForCodexAppServerTransportExit(
      child,
      options.exitTimeoutMs ??
        resolveTimeoutMs("plugin.codex.transport.exit", 2_000, options.config),
      closure.closing.then(
        () => drain?.drained ?? true,
        () => false,
      ),
    );
  } finally {
    drain?.release();
  }
  const exited = settled || (!options.drainStdio && hasCodexAppServerTransportExited(child));
  if (exited) {
    await Promise.all([
      waitForCodexAppServerProcessRegistrationCleanup(child),
      child.waitForCleanup?.(),
    ]);
  }
  const containment = settled ? await closure.closing : undefined;
  closure.naturalExit =
    containment === "natural" && settled && (child.exitCode != null || child.signalCode != null);
  if (!settled) {
    return { exited, cleanup: "uncertain" };
  }
  if (containment === "contained") {
    return {
      exited: true,
      cleanup: !closure.wasForced() && child.signalCode == null ? "closed" : "terminated",
    };
  }
  return {
    exited: true,
    cleanup:
      (containment === "graceful" || (containment === "natural" && options.gracefulExit)) &&
      child.exitCode === 0 &&
      child.signalCode == null
        ? "closed"
        : "uncertain",
  };
}

function ownStdioDrain(
  child: CodexAppServerTransport,
  ready: Promise<void>,
  timeoutMs: number,
): StdioDrain {
  const drained = Promise.all(
    [child.stdout, child.stderr].map((stream) => finished(stream, { cleanup: true })),
  ).then(
    () => true,
    () => false,
  );
  let readers = 1;
  const release = () => {
    if (--readers === 0) {
      child.stdout.destroy?.();
      child.stderr.destroy?.();
    }
  };
  void ready
    .then(
      () => waitForCodexAppServerTransportExit(child, timeoutMs, drained),
      () => false,
    )
    .then(release, release);
  return {
    drained,
    retain: () => {
      readers++;
    },
    release,
  };
}

function hasCodexAppServerTransportExited(child: CodexAppServerTransport): boolean {
  return child.closed === true || child.exitCode != null || child.signalCode != null;
}

async function waitForCodexAppServerTransportExit(
  child: CodexAppServerTransport,
  timeoutMs: number,
  drained?: Promise<boolean>,
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      child.off?.("exit", onExit);
      if (child.brokerGeneration) {
        child.off?.("close", onExit);
      }
      resolve(exited);
    };
    const onExit = () => {
      if (drained) {
        void drained.then(finish);
      } else {
        finish(true);
      }
    };
    const timeout = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    child.once("exit", onExit);
    if (child.brokerGeneration) {
      child.once("close", onExit);
    }
    if (hasCodexAppServerTransportExited(child)) {
      onExit();
    }
  });
}

function signalCodexAppServerTransport(
  child: CodexAppServerTransport,
  signal: NodeJS.Signals,
): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill?.(signal);
}
