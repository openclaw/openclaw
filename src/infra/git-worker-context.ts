import { AsyncLocalStorage } from "node:async_hooks";
import type { Transferable } from "node:worker_threads";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { WorktreeRepositoryError } from "../agents/worktrees/errors.js";
import { GitCommandTimeoutError, type WorkspaceGitCommand } from "./git-exec.js";
import {
  WORKSPACE_GIT_INPUT_REFUSED,
  GIT_WORKER_HOST_BATCH_LIMIT,
  type GitWorkerEffect,
  type GitWorkerEffects,
  type GitWorkerFailure,
  type GitWorkerGitCommand,
  type GitWorkerGitCommands,
  type GitWorkerHostBatch,
  type GitWorkerHostRequest,
  type GitWorkerReply,
} from "./git-worker-contract.js";
import { registerWorkerComputeSlotAcquirer } from "./worker-task-capacity.js";
import type { WorkerTaskChannel } from "./worker-task-server.js";
import { ownedWorkerBytes } from "./worker-transfer-bytes.js";

type PendingHostRequest = {
  request: GitWorkerHostRequest;
  transfers: Transferable[];
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
type GitWorkerContext = {
  channel: WorkerTaskChannel;
  filesystemRefs: string | undefined;
  workspaceGitBroker?: true;
  pending: PendingHostRequest[];
  drain?: Promise<void>;
  closed: boolean;
};
const context = new AsyncLocalStorage<GitWorkerContext>();
const errorOrigins = new WeakMap<Error, number>();

export function serializeGitWorkerFailure(error: unknown): GitWorkerFailure {
  const record = asOptionalRecord(error);
  const code = record?.code;
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(error instanceof Error && errorOrigins.has(error)
      ? { origin: errorOrigins.get(error) }
      : {}),
  };
}

export function restoreGitWorkerFailure(failure: GitWorkerFailure): Error {
  const error =
    failure.name === "WorktreeRepositoryError"
      ? new WorktreeRepositoryError(failure.message)
      : failure.name === "GitCommandTimeoutError"
        ? new GitCommandTimeoutError(failure.message)
        : new Error(failure.message);
  error.name = failure.name;
  if (failure.code !== undefined) {
    Object.assign(error, { code: failure.code });
  }
  if (failure.origin !== undefined) {
    errorOrigins.set(error, failure.origin);
  }
  return error;
}

export function hasGitWorkerContext(): boolean {
  return context.getStore() !== undefined;
}

export function usesWorkspaceGitBroker(): boolean {
  return context.getStore()?.workspaceGitBroker === true;
}

export function gitFilesystemEnvironmentRevision(): string | undefined {
  return context.getStore()?.filesystemRefs;
}

export function canReadGitFilesystemRefs(): boolean {
  return gitFilesystemEnvironmentRevision() !== undefined;
}

export async function withGitWorkerContext<T>(
  channel: WorkerTaskChannel,
  operation: () => Promise<T>,
  filesystemRefs?: string,
  workspaceGitBroker?: true,
): Promise<T> {
  const state: GitWorkerContext = {
    channel,
    filesystemRefs,
    workspaceGitBroker,
    pending: [],
    closed: false,
  };
  return await context.run(state, async () => {
    try {
      return await operation();
    } finally {
      state.closed = true;
      await state.drain;
    }
  });
}

async function requestHost(request: GitWorkerHostRequest): Promise<unknown> {
  const state = context.getStore();
  if (!state || state.closed) {
    throw new Error("Git operation requires its worker host");
  }
  const transfers: Transferable[] = [];
  if (request.type === "workspace.inventory.write") {
    const bytes = ownedWorkerBytes(request.input.bytes);
    request.input.bytes = bytes;
    transfers.push(bytes.buffer);
  }
  if (
    (request.type === "git.text" || request.type === "git.buffer") &&
    request.input.options.input instanceof Uint8Array
  ) {
    const input = Uint8Array.from(request.input.options.input);
    request.input.options.input = input;
    transfers.push(input.buffer);
  }
  if (request.type === "git.workspace" && "input" in request.input && request.input.input) {
    const bytes = Uint8Array.from(request.input.input);
    request.input.input = bytes;
    transfers.push(bytes.buffer);
  }
  return await new Promise((resolve, reject) => {
    state.pending.push({ request, transfers, resolve, reject });
    state.drain ??= Promise.resolve().then(() => drainHostRequests(state));
  });
}

async function drainHostRequests(state: GitWorkerContext): Promise<void> {
  try {
    while (state.pending.length > 0) {
      const pending = state.pending.splice(0, GIT_WORKER_HOST_BATCH_LIMIT);
      try {
        if (state.closed) {
          throw new Error("Git operation closed before host execution");
        }
        const batch: GitWorkerHostBatch = {
          type: "git.batch",
          input: { requests: pending.map((entry) => entry.request) },
        };
        const response = await state.channel.request(
          batch,
          pending.flatMap((entry) => entry.transfers),
        );
        try {
          // SAFETY: The private host returns one result per typed request in the same order.
          const replies = response.input as GitWorkerReply<unknown>[];
          if (!Array.isArray(replies) || replies.length !== pending.length) {
            throw new Error("Git host returned an incomplete batch");
          }
          for (const [index, entry] of pending.entries()) {
            const reply = replies[index]!;
            if (reply.ok) {
              entry.resolve(reply.value);
            } else {
              entry.reject(restoreGitWorkerFailure(reply.error));
            }
          }
        } finally {
          response.consumed();
        }
      } catch (error) {
        for (const entry of pending) {
          entry.reject(error);
        }
      }
    }
  } finally {
    state.drain = undefined;
  }
}

export async function requestGitWorkerCommand<K extends keyof GitWorkerGitCommands>(
  command: Extract<GitWorkerGitCommand, { type: K }>,
): Promise<GitWorkerGitCommands[K]["output"]> {
  // SAFETY: The command discriminant binds this private host response to its declared output.
  return (await requestHost(command)) as GitWorkerGitCommands[K]["output"];
}

export function requestWorkspaceGit(input: WorkspaceGitCommand) {
  return requestGitWorkerCommand<"git.workspace">({ type: "git.workspace", input });
}

export function captureWorkspaceGitInputRefusal(): () => void {
  const state = context.getStore();
  if (!state?.workspaceGitBroker) {
    throw new Error("Workspace Git input requires its worker host");
  }
  return () => state.channel.notify(WORKSPACE_GIT_INPUT_REFUSED);
}

export async function requestGitWorkerEffect<K extends keyof GitWorkerEffects>(
  effect: Extract<GitWorkerEffect, { type: K }>,
): Promise<GitWorkerEffects[K]["output"]> {
  // SAFETY: The effect discriminant binds this private host response to its declared output.
  return (await requestHost(effect)) as GitWorkerEffects[K]["output"];
}

registerWorkerComputeSlotAcquirer(async (desiredWorkers) => {
  if (!hasGitWorkerContext()) {
    return undefined;
  }
  const requested = Math.max(0, desiredWorkers - 1);
  if (requested === 0) {
    return { parentPermitCount: 1, granted: 0, release: async () => {} };
  }
  const { grantId, granted } = await requestGitWorkerEffect<"compute.acquire">({
    type: "compute.acquire",
    input: { requested },
  });
  let released = grantId === 0;
  return {
    parentPermitCount: 1,
    granted,
    async release() {
      if (released) {
        return;
      }
      released = true;
      try {
        await requestGitWorkerEffect<"compute.release">({
          type: "compute.release",
          input: { grantId },
        });
      } catch {
        // Host finally releases any remaining grants if the worker channel closed.
      }
    },
  };
});
