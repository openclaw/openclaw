import { spawn } from "node:child_process";
import { createQaScriptEvidenceWriter } from "../../test/e2e/qa-lab/runtime/script-evidence.js";

const args = process.argv.slice(2);
const artifactBaseIndex = args.indexOf("--artifact-base");
const artifactBase = args[artifactBaseIndex + 1];
if (artifactBaseIndex === -1 || !artifactBase || artifactBase.startsWith("-")) {
  throw new Error("--artifact-base is required");
}

const writer = createQaScriptEvidenceWriter({
  artifactBase,
  logFileName: "cli-plugin-install-sources.log",
  primaryModel: "openai/gpt-5.6-luna",
  providerMode: "mock-openai",
  repoRoot: process.cwd(),
  target: {
    id: "cli-plugin-install-sources",
    title: "CLI plugin install sources",
    sourcePath: "scripts/e2e/qa-plugin-install-sources.mjs",
    docsRefs: ["docs/cli/plugins.md"],
    codeRefs: [
      "src/cli/plugins-cli.ts",
      "src/plugins/install.ts",
      "src/plugins/install-source-info.ts",
      "scripts/e2e/lib/plugins/sweep.sh",
      "scripts/e2e/lib/bundled-plugin-install-uninstall/sweep.sh",
    ],
  },
});
const requiredMarkers = [
  "Testing tgz install flow...",
  "Testing install from local folder (plugins.load.paths)...",
  "Testing install from npm spec (file:)...",
  "Testing install and update from npm registry...",
  "Testing install from git repo and plugin CLI execution...",
  "Testing marketplace install and update flows...",
  "Testing ClawHub plugin install and uninstall...",
];
const seenMarkers = new Set();
let receivedSignal = null;
const missingMarkers = [];

const runScript = (script, env, bundledShard) =>
  new Promise((resolve, reject) => {
    let bundledSelectionProven = false;
    const carry = new Map();
    const child = spawn("bash", [script], {
      env: { ...process.env, ...env },
      stdio: ["inherit", "pipe", "pipe"],
    });
    const onChunk = (stream, chunk) => {
      writer.appendLog(chunk);
      const text = `${carry.get(stream) ?? ""}${chunk}`;
      carry.set(stream, text.slice(-256));
      if (bundledShard === undefined) {
        for (const marker of requiredMarkers) {
          if (text.includes(marker)) {
            seenMarkers.add(marker);
          }
        }
      } else if (
        /bundled plugin install\/uninstall sweep passed \(([1-9]\d*) plugin\(s\)\)/u.test(text)
      ) {
        bundledSelectionProven = true;
      }
      stream.write(chunk);
    };
    child.stdout.on("data", (chunk) => onChunk(process.stdout, chunk));
    child.stderr.on("data", (chunk) => onChunk(process.stderr, chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (bundledShard !== undefined && !bundledSelectionProven) {
        missingMarkers.push(
          `bundled plugin install/uninstall sweep passed (>0 plugin(s)), shard ${bundledShard}`,
        );
      }
      receivedSignal ??= signal;
      resolve(code ?? 1);
    });
  });

const startedAt = Date.now();
let status = await runScript("scripts/e2e/plugins-docker.sh", {
  OPENCLAW_PLUGINS_E2E_CLAWHUB: "1",
  OPENCLAW_PLUGINS_E2E_LIVE_CLAWHUB: "0",
});
missingMarkers.push(...requiredMarkers.filter((marker) => !seenMarkers.has(marker)));
if (status === 0) {
  const { env } = process;
  const script = "scripts/e2e/bundled-plugin-install-uninstall-docker.sh";
  if (
    env.OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL ||
    env.OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX ||
    env.OPENCLAW_BUNDLED_PLUGIN_SWEEP_IDS ||
    env.OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE
  ) {
    status = await runScript(script, {}, env.OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX ?? "0");
  } else {
    const image =
      env.OPENCLAW_PLUGINS_E2E_IMAGE || env.OPENCLAW_DOCKER_E2E_IMAGE || "openclaw-plugins-e2e";
    const results = await Promise.all(
      [0, 1].map((index) =>
        runScript(
          script,
          {
            OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE: image,
            OPENCLAW_SKIP_DOCKER_BUILD: "1",
            OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE: "1",
            OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL: "2",
            OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX: String(index),
          },
          index,
        ),
      ),
    );
    status = results.find((code) => code !== 0) ?? 0;
  }
}
if (missingMarkers.length > 0) {
  status = 1;
}
await writer.write({
  status: status === 0 ? "pass" : "fail",
  durationMs: Date.now() - startedAt,
  ...(missingMarkers.length > 0
    ? { details: `missing executable assertion marker(s): ${missingMarkers.join(", ")}` }
    : {}),
});

if (receivedSignal) {
  process.kill(process.pid, receivedSignal);
}
process.exit(status);
