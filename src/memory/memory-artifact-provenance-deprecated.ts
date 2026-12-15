import type { AgentToolResult } from "../../packages/agent-core/src/types.js";
import type { MemoryReadResult } from "../../packages/memory-host-sdk/src/host/types.js";
import { jsonResult } from "../agents/tools/tool-results.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";

// OpenClaw no longer keeps per-file trust records for memory files. These names stay
// for one stable release so plugins built against them keep loading, then go away.
const REMOVAL =
  "Memory files are no longer quarantined, so there is nothing to record or read. This name is removed in the next stable release.";

function warn(method: string, replacement: string): void {
  warnPluginSdkDeprecation({
    family: "memory-artifact-provenance",
    method,
    replacement,
    compatibility: REMOVAL,
  });
}

/** @deprecated Memory files are no longer quarantined. Removed in the next stable release. */
export type MemoryArtifactOriginClass = "agent" | "untrusted";

/** @deprecated Memory files are no longer quarantined. Removed in the next stable release. */
export type MemoryArtifactProvenance = {
  fileHash: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

/** @deprecated Memory files are no longer quarantined. Removed in the next stable release. */
export function normalizeMemoryArtifactRelativePath(relativePath: string): string | undefined {
  const normalized = relativePath.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return undefined;
  }
  if (
    ["MEMORY.md", "memory.md", "USER.md"].includes(normalized) ||
    /^users\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\/USER\.md$/.test(normalized)
  ) {
    return normalized;
  }
  if (
    !normalized.startsWith("memory/") ||
    !normalized.endsWith(".md") ||
    normalized.startsWith("memory/dreaming/") ||
    normalized.startsWith("memory/.dreams/")
  ) {
    return undefined;
  }
  return normalized;
}

/** @deprecated Memory files are no longer quarantined; returns no records. Removed in the next stable release. */
export async function listMemoryArtifactProvenance(_params: {
  workspaceDir: string;
}): Promise<Array<{ relativePath: string; provenance: MemoryArtifactProvenance }>> {
  warn("listMemoryArtifactProvenance", "nothing (memory files are not quarantined)");
  return [];
}

/** @deprecated Memory files are no longer quarantined; returns no record. Removed in the next stable release. */
export async function readMemoryArtifactProvenance(_params: {
  workspaceDir: string;
  relativePath: string;
  fileHash?: string;
}): Promise<MemoryArtifactProvenance | undefined> {
  warn("readMemoryArtifactProvenance", "nothing (memory files are not quarantined)");
  return undefined;
}

/** @deprecated Memory files are no longer quarantined; records nothing. Removed in the next stable release. */
export async function recordCuratedMemoryArtifactRewrite(_params: {
  workspaceDir: string;
  relativePath: string;
  contentAfter: string;
  observedAt: number;
}): Promise<(() => Promise<void>) | undefined> {
  warn("recordCuratedMemoryArtifactRewrite", "a plain file write");
  return undefined;
}

/** @deprecated Memory reads are no longer tracked; runs the read and reports no source. Removed in the next stable release. */
export async function captureMemoryReadSource(read: () => Promise<MemoryReadResult>): Promise<{
  result: MemoryReadResult;
  source: { workspaceDir: string; relativePath: string; fileHash: string } | undefined;
}> {
  warn("captureMemoryReadSource", "readMemoryFile");
  return { result: await read(), source: undefined };
}

/** @deprecated Recalled memory is no longer marked; same as jsonResult. Removed in the next stable release. */
export function memoryRecallResult<TDetails>(
  payload: TDetails,
  _untrusted: boolean,
): AgentToolResult<TDetails> {
  warn("memoryRecallResult", "jsonResult");
  return jsonResult(payload);
}
