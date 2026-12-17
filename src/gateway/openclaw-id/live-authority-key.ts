import fs from "node:fs/promises";
import path from "node:path";
import {
  bytesToBase64url,
  gatewayKeyId,
  nativeRecoveryMlDsa87,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { loadKeyFile, loadOrCreateEndpointKey } from "./tunnel-child/keyfile.js";

export type V2GatewaySigner = Awaited<ReturnType<typeof deriveSigner>>;

const currentFile = (stateDir: string) => path.join(stateDir, "openclaw-id", "gateway-v2.key");
/** The fresh key of an unpublished reset. It becomes current only once Discovery publishes it. */
const stagedFile = (stateDir: string) => path.join(stateDir, "openclaw-id", "gateway-v2.next.key");

async function deriveSigner(seed: Buffer) {
  const bytes = new Uint8Array(seed);
  seed.fill(0);
  try {
    const signer = await nativeRecoveryMlDsa87.derive(bytes);
    const gatewayKey = bytesToBase64url(signer.publicKey);
    return { gatewayKey, gatewayKeyId: await gatewayKeyId(gatewayKey), sign: signer.sign };
  } finally {
    bytes.fill(0);
  }
}

async function signerAt(file: string) {
  const seed = await loadKeyFile(file);
  return seed ? deriveSigner(seed) : null;
}

/**
 * Loads the signer for `bound`, or creates the first key when nothing is bound yet. While a
 * reset awaits publication, the bound successor key is still the staged file.
 */
export async function loadV2GatewaySigner(
  stateDir: string,
  bound: string | null,
  pendingReset = false,
) {
  if (bound === null) {
    return deriveSigner((await loadOrCreateEndpointKey(currentFile(stateDir))).key);
  }
  const current = await signerAt(currentFile(stateDir));
  if (current?.gatewayKey === bound) {
    return current;
  }
  const staged = await signerAt(stagedFile(stateDir));
  if (staged?.gatewayKey === bound) {
    if (!pendingReset) {
      await fs.rename(stagedFile(stateDir), currentFile(stateDir));
    }
    return staged;
  }
  throw new Error(
    current
      ? "Bound OpenClaw ID v2 Gateway key mismatch"
      : "Bound OpenClaw ID v2 Gateway key missing",
  );
}

/** The retiring key of an unpublished reset, if it is still present. */
export async function loadRetiringV2GatewaySigner(stateDir: string, retiring: string) {
  const current = await signerAt(currentFile(stateDir));
  return current?.gatewayKey === retiring ? current : null;
}

/** Replaces any earlier staged key with a fresh one for a new reset request. */
export async function stageV2GatewaySigner(stateDir: string) {
  const file = stagedFile(stateDir);
  await fs.rm(file, { force: true });
  return deriveSigner((await loadOrCreateEndpointKey(file)).key);
}

export async function discardStagedV2GatewaySigner(stateDir: string, staged: string) {
  const signer = await signerAt(stagedFile(stateDir));
  if (signer?.gatewayKey === staged) {
    await fs.rm(stagedFile(stateDir), { force: true });
  }
}

/** After Discovery publishes the reset, the staged key replaces the retired one. */
export async function promoteStagedV2GatewaySigner(stateDir: string, published: string) {
  const signer = await signerAt(stagedFile(stateDir));
  if (signer?.gatewayKey !== published) {
    return (await signerAt(currentFile(stateDir)))?.gatewayKey === published;
  }
  await fs.rename(stagedFile(stateDir), currentFile(stateDir));
  return true;
}
