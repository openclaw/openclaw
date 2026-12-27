import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  captureChannelReadAuthority,
  captureEffectAuthority,
} from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { recoverIMessageBridge } from "./bridge-recovery.js";
import { expandIMessageUserPath } from "./cli-path.js";
import { DEFAULT_IMESSAGE_PROBE_TIMEOUT_MS } from "./constants.js";
import { invalidateCachedIMessagePrivateApiStatus } from "./private-api-status.js";
import {
  describeIMessageAutomationFailure,
  normalizeIMessageFullDiskAccessError,
} from "./process-diagnostics.js";

const IMSG_APPLE_FRAMEWORK_STDERR_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ imsg\[\d+:\d+\] )?Could not fetch group for change type \d+ with identifier [^:]+:ABGroup, making it a delete change type\.$/u;

type IMessageRpcError = {
  code?: number;
  message?: string;
  data?: unknown;
};

type IMessageRpcResponse<T> = {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: IMessageRpcError;
  method?: string;
  params?: unknown;
};

type IMessageRpcNotification = {
  method: string;
  params?: unknown;
};

type IMessageRpcClientOptions = {
  timeouts?: OpenClawConfig["timeouts"];
  cliPath?: string;
  dbPath?: string;
  remoteHost?: string;
  runtime?: RuntimeEnv;
  onNotification?: (msg: IMessageRpcNotification) => void;
};

export class IMessageRpcRequestError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "IMessageRpcRequestError";
  }
}

function isIMessageBridgeStall(error: unknown): boolean {
  if (error instanceof IMessageRpcRequestError && isRecord(error.data)) {
    const { transport, detail } = error.data;
    if (
      transport === "bridge_v2" &&
      typeof detail === "string" &&
      detail.startsWith("The bridge response deadline expired.")
    ) {
      return true;
    }
  }
  return error instanceof Error && error.message.includes("Timed out waiting for response");
}

const BRIDGE_STALL_GUIDANCE =
  "The imsg private API bridge stopped responding. Run `imsg launch` to re-inject the dylib, " +
  "then `openclaw channels status --probe` to refresh capability detection.";

function describeIMessageBridgeStall(error: unknown): unknown {
  if (error instanceof IMessageRpcRequestError) {
    return new IMessageRpcRequestError(
      `${error.message} ${BRIDGE_STALL_GUIDANCE}`,
      error.code,
      error.data,
    );
  }
  if (error instanceof Error) {
    return new Error(`${error.message} ${BRIDGE_STALL_GUIDANCE}`, { cause: error });
  }
  return error;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

const IMESSAGE_RPC_CLOSE_GRACE_MS = 500;

function isTestEnv(): boolean {
  if (process.env.NODE_ENV === "test") {
    return true;
  }
  const vitest = normalizeLowercaseStringOrEmpty(process.env.VITEST);
  return Boolean(vitest);
}

function createLfLineFramer(onLine: (line: string) => void): {
  write(chunk: Buffer | string): void;
  flush(): void;
} {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return {
    write(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        onLine(line);
        newlineIndex = buffer.indexOf("\n");
      }
    },
    flush() {
      buffer += decoder.end();
      if (!buffer) {
        return;
      }
      const line = buffer;
      buffer = "";
      onLine(line);
    },
  };
}

export class IMessageRpcClient {
  private readonly cfg?: Pick<OpenClawConfig, "timeouts">;
  private readonly cliPath: string;
  private readonly configuredCliPath: string;
  private readonly dbPath?: string;
  private readonly remoteHost?: string;
  private readonly runtime?: RuntimeEnv;
  private readonly onNotification?: (msg: IMessageRpcNotification) => void;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly terminal: Promise<Error>;
  private terminalResolve: ((error: Error) => void) | null = null;
  private readonly reaped: Promise<void>;
  private reapedResolve: (() => void) | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly stdoutFramer = createLfLineFramer((line) => this.handleStdoutLine(line));
  private readonly stderrFramer = createLfLineFramer((line) => this.handleStderrLine(line));
  private nextId = 1;
  private publicProcessError: string | null = null;

