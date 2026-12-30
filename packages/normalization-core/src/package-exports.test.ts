import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildPackageDistEntriesFromExports } from "../../../scripts/lib/workspace-package-entries.mts";
import { execNodeEvalSync } from "../../../src/test-utils/node-process.js";

type PackageManifest = {
  exports: Record<
    string,
    {
      default: string;
      import: string;
      types: string;
    }
  >;
  scripts: { build: string };
};

const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
const manifest = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as PackageManifest;

describe("normalization-core package exports", () => {
  it("loads numeric helpers without loading runtime timeout settings", () => {
    const entry = buildPackageDistEntriesFromExports("normalization-core")["number-coercion"];
    const output = execNodeEvalSync(`
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/timeout-defaults.ts")) throw new Error("numeric import loaded timeout defaults");
        return next(url, context);
      } });
      const { resolveTimerTimeoutMs } = await import(${JSON.stringify("./" + entry)});
      console.log(resolveTimerTimeoutMs(10.5, 1));
    `);
    expect(output.trim()).toBe("10");
  });

  it("validates configured and environment timeouts against the numeric owner's limit", () => {
    const resolver = new URL("./timeout-defaults.ts", import.meta.url).href;
    const output = execNodeEvalSync(
      `
      import { registerHooks } from "node:module";
      const resolver = ${JSON.stringify(resolver)};
      const owner = new URL("./number-coercion.ts", resolver).href;
      registerHooks({ load(url, context, next) {
        if (url !== owner) return next(url, context);
        return {
          format: "module",
          shortCircuit: true,
          source: "export * from " + JSON.stringify(owner + "?actual") + "; export const MAX_TIMER_TIMEOUT_MS = 20;",
        };
      } });
      const { resolvePackageTimeoutMs } = await import(resolver);
      const read = (cfg, env) => resolvePackageTimeoutMs("sample", 99, cfg, env);
      const values = [1, 20, 21, 0, 1.5, undefined];
      console.log(JSON.stringify({
        entry: import.meta.resolve("@openclaw/normalization-core/timeout-defaults"),
        config: values.map(sample => read({ timeouts: { sample } }, {})),
        env: values.map(sample => read({}, { OPENCLAW_TIMEOUTS: JSON.stringify({ sample }) })),
      }));
    `,
      { cwd: new URL("..", import.meta.url) },
    );
    const expected = [1, 20, 99, 99, 99, 99];
    expect(JSON.parse(output)).toEqual({
      entry: new URL("../dist/timeout-defaults.mjs", import.meta.url).href,
      config: expected,
      env: expected,
    });
  });

  it("builds every focused export from its matching source entry", () => {
    const entries = buildPackageDistEntriesFromExports("normalization-core");
    expect(manifest.scripts.build.split(/\s+/u).slice(-2)).toEqual([
      "../../scripts/build-workspace-package.mts",
      "normalization-core",
    ]);
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      const entryName = subpath === "." ? "index" : subpath.slice(2);
      expect(target).toEqual({
        types: `./dist/${entryName}.d.mts`,
        import: `./dist/${entryName}.mjs`,
        default: `./dist/${entryName}.mjs`,
      });
      const source = `packages/normalization-core/src/${entryName}.ts`;
      expect(entries[entryName]).toBe(source);
      expect(fs.existsSync(source)).toBe(true);
    }
  });
});
