import {
  nativeRecoveryMlDsa87,
  type RecoveryMlDsa87Provider,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { listen } from "../reactive/listener.ts";
import { resolveUiTimeoutMs } from "../ui-timeouts.ts";

const STARTUP_TIMEOUT_MS = 30_000;

type Bytes = Uint8Array<ArrayBuffer>;
type MlDsaOperation =
  | { type: "derive"; seed: Bytes }
  | { type: "sign"; key: number; message: Bytes };
export type MlDsaRequest = MlDsaOperation & { id: number };
export type MlDsaReply =
  | { type: "ready" }
  | { type: "unavailable" }
  | { type: "done"; id: number; bytes: Bytes }
  | { type: "failed"; id: number };

export type OwnerKitProblem = "insecure" | "browser" | "module";
type OwnerKitSupport = { provider: RecoveryMlDsa87Provider } | { problem: OwnerKitProblem };

/** Picks this browser's ML-DSA-87 provider. Aborting `signal` discards the keys it holds. */
export async function openOwnerKitProvider(signal: AbortSignal): Promise<OwnerKitSupport> {
  if (!globalThis.isSecureContext) {
    return { problem: "insecure" };
  }
  try {
    await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  } catch {
    return { problem: "browser" };
  }
  try {
    const probe = await nativeRecoveryMlDsa87.derive(new Uint8Array(32));
    await probe.sign(new Uint8Array(1));
    return { provider: nativeRecoveryMlDsa87 };
  } catch {
    return openLibcrux(signal);
  }
}

async function openLibcrux(signal: AbortSignal): Promise<OwnerKitSupport> {
  signal.throwIfAborted();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./ml-dsa.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return { problem: "module" };
  }
  const pending = new Map<number, PromiseWithResolvers<Bytes>>();
  const ready = Promise.withResolvers<boolean>();
  const listeners = new AbortController();
  let nextId = 0;
  let closed = false;
  const close = () => {
    closed = true;
    listeners.abort();
    worker.terminate();
    ready.resolve(false);
    for (const { reject } of pending.values()) {
      reject(new Error("ML-DSA-87 provider closed"));
    }
    pending.clear();
  };
  const options = { signal: listeners.signal };
  listen(signal, "abort", close, options);
  listen(worker, "error", close, options);
  listen(worker, "messageerror", close, options);
  listen(
    worker,
    "message",
    ({ data }: MessageEvent<MlDsaReply>) => {
      if (data.type === "ready") {
        ready.resolve(true);
      } else if (data.type === "unavailable") {
        close();
      } else {
        const request = pending.get(data.id);
        pending.delete(data.id);
        if (data.type === "done") {
          request?.resolve(data.bytes);
        } else {
          request?.reject(new Error("ML-DSA-87 operation failed"));
        }
      }
    },
    options,
  );
  const send = (operation: MlDsaOperation, transfer: Transferable[] = []) => {
    if (closed) {
      throw new Error("ML-DSA-87 provider closed");
    }
    const id = nextId++;
    const request = Promise.withResolvers<Bytes>();
    pending.set(id, request);
    worker.postMessage({ ...operation, id } satisfies MlDsaRequest, transfer);
    return { id, bytes: request.promise };
  };
  const startupTimer = setTimeout(
    close,
    resolveUiTimeoutMs("ui.openclaw-id.provider-startup", STARTUP_TIMEOUT_MS),
  );
  const loaded = await ready.promise;
  clearTimeout(startupTimer);
  signal.throwIfAborted();
  if (!loaded) {
    return { problem: "module" };
  }
  return {
    provider: {
      async derive(seed) {
        const copy = Uint8Array.from(seed);
        const { id, bytes } = send({ type: "derive", seed: copy }, [copy.buffer]);
        const publicKey = await bytes;
        return {
          publicKey,
          sign: async (message) => send({ type: "sign", key: id, message }).bytes,
        };
      },
    },
  };
}
