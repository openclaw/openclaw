import { createHash } from "node:crypto";
import path from "node:path";
import {
  browserDeviceSigningBytes,
  bytesToBase64url,
  ed25519SignerFromSeed,
  nativeRecoveryMlDsa87,
  nodeKeyId,
  type BrowserDeviceContext,
  type IrohEndpointKey,
  sameGeneration,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { resolveStateDir } from "../config/paths.js";
import {
  ed25519PublicKeyHex,
  loadKeyFile,
  loadOrCreateEndpointKey,
} from "../gateway/openclaw-id/tunnel-child/keyfile.js";
import type { NodeV2Pin, NodeV2Target } from "./openclaw-id-v2-target.js";

export type NodeV2Identity = Awaited<ReturnType<typeof loadNodeV2Identity>>;

export async function loadNodeV2Identity(
  pin: NodeV2Pin | NodeV2Target,
  stateDir = resolveStateDir(),
) {
  const { clawId, generation, bindingDigest, inviteId } = pin;
  const id = createHash("sha256")
    .update(JSON.stringify([clawId, generation, bindingDigest, inviteId]))
    .digest("hex");
  const dir = path.join(stateDir, "node-openclaw-id", "v2", id);
  const saved = "v" in pin ? pin : undefined;
  const missing = new Error(
    "OpenClaw ID node keys missing or changed; re-join this node with a fresh invitation",
  );
  async function seed(name: string) {
    const file = path.join(dir, name);
    const key = saved ? await loadKeyFile(file) : (await loadOrCreateEndpointKey(file)).key;
    if (!key) {
      throw missing;
    }
    return key;
  }
  const edSeed = await seed("ed25519.key");
  const ed = await ed25519SignerFromSeed(edSeed).finally(() => edSeed.fill(0));
  const pqSeed = await seed("ml-dsa-87.key");
  const bytes = new Uint8Array(pqSeed);
  pqSeed.fill(0);
  const pq = await nativeRecoveryMlDsa87.derive(bytes).finally(() => bytes.fill(0));
  const keys = { ed25519: bytesToBase64url(ed.publicKey), mlDsa87: bytesToBase64url(pq.publicKey) };
  const keyId = await nodeKeyId(keys);
  const endpoint = await seed("endpoint.key");
  try {
    const peerKey: IrohEndpointKey = `iroh:${ed25519PublicKeyHex(endpoint)}`;
    if (
      peerKey.slice(5) === Buffer.from(ed.publicKey).toString("hex") ||
      (saved && (peerKey !== saved.peerKey || keyId !== saved.nodeKeyId))
    ) {
      throw missing;
    }
    return {
      peerKey,
      keys,
      nodeKeyId: keyId,
      async endpointKey() {
        const key = await loadKeyFile(path.join(dir, "endpoint.key"));
        if (!key || ed25519PublicKeyHex(key) !== peerKey.slice(5)) {
          key?.fill(0);
          throw missing;
        }
        return key;
      },
      sign: async (context: BrowserDeviceContext) => {
        if (
          context.role !== "node" ||
          context.clawId !== clawId ||
          !sameGeneration(context, { generation }) ||
          (context.purpose !== "channel" && context.purpose !== "enroll")
        ) {
          throw new Error("Unexpected OpenClaw ID node signing context");
        }
        const message = browserDeviceSigningBytes(keys, context);
        return {
          ed25519: bytesToBase64url(await ed.sign(message)),
          mlDsa87: bytesToBase64url(await pq.sign(message)),
        };
      },
    };
  } finally {
    endpoint.fill(0);
  }
}
