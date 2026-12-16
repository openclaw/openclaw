import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as tar from "tar/raw";
import { afterEach, expect, it } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { resolveBundledNpmCommand } from "../../src/infra/npm-command.ts";
import { spawnNodeEvalSync } from "../../src/test-utils/node-process.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);

it("checks an unpublished staged package offline after its original archive was discarded", async () => {
  const directory = temporary.make("openclaw-release-check-bundled-");
  const source = path.join(directory, "source");
  const native = "node_modules/dep/lib/native.js";
  const index = "node_modules/dep/index.js";
  const originalIndex = "export * from './lib/native.js';\n";
  const originalNative = "export const patched = true;\n";
  await fs.mkdir(path.dirname(path.join(source, native)), { recursive: true });
  await fs.mkdir(path.join(source, "dist"));
  await fs.writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      name: "openclaw",
      version: "2099.1.1-unpublished-bundled-fixture",
      type: "module",
      files: ["dist"],
      dependencies: { dep: "1.0.0" },
      bundleDependencies: ["dep"],
    }),
  );
  await fs.writeFile(
    path.join(source, "node_modules/dep/package.json"),
    '{"name":"dep","version":"1.0.0"}',
  );
  await fs.writeFile(path.join(source, index), originalIndex);
  await fs.writeFile(path.join(source, native), originalNative, { mode: 0o755 });
  // Execute the real candidate owner from its packaged location. External dependencies
  // remain bound to this test checkout; no production decisions or I/O are mocked.
  await build({
    entryPoints: ["src/update/check-release.ts"],
    outfile: path.join(source, "dist/check-release.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    plugins: [
      {
        name: "fixture-dependencies",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, async (args) => {
            if (args.pluginData === "resolving" || args.path.startsWith("node:")) {
              return undefined;
            }
            const resolved = await builder.resolve(args.path, {
              resolveDir: args.resolveDir,
              kind: args.kind,
              pluginData: "resolving",
            });
            if (
              resolved.errors.length ||
              resolved.external ||
              !/[/\\]node_modules[/\\]/u.test(resolved.path)
            ) {
              return resolved;
            }
            return { path: pathToFileURL(resolved.path).href, external: true };
          });
        },
      },
    ],
  });
  for (const name of ["openclaw-agent-schema.sql", "openclaw-state-schema.sql"]) {
    await fs.copyFile(path.join("src/state", name), path.join(source, "dist", name));
  }
  await writePackageDistInventory(source);
  const env = {
    ...process.env,
    OPENCLAW_UPDATE_PACKAGE_SPEC: "",
    npm_config_cache: path.join(directory, "npm-cache"),
    npm_config_offline: "true",
    npm_config_registry: "https://fixture.invalid/",
    npm_config_userconfig: path.join(directory, "empty-npmrc"),
    OPENCLAW_STATE_DIR: path.join(directory, "state"),
    OPENCLAW_HOME: path.join(directory, "state"),
    HOME: path.join(directory, "state"),
    USERPROFILE: path.join(directory, "state"),
  };
  await fs.writeFile(env.npm_config_userconfig, "");
  const [npm, ...npmArgs] = resolveBundledNpmCommand(["pack", "--ignore-scripts", "--json"]);
  execFileSync(npm, npmArgs, { cwd: source, env, encoding: "utf8" });
  const archives = (await fs.readdir(source)).filter((name) => name.endsWith(".tgz"));
  expect(archives).toHaveLength(1);
  const archive = path.join(source, archives[0]!);
  const staging = path.join(directory, "staging");
  await fs.mkdir(staging);
  await tar.x({ file: archive, cwd: staging });
  await fs.rm(archive);
  const candidate = path.join(staging, "package");
  await fs.rm(path.join(candidate, native));
  await fs.writeFile(path.join(candidate, index), "export {};\n");
  await fs.mkdir(env.OPENCLAW_STATE_DIR);
  const configPath = path.join(env.OPENCLAW_STATE_DIR, "openclaw.json");
  await fs.writeFile(configPath, "{}");
  const result = spawnNodeEvalSync(
    `import { checkRelease } from ${JSON.stringify(pathToFileURL(path.join(candidate, "dist/check-release.mjs")).href)};
     console.log(JSON.stringify(await checkRelease({ configPath: ${JSON.stringify(configPath)} })));`,
    { cwd: candidate, env, timeout: 20_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout), result.stdout).toMatchObject({ ok: true });
  expect(
    (await fs.stat(path.join(candidate, "dist/bundled-content-repair.json.gz"))).size,
  ).toBeGreaterThan(0);
  expect(await fs.readFile(path.join(candidate, index), "utf8")).toBe(originalIndex);
  expect(await fs.readFile(path.join(candidate, native), "utf8")).toBe(originalNative);
  if (process.platform !== "win32") {
    expect((await fs.stat(path.join(candidate, native))).mode & 0o111).toBe(0o111);
  }
  expect(await fs.readFile(configPath, "utf8")).toBe("{}");
});
