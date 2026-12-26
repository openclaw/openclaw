import {
  loadLibcruxMlDsa87,
  softwareRecoveryMlDsa87,
  type RecoveryMlDsa87Provider,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { listen } from "../reactive/listener.ts";
import type { MlDsaReply, MlDsaRequest } from "./owner-kit-provider.ts";

type Signer = Awaited<ReturnType<RecoveryMlDsa87Provider["derive"]>>;

const wasmUrl = new URL(
  "../../../../packages/openclaw-id-protocol/libcrux/ml-dsa-87.wasm",
  import.meta.url,
);
const signers = new Map<number, Signer>();
const post = (reply: MlDsaReply) => globalThis.postMessage(reply, { transfer: [] });

async function load() {
  const response = await fetch(wasmUrl, { redirect: "error" });
  if (!response.ok) {
    throw new Error("ML-DSA-87 module unavailable");
  }
  return softwareRecoveryMlDsa87(
    await loadLibcruxMlDsa87(new Uint8Array(await response.arrayBuffer())),
  );
}

async function run(provider: RecoveryMlDsa87Provider, request: MlDsaRequest) {
  if (request.type === "sign") {
    const signer = signers.get(request.key);
    if (!signer) {
      throw new Error("Unknown ML-DSA-87 key");
    }
    return signer.sign(request.message);
  }
  try {
    const signer = await provider.derive(request.seed);
    signers.set(request.id, signer);
    return signer.publicKey;
  } finally {
    request.seed.fill(0);
  }
}

void load().then(
  (provider) => {
    listen(globalThis, "message", ({ data }: MessageEvent<MlDsaRequest>) => {
      void run(provider, data).then(
        (bytes) => post({ type: "done", id: data.id, bytes }),
        () => post({ type: "failed", id: data.id }),
      );
    });
    post({ type: "ready" });
  },
  () => post({ type: "unavailable" }),
);
