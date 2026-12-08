import { consumeRootOptionToken } from "openclaw/plugin-sdk/cli-argv";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

/** Inspect the published index through the read-only status manager, never status --index. */
function assertQaMemoryIndexStatus(payload: unknown, selectedAgent?: string): void {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error("Memory indexing reported success without an agent index status");
  }
  for (const entry of payload) {
    if (isRecord(entry) && entry.memoryCore === "consolidation-sidecar") {
      throw new Error(
        "Cannot verify the Memory Core sidecar index: memory status reports the selected plugin’s health, not the published index model",
      );
    }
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
      const mode = status.fallback
        ? "fallback provider"
        : typeof custom?.searchMode === "string"
          ? custom.searchMode
          : "unknown mode";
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
  if (!args.includes("memory")) {
    return;
  }
  const command: string[] = [];
  const statusArgs = ["memory", "status", "--json"];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) {
      break;
    }
    if (token === "--") {
      // Commander can still dispatch literal command names, but never options after `--`.
      const remainingNames = 2 - command.length;
      if (remainingNames > 0) {
        command.push(...args.slice(i + 1, i + 1 + remainingNames));
      }
      break;
    }
    const count = consumeRootOptionToken(args, i);
    if (count > 0) {
      statusArgs.push(...args.slice(i, i + count));
      i += count - 1;
    } else {
      command.push(token);
    }
  }
  if (
    command[0] !== "memory" ||
    (command[1] !== "index" && !(command[1] === "status" && command.includes("--index"))) ||
    command.includes("--help") ||
    command.includes("-h")
  ) {
    return;
  }
  const agentOption = command.findLastIndex(
    (arg) => arg === "--agent" || arg.startsWith("--agent="),
  );
  const option = command[agentOption];
  const agentId = (
    option === "--agent" ? command[agentOption + 1] : option?.slice("--agent=".length)
  )?.trim();
  if (agentId) {
    statusArgs.push("--agent", agentId);
  }
  assertQaMemoryIndexStatus(await readStatus(statusArgs), agentId);
}
