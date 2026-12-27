import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sha256File, sha256Hex } from "../infra/crypto-digest.js";

export const sentMediaDigestsKey = Symbol.for("openclaw.messageDelivery.sentMediaDigests");
type SentMediaDigests = {
  [sentMediaDigestsKey]?: ReadonlyMap<string, string>;
  allMediaDelivered?: boolean;
};
export const sentMediaDigestScope = new AsyncLocalStorage<Map<string, string>>();

function sentMediaDigest(data: Buffer): string {
  return `${data.length}:${sha256Hex(data)}`;
}

export function createDeliveredMediaContentMatcher(
  data: Buffer,
): (send: object & SentMediaDigests) => boolean {
  const digest = sentMediaDigest(data);
  return (send) =>
    send.allMediaDelivered === true &&
    [...(send[sentMediaDigestsKey]?.values() ?? [])].includes(digest);
}

export function recordSentMediaDigest(filePath: string, data: Buffer): void {
  const digests = sentMediaDigestScope.getStore();
  if (digests) {
    const digest = sentMediaDigest(data);
    digests.set(filePath, (digests.get(filePath) ?? digest) === digest ? digest : "");
  }
}

export function copySentMediaDigests(owner?: object & SentMediaDigests): SentMediaDigests {
  const digests = owner?.[sentMediaDigestsKey];
  return digests
    ? { [sentMediaDigestsKey]: digests, allMediaDelivered: owner.allMediaDelivered }
    : {};
}

export async function findRewrittenSentMedia(owner: object & SentMediaDigests): Promise<string[]> {
  const rewritten: string[] = [];
  for (const [filePath, sent] of owner[sentMediaDigestsKey] ?? []) {
    const file = await fs.stat(filePath).catch(extractErrorCode);
    if (file === "ENOENT" || (typeof file === "object" && !file.isFile())) {
      continue;
    }
    const sameSize = typeof file === "object" && sent.startsWith(`${file.size}:`);
    const current = sameSize && (await sha256File(filePath).catch(() => undefined));
    if (!current || !sent.endsWith(`:${current}`)) {
      rewritten.push(path.basename(filePath));
    }
  }
  return rewritten;
}
