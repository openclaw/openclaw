import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { describeStandaloneRuntime, sha256File } from "../lib/bun-standalone-contract.mjs";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const archiveName = "openclaw-aot-js-darwin-arm64-macos27-only";

function smoke(root, home, binary, timeout) {
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: path.join(root, "tmp"),
    OPENCLAW_STATE_DIR: path.join(home, "state"),
    OPENCLAW_CONFIG_PATH: path.join(home, "config.json"),
    OPENCLAW_NO_RESPAWN: "1",
  };
  const options = ["--version", "--help"];
  const log = fs.openSync(path.join(root, "evidence/smoke.log"), "w");
  try {
    for (const option of options) {
      execFileSync(binary, [option], {
        cwd: home,
        env,
        timeout,
        killSignal: "SIGKILL",
        stdio: ["ignore", log, log],
      });
    }
  } finally {
    fs.closeSync(log);
  }
  return options;
}

async function verify(root, home, timeout) {
  const archive = path.join(root, archiveName + ".tar.gz");
  assert(
    !fs.existsSync(archive) && !fs.existsSync(path.join(root, "evidence/output.json")),
    "This directory already has an archive or receipt. Use a fresh AOT_ROOT.",
  );
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  const write = (name, data) =>
    fs.writeFileSync(path.join(root, name), JSON.stringify(data, null, 2) + "\n");
  const manifest = read("output/manifest.json");
  assert.equal(manifest.mode, "aot");
  assert.deepEqual(manifest.target, { platform: "darwin", arch: "arm64" });
  assert.match(process.env.SOURCE_SHA ?? "", /^[a-f0-9]{40}$/u);
  assert.equal(manifest.openclaw.commit, process.env.SOURCE_SHA);
  assert.deepEqual(manifest.macos.entitlements, {
    "com.apple.security.cs.disable-library-validation": true,
  });
  assert.equal(manifest.executable.path, "openclaw");

  const buildTimestamp = process.env.OPENCLAW_BUILD_TIMESTAMP;
  assert(
    buildTimestamp && Number.isFinite(Date.parse(buildTimestamp)),
    "Invalid OPENCLAW_BUILD_TIMESTAMP",
  );
  const binary = path.join(root, "output/openclaw");
  assert.equal(await sha256File(binary), manifest.executable.sha256);
  const pins = JSON.parse(
    execFileSync(path.join(root, "helper"), ["inspect-output"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  const { bunCommit, webkitCommit, executableSha256 } = read("evidence/compiler.json");
  assert.deepEqual(
    { bunCommit, webkitCommit, executableSha256 },
    pins,
    "Compiler identity mismatch",
  );
  const machOBuildVersion = read("evidence/output-mach-o.json");
  const requestedDeploymentTarget = process.env.OPENCLAW_MACOS_DEPLOYMENT_TARGET;
  assert.equal(
    requestedDeploymentTarget,
    machOBuildVersion.minimumOperatingSystem,
    "Invalid OPENCLAW_MACOS_DEPLOYMENT_TARGET",
  );
  const runtime = await describeStandaloneRuntime(path.join(root, "output/runtime"));
  for (const [key, value] of Object.entries(runtime)) {
    assert.equal(manifest.runtime[key], value, "Runtime manifest mismatch for " + key);
  }
  const descriptor = {
    sourceSha: process.env.SOURCE_SHA,
    buildTimestamp,
    requestedDeploymentTarget,
    machOBuildVersion,
    compatibility: "macOS 27-only experiment. macOS 15 unsupported.",
    bunCommit,
    webkitCommit,
    compilerSha256: executableSha256,
    profile: "emitted-js-standard",
    signed: false,
    notarized: false,
    smoke: smoke(root, home, binary, timeout),
    qualification: "Experimental. Full runtime and distribution qualification remain separate.",
  };
  write("output/experimental-artifact.json", descriptor);

  execFileSync(
    "/usr/bin/tar",
    [
      "--no-mac-metadata",
      "-czf",
      archive,
      "-s",
      ",^output," + archiveName + ",S",
      "-C",
      root,
      "output",
    ],
    { stdio: "inherit" },
  );
  write("evidence/output.json", {
    ...descriptor,
    archiveSha256: await sha256File(archive),
    archiveBytes: fs.statSync(archive).size,
    executableSha256: manifest.executable.sha256,
  });
}

try {
  const { values } = parseArgs({ options: { "timeout-ms": { type: "string" } } });
  const timeout = parseStrictIntegerOption({
    label: "--timeout-ms",
    raw: values["timeout-ms"],
    min: 1,
    fallback: 120_000,
  });
  assert(timeout <= 2_147_483_647, "--timeout-ms must be at most 2147483647");
  const root = process.env.AOT_ROOT;
  assert(root && path.isAbsolute(root), "Set AOT_ROOT to the absolute workflow output directory");
  const home = path.join(root, "smoke-home");
  fs.mkdirSync(home, { mode: 0o700 });
  try {
    await verify(root, home, timeout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
} catch (error) {
  console.error(error);
  console.error("[aot-artifact] FAILED (exit 1)");
  process.exitCode = 1;
}
