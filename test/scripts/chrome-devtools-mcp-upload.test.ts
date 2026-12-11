import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const run = promisify(execFile);

it.skipIf(process.platform === "win32")("settles real MCP upload descriptors and its owning queue", async () => {
  const packageRoot = path.dirname(require.resolve("chrome-devtools-mcp/package.json"));
  const fixture = fileURLToPath(new URL("./fixtures/chrome-devtools-mcp-upload.mjs", import.meta.url));
  const { stdout } = await run(process.execPath, [fixture, packageRoot, "", "", "candidate"], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1", CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
  });
  const proof = JSON.parse(stdout);
  expect(proof.realToolHandler).toBe(true);
  expect(proof.realTaskRunner).toBe(true);
  expect(proof.closedDescriptors).toBe(proof.openedDescriptors);
  expect(proof.queueReleases).toBe(10);
  expect(proof.outcomes.map((item: { name: string }) => item.name)).toEqual([
    "fifo", "symlink", "regular", "absolute-deadline", "ordinary-filePaths",
    "late-real-descriptor", "read-transfer-deadline",
    "delayed-creation", "delayed-final", "committed-late-reply",
    "chooser-timeout-before-click", "click-failure-before-chooser",
  ]);
}, 15_000);
