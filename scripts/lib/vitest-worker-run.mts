import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isObservationDependencyPath, isObservationPath } from "./ci-test-observation-paths.mts";
import { runManagedCommand } from "./managed-child-process.mts";
import { acquireManagedCleanup } from "./managed-cleanup-handoff.mts";
import { isCiLikeEnv } from "./vitest-local-scheduling.mts";
import { createVitestResourceOwner } from "./vitest-resource-ownership.mts";
import { batchVitestWork, observeVitestWork } from "./vitest-work-progress.mts";
import {
  requestVitestWorkerArtifacts,
  verifyVitestWorkerArtifacts,
  VITEST_WORKER_PREPARE_REQUEST,
  VITEST_WORKER_PREPARE_REPLY,
  type VitestWorkerManifest,
} from "./vitest-worker-artifacts.mts";
import { useVitestWorkerCache } from "./vitest-worker-cache-policy.mts";
import type { VitestWorkerDescriptor, VitestWorkerPreset } from "./vitest-worker-descriptor.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function createVitestWorkerDirectory(env: NodeJS.ProcessEnv, preset: VitestWorkerPreset) {
  const parent = path.join(root, ".artifacts", "vitest-workers");
  fs.mkdirSync(parent, { recursive: true });
  let directory: string;
  if (!useVitestWorkerCache(env)) {
    directory = fs.mkdtempSync(path.join(parent, "run-"));
  } else {
    for (let slot = 0; ; slot++) {
      directory = path.join(parent, `run-cache-${preset === "full" ? "" : `${preset}-`}${slot}`);
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
    }
  }
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}\n');
  return directory;
}

