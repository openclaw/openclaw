import { createHash } from "node:crypto";
import {
  createOwnedStdioProcess,
  closeOwnedStdioProcess,
  type OwnedStdioProcess,
} from "openclaw/plugin-sdk/process-runtime";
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
type EventCursor = { sessionId: string; applied: number; latest: number };
type RequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

class Channel {
  sessionId?: string;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(notification: Notification) => void>();
  private handler: RequestHandler | undefined;
  private open = true;
  private sequence?: EventCursor;
  private recovery?: Promise<void>;
  private resolveClosed!: (error: Error) => void;
  readonly closed = new Promise<Error>((resolve) => {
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
          if ((method === "session/start" || method === "session/resume") && isRecord(value)) {
            const state = value.state;
            if (
              isRecord(state) &&
              isRecord(state.session) &&
              typeof state.session.id === "string"
            ) {
              this.sessionId = state.session.id;
              if (typeof state.eventId === "number" && Number.isSafeInteger(state.eventId)) {
                this.sequence = {
                  sessionId: state.session.id,
                  applied: state.eventId,
                  latest: state.eventId,
                };
              }
            }
          }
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
    if (!this.open || !isRecord(message)) {
      return;
    }
    const method = typeof message.method === "string" ? message.method : undefined;
    const params = isRecord(message.params) ? message.params : {};
    if (method && message.id !== undefined) {
      void this.answer(message.id, method, params);
      return;
    }
    if (method) {
      this.receiveEvent(method, params);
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

  shutdown(reason: Error = new VibeChannelClosedError()) {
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
    this.resolveClosed(reason);
  }

  private emit(method: string, params: Record<string, unknown>) {
    for (const listener of this.listeners) {
      listener({ method, params });
    }
  }

  private receiveEvent(method: string, params: Record<string, unknown>) {
    const cursor = this.sequence;
    const id = params.eventId;
    if (!cursor || params.sessionId !== cursor.sessionId || typeof id !== "number" || id === 0) {
      this.emit(method, params);
      return;
    }
    if (id <= cursor.applied) {
      return;
    }
    cursor.latest = Math.max(cursor.latest, id);
    if (!this.recovery && id === cursor.applied + 1) {
      cursor.applied = id;
      this.emit(method, params);
      return;
    }
    this.recovery ??= this.replay(cursor).catch(() => {
      this.shutdown(
        new VibeChannelClosedError(
          "Cannot recover missing Vibe events. Check tool results before retrying.",
        ),
      );
    });
  }

  private async replay(cursor: EventCursor) {
    const signal = AbortSignal.timeout(5000);
    while (this.open && cursor.applied < cursor.latest) {
      const { events } = await this.request(
        "events/read",
        { afterEventId: cursor.applied },
        signal,
      );
      if (!Array.isArray(events) || !events.length) {
        throw new Error("Missing event batch");
      }
      for (const event of events) {
        if (!this.open) {
          return;
        }
        if (
          !isRecord(event) ||
          event.sessionId !== cursor.sessionId ||
          event.eventId !== cursor.applied + 1 ||
          typeof event.method !== "string" ||
          !isRecord(event.params) ||
          event.params.sessionId !== cursor.sessionId ||
          event.params.eventId !== event.eventId
        ) {
          throw new Error("Invalid Vibe event sequence");
        }
        cursor.applied++;
        this.emit(event.method, event.params);
      }
    }
    this.recovery = undefined;
  }

  private async answer(id: unknown, method: string, params: Record<string, unknown>) {
    try {
      if (this.recovery) {
        await this.recovery;
      }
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

function lines(receive: (line: string) => void) {
  let tail = "";
  return (chunk: string) => {
    const parts = (tail + chunk).split("\n");
    tail = parts.pop() ?? "";
    for (const part of parts) {
      receive(part);
    }
  };
}

export type VibeConnection = {
  channel: Channel;
  released: Promise<void>;
};

export function createVibeServerPool(graceMs: number) {
  const processes = new Map<string, Promise<VibeProcess>>();
  return async (options: VibeServerOptions, scope: string): Promise<VibeConnection> => {
    const key = createHash("sha256")
      .update(JSON.stringify([scope, options]))
      .digest("hex");
    let starting = processes.get(key);
    if (!starting) {
      const retire = () => {
        if (processes.get(key) === starting) {
          processes.delete(key);
        }
      };
      starting = VibeProcess.start(options, graceMs, retire);
      processes.set(key, starting);
      void starting.catch(retire);
    }
    return (await starting).connect();
  };
}

class VibeProcess {
  private nextId = 1;
  private readonly channels = new Map<string, { channel: Channel; acknowledge: () => void }>();
  private closing?: Promise<unknown>;

  static async start(options: VibeServerOptions, graceMs: number, retire: () => void) {
    const child = await createOwnedStdioProcess({
      argv: [
        options.binaryPath,
        "--multiplex",
        "--additional-builtin-plugin-root",
        options.pluginRoot,
      ],
      cwd: options.cwd,
      env: options.env,
      exactEnv: true,
      terminateOnHostLoss: true,
    });
    return new VibeProcess(child, graceMs, retire);
  }

  private constructor(
    private readonly child: OwnedStdioProcess,
    private readonly graceMs: number,
    private readonly retire: () => void,
  ) {
    child.onStdout(lines((line) => this.receive(line)));
    child.onStderr(() => {});
    child.onError((error) => this.stop(error));
    child.onExit((code, signal) =>
      this.stop(
        new VibeChannelClosedError(`vibe-app-server exited (${signal ?? `code ${String(code)}`})`),
      ),
    );
  }

  connect(): VibeConnection {
    if (this.closing) {
      throw new VibeChannelClosedError();
    }
    const channelId = String(this.nextId++);
    const channel = new Channel((message) => this.write(channelId, message));
    const { promise, resolve } = Promise.withResolvers<void>();
    this.channels.set(channelId, { channel, acknowledge: resolve });
    const released = channel.closed.then(async () => {
      if (this.channels.size === 1 && this.channels.has(channelId)) {
        this.stop();
      } else if (this.channels.has(channelId) && !this.closing) {
        const timer = setTimeout(
          () =>
            this.stop(
              new VibeChannelClosedError(
                "Vibe failed to close a session. Restarting the shared server.",
              ),
            ),
          this.graceMs,
        );
        timer.unref();
        this.write(
          channelId,
          channel.sessionId
            ? {
                jsonrpc: "2.0",
                id: 0,
                method: "session/stop",
                params: { sessionId: channel.sessionId },
              }
            : null,
        );
        await promise;
        clearTimeout(timer);
      }
      await this.closing;
    });
    return { channel, released };
  }

  private write(channelId: string, message: unknown) {
    this.child.stdin?.write(JSON.stringify({ channelId, message }) + "\n", (error) => {
      if (error) {
        this.stop(error);
      }
    });
  }

  private stop(error?: Error) {
    if (this.closing) {
      return;
    }
    this.retire();
    this.closing = closeOwnedStdioProcess(
      this.child,
      error ? { force: true } : { graceMs: this.graceMs },
    );
    for (const { channel, acknowledge } of this.channels.values()) {
      channel.shutdown(error);
      acknowledge();
    }
    this.channels.clear();
  }

  private receive(line: string) {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.stop(new VibeChannelClosedError("Invalid Vibe multiplex frame."));
      return;
    }
    if (
      !isRecord(frame) ||
      typeof frame.channelId !== "string" ||
      !(frame.message === null || isRecord(frame.message))
    ) {
      this.stop(
        new VibeChannelClosedError("Expected multiplexed Vibe output. Update Mistral Vibe."),
      );
      return;
    }
    const connection = this.channels.get(frame.channelId);
    if (!connection) {
      return;
    }
    if (frame.message !== null) {
      connection.channel.receive(frame.message);
      return;
    }
    this.channels.delete(frame.channelId);
    connection.channel.shutdown(
      new VibeChannelClosedError(frame.error ? "Vibe session failed." : "Vibe channel closed"),
    );
    connection.acknowledge();
    if (!this.channels.size) {
      this.stop();
    }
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
