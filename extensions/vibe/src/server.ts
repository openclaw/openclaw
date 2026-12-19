import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const VIBE_PROTOCOL_VERSION = 1;

export class VibeRpcError extends Error {
  constructor(
    readonly code: unknown,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "VibeRpcError";
  }
}

class VibeChannelClosedError extends Error {
  constructor(message = "Vibe channel closed") {
    super(message);
    this.name = "VibeChannelClosedError";
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Notification = { method: string; params: Record<string, unknown> };
type RequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

class Channel {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(notification: Notification) => void>();
  private handler: RequestHandler | undefined;
  private open = true;
  private resolveClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(private readonly write: (message: unknown) => void) {}
  isOpen() {
    return this.open;
  }

  request(method: string, params: unknown, signal?: AbortSignal) {
    if (!this.open) {
      return Promise.reject(new VibeChannelClosedError());
    }
    signal?.throwIfAborted();
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Vibe request aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(isRecord(value) ? value : {});
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    if (this.open) {
      this.send({ jsonrpc: "2.0", method, params });
    }
  }

  onNotification(listener: (notification: Notification) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setRequestHandler(handler: RequestHandler | undefined) {
    this.handler = handler;
  }

  receive(message: unknown) {
    if (!isRecord(message)) {
      return;
    }
    const method = typeof message.method === "string" ? message.method : undefined;
    const params = isRecord(message.params) ? message.params : {};
    if (method && message.id !== undefined) {
      void this.answer(message.id, method, params);
      return;
    }
    if (method) {
      for (const listener of this.listeners) {
        listener({ method, params });
      }
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (!pending) {
      return;
    }
    if (isRecord(message.error)) {
      const error = message.error;
      pending.reject(
        new VibeRpcError(
          error.code,
          typeof error.message === "string" ? error.message : "Vibe request failed",
          error.data,
        ),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  shutdown(reason: Error) {
    if (!this.open) {
      return;
    }
    this.open = false;
    for (const pending of this.pending.values()) {
      pending.reject(reason);
    }
    this.pending.clear();
    this.handler = undefined;
    this.listeners.clear();
    this.resolveClosed();
  }

  private async answer(id: unknown, method: string, params: Record<string, unknown>) {
    try {
      if (!this.handler) {
        throw new Error(`No handler for ${method}`);
      }
      const result = await this.handler(method, params);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.send({
        jsonrpc: "2.0",
        id,
        error: {
          code: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private send(message: unknown) {
    if (this.open) {
      this.write(message);
    }
  }
}

type VibeServerOptions = {
  binaryPath: string;
  pluginRoot: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export class VibeServer {
  private readonly child: ChildProcessWithoutNullStreams;
  readonly channel = new Channel((message) => this.write(message));
  private exitError: Error | undefined;
  readonly stderrTail: string[] = [];
  readonly exited: Promise<void>;

  constructor(options: VibeServerOptions) {
    this.child = spawn(
      options.binaryPath,
      ["--additional-builtin-plugin-root", options.pluginRoot],
      { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true },
    );
    this.exited = new Promise<void>((resolve) => {
      const finish = (error: Error) => {
        if (!this.exitError) {
          this.exitError = error;
          this.channel.shutdown(error);
        }
        resolve();
      };
      this.child.once("error", (error) =>
        finish(new Error(`Cannot start ${options.binaryPath}: ${error.message}`, { cause: error })),
      );
      this.child.once("exit", (code, signal) =>
        finish(
          new VibeChannelClosedError(
            `vibe-app-server exited (${signal ?? `code ${String(code)}`})${
              this.stderrTail.length ? `: ${this.stderrTail.slice(-3).join(" | ")}` : ""
            }`,
          ),
        ),
      );
    });
    this.child.stdin.on("error", () => undefined);
    createInterface({ input: this.child.stdout }).on("line", (line) => this.receive(line));
    createInterface({ input: this.child.stderr }).on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) {
        this.stderrTail.shift();
      }
    });
  }

  kill() {
    if (!this.exitError && this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, "SIGKILL");
      } catch {
        this.child.kill("SIGKILL");
      }
    }
  }

  async dispose(graceMs: number) {
    if (!this.exitError) {
      this.child.stdin.end();
      const kill = setTimeout(() => this.kill(), graceMs);
      kill.unref();
      await this.exited;
      clearTimeout(kill);
    }
  }

  private write(frame: unknown) {
    if (!this.exitError && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
  }

  private receive(line: string) {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    this.channel.receive(frame);
  }
}

export type VibeClientTool = {
  namespace: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: null;
};

export async function initializeChannel(
  channel: Channel,
  options: {
    version: string;
    pluginRoot: string;
    tools: VibeClientTool[];
    signal?: AbortSignal;
  },
) {
  const result = await channel.request(
    "initialize",
    {
      clientInfo: { name: "openclaw", version: options.version, entrypoint: "programmatic" },
      capabilities: {
        callbackKinds: ["approval"],
        ...(options.tools.length
          ? {
              clientTools: ["tools/call"],
              agentPlugins: [{ name: "openclaw", root: options.pluginRoot }],
              clientToolDefinitions: options.tools,
            }
          : {}),
      },
    },
    options.signal,
  );
  if (result.protocolVersion !== VIBE_PROTOCOL_VERSION) {
    const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : {};
    throw new Error(
      `Mistral Vibe ${typeof serverInfo.version === "string" ? serverInfo.version : "(unknown version)"} speaks app-server protocol ${
        typeof result.protocolVersion === "number" ? result.protocolVersion : "(none)"
      }; OpenClaw requires protocol ${VIBE_PROTOCOL_VERSION}. Update Mistral Vibe.`,
    );
  }
  channel.notify("initialized", {});
  return result;
}
