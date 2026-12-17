import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [baseline, archive] = process.argv.slice(2);
assert.match(
  baseline ?? "",
  /^2026\.\d+\.\d+$/u,
  "Pass a published baseline version and candidate tarball",
);
assert.ok(archive, "Pass the candidate tarball");
const target = path.resolve(archive);
const buildInfo = "dist/build-info.json";
const expectedBuild = JSON.parse(
  execFileSync("tar", ["-xOf", target, "package/" + buildInfo], { encoding: "utf8" }),
);
assert.match(expectedBuild.commit, /^[a-f0-9]{40}$/u);
const root = mkdtempSync(path.join(tmpdir(), "openclaw-ollama-upgrade-"));
const prefix = path.join(root, "npm");
const state = path.join(root, "state");
const cli = path.join(prefix, "bin", "openclaw");
const env = {
  ...process.env,
  HOME: root,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  npm_config_prefix: prefix,
  PATH: path.dirname(cli) + path.delimiter + process.env.PATH,
};
const plain = "ollama/team-vision:latest";
const namespaced = "ollama/ollama/team-vision:latest";
const models = {
  [plain]: { alias: "plain", params: { topP: 0.9 } },
  [namespaced]: { alias: "namespaced", params: { temperature: 0.27 } },
};
const llm = {
  allowAuthProfileOverride: false,
  allowModelOverride: true,
  allowedModels: [namespaced],
  allowedCompletionModels: [namespaced],
};
const config = (key) =>
  JSON.parse(
    execFileSync(cli, ["config", "get", key, "--json"], { env, cwd: root, encoding: "utf8" }),
  );
const run = (binary, args) => execFileSync(binary, args, { env, cwd: root, stdio: "inherit" });
try {
  mkdirSync(state, { mode: 0o700 });
  run("npm", ["install", "--global", "--no-audit", "--no-fund", `openclaw@${baseline}`]);
  run(cli, [
    "config",
    "set",
    "--batch-json",
    JSON.stringify([
      { path: "gateway.mode", value: "local" },
      {
        path: "models.providers.ollama",
        value: {
          api: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          apiKey: "local-proof",
          models: ["team-vision:latest", "ollama/team-vision:latest"].map((id) => ({
            id,
            name: id,
          })),
        },
      },
      { path: "agents.defaults.model.primary", value: namespaced },
      { path: "agents.defaults.models", value: models },
      { path: "plugins.entries.llm-task.llm", value: llm },
    ]),
  ]);
  const check = () => {
    assert.equal(config("agents.defaults.model.primary"), namespaced);
    assert.deepEqual(config("agents.defaults.models"), models);
    assert.deepEqual(config("plugins.entries.llm-task.llm"), llm);
  };
  check();
  run(cli, [
    "update",
    "--channel",
    "stable",
    "--tag",
    `file:${target}`,
    "--yes",
    "--no-restart",
    "--json",
  ]);
  const installed = JSON.parse(
    readFileSync(path.join(prefix, "lib/node_modules/openclaw", buildInfo), "utf8"),
  );
  assert.deepEqual(installed, expectedBuild, "old updater did not install the candidate archive");
  console.log("Installed candidate:", installed.commit);
  check();
  run(cli, ["models", "set", plain]);
  run(cli, ["models", "set", namespaced]);
  check();
  console.log(
    "Ollama primary, both model settings and exact plugin permissions survived",
    baseline,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
