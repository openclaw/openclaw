import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { assertSandboxUpgradeProjectFiles } from "../../scripts/perf/sandbox-workspace-upgrade-integrity.mjs";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("checks every generated project filename and payload", async () => {
  const directory = createTempDir("sandbox-upgrade-integrity-");
  for (let index = 0; index < 12; index++) {
    await fs.writeFile(path.join(directory, `file-${index}`), `value-${index}`);
  }
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).resolves.toBeUndefined();

  const first = path.join(directory, "file-0");
  await fs.writeFile(first, "");
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow("file-0");
  await fs.writeFile(first, "value-0");

  await fs.rename(first, path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
  await fs.rm(path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
});
