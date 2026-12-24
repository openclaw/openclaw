import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sha256File, sha256Hex } from "../infra/crypto-digest.js";

export const sentMediaDigestsKey = Symbol.for("openclaw.messageDelivery.sentMediaDigests");
type SentMediaDigests = { [sentMediaDigestsKey]?: ReadonlyMap<string, string> };
export const sentMediaDigestScope = new AsyncLocalStorage<Map<string, string>>();

export function recordSentMediaDigest(filePath: string, data: Buffer): void {
  const digests = sentMediaDigestScope.getStore();
  if (digests) {
    const digest = sha256Hex(data);
    digests.set(filePath, (digests.get(filePath) ?? digest) === digest ? digest : "");
  }
}

export function copySentMediaDigests(owner?: object & SentMediaDigests): SentMediaDigests {
  const digests = owner?.[sentMediaDigestsKey];
  return digests?.size ? { [sentMediaDigestsKey]: digests } : {};
}

export async function findRewrittenSentMedia(owner: object & SentMediaDigests): Promise<string[]> {
  const rewritten: string[] = [];
  for (const [filePath, sent] of owner[sentMediaDigestsKey] ?? []) {
    const current = await sha256File(filePath).catch((error: unknown) =>
      error instanceof Error && extractErrorCode(error.cause) === "ENOENT" ? sent : undefined,
    );
    if (current !== sent) {
      rewritten.push(path.basename(filePath));
    }
  }
  return rewritten;
}