export function createVitestWorkerRun(
  env: NodeJS.ProcessEnv = process.env,
  parent?: VitestWorkerDescriptor,
  requestedPreset?: VitestWorkerPreset,
  compilerExecPath = process.execPath,
  // Focused runs may serve runtime declarations from their own smaller generation.
  narrow = false,
  shared: {
    borrowers: Promise<unknown>[];
    preparing: Set<() => void>;
    compilerAbort: AbortController;
  } = { borrowers: [], preparing: new Set(), compilerAbort: new AbortController() },
): VitestWorkerRun {
  const preset = parent ? (parent.preset ?? "full") : (requestedPreset ?? "full");
  if (preset !== "full" && requestedPreset !== undefined && requestedPreset !== preset) {
    throw new Error(
      `${preset === "runtime" ? "Runtime" : "Tooling"} compiled subprocess owner cannot serve a ${requestedPreset} preset borrower`,
    );
  }
  const directory = parent?.directory ?? createVitestWorkerDirectory(env, preset);
  let preparation: Promise<VitestWorkerManifest> | undefined;
  let retainArtifacts:
    | typeof import("./vitest-worker-cache.mts").retainVitestWorkerArtifacts
    | undefined;
  let disposal: Promise<void> | undefined;
  let releaseCleanup: Awaited<ReturnType<typeof acquireManagedCleanup>>;
  const { borrowers, preparing, compilerAbort } = shared;
  // CI restores a full seed; a narrower request would miss it and compile again.
  const servesRuntime =
    narrow && !parent && preset === "full" && !(isCiLikeEnv(env) && useVitestWorkerCache(env));
  let runtimeRun: VitestWorkerRun | undefined;
  const preparationAdvanced = () => {
    for (const record of preparing) {
      record();
    }
  };
  let channelError: Error | undefined;
  let compilerJoined = true;
  let resources: ReturnType<typeof createVitestResourceOwner> | undefined;
  let resourcesReleased = true;
  const onParentDisconnect = () => {
    channelError ??= new Error("Compiled subprocess owner disconnected before group completion");
    console.error(channelError);
    compilerAbort.abort();
    process.kill(process.pid, "SIGTERM");
  };
  if (parent) {
    if (!process.connected) {
      throw new Error("Compiled subprocess owner IPC is unavailable");
    }
    process.once("disconnect", onParentDisconnect);
    process.channel?.unref();
  }

  function prepare(): Promise<VitestWorkerManifest> {
    if (disposal) {
      return Promise.reject(new Error("Compiled subprocess owner is closing"));
    }
    return (preparation ??= (async () => {
      releaseCleanup = await acquireManagedCleanup(compilerAbort.signal);
      if (parent) {
        await requestVitestWorkerArtifacts(compilerAbort.signal, preparationAdvanced);
        return JSON.parse(
          await fs.promises.readFile(path.join(directory, "manifest.json"), "utf8"),
        ) as VitestWorkerManifest;
      }
      if (useVitestWorkerCache(env)) {
        retainArtifacts = (await import("./vitest-worker-cache.mts")).retainVitestWorkerArtifacts;
      }
      compilerJoined = false;
      const traceDir = env.OPENCLAW_VITEST_COMPILER_TRACE_DIR;
      const traceFile =
        traceDir && path.join(traceDir, `vitest-compiler-${path.basename(directory)}.txt`);
      const code = await runManagedCommand({
        bin: traceFile ? "strace" : compilerExecPath,
        args: [
          ...(traceFile
            ? ["-Dfqk", "--trace=none", "--signal=SIGSEGV", "-o", traceFile, compilerExecPath]
            : []),
          fileURLToPath(new URL("./vitest-worker-compiler.mts", import.meta.url)),
          directory,
          ...(preset === "full" ? [] : [`--preset=${preset}`]),
        ],
        cwd: root,
        env,
        shell: false,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        onReady: (compiler) => compiler.on("message", observeVitestWork(preparationAdvanced)),
        requireProcessTreeExit: process.platform !== "win32",
        signal: compilerAbort.signal,
      }).then(
        (exitCode) => {
          compilerJoined = true;
          return exitCode;
        },
        (error: unknown) => {
          compilerJoined = Boolean(
            error &&
            typeof error === "object" &&
            (("code" in error && error.code === "ABORT_ERR") ||
              ("code" in error &&
                error.code === "EPROCESSGROUP_CLEANUP_FAILED" &&
                "processTreeState" in error &&
                error.processTreeState === "terminated")),
          );
          throw error;
        },
      );
      if (traceFile && code !== 139) {
        fs.rmSync(traceFile, { force: true });
      }
      if (code !== 0) {
        throw new Error(`Compiled subprocess build failed with exit code ${code}`);
      }
      const manifest: VitestWorkerManifest = JSON.parse(
        fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
      );
      console.error(
        `[vitest-workers] prepared ${manifest.identity.slice(0, 12)} in ${Math.round(manifest.durationMs)}ms (${Object.keys(manifest.inputs).length} inputs, ${Object.keys(manifest.outputs).length} outputs)`,
      );
      resources = createVitestResourceOwner(directory);
      resourcesReleased = false;
      return manifest;
    })());
  }
  function selectGeneration(runtimeOnly: boolean): Pick<VitestWorkerRun, "descriptor" | "prepare"> {
    return runtimeOnly && servesRuntime && !preparation && !disposal
      ? (runtimeRun ??= createVitestWorkerRun(
          env,
          undefined,
          "runtime",
          compilerExecPath,
          false,
          shared,
        ))
      : { descriptor: { directory, preset }, prepare };
  }
  function borrow<T>(
    child: ChildProcess,
    completion: Promise<T>,
    onProgress?: () => void,
  ): Promise<T> {
    const requests = new Map<boolean, Promise<void>>();
    const transformed = onProgress && observeVitestWork(onProgress);
    const onMessage = (message: unknown) => {
      transformed?.(message);
      const sourceDependencies =
        message !== null &&
        typeof message === "object" &&
        "type" in message &&
        message.type === VITEST_WORKER_PREPARE_REQUEST &&
        "sourceDependencies" in message &&
        message.sourceDependencies === true;
      const runtimeOnly =
        message !== null &&
        typeof message === "object" &&
        "type" in message &&
        message.type === VITEST_WORKER_PREPARE_REQUEST &&
        "runtimeOnly" in message;
      if (
        (message !== VITEST_WORKER_PREPARE_REQUEST && !sourceDependencies && !runtimeOnly) ||
        requests.has(runtimeOnly)
      ) {
        return;
      }
      const run = selectGeneration(runtimeOnly);
      const request = (async () => {
        let reply: {
          type: string;
          directory?: string;
          error?: string;
          sourceDependencies?: unknown;
        } = { type: VITEST_WORKER_PREPARE_REPLY, directory: run.descriptor.directory };
        let completed = 0;
        const advance = () => {
          onProgress?.();
          if (child.connected) {
            child.send({ vitestWorkCompleted: ++completed }, () => {});
          }
        };
        const verified = batchVitestWork(advance, env);
        try {
          preparing.add(advance);
          const manifest = await run.prepare().finally(() => preparing.delete(advance));
          await verifyVitestWorkerArtifacts(run.descriptor.directory, manifest, {
            onVerified: verified.record,
          });
          if (disposal) {
            throw new Error("Compiled subprocess owner is closing");
          }
          if (sourceDependencies) {
            const relative = (filename: string) =>
              path.relative(root, filename).split(path.sep).join("/");
            reply.sourceDependencies = {
              inputs: Object.keys(manifest.inputs)
                .map(relative)
                .filter(
                  (filename) =>
                    isObservationDependencyPath(filename) &&
                    !filename.startsWith(".artifacts/") &&
                    !/(^|\/)node_modules\//u.test(filename),
                ),
              outputs: Object.keys(manifest.outputs)
                .map((filename) => relative(path.resolve(directory, "dist", filename)))
                .filter(isObservationPath),
            };
          }
          onProgress?.();
        } catch (error) {
          reply = { type: VITEST_WORKER_PREPARE_REPLY, error: String(error) };
        } finally {
          verified.stop();
        }
        if (child.connected) {
          child.send(reply, (error) => {
            channelError ??= error ?? undefined;
          });
        }
      })();
      requests.set(runtimeOnly, request);
      if (!disposal) {
        onProgress?.();
      }
    };
    child.on("message", onMessage);
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    const joined = (async () => {
      try {
        return await completion;
      } finally {
        await closed;
        child.off("message", onMessage);
      }
    })();
    const ownedCompletion = (async () => {
      try {
        await joined;
      } finally {
        await Promise.all(requests.values());
      }
    })();
    borrowers.push(ownedCompletion);
    void ownedCompletion.catch(() => {});
    return joined;
  }
  return {
    descriptor: { directory, preset } satisfies VitestWorkerDescriptor,
    prepare: (runtimeOnly = false) => selectGeneration(runtimeOnly).prepare(),
    borrow,
    async withBorrower<T>(run: (onReady: (child: ChildProcess) => void) => Promise<T>): Promise<T> {
      const completion = Promise.withResolvers<T>();
      let borrower: Promise<T> | undefined;
      try {
        const result = await run((child) => {
          borrower = borrow(child, completion.promise);
        });
        completion.resolve(result);
        return result;
      } catch (error) {
        if (borrower) {
          completion.reject(error);
        }
        throw error;
      } finally {
        await borrower;
      }
    },
    dispose({ interrupted = false }: { interrupted?: boolean } = {}): Promise<void> {
      return (disposal ??= (async () => {
        compilerAbort.abort();
        const settled = await Promise.allSettled(borrowers);
        const uncertain = settled.find((result) => result.status === "rejected");
        const [cleanupOutcome, runtimeOutcome] = await Promise.allSettled([
          (async () => {
            try {
              const manifest = await preparation;
              resources?.assertReleased();
              resourcesReleased = true;
              if (uncertain?.status === "rejected") {
                throw uncertain.reason;
              }
              if (channelError) {
                throw channelError;
              }
              if (interrupted) {
                return;
              }
              if (!parent && fs.existsSync(path.join(directory, "manifest.json"))) {
                console.error("[vitest-workers] verifying completed generation before cleanup");
                await verifyVitestWorkerArtifacts(directory, manifest);
              }
              if (!parent && manifest?.cacheSignature) {
                if (await retainArtifacts?.(root, directory, manifest)) {
                  console.error("[vitest-workers] retained completed compiler outputs for reuse");
                }
              }
            } finally {
              process.off("disconnect", onParentDisconnect);
              if (uncertain || !compilerJoined || !resourcesReleased) {
                console.error(
                  `[vitest-workers] retaining ${directory}: ${!compilerJoined ? "compiler" : !resourcesReleased ? "fixture resource" : "borrower"} join failed`,
                );
              } else if (!parent) {
                await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 });
              }
            }
          })(),
          runtimeRun?.dispose({ interrupted }),
        ]);
        try {
          await releaseCleanup?.(!uncertain && compilerJoined && resourcesReleased, true);
        } catch (error) {
          if (cleanupOutcome.status === "fulfilled") {
            throw error;
          }
          console.error(error);
        }
        if (cleanupOutcome.status === "rejected") {
          throw cleanupOutcome.reason;
        }
        if (runtimeOutcome.status === "rejected") {
          throw runtimeOutcome.reason;
        }
      })());
    },
  };
}

export type VitestWorkerRun = {
  descriptor: VitestWorkerDescriptor & { preset: VitestWorkerPreset };
  prepare(runtimeOnly?: boolean): Promise<VitestWorkerManifest>;
  borrow<T>(child: ChildProcess, completion: Promise<T>, onProgress?: () => void): Promise<T>;
  withBorrower<T>(run: (onReady: (child: ChildProcess) => void) => Promise<T>): Promise<T>;
  dispose(options?: { interrupted?: boolean }): Promise<void>;
};
