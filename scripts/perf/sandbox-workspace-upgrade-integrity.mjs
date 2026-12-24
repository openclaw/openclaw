import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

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
