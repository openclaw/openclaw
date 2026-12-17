import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { DIAL_BUNDLES } from "./helper-results.js";

type FaceTimeHelperTarget = "FaceTime";

type HelperSupervisorTargetState = {
  target: FaceTimeHelperTarget;
  connected: boolean;
  attempts: number;
  injecting: boolean;
  queued: boolean;
  retryScheduled: boolean;
  stale: boolean;
  staleProcessId?: number;
  lastError?: string;
};

export type FaceTimeHelperSupervisorStatus = HelperSupervisorTargetState[];

type HelperSupervisorParams = {
  pluginRoot: string;
  logger: RuntimeLogger;
  runCommandWithTimeout: PluginRuntime["system"]["runCommandWithTimeout"];
  connectedBundles: () => string[];
};

const FACETIME_HELPER_TARGETS = ["FaceTime"] as const;

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000] as const;

function targetForBundle(bundleIdentifier: string): FaceTimeHelperTarget | undefined {
  return DIAL_BUNDLES.has(bundleIdentifier) ? "FaceTime" : undefined;
}

export class FaceTimeHelperSupervisor {
  readonly #states: Map<FaceTimeHelperTarget, HelperSupervisorTargetState>;
  readonly #timers = new Map<FaceTimeHelperTarget, ReturnType<typeof setTimeout>>();
  readonly #waiters = new Map<FaceTimeHelperTarget, Set<() => void>>();
  #injectionChain: Promise<void> = Promise.resolve();
  #started = false;
  #abortController = new AbortController();

