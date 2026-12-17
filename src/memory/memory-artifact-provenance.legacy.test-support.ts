import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";

export async function seedLegacyMemoryArtifactWrite(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore?: string;
  contentAfter: string;
  originClass: "agent" | "untrusted";
  observedAt: number;
}) {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const canonical = realpathSync.native(path.resolve(params.workspaceDir)).replaceAll("\\", "/");
  const workspaceKey = hash(process.platform === "win32" ? canonical.toLowerCase() : canonical);
  await createCorePluginStateKeyedStore({
    ownerId: "core:memory-artifact-provenance",
    namespace: "workspace-files",
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
  }).register(`${workspaceKey}:${hash(params.relativePath)}`, {
    version: 1,
    workspaceKey,
    relativePath: params.relativePath,
    reservationId: randomUUID(),
    fileHash: hash(params.contentAfter),
    originClass: params.originClass,
    observedAt: params.observedAt,
  });
}
