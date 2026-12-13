import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import type {
  RemoteCatalogPreparationInput,
  RemoteCatalogPreparationResult,
} from "./remote-refresh-prepare.js";

function exclusiveBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const { buffer } = bytes;
  return buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === buffer.byteLength
    ? new Uint8Array(buffer)
    : new Uint8Array(bytes);
}

const pool = new WorkerTaskPool<RemoteCatalogPreparationInput, RemoteCatalogPreparationResult>({
  workerUrl: resolveRuntimeProcessEntrypointUrl("remoteModelCatalogPreparation"),
  workerClass: "compute",
  sharedCompute: true,
});

async function prepare(
  kind: RemoteCatalogPreparationInput["kind"],
  source: Uint8Array,
  signal?: AbortSignal,
): Promise<RemoteCatalogPreparationResult> {
  const bytes = exclusiveBytes(source);
  return await pool.run(
    { kind, bytes },
    {
      inputBytes: bytes.byteLength,
      signal,
      timeoutMs: 30_000,
      transferList: (input) => [input.bytes.buffer],
    },
  );
}

export async function prepareDownloadedRemoteModelCatalog(body: Uint8Array, signal?: AbortSignal) {
  const result = await prepare("download", body, signal);
  if (result.kind !== "download") {
    throw new Error("Unexpected remote catalog preparation result");
  }
  return {
    bundleJson: new TextDecoder().decode(result.bundleJsonBytes),
    generatedAt: result.generatedAt,
    minVersion: result.minVersion,
    providers: result.providers,
    models: result.models,
  };
}

export async function inspectStoredRemoteModelCatalog(bundleJson: string, signal?: AbortSignal) {
  const result = await prepare("stored", new TextEncoder().encode(bundleJson), signal);
  if (result.kind !== "stored") {
    throw new Error("Unexpected stored remote catalog inspection result");
  }
  return {
    generatedAt: result.generatedAt,
    providers: result.providers,
    models: result.models,
  };
}
