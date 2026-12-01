import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { packNpmSpecToArchive, resolveNpmPackArchiveMetadata } from "./install-source-utils.js";

const tempDirs = createTrackedTempDirs();

afterEach(async () => {
  vi.unstubAllEnvs();
  await tempDirs.cleanup();
});

describe("npm archive output ownership", () => {
  it.each(["pack-destination", "dry-run"])(
    "packs into its workspace despite environment %s",
    async (setting) => {
      const root = await fs.realpath(await tempDirs.make("openclaw-npm-output-"));
      const packageDir = path.join(root, "source");
      const workspace = path.join(root, "workspace");
      const unrelatedDestination = path.join(root, "unrelated");
      await Promise.all([packageDir, workspace, unrelatedDestination].map((dir) => fs.mkdir(dir)));
      const name = setting === "dry-run" ? "name" : "openclaw-output-fixture";
      const filename = `${name}-1.0.0.tgz`;
      await fs.writeFile(
        path.join(packageDir, "package.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
      const value = setting === "pack-destination" ? unrelatedDestination : "true";
      const userConfig = path.join(root, "user.npmrc");
      const globalConfig = path.join(root, "global.npmrc");
      await fs.writeFile(userConfig, "offline=true\n");
      await fs.writeFile(globalConfig, "");
      for (const key of ["pack_destination", "dry_run", "userconfig", "globalconfig", "cache"]) {
        vi.stubEnv(`npm_config_${key}`, undefined);
        vi.stubEnv(`NPM_CONFIG_${key.toUpperCase()}`, undefined);
      }
      vi.stubEnv("npm_config_userconfig", userConfig);
      vi.stubEnv("npm_config_globalconfig", globalConfig);
      vi.stubEnv("npm_config_cache", path.join(root, "cache"));
      vi.stubEnv(`npm_config_${setting.replaceAll("-", "_")}`, value);

      const result = await packNpmSpecToArchive({
        spec: packageDir,
        cwd: workspace,
        timeoutMs: 30_000,
      });

      const archivePath = path.join(workspace, filename);
      const bytes = await fs.readFile(archivePath);
      const metadata = {
        name,
        version: "1.0.0",
        resolvedSpec: `${name}@1.0.0`,
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
        shasum: createHash("sha1").update(bytes).digest("hex"),
      };
      expect(result).toEqual({
        ok: true,
        archivePath,
        metadata,
      });
      expect(await resolveNpmPackArchiveMetadata({ archivePath })).toEqual({
        ok: true,
        archivePath,
        tarballName: filename,
        metadata,
      });
      expect(await fs.readdir(workspace)).toEqual([filename]);
      expect(await fs.readdir(unrelatedDestination)).toEqual([]);
    },
  );
});
