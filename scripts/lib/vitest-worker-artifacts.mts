import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { observeVitestWork } from "./vitest-work-progress.mts";
import {
  runtimeProcessDeclarationEntries,
  vitestWorkerDeclarationEntries,
} from "./vitest-worker-declarations.mts";
import { getVitestWorkerDescriptor } from "./vitest-worker-descriptor.mts";

export type VitestWorkerManifest = {
  identity: string;
  inputs: Record<string, string | null>;
  outputs: Record<string, string>;
  durationMs: number;
  cacheSignature?: string;
};
const root = fileURLToPath(new URL("../../", import.meta.url));
export const hashVitestWorkerArtifact = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const nativeModulePath = (id: string) => path.normalize(id.replaceAll("\\", "/"));
const declarations = new Map(
  Object.entries(vitestWorkerDeclarationEntries).map(([entry, source]) => [
    nativeModulePath(path.join(root, source)),
    entry,
  ]),
);
const declarationName = (source: string) => path.basename(source).replace(/\.[cm]?[jt]s$/u, "");
const runtimeNames = new Set(Object.values(runtimeProcessDeclarationEntries).map(declarationName));
const fixtureNames = Object.values(vitestWorkerDeclarationEntries)
  .map(declarationName)
  .filter((name) => !runtimeNames.has(name));

export const isRuntimeWorkerDeclaration = (id: string) => runtimeNames.has(declarationName(id));

const capturesSourceDependencies = () =>
  Boolean(process.env.OPENCLAW_VITEST_OBSERVATION_DIR) &&
  process.env.OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY !== "1";

/** Unknown selections, dependency capture, and tests naming a fixture need the full generation. */
export function canUseRuntimeWorkers(testFiles: readonly string[]): boolean {
  return (
    testFiles.length > 0 &&
    !capturesSourceDependencies() &&
    testFiles.every((file) => {
      const filename = path.resolve(root, file);
      if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) {
        return false;
      }
      const source = fs.readFileSync(filename, "utf8");
      return !fixtureNames.some((name) => source.includes(`/${name}.`));
    })
  );
}
export const VITEST_WORKER_PREPARE_REQUEST = "openclaw:prepare-test-subprocesses";
export const VITEST_WORKER_PREPARE_REPLY = "openclaw:test-subprocesses-prepared";

function readArtifact(filename: string): Promise<Buffer> {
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
  files: Record<string, string | null>,
  baseDir: string | undefined,
  changed: string,
  onVerified?: () => void,
) {
  const concurrency = 32;
  const entries = Object.entries(files);
  let next = 0;
  let stopped = false;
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
          let matches = false;
          if (expected === null && baseDir === undefined) {
            try {
              await fs.promises.lstat(filename);
            } catch (error) {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                matches = true;
              } else {
                throw error;
              }
            }
          } else if (expected !== null) {
            matches = hashVitestWorkerArtifact(await readArtifact(filename)) === expected;
          }
          if (!matches) {
            throw new Error(`${changed}: ${name}`);
          }
          onVerified?.();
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

export function requestVitestWorkerArtifacts(
  signal?: AbortSignal,
  onProgress?: () => void,
  runtimeOnly = false,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error("Compiled subprocess owner IPC is unavailable"));
      return;
    }
    const finish = (error?: Error, directory?: string) => {
      signal?.removeEventListener("abort", onAbort);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
      process.channel?.unref();
      if (error) {
        reject(error);
      } else {
        resolve(directory);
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
        const descriptor = getVitestWorkerDescriptor();
        if (descriptor && "sourceDependencies" in message && !("error" in message)) {
          descriptor.sourceDependencies = message.sourceDependencies;
        }
        finish(
          "error" in message ? new Error(String(message.error)) : undefined,
          "directory" in message ? String(message.directory) : undefined,
        );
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
    const request = capturesSourceDependencies()
      ? { type: VITEST_WORKER_PREPARE_REQUEST, sourceDependencies: true }
      : runtimeOnly
        ? { type: VITEST_WORKER_PREPARE_REQUEST, runtimeOnly }
        : VITEST_WORKER_PREPARE_REQUEST;
    process.send(request, (error) => {
      if (error) {
        finish(error);
      }
    });
  });
}
