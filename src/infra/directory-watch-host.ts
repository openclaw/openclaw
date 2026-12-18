import { spawn, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import {
  raiseChildOomScoreInBackground,
  shouldAdjustChildOomScore,
} from "../process/linux-oom-score-spawn.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "./runtime-worker-url.js";

type Listener = (event: string, filename?: string) => void;
export type DirectoryWatch = {
  openedRoot?: string;
  close(): void;
  on(event: "error", listener: (error: Error, pathUnavailable: boolean) => void): unknown;
};
type HostedWatch = EventEmitter & { path: string; recursive: boolean; openedRoot?: string };
type Host = {
  child: ChildProcessByStdio<Writable, Readable, null>;
  watches: Map<number, HostedWatch>;
  retired: number;
};

type WatchRequest = { id: number; path: string; recursive: boolean } | { id: number };
type WatchReply =
  | { id: number; event: string; filename?: string; root?: string }
  | { id: number; error: Error; pathUnavailable: boolean };

const state = resolveGlobalSingleton<{
  host?: Host;
  nextId: number;
  remote?: (path: string, listener: Listener, recursive: boolean) => DirectoryWatch;
}>(Symbol.for("openclaw.directoryWatchHost"), () => ({ nextId: 0 }));
const MAX_RETIRED_WATCHES = 64;

function reportWatchError(
  host: Host | undefined,
  watch: HostedWatch,
  error: unknown,
  pathUnavailable: boolean,
) {
  try {
    watch.emit("error", error, pathUnavailable);
  } finally {
    if (host && state.host === host && !host.watches.size) {
      state.host = undefined;
      host.child.stdin.end();
    }
  }
}

function startHost(): Host {
  const env = { ...process.env, NODE_OPTIONS: undefined };
  const child = spawn(
    process.execPath,
    [
      ...resolveRuntimeWorkerArgv(resolveRuntimeProcessEntrypointUrl("directoryWatchHost")),
      String(process.pid),
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
      env,
    },
  );
  if (shouldAdjustChildOomScore({ env })) {
    raiseChildOomScoreInBackground(child.pid);
  }
  const started: Host = { child, watches: new Map(), retired: 0 };
  let buffered = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (buffered + chunk).split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      // SAFETY: The dedicated host entry is the only writer and sends this shape.
      const message = JSON.parse(line) as {
        id: number;
        event?: string;
        filename?: string | null;
        root?: string;
      };
      const watch = started.watches.get(message.id);
      if (!watch) {
        continue;
      }
      if (message.event) {
        if (message.root) {
          watch.openedRoot = message.root;
        }
        watch.emit("change", message.event, message.filename ?? undefined);
      } else {
        started.watches.delete(message.id);
        reportWatchError(started, watch, new Error("Directory watch host lost the watch"), true);
      }
    }
  });
  const lost = () => {
    if (state.host === started) {
      state.host = undefined;
    }
    const watches = Array.from(started.watches.values());
    started.watches.clear();
    for (const watch of watches) {
      watch.emit("error", new Error("Directory watch host exited"), false);
    }
  };
  child.on("error", lost).on("exit", lost);
  child.stdin.on("error", () => {});
  child.unref();
  for (const stream of [child.stdin, child.stdout]) {
    // SAFETY: stdio "pipe" streams are net.Socket instances, which own unref().
    (stream as Partial<{ unref(): void }>).unref?.();
  }
  return started;
}

function register(target: Host, id: number, watch: HostedWatch): void {
  target.watches.set(id, watch);
  target.child.stdin.write(
    `${JSON.stringify({ id, path: watch.path, recursive: watch.recursive })}\n`,
  );
}

export function watchDirectory(
  directoryPath: string,
  listener: Listener,
  recursive = false,
): DirectoryWatch {
  if (state.remote) {
    return state.remote(directoryPath, listener, recursive);
  }
  const id = state.nextId++;
  const watch = Object.assign(new EventEmitter(), { path: directoryPath, recursive });
  watch.on("change", listener);
  try {
    register((state.host ??= startHost()), id, watch);
  } catch (error) {
    const host = state.host;
    host?.watches.delete(id);
    queueMicrotask(() => reportWatchError(host, watch, error, false));
  }
  return Object.assign(watch, {
    close() {
      watch.removeAllListeners("change");
      const current = state.host;
      if (!current?.watches.delete(id)) {
        return;
      }
      if (
        current.watches.size &&
        (process.platform !== "darwin" || ++current.retired < MAX_RETIRED_WATCHES)
      ) {
        current.child.stdin.write(`${JSON.stringify({ id })}\n`);
        return;
      }
      state.host = undefined;
      if (current.watches.size) {
        const next = (state.host = startHost());
        for (const [movedId, moved] of current.watches) {
          register(next, movedId, moved);
        }
        current.watches.clear();
      }
      current.child.stdin.end();
    },
  });
}

export function createDirectoryWatchChannel(): { port: MessagePort; close(): void } {
  const { port1, port2 } = new MessageChannel();
  const watches = new Map<number, DirectoryWatch>();
  const pending: WatchReply[] = [];
  const flush = () => {
    port1.postMessage(pending);
    pending.length = 0;
  };
  const post = (reply: WatchReply) => {
    if (!pending.length) {
      queueMicrotask(flush);
    }
    pending.push(reply);
  };
  const close = () => {
    for (const watch of watches.values()) {
      watch.close();
    }
    watches.clear();
    port1.close();
  };
  port1.on("close", close);
  port1.on("message", (request: WatchRequest) => {
    const { id } = request;
    if (!("path" in request)) {
      watches.get(id)?.close();
      watches.delete(id);
      return;
    }
    const watch = watchDirectory(
      request.path,
      (event, filename) => post({ id, event, filename, root: watch.openedRoot }),
      request.recursive,
    );
    watches.set(id, watch);
    watch.on("error", (error, pathUnavailable) => {
      watches.delete(id);
      post({ id, error, pathUnavailable });
    });
  });
  port1.unref();
  return { port: port2, close };
}

export function installDirectoryWatchPort(port: MessagePort): void {
  const watches = new Map<number, EventEmitter & { openedRoot?: string }>();
  let closed = false;
  const disconnected = () => new Error("Directory watch owner disconnected");
  port.on("message", (replies: WatchReply[]) => {
    for (const reply of replies) {
      const watch = watches.get(reply.id);
      if ("event" in reply) {
        if (watch && reply.root) {
          watch.openedRoot = reply.root;
        }
        watch?.emit("change", reply.event, reply.filename);
      } else {
        watches.delete(reply.id);
        watch?.emit("error", reply.error, reply.pathUnavailable);
      }
    }
  });
  port.on("close", () => {
    closed = true;
    const pending = [...watches.values()];
    watches.clear();
    for (const watch of pending) {
      watch.emit("error", disconnected(), false);
    }
  });
  port.unref();
  state.remote = (path, listener, recursive) => {
    const id = state.nextId++;
    const watch: EventEmitter & { openedRoot?: string } = new EventEmitter().on("change", listener);
    if (closed) {
      queueMicrotask(() => watch.emit("error", disconnected(), false));
    } else {
      watches.set(id, watch);
      port.postMessage({ id, path, recursive } satisfies WatchRequest);
    }
    return Object.assign(watch, {
      close() {
        if (watches.delete(id)) {
          port.postMessage({ id } satisfies WatchRequest);
        }
      },
    });
  };
}