  constructor(private readonly params: HelperSupervisorParams) {
    this.#states = new Map(
      FACETIME_HELPER_TARGETS.filter((target) =>
        existsSync(`/System/Applications/${target}.app`),
      ).map((target) => [
        target,
        {
          target,
          connected: false,
          attempts: 0,
          injecting: false,
          queued: false,
          retryScheduled: false,
          stale: false,
        },
      ]),
    );
  }

  start(): void {
    if (this.#started) {
      return;
    }
    this.#started = true;
    this.#abortController = new AbortController();
    this.#refreshConnections();
    for (const target of this.#states.keys()) {
      if (!this.#states.get(target)?.connected) {
        this.#schedule(target, 6_000);
      }
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#abortController.abort(new Error("FaceTime helper supervisor stopped"));
    this.#notifyWaiters();
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    await this.#injectionChain;
  }

  connected(bundleIdentifier: string): void {
    const target = targetForBundle(bundleIdentifier);
    if (!target) {
      return;
    }
    this.#refreshConnections();
    const state = this.#states.get(target);
    if (state) {
      state.connected = true;
      state.attempts = 0;
      state.stale = false;
      state.staleProcessId = undefined;
      state.lastError = undefined;
    }
    this.#cancelTimer(target);
    this.#notifyWaiters(target);
  }

  disconnected(bundleIdentifier: string): void {
    const target = targetForBundle(bundleIdentifier);
    if (!target) {
      return;
    }
    this.#refreshConnections();
    if (this.#started && !this.#states.get(target)?.connected) {
      this.#schedule(target, RETRY_DELAYS_MS[0]);
    }
  }

  stale(bundleIdentifier: string, processId: number): void {
    const target = targetForBundle(bundleIdentifier);
    const state = target ? this.#states.get(target) : undefined;
    if (!target || !state) {
      return;
    }
    const wasStale = state.stale;
    if (state.stale && state.staleProcessId === processId) {
      return;
    }
    state.connected = false;
    state.stale = true;
    state.staleProcessId = processId;
    state.lastError = `Restart ${target} to load the updated OpenClaw helper`;
    if (!wasStale) {
      this.params.logger.warn(`[facetime] ${state.lastError}`);
    }
    this.#scheduleStaleProcessCheck(target, processId);
    this.#notifyWaiters(target);
  }

  status(): FaceTimeHelperSupervisorStatus {
    this.#refreshConnections();
    return [...this.#states.values()].map((state) =>
      Object.assign({}, state, { retryScheduled: this.#timers.has(state.target) }),
    );
  }

  #refreshConnections(): void {
    const bundles = new Set(this.params.connectedBundles());
    for (const target of FACETIME_HELPER_TARGETS) {
      const state = this.#states.get(target);
      if (state) {
        state.connected = [...DIAL_BUNDLES].some((bundle) => bundles.has(bundle));
      }
    }
  }

  #cancelTimer(target: FaceTimeHelperTarget): void {
    const timer = this.#timers.get(target);
    if (timer) {
      clearTimeout(timer);
      this.#timers.delete(target);
    }
  }

  #schedule(target: FaceTimeHelperTarget, delayMs: number): void {
    this.#cancelTimer(target);
    const timer = setTimeout(() => {
      this.#timers.delete(target);
      this.#enqueueInjection(target);
    }, delayMs).unref();
    this.#timers.set(target, timer);
  }

  #scheduleStaleProcessCheck(target: FaceTimeHelperTarget, processId: number): void {
    this.#cancelTimer(target);
    const timer = setTimeout(() => {
      this.#timers.delete(target);
      if (!this.#started) {
        return;
      }
      const state = this.#states.get(target);
      if (!state?.stale || state.staleProcessId !== processId) {
        return;
      }
      let processAlive = true;
      try {
        process.kill(processId, 0);
      } catch (error) {
        processAlive = !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ESRCH"
        );
      }
      if (processAlive) {
        this.#scheduleStaleProcessCheck(target, processId);
        return;
      }
      state.stale = false;
      state.staleProcessId = undefined;
      state.attempts = 0;
      state.lastError = undefined;
      this.#schedule(target, 0);
    }, 2_000).unref();
    this.#timers.set(target, timer);
  }

  #enqueueInjection(target: FaceTimeHelperTarget): void {
    const state = this.#states.get(target);
    if (!state || state.queued || state.injecting) {
      return;
    }
    state.queued = true;
    const pending = this.#injectionChain.then(async () => {
      state.queued = false;
      if (this.#started) {
        await this.#inject(target);
      }
    });
    this.#injectionChain = pending.catch(() => undefined);
  }

  #notifyWaiters(target?: FaceTimeHelperTarget): void {
    const targets = target ? [target] : [...this.#waiters.keys()];
    for (const current of targets) {
      const waiters = this.#waiters.get(current);
      if (!waiters) {
        continue;
      }
      this.#waiters.delete(current);
      for (const wake of waiters) {
        wake();
      }
    }
  }

  async #waitForAuthenticatedConnection(target: FaceTimeHelperTarget): Promise<void> {
    this.#refreshConnections();
    const state = this.#states.get(target);
    if (!this.#started || !state || state.connected || state.stale) {
      return;
    }
    const signal = this.#abortController.signal;
    await new Promise<void>((done) => {
      let waiters = this.#waiters.get(target);
      if (!waiters) {
        waiters = new Set();
        this.#waiters.set(target, waiters);
      }
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        const current = this.#waiters.get(target);
        current?.delete(finish);
        if (current?.size === 0) {
          this.#waiters.delete(target);
        }
        done();
      };
      const timer = setTimeout(finish, 10_000);
      timer.unref();
      waiters.add(finish);
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener("abort", finish, { once: true });
    });
    if (!state.connected && !state.stale) {
      this.#refreshConnections();
    }
  }

  async #inject(target: FaceTimeHelperTarget): Promise<void> {
    if (!this.#started) {
      return;
    }
    this.#refreshConnections();
    const state = this.#states.get(target);
    if (!state || state.connected || state.injecting || state.stale) {
      return;
    }
    state.injecting = true;
    state.attempts += 1;
    const script = resolve(this.params.pluginRoot, "scripts", "inject-helper.sh");
    try {
      const result = await this.params.runCommandWithTimeout(
        ["/bin/bash", script, "--app", target],
        {
          timeoutMs: 120_000,
          signal: this.#abortController.signal,
          killProcessTree: true,
        },
      );
      if (!this.#started) {
        return;
      }
      if (result.code !== 0) {
        throw new Error(result.stderr || result.stdout || `exit ${result.code}`);
      }
      state.lastError = undefined;
      this.params.logger.info(`[facetime] injected helper into ${target}`);
      if (!state.connected && !state.stale) {
        await this.#waitForAuthenticatedConnection(target);
        if (!state.connected && !state.stale) {
          throw new Error(
            `${target} helper injection completed but no authenticated connection arrived`,
          );
        }
      }
    } catch (error) {
      if (this.#started) {
        state.lastError = formatErrorMessage(error);
        this.params.logger.warn(`[facetime] ${target} helper injection failed: ${state.lastError}`);
      }
    } finally {
      state.injecting = false;
    }
    if (!this.#started) {
      return;
    }
    this.#refreshConnections();
    if (!state.connected && !state.stale) {
      const retryIndex = Math.min(state.attempts - 1, RETRY_DELAYS_MS.length - 1);
      this.#schedule(target, RETRY_DELAYS_MS[retryIndex] ?? 60_000);
    }
  }
}