  constructor(opts: IMessageRpcClientOptions = {}) {
    this.cfg = "timeouts" in opts ? { timeouts: opts.timeouts } : undefined;
    this.configuredCliPath = opts.cliPath?.trim() || "imsg";
    this.cliPath = expandIMessageUserPath(this.configuredCliPath);
    const dbPath = opts.dbPath?.trim();
    this.remoteHost = opts.remoteHost?.trim();
    this.dbPath = dbPath ? (this.remoteHost ? dbPath : resolveUserPath(dbPath)) : undefined;
    this.runtime = opts.runtime;
    this.onNotification = opts.onNotification;
    this.terminal = new Promise((resolve) => {
      this.terminalResolve = resolve;
    });
    this.reaped = new Promise((resolve) => {
      this.reapedResolve = resolve;
    });
  }

  async start(): Promise<void> {
    if (this.child) {
      return;
    }
    if (isTestEnv()) {
      throw new Error("Refusing to start imsg rpc in test environment; mock iMessage RPC client");
    }
    const args = ["rpc", "--json"];
    if (this.dbPath) {
      args.push("--db", this.dbPath);
    }
    const child = spawn(this.cliPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    for (const [stream, framer] of [
      [child.stdout, this.stdoutFramer],
      [child.stderr, this.stderrFramer],
    ] as const) {
      stream.on("data", (chunk) => {
        if (this.child === child) {
          framer.write(chunk);
        }
      });
    }

    const failFromProcessError = (err: unknown) => this.failTransport(err, child);
    child.on("error", failFromProcessError);
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on("error", failFromProcessError);
      stream.once("close", () => {
        const error = stream.errored;
        if (error) {
          failFromProcessError(error);
        }
      });
    }

    child.on("close", (code, signal) => {
      if (this.child === child) {
        this.stdoutFramer.flush();
        this.stderrFramer.flush();
        this.child = null;
      }
      this.finish(this.buildCloseError(code, signal));
      const resolve = this.reapedResolve;
      this.reapedResolve = null;
      resolve?.();
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return await this.stopPromise;
    }
    const child = this.child;
    if (!child) {
      return;
    }
    this.stopPromise = this.stopChild(child);
    return await this.stopPromise;
  }

  async waitForClose(): Promise<void> {
    const error = await this.terminal;
    throw error;
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; assertCurrent?: () => void },
  ): Promise<T> {
    const child = this.child;
    const stdin = child?.stdin;
    const assertReadAuthority = captureChannelReadAuthority();
    return captureEffectAuthority().initiate(() => {
      if (child !== this.child || stdin !== this.child?.stdin) {
        throw new Error("imsg rpc process changed before request initiation");
      }
      assertReadAuthority?.();
      opts?.assertCurrent?.();
      return this.initiateRequest<T>(method, params, opts);
    });
  }

