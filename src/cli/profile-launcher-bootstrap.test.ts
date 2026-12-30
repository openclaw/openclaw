import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { forwardToReleaseLauncher } from "../../release-launcher-forward.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";

const sharedModuleLoaded = vi.hoisted(() => vi.fn());
vi.mock("./profile-launcher.js", async (original) => {
  sharedModuleLoaded();
  return original<typeof import("./profile-launcher.js")>();
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.skipIf(process.platform !== "linux")(
  "keeps version calls without a profile release out of the shared resolver",
  async () => {
    const home = dirs.make("profile-launcher-bootstrap-");
    const root = path.join(home, "node_modules", "openclaw");
    const cli = path.join(root, "dist", "cli");
    await fs.mkdir(cli, { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
    for (const name of ["profile-launcher", "profile-launcher-bootstrap"]) {
      await fs.writeFile(
        path.join(cli, `${name}.js`),
        `export { resolveProfileLauncher } from ${JSON.stringify(new URL(`./${name}.ts`, import.meta.url).href)};`,
      );
    }
    vi.stubEnv("OPENCLAW_HOME", home);
    for (const key of [
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_CONTAINER",
      "OPENCLAW_RELEASE_LAUNCHER_FORWARDED",
    ]) {
      vi.stubEnv(key, undefined);
    }
    vi.spyOn(process, "argv", "get").mockReturnValue(["node", "openclaw", "--version"]);
    for (const profile of [undefined, "default", "work"]) {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      await expect(
        forwardToReleaseLauncher(pathToFileURL(root + path.sep), async () => true),
      ).resolves.toBe(false);
    }
    expect(sharedModuleLoaded).not.toHaveBeenCalled();
  },
);
