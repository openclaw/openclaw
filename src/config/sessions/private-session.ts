import type { SessionEntry } from "./types.js";

export function isPrivateOrIncognitoEntry(
  entry: Pick<SessionEntry, "incognito" | "privateSession"> | undefined,
): boolean {
  return entry?.incognito === true || entry?.privateSession === true;
}
