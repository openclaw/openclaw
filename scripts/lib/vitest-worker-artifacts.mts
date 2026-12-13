import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { observeVitestWork } from "./vitest-work-progress.mts";
import { vitestWorkerDeclarationEntries } from "./vitest-worker-declarations.mts";

export type VitestWorkerManifest = {
  identity: string;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
  durationMs: number;
  cacheSignature?: string;
};
const root = fileURLToPath(new URL("../../", import.meta.url));
export const hashVitestWorkerArtifact = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
// Compiler/Vite IDs use forward slashes on Windows; filesystem paths use native separators.
const nativeModulePath = (id: string) => path.normalize(id.replaceAll("\\", "/"));
const declarations = new Map(
  Object.entries(vitestWorkerDeclarationEntries).map(([entry, source]) => [
    nativeModulePath(path.join(root, source)),
    entry,
  ]),
);
export const VITEST_WORKER_PREPARE_REQUEST = "openclaw:prepare-test-subprocesses";
export const VITEST_WORKER_PREPARE_REPLY = "openclaw:test-subprocesses-prepared";

function readArtifact(filename: string): Promise<Buffer> {
  // Callback reads reduce overhead across the generation's many small files.
  return new Promise((resolve, reject) => {
    fs.readFile(filename, (error, bytes) => {
      if (error) {
        reject(error);
      } else {
        resolve(bytes);
      }
    });
  });
}

export async function verifyVitestWorkerArtifacts(
  directory: string,
  manifest?: VitestWorkerManifest,
  // Keep the PR wrapper's call shape; byte-identical timestamp changes are best effort.
  options: { inputsChangedAfter?: number; onVerified?: () => void } = {},
) {
  const completed: VitestWorkerManifest =
    manifest ??
    JSON.parse(await fs.promises.readFile(path.join(directory, "manifest.json"), "utf8"));
  await verifyVitestWorkerInputs(completed, options.onVerified);
  await verifyVitestWorkerOutputs(directory, completed, options.onVerified);
}

export async function verifyVitestWorkerInputs(
  manifest: VitestWorkerManifest,
  onVerified?: () => void,
) {
  await verifyArtifactFiles(
    manifest.inputs,
    undefined,
    "Source changed during compiled subprocess invocation",
    onVerified,
  );
}

export async function verifyVitestWorkerOutputs(
  directory: string,
  manifest: VitestWorkerManifest,
  onVerified?: () => void,
) {
  await verifyArtifactFiles(
    manifest.outputs,
    path.join(directory, "dist"),
    "Compiled subprocess artifact changed",
    onVerified,
  );
}

async function verifyArtifactFiles(
  files: Record<string, string>,
  baseDir: string | undefined,
  changed: string,
  onVerified?: () => void,
) {
  const concurrency = 32;
  const entries = Object.entries(files);
  let next = 0;
  let stopped = false;
  // Refill each reader independently: a large or slow file must not stall its peers.
  // Drain every started read before rejection: the owner may delete files next.
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
      try {
        for (;;) {
          if (stopped) {
            return;
          }
          const index = next++;
          const entry = entries[index];
          if (!entry) {
            return;
          }
          const [name, expected] = entry;
          const filename = baseDir ? path.join(baseDir, name) : name;
          if (hashVitestWorkerArtifact(await readArtifact(filename)) !== expected) {
            throw new Error(`${changed}: ${name}`);
          }
          onVerified?.();
          // Ready reads can drain as microtasks without giving signals a turn.
          if ((index + 1) % concurrency === 0) {
            await nextTurn();
          }
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    }),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    throw failed.reason;
  }
}

export function resolveVitestWorkerDeclaration(id: string, directory: string): string | undefined {
  const entry = declarations.get(nativeModulePath(id));
  if (entry) {
    const compiled = path.join(directory, "dist", `${entry}.js`);
    fs.accessSync(compiled);
    return compiled.replaceAll("\\", "/");
  }
  return undefined;
}

export function isVitestWorkerDeclaration(id: string): boolean {
  return declarations.has(nativeModulePath(id));
}

/** One finite request over the already-owned Node IPC channel; never a path/build request. */
export function requestVitestWorkerArtifacts(
  signal?: AbortSignal,
  onProgress?: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error("Compiled subprocess owner IPC is unavailable"));
      return;
    }
    const finish = (error?: Error) => {
      signal?.removeEventListener("abort", onAbort);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
      process.channel?.unref();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onAbort = () => finish(new Error("Compiled subprocess preparation request canceled"));
    const onDisconnect = () => finish(new Error("Compiled subprocess owner disconnected"));
    const progress = onProgress && observeVitestWork(onProgress);
    const onMessage = (message: unknown) => {
      progress?.(message);
      if (
        message &&
        typeof message === "object" &&
        "type" in message &&
        message.type === VITEST_WORKER_PREPARE_REPLY
      ) {
        finish("error" in message ? new Error(String(message.error)) : undefined);
      }
    };
    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    process.channel?.ref();
    process.send(VITEST_WORKER_PREPARE_REQUEST, (error) => {
      if (error) {
        finish(error);
      }
    });
  });
}
