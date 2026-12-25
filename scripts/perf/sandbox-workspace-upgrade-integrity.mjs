import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

export const SANDBOX_IDLE_STOP_MS = 15 * 60 * 1000;
export const SANDBOX_MAX_IDLE_STOPS_PER_PASS = 32;

export function getSandboxIdleEligibleNames(rows, now) {
  return rows
    .filter(
      (row) =>
        (row.backendId === undefined || row.backendId === "docker" || row.backendId === "podman") &&
        (row.runtimeState === undefined || row.runtimeState === "ready") &&
        row.idleStoppedAtLastUsedMs !== row.lastUsedAtMs &&
        now - row.lastUsedAtMs > SANDBOX_IDLE_STOP_MS,
    )
    .map((row) => row.containerName)
    .toSorted();
}

export function assertSandboxUpgradeFilesResponse(response, expectedRoot) {
  assert.equal(response.root, expectedRoot, "Files served a different workspace root");
  assert.equal(response.file.content, "shared-notes");
}

export async function assertSandboxUpgradeProjectFiles(directory, count) {
  const names = Array.from({ length: count }, (_, index) => `file-${index}`);
  assert.deepEqual(
    (await fs.readdir(directory)).toSorted(),
    names.toSorted(),
    "Project files changed",
  );
  for (let index = 0; index < count; index++) {
    const name = `file-${index}`;
    assert.equal(await fs.readFile(path.join(directory, name), "utf8"), `value-${index}`, name);
  }
}
