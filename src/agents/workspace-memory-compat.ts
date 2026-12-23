import {
  getAgentWorkspaceMemoryResources,
  WorkspaceAccessUnavailableError,
} from "./workspace-access.js";

/** @deprecated Use provider-owned staged publication. */
export type AgentWorkspaceMemoryCopyV1 = {
  version: 1;
  copies: ReadonlyArray<{
    sourceWorkspaceDir: string;
    sourceRelativePath: string;
    content: Uint8Array;
    destination: { version: 1; id: string; relativePath: string };
    readDestination: () => Promise<Uint8Array | undefined>;
  }>;
  publish: () => Promise<void>;
};

export async function listAgentWorkspaceMemoryResourceIds(): Promise<string[]> {
  const declared = getAgentWorkspaceMemoryResources().map(({ id }) => id);
  const { listHistoricalMemoryResourceIds } = await import("../memory/memory-artifact-history.js");
  return [...new Set([...declared, ...(await listHistoricalMemoryResourceIds())])];
}

/** @deprecated Use ordinary workspace access instead of provenance admission. */
export async function admitAgentWorkspaceMemoryResource(_resourceId: string): Promise<void> {
  throw new WorkspaceAccessUnavailableError(
    "Memory admission retired; use ordinary workspace access",
  );
}

/** @deprecated Use provider-owned staged publication. Never publish without the V1 guarantees. */
export async function withAgentWorkspaceMemoryCopy(
  _params: AgentWorkspaceMemoryCopyV1,
): Promise<void> {
  throw new WorkspaceAccessUnavailableError(
    "Memory copy retired; use provider-owned staged publication",
  );
}
