import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  loadNpmPackageVersions,
  packNpmSpecToArchive,
  resolveNpmPackArchiveMetadata,
  resolveNpmSpecMetadata,
} from "./install-source-utils.js";

const tempDirs = createTrackedTempDirs();

afterEach(async () => {
  vi.unstubAllEnvs();
  await tempDirs.cleanup();
});

describe("npm metadata config ownership", () => {
  it("uses operator registry settings instead of the caller's project config", async () => {
    const root = await fs.realpath(await tempDirs.make("openclaw-npm-metadata-cwd-"));
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          name: "openclaw-metadata-fixture",
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { name: "openclaw-metadata-fixture", version: "1.0.0" } },
        }),
      );
    });
    const registry = await listenLoopback(server);
    const checkout = path.join(root, "checkout");
    const nested = path.join(checkout, "nested");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(checkout, "package.json"), "{}");
    await fs.writeFile(
      path.join(checkout, ".npmrc"),
      `registry=${registry}/checkout/\${OPENCLAW_TEST_NPMRC_SECRET}/\n`,
    );
    const userConfig = path.join(root, "user.npmrc");
    const globalConfig = path.join(root, "global.npmrc");
    await fs.writeFile(userConfig, `registry=${registry}/user/\n`);
    await fs.writeFile(globalConfig, `registry=${registry}/global/\n`);
    for (const key of ["registry", "userconfig", "globalconfig", "cache"]) {
      vi.stubEnv(`npm_config_${key}`, undefined);
      vi.stubEnv(`NPM_CONFIG_${key.toUpperCase()}`, undefined);
    }
    vi.stubEnv("npm_config_userconfig", userConfig);
    vi.stubEnv("npm_config_globalconfig", globalConfig);
    vi.stubEnv("npm_config_cache", path.join(root, "cache"));
    vi.stubEnv("OPENCLAW_TEST_NPMRC_SECRET", "operator-secret");

    const callerCwd = process.cwd();
    process.chdir(nested);
    try {
      expect(await resolveNpmSpecMetadata({ spec: "openclaw-metadata-fixture" })).toMatchObject({
        ok: true,
        metadata: { name: "openclaw-metadata-fixture", version: "1.0.0" },
      });
      await fs.writeFile(userConfig, "");
      expect(await loadNpmPackageVersions({ packageName: "openclaw-metadata-fixture" })).toEqual([
        "1.0.0",
      ]);
      vi.stubEnv("npm_config_registry", `${registry}/environment/`);
      expect(await resolveNpmSpecMetadata({ spec: "openclaw-metadata-fixture" })).toMatchObject({
        ok: true,
      });
    } finally {
      process.chdir(callerCwd);
      await closeHttpServer(server);
    }

    expect(requests).toContain("/user/openclaw-metadata-fixture");
    expect(requests).toContain("/global/openclaw-metadata-fixture");
    expect(requests).toContain("/environment/openclaw-metadata-fixture");
    expect(requests.filter((url) => url.startsWith("/checkout/"))).toEqual([]);
  });
});

describe("npm archive output ownership", () => {
  it.each(["pack-destination", "dry-run"])(
    "packs into its workspace despite environment %s",
    async (setting) => {
      const root = await fs.realpath(await tempDirs.make("openclaw-npm-output-"));
      const packageDir = path.join(root, "source");
      const workspace = path.join(root, "workspace");
      const unrelatedDestination = path.join(root, "unrelated");
      const caller = path.join(root, "caller");
      await Promise.all(
        [packageDir, workspace, unrelatedDestination, caller].map((dir) => fs.mkdir(dir)),
      );
      await fs.writeFile(path.join(caller, "package.json"), "{}");
      const invalidCache = path.join(caller, "not-a-directory");
      await fs.writeFile(invalidCache, "");
      await fs.writeFile(path.join(caller, ".npmrc"), `cache=${invalidCache}\n`);
      const name = setting === "dry-run" ? "name" : "openclaw-output-fixture";
      const filename = `${name}-1.0.0.tgz`;
      await fs.writeFile(
        path.join(packageDir, "package.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
      const value = setting === "pack-destination" ? unrelatedDestination : "true";
      const userConfig = path.join(root, "user.npmrc");
      const globalConfig = path.join(root, "global.npmrc");
      await fs.writeFile(userConfig, `offline=true\ncache=${path.join(root, "cache")}\n`);
      await fs.writeFile(globalConfig, "");
      for (const key of ["pack_destination", "dry_run", "userconfig", "globalconfig", "cache"]) {
        vi.stubEnv(`npm_config_${key}`, undefined);
        vi.stubEnv(`NPM_CONFIG_${key.toUpperCase()}`, undefined);
      }
      vi.stubEnv("npm_config_userconfig", userConfig);
      vi.stubEnv("npm_config_globalconfig", globalConfig);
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
      const callerCwd = process.cwd();
      process.chdir(caller);
      try {
        expect(await resolveNpmPackArchiveMetadata({ archivePath })).toEqual({
          ok: true,
          archivePath,
          tarballName: filename,
          metadata,
        });
      } finally {
        process.chdir(callerCwd);
      }
      expect(await fs.readdir(workspace)).toEqual([filename]);
      expect(await fs.readdir(unrelatedDestination)).toEqual([]);
    },
  );
});
