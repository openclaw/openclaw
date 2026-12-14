import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import { isSessionEntryPublicationAdmissionCurrent } from "./session-entry-publication-source.js";

export function isSessionEntryReplacementReceiptUsable(
  publication: SessionEntryReplacementPublication,
  keys: readonly string[],
  databaseIdentity: string,
): boolean {
  const affected = new Set(publication.changedKeys);
  return (
    (!publication.source ||
      (publication.source.identity === databaseIdentity &&
        isSessionEntryPublicationAdmissionCurrent(publication.source))) &&
    affected.size === keys.length &&
    keys.every((key) => affected.has(key))
  );
}
