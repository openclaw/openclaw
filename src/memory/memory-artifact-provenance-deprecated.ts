import type { MemoryReadResult } from "../../packages/memory-host-sdk/src/host/types.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
export { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";

const REMOVAL =
  "Automatic file quarantine has been retired. Use ordinary workspace file operations; retained write history is available through listHistoricalMemoryArtifactWrites.";

function warn(method: string, replacement: string): void {
  warnPluginSdkDeprecation({
    family: "memory-artifact-provenance",
    method,
    replacement,
    compatibility: REMOVAL,
  });
}

/** @deprecated Memory files are no longer quarantined. */
export type MemoryArtifactOriginClass = "agent" | "untrusted";

/** @deprecated Memory files are no longer quarantined. */
export type MemoryArtifactProvenance = {
  fileHash: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

/** @deprecated Use listHistoricalMemoryArtifactWrites. */
export async function listMemoryArtifactProvenance(params: {
  workspaceDir: string;
  resourceId?: string | null;
}): Promise<Array<{ relativePath: string; provenance: MemoryArtifactProvenance }>> {
  warn("listMemoryArtifactProvenance", "listHistoricalMemoryArtifactWrites");
  const { listHistoricalMemoryArtifactWrites } = await import("./memory-artifact-history.js");
  return listHistoricalMemoryArtifactWrites(params);
}

/** @deprecated Memory files are no longer quarantined; returns no record. */
export async function readMemoryArtifactProvenance(_params: {
  workspaceDir: string;
  resourceId?: string | null;
  relativePath: string;
  fileHash?: string;
}): Promise<MemoryArtifactProvenance | undefined> {
  warn("readMemoryArtifactProvenance", "nothing (memory files are not quarantined)");
  return undefined;
}

/** @deprecated Memory files are no longer quarantined; records nothing. */
export async function recordCuratedMemoryArtifactRewrite(_params: {
  workspaceDir: string;
  resourceId?: string | null;
  relativePath: string;
  contentAfter: string;
  observedAt: number;
}): Promise<(() => Promise<void>) | undefined> {
  warn("recordCuratedMemoryArtifactRewrite", "a plain file write");
  return undefined;
}

/** @deprecated Memory reads are no longer tracked; runs the read and reports no source. */
export async function captureMemoryReadSource(read: () => Promise<MemoryReadResult>): Promise<{
  result: MemoryReadResult;
  source: { workspaceDir: string; relativePath: string; fileHash: string } | undefined;
}> {
  warn("captureMemoryReadSource", "readMemoryFile");
  return { result: await read(), source: undefined };
}
