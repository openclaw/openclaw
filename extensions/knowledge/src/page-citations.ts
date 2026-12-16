import { resolveLinks } from "./markdown-links.js";
import type { linkTargets } from "./merge.js";
import type { LoadedRecord } from "./model.js";
import { eligible } from "./retrieval.js";
import type { ScanResult } from "./scan-result.js";

export function documentLinkReader(
  targets: ReturnType<typeof linkTargets>,
  published?: ScanResult,
) {
  let claimIds: Set<string> | undefined;
  const hasRetainedClaim = (id: string) => {
    if (!published) {
      return false;
    }
    claimIds ??= new Set(
      eligible(published)
        .filter((r) => r.kind === "claim" && r.lifecycle === "superseded")
        .map((r) => r.id),
    );
    return claimIds.has(id);
  };
  return (record: LoadedRecord) =>
    resolveLinks(
      record,
      targets.candidates,
      targets.canonical,
      record.kind === "page" ? hasRetainedClaim : undefined,
    );
}
