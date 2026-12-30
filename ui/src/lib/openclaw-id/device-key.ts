import type { StatementSigner } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { requestResult, transactionComplete } from "../chat/control-ui-database.runtime.ts";
import { listen } from "../reactive/listener.ts";

const DB_NAME = "openclaw-id";
const STORE = "owner-devices";
const keyListeners = new Set<() => void>();

export function subscribeOwnerDeviceKey(listener: () => void) {
  keyListeners.add(listener);
  return () => {
    keyListeners.delete(listener);
  };
}

type StoredDeviceKey = { privateKey: CryptoKey; publicKey: CryptoKey };

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DB_NAME, 1);
  listen(request, "upgradeneeded", () => request.result.createObjectStore(STORE), { once: true });
  return requestResult(request);
}

async function run<T>(mode: IDBTransactionMode, operate: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE, mode);
    const [result] = await Promise.all([
      requestResult(operate(transaction.objectStore(STORE))),
      transactionComplete(transaction),
    ]);
    return result;
  } finally {
    db.close();
  }
}

async function toSigner(pair: StoredDeviceKey): Promise<StatementSigner> {
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    publicKey,
    sign: async (message) =>
      new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new Uint8Array(message))),
  };
}

async function generateOwnerDeviceKey(): Promise<{
  pair: StoredDeviceKey;
  signer: StatementSigner;
}> {
  const generated = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  // SAFETY: generateKey for an Ed25519 algorithm returns a CryptoKeyPair.
  const pair = generated as StoredDeviceKey;
  return { pair, signer: await toSigner(pair) };
}

export async function loadOwnerDeviceSigner(clawId: string): Promise<StatementSigner | undefined> {
  const pair = await run<StoredDeviceKey | undefined>("readonly", (store) => store.get(clawId));
  return pair ? await toSigner(pair) : undefined;
}

async function retainKey(key: string): Promise<StatementSigner> {
  const stored = await run<StoredDeviceKey | undefined>("readonly", (store) => store.get(key));
  if (stored) {
    return toSigner(stored);
  }
  const generated = await generateOwnerDeviceKey();
  try {
    await run("readwrite", (store) => store.add(generated.pair, key));
    return generated.signer;
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "ConstraintError") {
      throw error;
    }
    const existing = await run<StoredDeviceKey>("readonly", (store) => store.get(key));
    return toSigner(existing);
  }
}

export async function loadMailboxPeerSigner(clawId: string): Promise<StatementSigner> {
  return await retainKey(`${clawId}:mailbox`);
}

export async function ensureOwnerDeviceSigner(clawId: string): Promise<StatementSigner> {
  return await retainKey(clawId);
}

export function announceOwnerDeviceKey(): void {
  keyListeners.forEach((listener) => listener());
}
