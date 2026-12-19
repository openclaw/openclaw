import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.env.OPENCLAW_TEST_BUN_LAUNCHER === "1")(
  "reloads Bun plugin generations while retained callers keep their original modules",
  () => {
    const home = temp.make("plugin-bun-generations-");
    const result = spawnSync(
      process.env.BUN_BIN ?? "bun",
      [
        "--no-install",
        "--conditions=openclaw-custom",
        "src/plugins/plugin-module-generation.bun.test-support.ts",
        home,
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          TMPDIR: home,
          OPENCLAW_STATE_DIR: path.join(home, "state"),
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  },
);

it.runIf(process.env.OPENCLAW_TEST_BUN_LAUNCHER === "1")(
  "skips Jiti for a captured bundle but still records aliased createRequire calls",
  () => {
    const home = temp.make("plugin-bun-bundle-");
    const root = path.join(home, "plugin");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(root, "index.js"),
      `import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      export const help = "Some operations require a cursor.";
      export { join } from "node:path";`,
    );
    fs.writeFileSync(
      path.join(root, "alias.js"),
      `import { createRequire } from "node:module";
      const local = createRequire(import.meta.url);
      export const dep = local.resolve("./dep.cjs");`,
    );
    fs.writeFileSync(
      path.join(root, "grouped.js"),
      `import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      export const dep = (require /* keep the condition */).resolve("./dep.cjs");`,
    );
    fs.writeFileSync(path.join(root, "dep.cjs"), "module.exports = 1;");
    const result = spawnSync(
      process.env.BUN_BIN ?? "bun",
      [
        "--no-install",
        "-e",
        `
      import {createPluginGenerationArtifact} from "./src/plugins/plugin-generation-capture.ts";
      globalThis.openclawStandaloneLoadJitiFactory = () => {
        throw new Error("Fully captured JavaScript bundle requested Jiti");
      };
      const root = process.env.HOME + "/plugin";
      const artifact = createPluginGenerationArtifact(root, undefined, run => run());
      try {
        const captured = artifact.resolve(root + "/index.js");
        artifact.prepareModule(captured);
        const imports = [...artifact.moduleFacts(captured).staticImports];
        delete globalThis.openclawStandaloneLoadJitiFactory;
        const alias = artifact.resolve(root + "/alias.js");
        artifact.prepareModule(alias);
        const grouped = artifact.resolve(root + "/grouped.js");
        artifact.prepareModule(grouped);
        console.log(JSON.stringify({
          imports,
          required: artifact.moduleFacts(alias).isRequireReference("./dep.cjs"),
          grouped: artifact.moduleFacts(grouped).isRequireReference("./dep.cjs"),
        }));
      } finally {
        artifact.dispose();
      }
    `,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { PATH: process.env.PATH, HOME: home, OPENCLAW_STATE_DIR: path.join(home, "state") },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      imports: ["node:module", "node:path"],
      required: true,
      grouped: true,
    });
  },
);
