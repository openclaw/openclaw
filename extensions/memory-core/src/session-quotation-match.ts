/// <reference lib="es2024.collection" />
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";

export type QuotationCandidate = { prefix: string; length: number; hash: string };
export function quotationCandidate(snippet: string): QuotationCandidate | undefined {
  if (snippet.length < 12) {
    return undefined;
  }
  return {
    prefix: sha256Hex(snippet.slice(0, 12)),
    length: snippet.length,
    hash: sha256Hex(snippet),
  };
}
export function quotationMatcher(candidates: Iterable<QuotationCandidate>) {
  const groups = Map.groupBy(candidates, (candidate) => candidate.prefix);
  const matches = new Set<string>();
  return {
    matches,
    scan(content: string) {
      for (const line of content.split(/\r?\n/u)) {
        if (line.includes("<!-- openclaw:session-import:")) {
          continue;
        }
        for (const { index } of line.matchAll(/(?:User|Assistant): /gu)) {
          const group = groups.get(sha256Hex(line.slice(index, index + 12)));
          if (!group) {
            continue;
          }
          for (const { length, hash } of group) {
            if (
              !matches.has(hash) &&
              index + length <= line.length &&
              sha256Hex(line.slice(index, index + length)) === hash
            ) {
              matches.add(hash);
            }
          }
        }
      }
    },
  };
}
