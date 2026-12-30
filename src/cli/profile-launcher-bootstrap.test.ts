import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform !== "linux").for([false, true])(
  "keeps version calls without a required handoff out of the shared resolver (matching: %s)",
  async (matching, { signal }) => {
    const home = dirs.make("profile-launcher-bootstrap-");
    const root = path.join(home, "node_modules", "openclaw");
    const cli = path.join(root, "dist", "cli");
    await fs.mkdir(cli, { recursive: true });
    const packageJson = '{"type":"module","version":"2026.12.23"}';
    await fs.writeFile(path.join(root, "package.json"), packageJson);
    if (matching) {
      const slot = path.join(home, ".openclaw-work", "git-install", "openclaw");
      await fs.mkdir(path.join(slot, "dist"), { recursive: true });
      await fs.writeFile(path.join(slot, "dist", "entry.js"), "");
      await fs.writeFile(path.join(slot, "package.json"), packageJson);
      for (const directory of [root, slot]) {
        await fs.writeFile(
          path.join(directory, "dist", "build-info.json"),
          '{"buildId":"same-build"}',
        );
      }
    }
    for (const name of ["profile-launcher", "profile-launcher-bootstrap"]) {
      await fs.writeFile(
        path.join(cli, `${name}.js`),
        `export { resolveProfileLauncher } from ${JSON.stringify(new URL(`./${name}.ts`, import.meta.url).href)};`,
      );
    }
    const shared = new URL("./profile-launcher.ts", import.meta.url);
    const sharedPath = await fs.realpath(fileURLToPath(shared));
    const script = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
let sharedLoads = 0;
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (url.startsWith("file:") && fileURLToPath(url) === ${JSON.stringify(sharedPath)}) sharedLoads++;
  return result;
} });
const { forwardToReleaseLauncher } = await import(${JSON.stringify(new URL("../../release-launcher-forward.mjs", import.meta.url).href)});
process.argv = ["node", "openclaw", "--version"];
for (const profile of [null, "default", "work"]) {
  if (profile === null) delete process.env.OPENCLAW_PROFILE;
  else process.env.OPENCLAW_PROFILE = profile;
  assert.equal(await forwardToReleaseLauncher(new URL(${JSON.stringify(pathToFileURL(root + path.sep).href)}), async () => true), false);
}
const beforeControl = sharedLoads;
await import(${JSON.stringify(shared.href)});
assert.ok(sharedLoads > 0, "Load observer did not see the explicit shared import");
assert.equal(beforeControl, 0, "Shared resolver loaded without a required handoff");
`;
    const result = await runNodeScript(
      [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        "--input-type=module",
        "--eval",
        script,
      ],
      {
        ...process.env,
        HOME: home,
        OPENCLAW_HOME: home,
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_STATE_DIR: undefined,
        OPENCLAW_CONFIG_PATH: undefined,
        OPENCLAW_CONTAINER: undefined,
        OPENCLAW_RELEASE_LAUNCHER_FORWARDED: undefined,
        NODE_OPTIONS: "",
      },
      15_000,
      { signal, maxBuffer: 64 * 1024, requireProcessTreeExit: true },
    );
    expect(result, result.stderr).toMatchObject({ error: undefined, status: 0 });
  },
);
