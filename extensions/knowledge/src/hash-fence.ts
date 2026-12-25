import { Type } from "typebox";

export const HASH_PREFIX_CHARS = 16;

export const ExpectedHash = Type.String({
  pattern: `^[a-f0-9]{${HASH_PREFIX_CHARS},64}$`,
  description: `The record's current hash: the full 64-character value, or its first ${HASH_PREFIX_CHARS} or more characters as lists return it.`,
});

export const hashPrefix = (hash: string) => hash.slice(0, HASH_PREFIX_CHARS);

export function hashMatches(actual: string, expected: string): boolean {
  if (expected.length < HASH_PREFIX_CHARS || !/^[a-f0-9]+$/u.test(expected)) {
    throw new Error(
      `expectedHash must be the full record hash or its first ${HASH_PREFIX_CHARS} or more lowercase hex characters. No publication accepted.`,
    );
  }
  return actual.startsWith(expected);
}
