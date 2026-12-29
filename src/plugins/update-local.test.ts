import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  snapshotTemplateDependencyDirectory,
  materializeTemplateDependencyDirectory,
} from "../templates/dependency-directory.js";
import { digestTemplateBytes } from "../templates/digest.js";
import { writeArtifacts } from "./public-surface.test-support.js";
import { packToArchive } from "./test-helpers/archive-fixtures.js";
import { updateNpmInstalledPlugins } from "./update-installed.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});

function fixture(approve = false, destination = "extensions") {
  const root = dirs.make("openclaw-local-update-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const installPath = join(root, destination, "sample");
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
  const reviewStarted = vi.fn();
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
        ? async (review) => {
            reviewStarted();
            return { reviewToken: review.reviewToken };
          }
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
    reviewStarted,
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
  expect((await f.update(f.dir)).outcomes[0]?.message).toMatch(/newer version/);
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

it("skips missing sources and retained receipts without proposing a replacement", async () => {
  const f = fixture();
  expect((await f.update(join(f.root, "missing.tgz"), true)).outcomes[0]).toMatchObject({
    status: "skipped",
    message: expect.stringContaining("local source is missing"),
  });
  expect(
    (await f.update(join(f.root, "imports", "plugins", `${"a".repeat(64)}.tgz`), true)).outcomes[0]
      ?.message,
  ).toMatch(/review the recorded source/i);
});

it("keeps a matching checkout outside the profile's extensions directory intact", async () => {
  const f = fixture(true, "projects");
  expect((await f.update(f.dir)).outcomes[0]?.status).toBe("skipped");
  expect(f.installed()).toContain("1.0.0");
});

it("requires a native manifest and rejects a bundle with a newer package.json", async () => {
  const f = fixture(true);
  renameSync(join(f.dir, "openclaw.plugin.json"), join(f.dir, "original.json"));
  expect((await f.update(f.dir, true)).outcomes[0]?.message).toMatch(/openclaw.plugin.json/);
  writeArtifacts(f.dir, {
    "package.json": { name: "sample", version: "3.0.0" },
    ".claude-plugin/plugin.json": { name: "sample", version: "0.9.0" },
  });
  expect((await f.update(f.dir)).outcomes[0]?.message).toMatch(/native plugin package/);
  expect(f.reviewStarted).not.toHaveBeenCalled();
  expect(f.installed()).toContain("1.0.0");
});

it("does not recreate a target removed during review", async () => {
  const f = fixture(true);
  f.reviewStarted.mockImplementationOnce(() => renameSync(f.installPath, join(f.root, "removed")));
  expect((await f.update(f.dir)).outcomes[0]?.status).toBe("error");
  expect(f.reviewStarted).toHaveBeenCalledOnce();
  expect(existsSync(f.installPath)).toBe(false);
});

it("updates a Template dependency only after reviewing the new digest and capabilities", async () => {
  const f = fixture();
  const selection = { rootDir: f.root, path: "source" };
  async function packDigest() {
    const snapshot = await snapshotTemplateDependencyDirectory(selection);
    await using prepared = await materializeTemplateDependencyDirectory({ ...selection, snapshot });
    return digestTemplateBytes(readFileSync(await prepared.createArchive()));
  }
  f.write(f.dir, "1.0.0");
  const previous = await packDigest();
  f.write(f.dir, "2.0.0");
  const next = await packDigest();
  const data = join(f.root, "agent-data");
  writeFileSync(data, "existing data");
  const agents = { entries: { example: { workspace: f.root } } };
  const record = {
    source: "archive" as const,
    sourcePath: f.dir,
    installPath: f.installPath,
    version: "1.0.0",
    integrity: previous,
  };
  const config = {
    agents,
    plugins: { entries: { sample: { enabled: false } }, installs: { sample: record } },
  };
  const review = vi.fn();
  const update = (dryRun: boolean, approved: boolean) =>
    updateNpmInstalledPlugins({
      config,
      pluginIds: ["sample"],
      explicitLocalUpdate: true,
      dryRun,
      onIntegrityDrift: async (drift) => {
        expect(drift).toMatchObject({
          pluginId: "sample",
          spec: f.dir,
          expectedIntegrity: previous,
          actualIntegrity: next,
          dryRun,
        });
        return approved;
      },
      onCapabilityConsent: async (details) => {
        review();
        return { reviewToken: details.reviewToken };
      },
    });
  expect((await update(true, false)).outcomes[0]).toMatchObject({ nextVersion: "2.0.0" });
  expect((await update(false, false)).outcomes[0]?.message).toMatch(/Owner approval required/);
  expect(review).not.toHaveBeenCalled();
  expect(f.installed()).toContain("1.0.0");
  const result = await update(false, true);
  expect(result.outcomes[0]).toMatchObject({ status: "updated" });
  expect(review).toHaveBeenCalledOnce();
  expect(result.config).toMatchObject({
    agents,
    plugins: {
      entries: { sample: { enabled: false } },
      installs: {
        sample: { ...record, version: "2.0.0", integrity: next, acceptedSurfaceIntegrity: next },
      },
    },
  });
  expect(f.installed()).toContain("2.0.0");
  expect(readFileSync(data, "utf8")).toBe("existing data");
});
