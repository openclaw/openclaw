import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { captureRuntimeWorkerSource } from "../../infra/runtime-worker-generation.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";

export type MacArchiveVerification = {
  path: string;
  size: number;
  publicKey: string;
  signatureBase64Url: string;
};

export async function verifyMacGatewayArchive(
  input: MacArchiveVerification,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  const pool = new WorkerTaskPool<MacArchiveVerification, unknown>({
    workerUrl: captureRuntimeWorkerSource(resolveRuntimeProcessEntrypointUrl("macGatewayArchive"))
      .moduleUrl,
    maxWorkers: 1,
  });
  try {
    return (
      (await pool.run(input, {
        signal,
        timeoutMs: resolveTimeoutMs("desktop.mac-archive", 60_000),
      })) === true
    );
  } finally {
    await pool.close();
  }
}
