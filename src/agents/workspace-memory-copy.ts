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

export async function withAgentWorkspaceMemoryCopy(
  params: AgentWorkspaceMemoryCopyV1,
): Promise<void> {
  const owner = await import("../memory/memory-artifact-copy.js");
  await owner.withMemoryArtifactCopy(params);
}
