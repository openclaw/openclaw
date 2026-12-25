import type { ChildProcess } from "node:child_process";
import type { NodeWorkerCleanupBinding } from "../../node-host/node-worker-launch-receipt.js";
import type { ProcessExecutionIntent } from "../linux-exec-cgroup.js";
import type { BrokerError } from "../spawn-broker/protocol.js";
import type { ReleasedProcess } from "./types.js";

export type ServiceChildStart = {
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  type: "start" | "prepare";
  generation: string;
  command: string;
  args: string[];
  argv0?: string;
  sandboxTransport?: true;
  cwd?: string;
  env?: Record<string, string>;
  stdinMode: "inherit" | "pipe-open" | "pipe-closed";
  secretFd?: number;
  terminateOnHostLoss?: true;
  detachedPayload?: true;
  controlFd?: number;
  lineageFd?: number;
  parentLineageFds?: number[];
  acknowledgeClosing?: true;
  windowsShellCommand?: string;
  releaseOnRootExit?: true;
  treeOwnership?: "linux-subreaper";
  retainNativeCustody?: true;
  nativeProcessOwner?: string;
} & (
  | { ownedWorker: true; cleanupBinding: NodeWorkerCleanupBinding }
  | { ownedWorker?: never; cleanupBinding?: never }
);

export type ServiceChildControlPayload =
  | { type: "cancel"; signal: "SIGTERM" | "SIGKILL" }
  | { type: "stdin-end" }
  | { type: "worker-start" }
  | { type: "launch" }
  | { type: "worker-close" }
  | { type: "startup-error-ack" }
  | { type: "lineage-closed" }
  | { type: "release" }
  | { type: "closing-ack"; closingSequence: number };

export type ServiceChildControlMessage = ServiceChildControlPayload & {
  generation: string;
  sequence: number;
};

export type ServiceChildAnchorPayload =
  | { type: "prepared" }
  | { type: "stdin-closed" }
  | { type: "cancel-received" }
  | { type: "worker-message"; message: unknown }
  | {
      type: "ready";
      commandPid: number;
      anchorPid: number;
      treeOwnership?: "linux-subreaper";
    }
  | {
      type: "root-result";
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      type: "result-error";
      error: string;
    }
  | {
      type: "output";
      stream: "stdout" | "stderr";
      chunk: string;
    }
  | {
      type: "output-end";
      stream: "stdout" | "stderr";
    }
  | {
      type: "closing";
      reason: "cancel" | "lineage-closed" | "lineage-lost" | "parent-lost";
      descendantsReaped?: true;
      forced?: true;
    }
  | {
      type: "released";
      survivors: ReleasedProcess[];
      forced?: true;
    }
  | {
      type: "startup-error";
      error: string;
      errorDetails?: BrokerError;
      anchorPid?: number;
    };

export type ServiceChildAnchorMessage = ServiceChildAnchorPayload & {
  generation: string;
  sequence: number;
};

export type ServiceChildRelayMessage =
  | ServiceChildStart
  | { type: "custody-closed"; generation: string }
  | { type: "relay-error"; generation: string; error: string };

export type ServiceChildRelayRelease = { type: "release"; generation: string };

export function readServiceChildMessage(
  raw: unknown,
): ServiceChildRelayMessage | ServiceChildAnchorMessage {
  // SAFETY: the spawned relay or Job anchor is the sole writer on each private protocol channel.
  return raw as ServiceChildRelayMessage | ServiceChildAnchorMessage;
}

export function sendServiceChildMessage(
  child: Pick<ChildProcess, "connected" | "send">,
  message: ServiceChildStart | ServiceChildControlMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected) {
      reject(new Error("service child lifecycle IPC is closed"));
      return;
    }
    child.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

export function encodeServiceChildMessage(
  message: ServiceChildStart | ServiceChildControlMessage | ServiceChildAnchorMessage,
): string {
  return `${JSON.stringify(message)}\n`;
}

export function supportsNodeWorkerProcessOwner(platform = process.platform): boolean {
  return platform === "linux" || platform === "darwin";
}
