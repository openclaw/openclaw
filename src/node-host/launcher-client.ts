import type { EventEmitter } from "node:events";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const CHANNEL_MARKER = Symbol.for("openclaw.node-host.launcher-channel");
const CHILD_MARKER = Symbol.for("openclaw.node-host.launcher-child");
const MANAGED_STATE_MARKER = Symbol.for("openclaw.node-host.managed-state-path");

type LauncherChannel = EventEmitter & {
  connected: boolean;
  send(message: object, callback: (error?: Error | null) => void): void;
  ref(): void;
  unref(): void;
};

function launcherChannel(): LauncherChannel | undefined {
  // SAFETY: node-host-launcher.mjs sets this process symbol to a LauncherMessageChannel for pipe children.
  return Reflect.get(process, CHANNEL_MARKER) as LauncherChannel | undefined;
}

export function watchNodeHostParentStdin(onClose: () => void): () => void {
  const input = process.stdin;
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  };
  input.once("end", close);
  input.once("error", close);
  input.once("close", close);
  input.resume();
  if (input.readableEnded || input.destroyed) {
    queueMicrotask(close);
  }
  return () => {
    closed = true;
    input.off("end", close);
    input.off("error", close);
    input.off("close", close);
    input.pause();
  };
}

export function isNodeHostLauncherChild(): boolean {
  return (
    Reflect.get(process, CHILD_MARKER) === true &&
    (launcherChannel()?.connected ?? process.connected)
  );
}

export function getManagedNodeHostStatePath(): string | undefined {
  if (!isNodeHostLauncherChild()) {
    return undefined;
  }
  const path: unknown = Reflect.get(process, MANAGED_STATE_MARKER);
  return typeof path === "string" ? path : undefined;
}

function sendLauncherMessage(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = launcherChannel() ?? process;
    if (!isNodeHostLauncherChild() || !target.send) {
      reject(new Error("The node runtime has no connected update supervisor."));
      return;
    }
    target.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

export async function notifyNodeHostLauncherReady(version: string): Promise<void> {
  if (isNodeHostLauncherChild()) {
    await sendLauncherMessage({ type: "openclaw.node.ready", version });
  }
}

export async function setNodeHostLauncherRestartArguments(argv: string[]): Promise<void> {
  if (isNodeHostLauncherChild()) {
    await sendLauncherMessage({ type: "openclaw.node.restart-args", argv });
  }
}

export function requestNodeHostLauncherBootstrap(params: {
  execArgv: string[];
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  return requestLauncherReply(
    { type: "openclaw.node.bootstrap", ...params },
    "openclaw.node.bootstrap-result",
  );
}

export function requestNodeHostLauncherRestart(params: {
  runtimeRoot: string;
  version: string;
  /** Set for an explicit update, which skips the launcher's 12-hour restart interval. */
  requestId?: string;
}): Promise<void> {
  return requestLauncherReply(
    { type: "openclaw.node.restart", ...params },
    "openclaw.node.restart-result",
  );
}

export type NodeUpdateOutcome = { requestId: string; version: string; error?: string };

/** The launcher sends this once, to the process that connects after an explicit update. */
export function onNodeHostLauncherUpdateOutcome(
  listener: (outcome: NodeUpdateOutcome) => void,
): void {
  const target: EventEmitter = launcherChannel() ?? process;
  target.on("message", (message: unknown) => {
    if (
      isRecord(message) &&
      message.type === "openclaw.node.update-outcome" &&
      typeof message.requestId === "string" &&
      typeof message.version === "string"
    ) {
      listener({
        requestId: message.requestId,
        version: message.version,
        ...(typeof message.error === "string" ? { error: message.error } : {}),
      });
    }
  });
}

function requestLauncherReply(request: object, responseType: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = launcherChannel();
    const target: EventEmitter = channel ?? process;
    const cleanup = () => {
      clearTimeout(timer);
      target.off("message", onMessage);
      target.off("disconnect", onDisconnect);
      (channel ?? process.channel)?.unref();
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onDisconnect = () => fail(new Error("The node update supervisor disconnected."));
    const onMessage = (message: unknown) => {
      if (
        !message ||
        typeof message !== "object" ||
        !("type" in message) ||
        message.type !== responseType
      ) {
        return;
      }
      cleanup();
      if ("ok" in message && message.ok === true) {
        resolve();
      } else {
        reject(
          new Error(
            "error" in message && typeof message.error === "string"
              ? message.error
              : "The node update supervisor rejected the restart.",
          ),
        );
      }
    };
    const timer = setTimeout(
      () => fail(new Error("The node update supervisor did not acknowledge the restart.")),
      resolveTimeoutMs("node-host.launcher-client", 30_000),
    );
    target.on("message", onMessage);
    target.once("disconnect", onDisconnect);
    (channel ?? process.channel)?.ref();
    void sendLauncherMessage(request).catch(fail);
  });
}
