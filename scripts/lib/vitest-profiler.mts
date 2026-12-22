import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";
import type { TestProject } from "vitest/node";

const PROFILE_ERROR_CODE = "OPENCLAW_VITEST_PROFILE_FAILED";

export function isVitestProfileError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PROFILE_ERROR_CODE
  );
}

declare module "vitest" {
  interface ProvidedContext {
    openclawVitestProfileDir: string;
    openclawVitestProfileRunner: string | undefined;
  }
}

export default async function setupVitestProfiles(root: TestProject) {
  const state = root.vitest.state;
  const onUnhandledError = state.onUnhandledError;
  state.onUnhandledError = (error) =>
    isVitestProfileError(error) || onUnhandledError?.call(state, error);
  const { normalizePath } = await import("vite");
  const outputDir = root.getProvidedContext().openclawVitestProfileDir;
  const runner = fileURLToPath(new URL("./vitest-profile-runner.mts", import.meta.url));
  const profiler = import.meta.url;
  const preload = `data:text/javascript,${encodeURIComponent(
    `import { installVitestWorkerProfile } from ${JSON.stringify(profiler)}; await installVitestWorkerProfile(${JSON.stringify(outputDir)});`,
  )}`;
  for (const project of root.vitest.projects) {
    if (
      project.isBrowserEnabled() ||
      !["forks", "openclaw-forks", "threads"].includes(project.config.pool)
    ) {
      throw new Error("Runner profiling supports fork and thread pools only.");
    }
    if (project.config.execArgv.some((arg) => /^--(?:cpu|heap)-prof/.test(arg))) {
      throw new Error("Use the profiler output directory instead of native CPU/heap flags.");
    }
    const allowedFiles = project.vite.config.server.fs.allow;
    for (const file of [runner, fileURLToPath(profiler)].map(normalizePath)) {
      if (!allowedFiles.includes(file)) {
        allowedFiles.push(file);
      }
    }
    project.provide("openclawVitestProfileRunner", project.config.runner);
    project.config.runner = runner;
    project.config.execArgv = [...project.config.execArgv, `--import=${preload}`];
  }
}

export async function startVitestProfile(outputDir: string, heap: boolean) {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 1_000 });
    await session.post("Profiler.start");
    if (heap) {
      await session.post("HeapProfiler.enable");
      await session.post("HeapProfiler.startSampling", { samplingInterval: 512 * 1024 });
    }
  } catch (error) {
    session.disconnect();
    throw error;
  }
  const name = `${process.pid}.${threadId}.${randomUUID()}`;
  let completion: Promise<void> | undefined;
  return () => (completion ??= finish());

  async function finish() {
    try {
      const cpu = session
        .post("Profiler.stop")
        .then(({ profile }) =>
          writeFile(path.join(outputDir, `CPU.${name}.cpuprofile`), JSON.stringify(profile)),
        );
      const memory = heap
        ? session
            .post("HeapProfiler.stopSampling")
            .then(({ profile }) =>
              writeFile(path.join(outputDir, `Heap.${name}.heapprofile`), JSON.stringify(profile)),
            )
        : undefined;
      const results = await Promise.allSettled([cpu, memory]);
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length) {
        throw Object.assign(new AggregateError(errors, "Failed to write Vitest profiles."), {
          code: PROFILE_ERROR_CODE,
        });
      }
    } finally {
      session.disconnect();
    }
  }
}

const WORKER_PROFILE = Symbol.for("openclaw.vitestWorkerProfile");
function workerProfileState() {
  return globalThis as typeof globalThis & {
    [WORKER_PROFILE]?: ReturnType<typeof startVitestProfile>;
  };
}

export async function installVitestWorkerProfile(outputDir: string) {
  await (workerProfileState()[WORKER_PROFILE] ??= startVitestProfile(outputDir, true));
}

export async function finishVitestWorkerProfile() {
  const profile = workerProfileState()[WORKER_PROFILE];
  if (!profile) {
    throw new Error("Vitest profiling preload did not initialize this worker.");
  }
  const finish = await profile;
  await finish();
}