  private async initiateRequest<T>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (!this.child || !this.child.stdin) {
      throw new Error("imsg rpc not running");
    }
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      params: params ?? {},
    };
    const line = `${JSON.stringify(payload)}\n`;
    const timeoutMs =
      opts?.timeoutMs ??
      resolveTimeoutMs("plugin.imessage.rpc", DEFAULT_IMESSAGE_PROBE_TIMEOUT_MS, this.cfg);

    const key = String(id);
    const pendingResponse = new Promise<T>((resolve, reject) => {
      this.pending.set(key, {
        resolve: (value) => resolve(value as T),
        reject,
      });
    });
    const response =
      timeoutMs > 0
        ? raceWithTimeout(pendingResponse, timeoutMs, () => {
            this.pending.delete(key);
            throw new Error(`imsg rpc timeout (${method})`);
          })
        : pendingResponse;

    try {
      this.child.stdin.write(line, (err) => {
        if (err) {
          this.failTransport(err, this.child);
        }
      });
    } catch (err) {
      this.failTransport(err, this.child);
    }
    try {
      return await response;
    } catch (err) {
      if (isIMessageBridgeStall(err)) {
        invalidateCachedIMessagePrivateApiStatus(this.configuredCliPath);
        try {
          await recoverIMessageBridge(this.configuredCliPath, this.cfg);
        } catch (recoveryError) {
          this.runtime?.error?.(
            normalizeIMessageFullDiskAccessError(formatErrorMessage(recoveryError)) ??
              `imessage: automatic bridge recovery failed. ${BRIDGE_STALL_GUIDANCE}`,
          );
        }
        throw describeIMessageBridgeStall(err);
      }
      throw err;
    }
  }

  private async stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      child.stdin.end();
    } catch (err) {
      this.failTransport(err, child);
    }
    const closeGraceMs = resolveTimeoutMs(
      "plugin.imessage.rpc-close-grace",
      IMESSAGE_RPC_CLOSE_GRACE_MS,
      this.cfg,
    );
    if (await this.waitForReap(closeGraceMs)) {
      return;
    }
    this.signalChild(child, "SIGTERM");
    if (await this.waitForReap(closeGraceMs)) {
      return;
    }
    this.signalChild(child, "SIGKILL");
    if (!(await this.waitForReap(closeGraceMs))) {
      throw new Error("imsg rpc did not exit after SIGKILL");
    }
  }

  private async waitForReap(timeoutMs: number): Promise<boolean> {
    if (!this.reapedResolve) {
      return true;
    }
    return await raceWithTimeout(
      this.reaped.then(() => true),
      timeoutMs,
      () => false,
    );
  }

  private signalChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
    try {
      child.kill(signal);
    } catch {}
  }

  private failTransport(err: unknown, child: ChildProcessWithoutNullStreams | null): void {
    if (!this.finish(err instanceof Error ? err : new Error(String(err)))) {
      return;
    }
    if (child) {
      this.signalChild(child, "SIGTERM");
    }
  }

  private handleStdoutLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    this.handleLine(trimmed);
  }

  private handleStderrLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    this.recordProcessDiagnostic(trimmed);
    if (IMSG_APPLE_FRAMEWORK_STDERR_PATTERN.test(trimmed)) {
      return;
    }
    this.runtime?.error?.(
      normalizeIMessageFullDiskAccessError(trimmed) ?? "imsg rpc: stderr diagnostic received",
    );
  }

  private handleLine(line: string) {
    let parsed: IMessageRpcResponse<unknown>;
    try {
      parsed = JSON.parse(line) as IMessageRpcResponse<unknown>;
    } catch {
      this.recordProcessDiagnostic(line);
      this.runtime?.error?.("imsg rpc: failed to parse JSON response");
      return;
    }

    if (parsed.id !== undefined && parsed.id !== null) {
      const key = String(parsed.id);
      const pending = this.pending.get(key);
      if (!pending) {
        return;
      }
      this.pending.delete(key);

      if (parsed.error) {
        const baseMessage = parsed.error.message ?? "imsg rpc error";
        const details = parsed.error.data;
        const code = parsed.error.code;
        const suffixes = [] as string[];
        if (typeof code === "number") {
          suffixes.push(`code=${code}`);
        }
        if (details !== undefined) {
          const detailText =
            typeof details === "string" ? details : JSON.stringify(details, null, 2);
          if (detailText) {
            suffixes.push(detailText);
          }
        }
        const msg = suffixes.length > 0 ? `${baseMessage}: ${suffixes.join(" ")}` : baseMessage;
        const guidance = describeIMessageAutomationFailure(details, this.remoteHost);
        pending.reject(
          new IMessageRpcRequestError(
            guidance ? `${msg} ${guidance}` : msg,
            typeof code === "number" ? code : undefined,
            details,
          ),
        );
        return;
      }
      pending.resolve(parsed.result);
      return;
    }

    if (parsed.method) {
      this.onNotification?.({
        method: parsed.method,
        params: parsed.params,
      });
    }
  }

  private recordProcessDiagnostic(line: string): void {
    this.publicProcessError ??= normalizeIMessageFullDiskAccessError(line) ?? null;
  }

  private buildCloseError(code: number | null, signal: NodeJS.Signals | null): Error {
    if (this.publicProcessError) {
      return new Error(this.publicProcessError);
    }
    if (code !== 0 && code !== null) {
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      return new Error(`imsg rpc exited (${reason})`);
    }
    return new Error("imsg rpc closed");
  }

  private finish(err: Error): boolean {
    const resolve = this.terminalResolve;
    if (!resolve) {
      return false;
    }
    this.terminalResolve = null;
    for (const [key, pending] of this.pending.entries()) {
      pending.reject(err);
      this.pending.delete(key);
    }
    resolve(err);
    return true;
  }
}

export async function createIMessageRpcClient(
  opts: IMessageRpcClientOptions = {},
): Promise<IMessageRpcClient> {
  const client = new IMessageRpcClient(opts);
  await client.start();
  return client;
}
