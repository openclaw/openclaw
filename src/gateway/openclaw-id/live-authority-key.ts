import path from "node:path";
import {
  bytesToBase64url,
  gatewayKeyId,
  nativeRecoveryMlDsa87,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { loadKeyFile, loadOrCreateEndpointKey } from "./tunnel-child/keyfile.js";

export async function loadV2GatewaySigner(stateDir: string, bound: string | null) {
  const file = path.join(stateDir, "openclaw-id", "gateway-v2.key");
  const seed = bound === null ? (await loadOrCreateEndpointKey(file)).key : await loadKeyFile(file);
  if (!seed) {
    throw new Error("Bound OpenClaw ID v2 Gateway key missing");
  }
  const bytes = new Uint8Array(seed);
  seed.fill(0);
  try {
    const signer = await nativeRecoveryMlDsa87.derive(bytes);
    const gatewayKey = bytesToBase64url(signer.publicKey);
    if (bound !== null && bound !== gatewayKey) {
      throw new Error("Bound OpenClaw ID v2 Gateway key mismatch");
    }
    return { gatewayKey, gatewayKeyId: await gatewayKeyId(gatewayKey), sign: signer.sign };
  } finally {
    bytes.fill(0);
  }
}
