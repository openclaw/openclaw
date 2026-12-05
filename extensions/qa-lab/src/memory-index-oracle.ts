import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

/** Inspect the published index through the read-only status manager, never status --index. */
export function assertQaMemoryIndexStatus(payload: unknown, selectedAgent?: string): void {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error("Memory indexing reported success without an agent index status");
  }
  for (const entry of payload) {
    if (
      !isRecord(entry) ||
      typeof entry.agentId !== "string" ||
      (selectedAgent !== undefined && selectedAgent !== entry.agentId) ||
      !isRecord(entry.status)
    ) {
      throw new Error(
        `Memory indexing reported success without an index status for ${selectedAgent ?? "each agent"}`,
      );
    }
    const status = entry.status;
    const custom = isRecord(status.custom) ? status.custom : undefined;
    const identity = isRecord(custom?.indexIdentity) ? custom.indexIdentity : undefined;
    if (identity?.status !== "valid") {
      const reason =
        typeof identity?.reason === "string" ? identity.reason : "missing index identity";
      throw new Error(`Memory indexing reported success for ${entry.agentId}: ${reason}`);
    }
    if (status.requestedProvider === "none") {
      continue;
    }
    if (custom?.searchMode !== "hybrid" || status.fallback) {
      const mode = status.fallback ? "fallback provider" : (custom?.searchMode ?? "unknown mode");
      throw new Error(
        `Memory indexing reported success for ${entry.agentId} using ${mode} instead of the configured embedding model`,
      );
    }
    if (typeof status.model !== "string" || !status.model.trim()) {
      throw new Error(
        `Memory indexing reported success for ${entry.agentId} without a verified embedding model`,
      );
    }
    const vector = isRecord(status.vector) ? status.vector : undefined;
    if (
      typeof status.chunks === "number" &&
      status.chunks > 0 &&
      vector?.enabled === true &&
      (!isRecord(vector.index) || vector.index.state !== "complete")
    ) {
      throw new Error(
        `Memory indexing reported success for ${entry.agentId} without a complete vector index`,
      );
    }
  }
}

export async function verifyQaMemoryIndexCommand(
  args: readonly string[],
  readStatus: (args: string[]) => Promise<unknown>,
): Promise<void> {
  if (
    args[0] !== "memory" ||
    (args[1] !== "index" && !(args[1] === "status" && args.includes("--index"))) ||
    args.includes("--help") ||
    args.includes("-h")
  ) {
    return;
  }
  const agentOption = args.findIndex((arg) => arg === "--agent" || arg.startsWith("--agent="));
  const option = args[agentOption];
  const agentId = (
    option === "--agent" ? args[agentOption + 1] : option?.slice("--agent=".length)
  )?.trim();
  const statusArgs = ["memory", "status", "--json", ...(agentId ? ["--agent", agentId] : [])];
  assertQaMemoryIndexStatus(await readStatus(statusArgs), agentId);
}
