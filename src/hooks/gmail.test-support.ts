import { EventEmitter } from "node:events";
import { vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OwnedStdioProcess } from "../process/owned-stdio.js";
import type { ProcessExtinctionResult } from "../process/supervisor/types.js";

export const commandSuccess = {
  code: 0,
  stdout: "",
  stderr: "",
  signal: null,
  termination: "exit" as const,
};

export function gogServeSchema(envFlags = ["token-env", "hook-token-env"]) {
  return {
    schema_version: 1,
    command: {
      type: "command",
      name: "serve",
      flags: ["token", "hook-token", ...envFlags].map((name) => ({ name, type: "string" })),
    },
  };
}
export const gogSchemaSuccess = { ...commandSuccess, stdout: JSON.stringify(gogServeSchema()) };

export function commandGate(abortCode?: number | null) {
  const result = createDeferred<{ code: number | null; stdout: string; stderr: string }>();
  let signal: AbortSignal | undefined;
  return {
    ...result,
    get signal() {
      return signal;
    },
    run: (options: { signal?: AbortSignal }) => {
      signal = options.signal;
      if (abortCode !== undefined) {
        const aborted = { code: abortCode, stdout: "", stderr: abortCode === 0 ? "" : "aborted" };
        signal?.addEventListener("abort", () => result.resolve(aborted), { once: true });
      }
      return result.promise;
    },
  };
}

export function createGmailConfig(
  account = "me@example.com",
  renewEveryMinutes?: number,
  tailscale?: { mode: "off" | "serve" },
): OpenClawConfig {
  return {
    hooks: {
      enabled: true,
      token: "hook-token",
      gmail: {
        account,
        topic: "projects/demo/topics/gmail",
        pushToken: "push-token",
        renewEveryMinutes,
        tailscale,
      },
    },
  };
}

export class WatcherChild implements OwnedStdioProcess {
  alive = true;
  readonly supportsRawOutput = true;
  private readonly events = new EventEmitter();
  private readonly root = createDeferred<Awaited<ReturnType<OwnedStdioProcess["wait"]>>>();
  private readonly tree = createDeferred<ProcessExtinctionResult>();
  readonly wait = () => this.root.promise;
  readonly waitForExtinction = () => this.tree.promise;
  readonly dispose = vi.fn();
  readonly kill = vi.fn((signal: NodeJS.Signals = "SIGTERM") => this.exit(null, signal));
  constructor(readonly pid: number) {}
  onStdout = (listener: (chunk: string) => void) => void this.events.on("stdout", listener);
  onStderr = (listener: (chunk: string) => void) => void this.events.on("stderr", listener);
  onExit: OwnedStdioProcess["onExit"] = (listener) => void this.events.on("exit", listener);
  onError: OwnedStdioProcess["onError"] = (listener) => void this.events.on("failure", listener);
  writeStderr(chunk: string) {
    this.events.emit("stderr", chunk);
  }
  fail(error: Error, source: Parameters<Parameters<OwnedStdioProcess["onError"]>[0]>[1]) {
    this.events.emit("failure", error, source);
  }
  exitRoot(code: number | null = 1, signal: NodeJS.Signals | null = null) {
    this.alive = false;
    this.events.emit("exit", code, signal);
  }
  exit(
    code: number | null = 1,
    signal: NodeJS.Signals | null = null,
    cleanup?: ProcessExtinctionResult,
  ) {
    this.exitRoot(code, signal);
    this.root.resolve({ code, signal });
    this.tree.resolve(cleanup);
  }
  loseCleanup(error: Error) {
    this.root.reject(error);
    this.tree.reject(error);
  }
}
