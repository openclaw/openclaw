import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { it, vi } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createCommandFixture, type CommandFixture } from "../helpers/command-fixture.js";

export type MacScriptFixture = CommandFixture;

// On Linux, hdiutil fixtures supply decoded images. Run the same selection
// code without requiring macOS Foundation or changing the restricted PATH.
export function installDiskImageRuntime(bin: string) {
  if (process.platform === "darwin") {
    return;
  }
  const node = resolveTestNodeExecPath().replaceAll("'", "'\\''");
  writeFileSync(
    path.join(bin, "osascript"),
    `#!/bin/bash
set -euo pipefail
[[ "$1 $2 $3 $5" == "-l JavaScript -e --" ]]
exec '${node}' --input-type=commonjs -e "$4"'
const fs = require("node:fs");
const images = JSON.parse(fs.readFileSync(0, "utf8")).images;
function readLink(file) {
  try {
    return fs.readlinkSync(file);
  } catch (error) {
    if (["EINVAL", "ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
process.stdout.write(selectDevices(images, process.argv.slice(1), process.cwd(), readLink, console.error));
' -- "\${@:6}"
`,
    { flag: "wx", mode: 0o755 },
  );
}

export function createMacScriptTest() {
  const test = it.extend<{ mac: MacScriptFixture }>({
    mac: async ({ signal, onTestFinished }, use) => {
      await use(createCommandFixture({ signal, onTestFinished }, "tree"));
    },
  });
  test.aroundEach(async (runTest, { mac }) => {
    try {
      await runTest();
    } finally {
      await mac.lifetime.cleanup();
    }
  });
  test.beforeAll(() => {
    vi.setConfig({ maxConcurrency: Math.min(3, availableParallelism()) });
    return () => vi.resetConfig();
  });
  return test;
}
