import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";

export async function captureSharedWorkspaceEngineStore(
  engine: SandboxContainerEngine,
): Promise<string | undefined> {
  if (engine.id !== "podman") {
    return undefined;
  }
  const result = await execContainer(engine, ["info", "--format", "{{json .Store}}"]);
  const store: unknown = JSON.parse(result.stdout);
  if (!isRecord(store)) {
    throw new Error("Podman did not identify its original container store");
  }
  const identity = [store.graphRoot, store.runRoot, store.graphDriverName];
  if (identity.some((part) => typeof part !== "string" || !part)) {
    throw new Error("Podman did not identify its original container store");
  }
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
