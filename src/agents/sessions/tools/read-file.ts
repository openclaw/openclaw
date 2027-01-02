import { realpath } from "node:fs/promises";
import { deserialize } from "node:v8";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { isPathInside, safeRealpathSync } from "@openclaw/fs-safe/path";
import { resolveStateDir } from "../../../config/state-dir.js";
import { statIfExists } from "../../../infra/path-existence.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../../../infra/runtime-worker-url.js";
import { isSqliteFilePath } from "../../../infra/sqlite-file-path.js";
import {
  resolveCommandProcessSignal,
  withCommandProcessScope,
} from "../../../process/exec-spawn.js";
import { runCommandBuffered } from "../../../process/exec.js";
import { getSpawnBroker } from "../../../process/spawn-broker/context.js";
import { withChildProcessOperation } from "../../../process/spawn-diagnostics.js";
import {
  captureReadFilePage,
  type ReadFilePage,
  type ReadFilePageParams,
} from "./read-file-page.js";
import type { FileReadResult, RootFileRead, RootFileReadParams } from "./read-file.worker.js";

async function requiresIsolatedRead(filePath: string): Promise<boolean> {
  const stateDir = resolveStateDir();
  if (isSqliteFilePath(filePath) || isPathInside(stateDir, filePath)) {
    return true;
  }
  const realPath = await realpath(filePath).catch(() => undefined);
  if (!realPath) {
    return true;
  }
  const stat = await statIfExists(realPath);
  return (
    isSqliteFilePath(realPath) ||
    isPathInside(safeRealpathSync(stateDir) ?? stateDir, realPath) ||
    stat?.nlink !== 1
  );
}

export async function readLocalFile(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  if (!(await requiresIsolatedRead(filePath))) {
    return (await readRegularFile({ filePath })).buffer;
  }
  const broker = getSpawnBroker();
  if (broker) {
    return broker.readFile(filePath, resolveCommandProcessSignal(signal));
  }
  return (await readFileInWorker(filePath, signal)).buffer;
}

export async function captureLocalReadFile(
  filePath: string,
  params: ReadFilePageParams,
  signal?: AbortSignal,
  reserveAudio?: (size: number) => boolean,
): Promise<ReadFilePage> {
  if (!(await requiresIsolatedRead(filePath))) {
    return captureReadFilePage(filePath, params, signal, reserveAudio);
  }
  const broker = getSpawnBroker();
  const read = (page: ReadFilePageParams) =>
    broker
      ? broker.readFilePage(filePath, page, resolveCommandProcessSignal(signal))
      : readFileInWorker(filePath, signal, page);
  if (!reserveAudio || !params.audioLimit) {
    return read(params);
  }
  const first = await read({ ...params, audioLimit: 0 });
  const size = first.omittedAudioBytes;
  return size && size <= params.audioLimit && reserveAudio(size)
    ? read({ ...params, audioLimit: size })
    : first;
}

export async function readRootFileInWorker(params: RootFileReadParams): Promise<RootFileRead> {
  return runFileReadWorker<RootFileRead>([params.path, "root", JSON.stringify(params)]);
}

async function readFileInWorker(
  filePath: string,
  signal: AbortSignal | undefined,
  page?: ReadFilePageParams,
): Promise<ReadFilePage> {
  return runFileReadWorker<ReadFilePage>(
    [filePath, ...(page ? ["page", JSON.stringify(page)] : [])],
    signal,
  );
}

async function runFileReadWorker<T extends ReadFilePage | RootFileRead>(
  args: string[],
  signal?: AbortSignal,
): Promise<T> {
  return withCommandProcessScope(async () => {
    const result = await withChildProcessOperation("agent.file-read", () =>
      runCommandBuffered(
        [
          process.execPath,
          ...resolveRuntimeWorkerArgv(resolveRuntimeProcessEntrypointUrl("fileToolRead")),
          ...args,
        ],
        {
          input: "",
          signal,
          maxOutputBytes: { stdout: Number.MAX_SAFE_INTEGER, stderr: 64 * 1024 },
        },
      ),
    );
    if (result.code !== 0 || result.termination !== "exit") {
      throw result.error ?? new Error(`File read failed: ${result.termination}`);
    }
    // SAFETY: The private child serializes only its read result after closing its descriptor.
    const reply = deserialize(result.stdout) as FileReadResult<T>;
    if ("error" in reply) {
      throw Object.assign(reply.error, { code: reply.code });
    }
    return reply;
  }, signal);
}
