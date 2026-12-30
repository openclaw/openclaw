import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withNodeParent } from "../test-utils/node-process.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { runPluginMaintenance } from "./release-commands.js";

it("starts the release's own update command under the parent's compiler flags (#1546)", async () => {
  await withTempDir("openclaw-release-command-", async (root) => {
    // The release's CLI reports the flags its own process runs under as its JSON result.
    await fs.writeFile(
      path.join(root, "openclaw.mjs"),
      `console.log(JSON.stringify({ status: "ok", npm: { outcomes: [] }, sync: { errors: [], warnings: [] }, execArgv: process.execArgv, argv: process.argv.slice(2) }));`,
    );
    const { plugins } = await withNodeParent(["--no-opt"], () =>
      runPluginMaintenance({
        root,
        node: process.execPath,
        env: process.env,
        channel: "stable",
        timeoutMs: 30_000,
      }),
    );
    expect(plugins).toMatchObject({
      execArgv: ["--no-opt"],
      argv: ["update", "plugins", "--json", "--channel", "stable", "--timeout", "30"],
    });
  });
});
