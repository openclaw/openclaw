import { syncDirectorySync } from "@openclaw/fs-safe/durability";

export function syncKnowledgeDirectory(directory: string): void {
  const outcome = syncDirectorySync(directory, { label: "Knowledge directory" });
  if (outcome.status !== "synced" && process.platform !== "win32") {
    throw new Error(
      `Knowledge directory synchronization unsupported: ${outcome.code ?? "unknown"}`,
    );
  }
}
