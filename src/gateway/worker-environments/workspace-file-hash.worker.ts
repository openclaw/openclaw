import { parentPort, workerData } from "node:worker_threads";
import {
  readWorkspaceFileSnapshotInHashWorker,
  WORKSPACE_HASH_ABORT_BYTE_LIMIT,
  WORKSPACE_HASH_ABORT_STOP,
  type WorkerHashAbortState,
  type WorkspaceFileHashWorkerInput,
  type WorkspaceFileHashWorkerResult,
} from "./workspace-file-read-policy.js";

const HASH_CHUNK_BYTES = 64 * 1024;

function parseWorkerInput(value: unknown): WorkspaceFileHashWorkerInput {
  if (
    typeof value !== "object" ||
    value === null ||
    !("root" in value) ||
    !("rootPrefix" in value) ||
    !("files" in value) ||
    !("owner" in value) ||
    !("startedAtMs" in value) ||
    !("maxTotalBytes" in value) ||
    !("abortFlag" in value) ||
    !("sharedTotalBytes" in value) ||
    typeof value.root !== "string" ||
    typeof value.rootPrefix !== "string" ||
    !Array.isArray(value.files) ||
    (value.owner !== "gateway" && value.owner !== "worker") ||
    typeof value.startedAtMs !== "number" ||
    typeof value.maxTotalBytes !== "bigint" ||
    !(value.abortFlag instanceof Int32Array) ||
    !(value.sharedTotalBytes instanceof BigInt64Array)
  ) {
    throw new Error("Invalid workspace file hash worker input");
  }
  const files: string[] = [];
  for (const entry of value.files) {
    if (typeof entry !== "string") {
      throw new Error("Invalid workspace file hash worker input");
    }
    files.push(entry);
  }
  return {
    root: value.root,
    rootPrefix: value.rootPrefix,
    files,
    owner: value.owner,
    startedAtMs: value.startedAtMs,
    maxTotalBytes: value.maxTotalBytes,
    abortFlag: value.abortFlag,
    sharedTotalBytes: value.sharedTotalBytes,
  };
}

async function run(): Promise<void> {
  const input = parseWorkerInput(workerData);
  const getAbortState = (): WorkerHashAbortState => {
    const value = Atomics.load(input.abortFlag, 0);
    if (value === WORKSPACE_HASH_ABORT_BYTE_LIMIT) {
      return WORKSPACE_HASH_ABORT_BYTE_LIMIT;
    }
    return value === 0 ? 0 : WORKSPACE_HASH_ABORT_STOP;
  };
  const chunkBuffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const hashMemo = new Map<string, string>();
  const results: WorkspaceFileHashWorkerResult[] = [];
  for (const relative of input.files) {
    const abortState = getAbortState();
    if (abortState === WORKSPACE_HASH_ABORT_BYTE_LIMIT) {
      results.push({ kind: "byteLimit" });
      break;
    }
    if (abortState !== 0) {
      break;
    }
    let identity = "";
    let reusable = false;
    let exceededLimit = false;
    let memoHit = false;
    const snapshot = await readWorkspaceFileSnapshotInHashWorker({
      expectedPath: input.rootPrefix + relative,
      maxBytes: (openedSize) => {
        const nextTotal =
          Atomics.add(input.sharedTotalBytes, 0, BigInt(openedSize)) + BigInt(openedSize);
        if (nextTotal > input.maxTotalBytes) {
          exceededLimit = true;
          Atomics.compareExchange(input.abortFlag, 0, 0, WORKSPACE_HASH_ABORT_BYTE_LIMIT);
          return -1;
        }
        return openedSize;
      },
      root: input.root,
      owner: input.owner,
      startedAtMs: input.startedAtMs,
      hashMemo,
      chunkBuffer,
      getAbortState,
      onIdentity: (value, canReuse) => {
        identity = value;
        reusable = canReuse;
      },
      onMemoHit: () => {
        memoHit = true;
      },
    });
    if (snapshot.type === "aborted") {
      break;
    }
    if (snapshot.type === "unsupported") {
      if (exceededLimit || getAbortState() === WORKSPACE_HASH_ABORT_BYTE_LIMIT) {
        results.push({ kind: "byteLimit" });
        break;
      }
      throw new Error("Gateway workspace manifest exceeds its eligible byte limit");
    }
    results.push({
      kind: "file",
      path: relative,
      mode: snapshot.mode,
      size: snapshot.size,
      sha256: snapshot.sha256,
      identity,
      reusable,
      memoHit,
    });
  }
  parentPort?.postMessage(results, []);
}

await run();
