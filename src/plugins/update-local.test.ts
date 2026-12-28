import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeArtifacts } from "./public-surface.test-support.js";
import { packToArchive } from "./test-helpers/archive-fixtures.js";
import { updateNpmInstalledPlugins } from "./update-installed.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});

function fixture(approve = false) {
  const root = dirs.make("openclaw-local-update-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const installPath = join(root, "extensions", "sample");
  const dir = join(root, "source");
  function write(target: string, version: string, providers = ["existing"], id = "sample") {
    writeArtifacts(target, {
      "package.json": { name: "sample", version, openclaw: { extensions: ["./index.js"] } },
      "index.js": `export default () => '${version}';`,
      "openclaw.plugin.json": { id, providers, configSchema: { type: "object" } },
    });
  }
  write(installPath, "1.0.0");
  write(dir, "2.0.0");
  function update(sourcePath: string, dryRun = false, explicit = true) {
    const source = sourcePath.endsWith(".tgz") ? ("archive" as const) : ("path" as const);
    return updateNpmInstalledPlugins({
      config: {
        plugins: {
          entries: { sample: { enabled: false } },
          installs: { sample: { source, sourcePath, installPath, version: "1.0.0" } },
        },
      },
      pluginIds: ["sample"],
      explicitLocalUpdate: explicit,
      onCapabilityConsent: approve
        ? async (review) => ({ reviewToken: review.reviewToken })
        : undefined,
      dryRun,
    });
  }
  return {
    root,
    dir,
    installPath,
    write,
    update,
    installed: () => readFileSync(join(installPath, "index.js"), "utf8"),
  };
}

it.each(["path", "archive"])("updates only the requested managed %s copy", async (source) => {
  const f = fixture(true);
  const sourcePath =
    source === "path"
      ? f.dir
      : await packToArchive({ pkgDir: f.dir, outDir: f.root, outName: "sample.tgz" });
  expect((await f.update(sourcePath, false, false)).outcomes[0]?.status).toBe("skipped");
  expect((await f.update(sourcePath, true)).outcomes[0]).toMatchObject({ nextVersion: "2.0.0" });
  expect(f.installed()).toContain("1.0.0");
  const result = await f.update(sourcePath);
  expect(result.outcomes[0]).toMatchObject({ status: "updated" });
  expect(result.config.plugins).toMatchObject({
    entries: { sample: { enabled: false } },
    installs: { sample: { source, sourcePath, installPath: f.installPath, version: "2.0.0" } },
  });
  expect(f.installed()).toContain("2.0.0");
});

it("keeps the installed files when the update expands capabilities", async () => {
  const f = fixture();
  f.write(f.dir, "2.0.0", ["existing", "additional"]);
  const result = await f.update(f.dir);
  expect(result.outcomes[0]).toMatchObject({
    status: "error",
    code: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
  });
  expect(f.installed()).toContain("1.0.0");
});

it("keeps the installed files on an identity change or reinstall", async () => {
  const f = fixture();
  f.write(f.dir, "2.0.0", [], "other");
  expect((await f.update(f.dir)).outcomes[0]?.message).toMatch(/mismatch/);
  f.write(f.dir, "1.0.0");
  expect((await f.update(f.dir, true)).outcomes[0]?.message).toMatch(/newer version/);
  expect((await f.update(f.installPath)).outcomes[0]?.status).toBe("skipped");
  expect(f.installed()).toContain("1.0.0");
});

it("refuses a missing target instead of installing a new plugin", async () => {
  const f = fixture(true);
  renameSync(f.installPath, join(f.root, "old"));
  expect((await f.update(f.dir)).outcomes[0]?.message).toMatch(
    /Cannot verify|existing managed copy/,
  );
  expect(existsSync(f.installPath)).toBe(false);
});
