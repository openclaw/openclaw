import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import { readPluginLoadPathsFromConfig } from "./plugin-load-path-source.js";

it("reads plugin load paths through includes and environment variables", async () => {
  await withTempDir("openclaw-plugin-load-paths-", async (dir) => {
    const configPath = path.join(dir, "openclaw.json");
    const env = { HOME: dir, PLUGIN_ROOT: "/plugins" };
    const read = () => readPluginLoadPathsFromConfig(configPath, env);
    expect(read()).toEqual([]);

    fs.writeFileSync(
      configPath,
      '{ env: { vars: { OWN_ROOT: "/own" } }, plugins: { "$include": "./plugins.json" } }',
    );
    const paths = ["${PLUGIN_ROOT}/demo", "${OWN_ROOT}/demo", "${UNSET}/demo", " ~/local "];
    fs.writeFileSync(path.join(dir, "plugins.json"), JSON.stringify({ load: { paths } }));
    expect(read()).toEqual(["/plugins/demo", "/own/demo", "${UNSET}/demo", "~/local"]);
    expect(env).toEqual({ HOME: dir, PLUGIN_ROOT: "/plugins" });

    fs.writeFileSync(configPath, "{");
    expect(read).toThrow();
  });
});
