import path from "node:path";
import {
  ed25519SignerFromSeed,
  formatEd25519PublicKey,
  rawPublicKey,
  type Ed25519PublicKey,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  ed25519PublicKeyHex,
  loadBoundKey,
  loadOrCreateEndpointKey,
  stagedKeyPath,
  type BoundKeyRefusal,
} from "./tunnel-child/keyfile.js";

export class GatewayKeyRefusedError extends Error {
  constructor(readonly reason: BoundKeyRefusal) {
    super(
      reason === "keys_missing"
        ? "the Gateway key this claw is bound to is missing"
        : "the Gateway key file is not the key this claw is bound to",
    );
  }
}

export function gatewayKeyPath(stateDir: string): string {
  return path.join(stateDir, "openclaw-id", "gateway.key");
}

export async function loadGatewaySigner(
  stateDir: string,
  bound?: Ed25519PublicKey,
  promote = true,
): Promise<{ signer: StatementSigner; pub: Ed25519PublicKey }> {
  const file = gatewayKeyPath(stateDir);
  let key: Buffer;
  if (bound) {
    const loaded = await loadBoundKey(
      file,
      Buffer.from(rawPublicKey(bound)).toString("hex"),
      promote,
    );
    if ("refused" in loaded) {
      throw new GatewayKeyRefusedError(loaded.refused);
    }
    key = loaded.key;
  } else {
    key = (await loadOrCreateEndpointKey(file)).key;
  }
  const signer = await ed25519SignerFromSeed(key);
  key.fill(0);
  return { signer, pub: formatEd25519PublicKey(signer.publicKey) };
}

export async function loadStagedGatewaySigner(stateDir: string): Promise<StatementSigner> {
  const { key } = await loadOrCreateEndpointKey(stagedKeyPath(gatewayKeyPath(stateDir)));
  const signer = await ed25519SignerFromSeed(key);
  key.fill(0);
  return signer;
}

export async function stageGatewayKey(stateDir: string): Promise<Ed25519PublicKey> {
  const { key } = await loadOrCreateEndpointKey(stagedKeyPath(gatewayKeyPath(stateDir)));
  const pub = formatEd25519PublicKey(Buffer.from(ed25519PublicKeyHex(key), "hex"));
  key.fill(0);
  return pub;
}
