import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { getSystemErrorMap } from "node:util";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { remoteSourceBootstrap } from "../../scripts/crabbox-source-receiver.mts";
import { createMirrorStaging } from "../../scripts/crabbox-staging.mts";
import {
  isProviderAdvertised,
  parseProvidersFromHelp,
} from "../../scripts/crabbox-wrapper-providers.mts";
import { pnpmLockfileDocuments } from "../../scripts/lib/pnpm-lockfile-documents.mjs";
import { createStateSchemaInlinePlugin } from "../../scripts/lib/state-schema-inline-plugin.mts";
import { resolvePnpmRunner } from "../../scripts/pnpm-runner.mts";
import { spawnTerminalPty } from "../../src/process/terminal-pty.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { splitShellArgs } from "../../src/utils/shell-argv.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { isProcessAlive } from "../helpers/process-wait.js";
import { withinTest } from "../helpers/promise.js";
import { makeTempDir, useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { withShimFixture } from "./direct-run-entrypoints.test-support.js";

const fakeCrabboxVersion = "0.85.1";
const tempDirs: string[] = [];
const invocationLogTempDirs = useAutoCleanupTempDirTracker(afterEach);
const artifactTempDirs = useAutoCleanupTempDirTracker(afterEach);
const dependencyTempDirs = useAutoCleanupTempDirTracker(afterAll);
const repoRoot = process.cwd();
const require = createRequire(import.meta.url);
const bundledWrapperPath = path.join(repoRoot, ".tmp", `crabbox-wrapper-test-${process.pid}.mjs`);
const realBundledWrapperPath = bundledWrapperPath.replace(".mjs", "-real.mjs");
const bundledOutputPaths = new Set<string>();
let bundledChunkPaths: string[];
let bundledSetupPath: string;
let bundledWriterOwnerPath: string;
let preparedDependencyRoot: string | undefined;
const fakeCrabboxBinDirs = new Map<string, string>();
const fakeGitBinDirs = new Map<string, string>();
const timingPreloads = new Map<string, string>();
const GIT_COMMON_DIR_KEY = "rev-parse\u0000--git-common-dir";
const GIT_CONFIG_SPARSE_KEY = "config\u0000--bool\u0000core.sparseCheckout";
const GIT_SPARSE_LIST_KEY = "sparse-checkout\u0000list";
const GIT_STATUS_PORCELAIN_KEY = "status\u0000--porcelain=v1";
const GIT_MERGE_BASE_MAIN_HEAD_KEY = "merge-base\u0000origin/main\u0000HEAD";
const GIT_MERGE_BASE_RELEASE_HEAD_KEY = "merge-base\u0000origin/release/2026.7.2\u0000HEAD";
const GIT_CHECK_RELEASE_REF_KEY = "check-ref-format\u0000refs/remotes/origin/release/2026.7.2";
const defaultProviderHelp =
  "provider: hetzner, aws, ascii-box, local-container, blacksmith-testbox, or cloudflare\n";
const brokerProviderHelp = "provider: ascii-box, aws, azure, blacksmith-testbox, or daytona\n";
const azureProviderHelp =
  "provider: hetzner, aws, azure, local-container, blacksmith-testbox, or cloudflare\n";
const fakeRunValueOptionHelp = [
  "artifact-glob value",
  "blacksmith-job string",
  "blacksmith-ref string",
  "blacksmith-workflow string",
  "capture-stderr string",
  "capture-stdout string",
  "class string",
  "download value",
  "download-on-failure value",
  "fresh-pr string",
  "id string",
  "idle-timeout duration",
  "label string",
  "market string",
  "min-memory-mib int",
  "provider string",
  "require-artifact value",
  "script string",
  "stop-after string",
  "target string",
  "ttl duration",
  "type string",
  "windows-mode string",
]
  .map((option) => `  -${option}\n`)
  .join("");
const fakeWarmupValueOptionHelp = `${fakeRunValueOptionHelp}  -lease-id string\n`;
const fakeHydrateValueOptionHelp = `${fakeRunValueOptionHelp}  -field value\n  -job string\n`;
const defaultGitResponses: Record<string, { status?: number; stdout?: string; stderr?: string }> = {
  [GIT_CONFIG_SPARSE_KEY]: { stdout: "false\n" },
  [GIT_SPARSE_LIST_KEY]: { status: 1 },
};

function writeFiles(directory: string, files: Record<string, string | Buffer>) {
  for (const [file, contents] of Object.entries(files)) {
    writeFileSync(path.join(directory, file), contents);
  }
}

function readJson(file: string) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJson(file: string, value: unknown, suffix = "") {
  writeFileSync(file, JSON.stringify(value) + suffix);
}

function expectFileText(directory: string, file: string, expected: string, detail?: string) {
  expect(readFileSync(path.join(directory, file), "utf8"), detail).toBe(expected);
}

function expectFileBytes(directory: string, file: string, expected: Buffer) {
  expect(readFileSync(path.join(directory, file))).toEqual(expected);
}

function fakeCrabboxEnv(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [`OPENCLAW_FAKE_CRABBOX_${key}`, value]),
  );
}

function makeFakeCrabbox(helpText: string): string {
  const cached = fakeCrabboxBinDirs.get(helpText);
  if (cached) {
    return cached;
  }
  const binDir = mkdtempSync(path.join(tmpdir(), "openclaw-fake-crabbox-"));
  tempDirs.push(binDir);
  writeFakeCrabbox(binDir, helpText);
  fakeCrabboxBinDirs.set(helpText, binDir);
  return binDir;
}

function writeFakeCrabbox(binDir: string, helpText: string): string {
  mkdirSync(binDir, { recursive: true });
  const crabboxPath = path.join(binDir, "crabbox");
  const stampClaimScript = [
    "const claimPaths = [process.env.OPENCLAW_FAKE_CRABBOX_CLAIM_PATH, process.env.OPENCLAW_FAKE_CRABBOX_EXTRA_CLAIM_PATH].filter(Boolean);",
    "for (const claimPath of claimPaths) { const claim = fs.existsSync(claimPath) ? JSON.parse(fs.readFileSync(claimPath, 'utf8')) : { leaseID: process.env.OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID }; claim.repoRoot = process.env.OPENCLAW_FAKE_CRABBOX_CLAIM_REPO_ROOT || process.cwd(); fs.mkdirSync(path.dirname(claimPath), { recursive: true }); fs.writeFileSync(claimPath, JSON.stringify(claim) + '\\n', 'utf8'); }",
    "const timingRequested = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--')).some((arg) => /^--?timing-json(?:=true)?$/.test(arg));",
    "const timingLeaseId = process.env.OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID || (timingRequested && optionValue('provider') === 'blacksmith-testbox' && claimPaths.length === 0 ? optionValue('id') || 'tbx_fixture' : '');",
    "if (timingLeaseId) process.stderr.write(JSON.stringify({ provider: optionValue('provider') === 'boat' ? 'ascii-box' : optionValue('provider'), leaseId: timingLeaseId, exitCode: Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_RUN_STATUS || '0', 10) }) + '\\n');",
  ].join("");
  const signalIgnoringDescendantScript = String.raw`
import fs from "node:fs";
let finishing = false;
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
  if (process.env.OPENCLAW_FAKE_CRABBOX_DRAIN_INTERRUPT && !process.env.OPENCLAW_FAKE_CRABBOX_DENY_GROUP && signal !== "SIGINT") {
    if (process.env.OPENCLAW_FAKE_CRABBOX_WRITER_EXIT === "23") process.on(signal, () => {});
    continue;
  }
  process.on(signal, () => {
    const artifact = process.env.OPENCLAW_FAKE_CRABBOX_DELAYED_ARTIFACT;
    if (!artifact || finishing) return;
    finishing = true;
    const finish = () => setTimeout(() => {
      fs.writeFileSync(artifact, "graceful shutdown\n");
      process.exit(0);
    }, 150);
    if (!process.env.OPENCLAW_FAKE_CRABBOX_DRAIN_INTERRUPT) return finish();
    const watcher = fs.watch(".crabbox/captures", checkPeer);
    function checkPeer() {
      if (!fs.existsSync(artifact + ".detached")) return;
      watcher.close();
      finish();
    }
    checkPeer();
  });
}
const pidPath = process.env.OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH;
const tmpPath = pidPath + ".tmp." + process.pid;
fs.writeFileSync(tmpPath, String(process.pid));
fs.renameSync(tmpPath, pidPath);
if (process.send) { process.send("ready"); process.disconnect(); }
const release = process.env.OPENCLAW_FAKE_CRABBOX_ESCAPED_RELEASE_PATH;
if (release) {
  setInterval(() => {
    if (!fs.existsSync(release)) return;
    const content = fs.readFileSync("fixture.txt");
    if (process.env.OPENCLAW_FAKE_CRABBOX_INTERRUPTED_WRITER === "1") {
      // Reopen for writing after producer loss, without changing source contents.
      fs.writeFileSync("fixture.txt", content);
    }
    fs.writeFileSync(release + ".read", content);
    process.exit(0);
  }, 10);
} else {
  setInterval(() => {}, 1000);
}
`;
  const script = String.raw`
const fs = require("node:fs"); const path = require("node:path"); const { spawn, execFileSync } = require("node:child_process");
const args = process.argv.slice(2); const helpText = ${JSON.stringify(`${helpText}${fakeRunValueOptionHelp}`)};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function startLeaseMaster(pidPath) {
  spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000);", pidPath], { detached: true, stdio: "ignore" }).unref();
  while (!fs.existsSync(pidPath) || !fs.readFileSync(pidPath, "utf8")) await wait(10);
}
const optionValue = (name) => {
  const index = args.findIndex((arg) => arg === "--" + name || arg === "-" + name); const assigned = args.find((arg) => arg.startsWith("--" + name + "=") || arg.startsWith("-" + name + "="));
  return index >= 0 ? args[index + 1] || "" : assigned?.slice(assigned.indexOf("=") + 1) || "";
};
async function main() {
  if (process.env.OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG) fs.appendFileSync(process.env.OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG, JSON.stringify(args) + "\n");
  if (args[0] === "sync-plan") {
    const ready = process.env.OPENCLAW_FAKE_CRABBOX_SYNC_PLAN_READY_PATH;
    if (ready) {
      const temporary = ready + ".tmp." + process.pid;
      fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, parentPid: process.ppid, cwd: process.cwd() }));
      fs.renameSync(temporary, ready);
      await new Promise(() => setInterval(() => {}, 1000));
    }
    const excluded = new Set(JSON.parse(process.env.OPENCLAW_FAKE_CRABBOX_PRIVACY_PATHS || "[]"));
    const candidates = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
    const topFiles = [...new Set(candidates)].filter((file) => !excluded.has(file) && fs.existsSync(path.dirname(file)) && (() => { try { return !fs.lstatSync(file).isDirectory(); } catch { return false; } })()).map((file) => ({ path: file }));
    if (process.env.OPENCLAW_FAKE_CRABBOX_SELECTION_UNKNOWN_PATH) topFiles.push({ path: "not-a-source-candidate.txt" });
    process.stdout.write(JSON.stringify({ candidate: { files: topFiles.length + Number(process.env.OPENCLAW_FAKE_CRABBOX_SELECTION_COUNT_DELTA || "0") }, topFiles })); return;
  }
  if (args[0] === "--version") { console.log(process.env.OPENCLAW_FAKE_CRABBOX_VERSION || "crabbox ${fakeCrabboxVersion}"); return; }
  if (args[0] === "providers" && args[1] === "--json") {
    process.stdout.write(JSON.stringify([{ provider: "aws", features: ["ssh"] }, { provider: "blacksmith-testbox", features: [] }]));
    return;
  }
  if (args[0] === "__ssh-transport-owner") {
    if (process.env.OPENCLAW_FAKE_CRABBOX_TRANSPORT_OWNER_UNSUPPORTED === "1") { process.stderr.write("unexpected argument __ssh-transport-owner\n"); process.exit(2); }
    if (args[1] === "--help") { process.stdout.write("Usage: crabbox __ssh-transport-owner [provider and target flags]\n  -provider string\n    \tprovider\n  -static-host string\n    \tstatic host\n"); return; }
    if (process.env.OPENCLAW_FAKE_CRABBOX_TRANSPORT_OWNER_INVOCATION_PATH) fs.writeFileSync(process.env.OPENCLAW_FAKE_CRABBOX_TRANSPORT_OWNER_INVOCATION_PATH, JSON.stringify({ args: args.slice(1), cwd: process.cwd() }));
    const dir = fs.mkdtempSync("/tmp/cbx-transport-");
    const server = require("node:net").createServer((socket) => {
      socket.resume();
      socket.once("end", async () => {
        await startLeaseMaster(process.env.OPENCLAW_FAKE_CRABBOX_LEASE_MASTER_PID_PATH);
        socket.end("{}\n");
      });
    });
    await new Promise((resolve) => server.listen(path.join(dir, "owner"), resolve));
    process.stdout.write(path.join(dir, "owner") + "\n");
    process.stdin.resume();
    process.stdin.once("end", () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); });
    return;
  }
  if (args[0] === "run" && args[1] === "--help") { process.stdout.write(helpText); return; }
  if (args[0] === "warmup" && args[1] === "--help") { process.stdout.write(${JSON.stringify(`${helpText}${fakeWarmupValueOptionHelp}`)}); return; }
  if (args[0] === "actions" && args[1] === "hydrate" && args[2] === "--help") { process.stdout.write(${JSON.stringify(`${helpText}${fakeHydrateValueOptionHelp}`)}); return; }
  if (args[0] === "doctor") {
    const provider = optionValue("provider"); const target = optionValue("target"); const windowsMode = optionValue("windows-mode");
    if (process.env.OPENCLAW_FAKE_CRABBOX_DOCTOR_RESPONSE) {
      const response = JSON.parse(process.env.OPENCLAW_FAKE_CRABBOX_DOCTOR_RESPONSE);
      process.stdout.write(response.stdout ?? JSON.stringify({ ...response.report, provider }));
      process.stderr.write(response.stderr ?? "");
      process.exit(response.status);
    }
    if (process.env.OPENCLAW_FAKE_CRABBOX_DOCTOR_PROGRESS) process.stderr.write(process.env.OPENCLAW_FAKE_CRABBOX_DOCTOR_PROGRESS + "\n");
    await wait(Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_DOCTOR_DELAY_MS || "0", 10));
    if (process.env.OPENCLAW_FAKE_CRABBOX_EXPECT_DOCTOR_TARGET && target !== process.env.OPENCLAW_FAKE_CRABBOX_EXPECT_DOCTOR_TARGET) { process.stderr.write("doctor target mismatch: got=" + target + "\n"); process.exit(64); }
    if (process.env.OPENCLAW_FAKE_CRABBOX_EXPECT_DOCTOR_WINDOWS_MODE && windowsMode !== process.env.OPENCLAW_FAKE_CRABBOX_EXPECT_DOCTOR_WINDOWS_MODE) { process.stderr.write("doctor windows mode mismatch: got=" + windowsMode + "\n"); process.exit(64); }
    const malformed = new Set((process.env.OPENCLAW_FAKE_CRABBOX_MALFORMED_DOCTOR_PROVIDERS || "").split(",").filter(Boolean));
    if (malformed.has(provider)) { process.stdout.write("{not-json\n"); process.exit(1); }
    const invalid = new Set((process.env.OPENCLAW_FAKE_CRABBOX_INVALID_DOCTOR_PROVIDERS || "").split(",").filter(Boolean));
    if (invalid.has(provider)) { process.stdout.write(JSON.stringify({ ok: true, provider, checks: [{ status: "ok" }] }) + "\n"); return; }
    const mismatched = new Set((process.env.OPENCLAW_FAKE_CRABBOX_MISMATCHED_DOCTOR_PROVIDERS || "").split(",").filter(Boolean));
    if (mismatched.has(provider)) { process.stdout.write(JSON.stringify({ ok: true, provider: "wrong-provider", checks: [{ status: "ok", check: "broker" }] }) + "\n"); return; }
    const inconsistent = new Set((process.env.OPENCLAW_FAKE_CRABBOX_INCONSISTENT_DOCTOR_PROVIDERS || "").split(",").filter(Boolean));
    if (inconsistent.has(provider)) { process.stdout.write(JSON.stringify({ ok: true, provider, checks: [{ status: "ok", check: "broker" }] }) + "\n"); process.exit(1); }
    const managed = new Set(["aws", "azure", "daytona"]).has(provider);
    const missingBroker = new Set((process.env.OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS || "").split(",").filter(Boolean));
    const providerUnauthorized = new Set((process.env.OPENCLAW_FAKE_CRABBOX_PROVIDER_UNAUTHORIZED_PROVIDERS || "").split(",").filter(Boolean));
    if (providerUnauthorized.has(provider)) { process.stdout.write(JSON.stringify({ ok: false, provider, checks: [{ status: "ok", check: "broker" }, { status: "failed", check: "provider", message: "class=broker_auth hint=crabbox_login unauthorized", details: { class: "broker_auth", hint: "crabbox_login" } }] }) + "\n"); process.exit(1); }
    const unclassifiedUnauthorized = new Set((process.env.OPENCLAW_FAKE_CRABBOX_UNCLASSIFIED_UNAUTHORIZED_PROVIDERS || "").split(",").filter(Boolean));
    if (unclassifiedUnauthorized.has(provider)) { process.stdout.write(JSON.stringify({ ok: false, provider, checks: [{ status: "failed", check: "broker", message: "coordinator GET /v1/whoami: http 401: unauthorized" }] }) + "\n"); process.exit(1); }
    const unauthorized = new Set((process.env.OPENCLAW_FAKE_CRABBOX_UNAUTHORIZED_PROVIDERS || "").split(",").filter(Boolean));
    if (unauthorized.has(provider)) { process.stdout.write(JSON.stringify({ ok: false, provider, checks: [{ status: "failed", check: "broker", message: "class=broker_auth hint=crabbox_login unauthorized", details: { class: "broker_auth", hint: "crabbox_login" } }] }) + "\n"); process.exit(1); }
    const unready = new Set((process.env.OPENCLAW_FAKE_CRABBOX_UNREADY_PROVIDERS || "").split(",").filter(Boolean));
    const ready = !unready.has(provider) && (!managed || !missingBroker.has(provider)); const checks = [];
    if (managed && !missingBroker.has(provider)) checks.push({ status: "ok", check: "broker", details: { auth: "token" } });
    checks.push({ status: ready ? "ok" : "failed", check: "provider", details: { provider } });
    process.stdout.write(JSON.stringify({ ok: ready, provider, checks }) + "\n");
    process.exit(ready ? 0 : 1);
  }
  if (args[0] === "run" || args[0] === "warmup") { ${stampClaimScript} }
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_RUN_IDENTITY_PATH) fs.writeFileSync(process.env.OPENCLAW_FAKE_CRABBOX_RUN_IDENTITY_PATH, JSON.stringify({ pid: process.pid, parentPid: process.ppid, cwd: process.cwd() }));
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACT_LINKS) {
    for (const [file, target] of Object.entries(JSON.parse(process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACT_LINKS))) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.symlinkSync(target, file); }
  }
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACTS) {
    for (const [file, bytes] of Object.entries(JSON.parse(process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACTS))) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(bytes, "base64")); }
  }
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACT_FIFO) execFileSync("mkfifo", [process.env.OPENCLAW_FAKE_CRABBOX_ARTIFACT_FIFO]);
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_CORRUPT_CLAIM === "1") fs.writeFileSync(process.env.OPENCLAW_FAKE_CRABBOX_CLAIM_PATH, "{corrupt claim");
  const runStatus = Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_RUN_STATUS || "0", 10); if (args[0] === "run" && runStatus !== 0) { process.stdout.write(JSON.stringify({ args, cwd: process.cwd() }) + "\n"); process.stderr.write("fake run failure\n"); process.exit(runStatus); }
  if (args[0] === "config" && args[1] === "show" && args.includes("--json")) {
    const status = Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_CONFIG_STATUS || "0", 10);
    if (status !== 0) { process.stderr.write("config unavailable\n"); process.exit(status); }
    process.stdout.write(Object.hasOwn(process.env, "OPENCLAW_FAKE_CRABBOX_CONFIG_JSON") ? process.env.OPENCLAW_FAKE_CRABBOX_CONFIG_JSON : '{"coordinator":"configured-broker","brokerMode":"managed","brokerAuth":"configured"}');
    return;
  }
  if (args[0] === "whoami") {
    await wait(Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_WHOAMI_DELAY_MS || "0", 10));
    const status = Number.parseInt(process.env.OPENCLAW_FAKE_CRABBOX_WHOAMI_STATUS || "0", 10);
    if (status !== 0) { process.stderr.write('coordinator GET /v1/whoami: http 401: {"error":"unauthorized"}\n'); process.exit(status); }
    process.stdout.write("fake-crabbox-user\n"); return;
  }
  const scriptIndex = args.findIndex((arg) => arg === "--script" || arg === "-script"); const scriptPath = scriptIndex >= 0 ? args[scriptIndex + 1] : "";
  const scriptContent = scriptPath ? fs.readFileSync(scriptPath, "utf8") : "";
  if (process.env.OPENCLAW_FAKE_CRABBOX_DELETE_CWD_AND_EXIT === "1") {
    await wait(100); const deletedCwd = process.cwd(); process.chdir(path.parse(deletedCwd).root || "/");
    fs.rmSync(deletedCwd, { recursive: true, force: true }); process.exit(0);
  }
  if (process.env.OPENCLAW_FAKE_CRABBOX_DELETE_CWD_ONCE === "1") {
    const deletedCwd = process.cwd(); process.chdir(path.parse(deletedCwd).root || "/");
    fs.rmSync(deletedCwd, { recursive: true, force: true }); let attempts = 1000;
    while (attempts-- > 0 && !fs.existsSync(deletedCwd)) await wait(10);
    if (!fs.existsSync(deletedCwd)) { process.stderr.write("cwd was not restored: " + deletedCwd + "\n"); process.exit(66); }
    process.chdir(deletedCwd);
  }
  if (process.env.OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH) {
    const escaped = Boolean(process.env.OPENCLAW_FAKE_CRABBOX_ESCAPED_RELEASE_PATH);
    const drainInterrupt = process.env.OPENCLAW_FAKE_CRABBOX_DRAIN_INTERRUPT;
    if (drainInterrupt) {
      const peer = spawn(process.execPath, ["--input-type=module", "--eval", ${JSON.stringify(signalIgnoringDescendantScript)}], {
        detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: { ...process.env, OPENCLAW_FAKE_CRABBOX_DRAIN_INTERRUPT: "",
          OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH: process.env.OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH + ".detached",
          OPENCLAW_FAKE_CRABBOX_DELAYED_ARTIFACT: process.env.OPENCLAW_FAKE_CRABBOX_DELAYED_ARTIFACT + ".detached" },
      });
      await require("node:events").once(peer, "message");
    }
    const child = spawn(process.execPath, ["--input-type=module", "--eval", ${JSON.stringify(signalIgnoringDescendantScript)}], { detached: escaped && !process.env.OPENCLAW_FAKE_CRABBOX_SAME_GROUP, stdio: escaped || drainInterrupt ? ["ignore", "ignore", "inherit", "ipc"] : "ignore" });
    if (process.env.OPENCLAW_FAKE_CRABBOX_INTERRUPTED_WRITER === "1") {
      const release = process.env.OPENCLAW_FAKE_CRABBOX_ESCAPED_RELEASE_PATH;
      // Keep the kernel owner waiting while the leaf independently reopens.
      const timer = setInterval(() => { if (fs.existsSync(release + ".read")) clearInterval(timer); }, 10);
    } else if (escaped || drainInterrupt) child.once("message", () => {
      if (process.env.OPENCLAW_FAKE_CRABBOX_SIGNAL_EXIT === "1") process.kill(process.pid, "SIGTERM");
      else process.exit(Number(process.env.OPENCLAW_FAKE_CRABBOX_WRITER_EXIT || "0"));
    });
    else setInterval(() => {}, 1000);
    return;
  }
  if (args[0] === "run" && process.env.OPENCLAW_FAKE_CRABBOX_LEASE_MASTER_PID_PATH) {
    const owner = process.env.CRABBOX_SSH_TRANSPORT_OWNER;
    if (owner) {
      const socket = require("node:net").createConnection(owner);
      socket.end("{}\n");
      socket.resume();
      await require("node:events").once(socket, "close");
    } else {
      await startLeaseMaster(process.env.OPENCLAW_FAKE_CRABBOX_LEASE_MASTER_PID_PATH);
    }
  }
  const bundlePath = ".openclaw-crabbox-changed-gate.bundle";
  if (process.env.OPENCLAW_FAKE_CRABBOX_NATIVE_SYNC_CAPTURE) {
    const git = (args) => execFileSync("git", args, { encoding: "utf8" }).trim();
    const changed = git(["diff", "--name-only", "--no-renames", "main"]).split("\n").filter(Boolean);
    fs.writeFileSync(process.env.OPENCLAW_FAKE_CRABBOX_NATIVE_SYNC_CAPTURE, JSON.stringify({
      base: git(["rev-parse", "main"]), source: git(["rev-parse", "HEAD"]),
      head: fs.readFileSync(".git/HEAD", "utf8").trim(),
      changed,
    }));
  }
  if (process.env.OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO) fs.copyFileSync(bundlePath, process.env.OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO);
  process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), scriptContent }) + "\n");
}
main().catch((error) => { process.stderr.write(String(error?.stack || error) + "\n"); process.exit(1); });`;
  if (process.platform === "win32") {
    writeNodeCommand(crabboxPath, script);
  } else {
    const nodePath = `${crabboxPath}-node`;
    const runHelpText = `${helpText}${fakeRunValueOptionHelp}`;
    writeNodeCommand(nodePath, script);
    writeShellCommand(
      crabboxPath,
      [
        'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then',
        '  if [ -n "${OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG:-}" ]; then',
        `    printf '%s\\n' '["--version"]' >> "$OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG"`,
        "  fi",
        `  printf '%s\\n' "\${OPENCLAW_FAKE_CRABBOX_VERSION:-crabbox ${fakeCrabboxVersion}}"`,
        "  exit 0",
        "fi",
        'if [ "$#" -eq 2 ] && [ "$1" = "run" ] && [ "$2" = "--help" ]; then',
        `  printf '%s' ${shellQuote(runHelpText)}`,
        "  exit 0",
        "fi",
        'if [ "$#" -eq 2 ] && [ "$1" = "warmup" ] && [ "$2" = "--help" ]; then',
        `  printf '%s' ${shellQuote(`${helpText}${fakeWarmupValueOptionHelp}`)}`,
        "  exit 0",
        "fi",
        'if [ "$#" -eq 3 ] && [ "$1" = "actions" ] && [ "$2" = "hydrate" ] && [ "$3" = "--help" ]; then',
        `  printf '%s' ${shellQuote(`${helpText}${fakeHydrateValueOptionHelp}`)}`,
        "  exit 0",
        "fi",
        'if [ "$#" -eq 3 ] && [ "$1" = "config" ] && [ "$2" = "show" ] && [ "$3" = "--json" ] &&',
        '  [ -z "${OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG:-}" ] && [ "${OPENCLAW_FAKE_CRABBOX_CONFIG_STATUS:-0}" = 0 ]; then',
        '  if [ "${OPENCLAW_FAKE_CRABBOX_CONFIG_JSON+x}" = x ]; then',
        "    printf '%s' \"$OPENCLAW_FAKE_CRABBOX_CONFIG_JSON\"",
        "  else",
        `    printf '%s' ${shellQuote('{"coordinator":"configured-broker","brokerMode":"managed","brokerAuth":"configured"}')}`,
        "  fi",
        "  exit 0",
        "fi",
        "fast_run=1",
        'for arg in "$@"; do',
        '  case "$arg" in --artifact-glob|-artifact-glob|--script|-script|--timing-json|-timing-json|--timing-json=*|-timing-json=*) fast_run=0 ;; esac',
        "done",
        'if { [ "$1" = "run" ] || [ "$1" = "warmup" ]; } && [ "$fast_run" -eq 1 ] &&',
        '  [ -z "${OPENCLAW_FAKE_CRABBOX_CLAIM_PATH:-}${OPENCLAW_FAKE_CRABBOX_EXTRA_CLAIM_PATH:-}${OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID:-}${OPENCLAW_FAKE_CRABBOX_RUN_STATUS:-}${OPENCLAW_FAKE_CRABBOX_DELETE_CWD_AND_EXIT:-}${OPENCLAW_FAKE_CRABBOX_DELETE_CWD_ONCE:-}${OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH:-}${OPENCLAW_FAKE_CRABBOX_RUN_IDENTITY_PATH:-}${OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO:-}${OPENCLAW_FAKE_CRABBOX_LEASE_MASTER_PID_PATH:-}" ]; then',
        `  printf '${fakeCrabboxProtocol}\\000%s\\000' "$#"`,
        "  printf '%s\\000' \"$@\"",
        "  printf '%s\\000\\000' \"$PWD\"",
        "  exit 0",
        "fi",
        `exec ${shellQuote(nodePath)} "$@"`,
      ].join("\n"),
    );
  }
  return crabboxPath;
}

function makeSlowHelpCrabbox(helpText: string, delayMs: number): string {
  const binDir = mkdtempSync(path.join(tmpdir(), "openclaw-slow-help-crabbox-"));
  tempDirs.push(binDir);
  const crabboxPath = path.join(binDir, "crabbox");
  const runHelpText = `${helpText}${fakeRunValueOptionHelp}`;
  writeNodeCommand(
    crabboxPath,
    String.raw`
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("crabbox ${fakeCrabboxVersion}");
} else if (args[0] === "run" && args[1] === "--help") {
  setTimeout(() => { process.stderr.write(${JSON.stringify(runHelpText)}); process.exit(0); }, ${delayMs});
}`,
  );
  return binDir;
}

function testTimingPreload(options: { clockScale?: number; spawnTimeoutMs?: number }): string {
  const key = JSON.stringify(options);
  let preloadPath = timingPreloads.get(key);
  if (!preloadPath) {
    const dir = mkdtempSync(path.join(tmpdir(), "openclaw-crabbox-timing-"));
    tempDirs.push(dir);
    preloadPath = path.join(dir, "preload.cjs");
    const script: string[] = [];
    if (options.clockScale !== undefined) {
      script.push(
        "const realNow = Date.now.bind(Date);",
        "const startedAt = realNow();",
        `Date.now = () => startedAt + (realNow() - startedAt) * ${options.clockScale};`,
      );
    }
    if (options.spawnTimeoutMs !== undefined) {
      script.push(
        'const childProcess = require("node:child_process");',
        'const { syncBuiltinESMExports } = require("node:module");',
        "const realSpawnSync = childProcess.spawnSync;",
        "childProcess.spawnSync = (command, args, spawnOptions) =>",
        "  realSpawnSync(command, args,",
        `    spawnOptions?.timeout ? { ...spawnOptions, timeout: Math.min(spawnOptions.timeout, ${options.spawnTimeoutMs}) } : spawnOptions);`,
        "syncBuiltinESMExports();",
      );
    }
    writeFileSync(preloadPath, `${script.join("\n")}\n`, "utf8");
    timingPreloads.set(key, preloadPath);
  }
  return preloadPath;
}

function windowsNodeCmdShim(target: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ")",
    "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\' +
      target +
      '" %*',
    "",
  ].join("\r\n");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function writeShellCommand(commandPath: string, script: string): void {
  writeFileSync(commandPath, `#!/bin/sh\n${script.trimStart()}\n`, "utf8");
  chmodSync(commandPath, 0o755);
}

function resolvePinnedFixturePnpm(cwd: string, nodeExecPath: string, pnpmArgs: string[] = []) {
  const bootstrap = resolvePnpmRunner({ nodeExecPath });
  const result = spawnSync(bootstrap.command, [...bootstrap.args, "--silent", "run", "pnpm-path"], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, CI: "true", COREPACK_ENABLE_NETWORK: "0" },
  });
  if (result.error) {
    throw new Error(`pnpm-path probe failed: ${result.error.message}\n${result.stderr}`.trimEnd(), {
      cause: result.error,
    });
  }
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("ERR_PNPM_BAD_CONFIG_DEP");
  const npmExecPath = result.stdout.trim();
  expect(path.isAbsolute(npmExecPath), npmExecPath).toBe(true);
  return resolvePnpmRunner({ cwd, nodeExecPath, npmExecPath, pnpmArgs });
}

function writeNodeCommand(commandPath: string, script: string): void {
  const sourcePath = `${commandPath}.cjs`;
  writeFileSync(sourcePath, `${script.trimStart()}\n`, "utf8");
  if (process.platform === "win32") {
    const shim = windowsNodeCmdShim(path.basename(sourcePath));
    writeFileSync(`${commandPath}.cmd`, shim, "utf8");
  } else {
    writeShellCommand(commandPath, `exec node ${shellQuote(sourcePath)} "$@"`);
  }
}

function makeFakeGit(
  responses: Record<string, { status?: number; stdout?: string; stderr?: string }>,
): string {
  const key = JSON.stringify(responses);
  const cached = fakeGitBinDirs.get(key);
  if (cached) {
    return cached;
  }
  const binDir = mkdtempSync(path.join(tmpdir(), "openclaw-fake-git-"));
  tempDirs.push(binDir);
  const gitPath = path.join(binDir, "git");
  const script = String.raw`
const fs = require("node:fs"); const path = require("node:path"); const args = process.argv.slice(2);
if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
  process.stdout.write(fs.realpathSync(process.cwd()) + "\n"); process.exit(0);
}
if (args[0] === "worktree" && args[1] === "add") {
  fs.mkdirSync(args[3], { recursive: true });
  process.exit(0);
}
if (args[0] === "-C" && args[2] === "sparse-checkout" && args[3] === "disable") process.exit(0);
if (args[0] === "-C" && args[2] === "rev-parse") {
  const value = args[3] === "HEAD" ? process.env.OPENCLAW_FAKE_GIT_HEAD_SHA || "def456" : args[3] === "HEAD^{tree}" ? process.env.OPENCLAW_FAKE_GIT_HEAD_TREE_SHA || "tree456" : args[3].endsWith("^{tree}") ? process.env.OPENCLAW_FAKE_GIT_BASE_TREE_SHA || "base-tree123" : process.env.OPENCLAW_FAKE_GIT_BASE_SHA || "abc123";
  process.stdout.write(value + "\n"); process.exit(0);
}
if (args[0] === "worktree" && args[1] === "remove") { fs.rmSync(args[3], { recursive: true, force: true }); process.exit(0); }
const response = new Map(Object.entries(JSON.parse(process.env.OPENCLAW_FAKE_GIT_RESPONSES || "{}"))).get(args.join("\u0000"));
// Fingerprinting reads actual install index/object facts; routing decisions remain stubbed.
if (!response && ["ls-files", "cat-file"].includes(args[0])) {
  const result = require("node:child_process").spawnSync("git", args, { env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH ?? "")} }, stdio: "inherit" });
  process.exit(result.status ?? 1);
}
if (!response) process.exit(1);
if (response.stdout) process.stdout.write(response.stdout); if (response.stderr) process.stderr.write(response.stderr);
process.exit(response.status ?? 0);`;
  if (process.platform === "win32") {
    writeNodeCommand(gitPath, script);
  } else {
    const nodePath = `${gitPath}-node`;
    const responseCases = Object.entries(responses).map(([command, response]) => {
      const args = command.split("\u0000");
      const condition = [
        `[ "$#" -eq ${args.length} ]`,
        ...args.map((arg, index) => `[ "$${index + 1}" = ${shellQuote(arg)} ]`),
      ].join(" && ");
      return [
        `if ${condition}; then`,
        ...(response.stdout ? [`  printf '%s' ${shellQuote(response.stdout)}`] : []),
        ...(response.stderr ? [`  printf '%s' ${shellQuote(response.stderr)} >&2`] : []),
        `  exit ${response.status ?? 0}`,
        "fi",
      ].join("\n");
    });
    writeNodeCommand(nodePath, script);
    writeShellCommand(gitPath, `${responseCases.join("\n")}\nexec ${shellQuote(nodePath)} "$@"`);
  }
  fakeGitBinDirs.set(key, binDir);
  return binDir;
}

function runWrapper(helpText: string, args: string[], options: WrapperOptions = {}) {
  const nodeArgs = [
    ...(options.nodePreload ? ["--require", options.nodePreload] : []),
    bundledWrapperPath,
    ...args,
  ];
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    input: options.input,
    env: wrapperEnv(helpText, options),
    timeout: options.timeoutMs ?? 10_000,
  });
}

function runDefaultWrapper(args: string[], options: WrapperOptions = {}) {
  return runWrapper(defaultProviderHelp, args, options);
}

type WrapperOptions = {
  configJson?: Record<string, unknown>;
  configStatus?: number;
  env?: Record<string, string>;
  extraPathEntries?: string[];
  gitResponses?: Record<string, { status?: number; stdout?: string; stderr?: string }>;
  input?: string;
  nodePreload?: string;
  timeoutMs?: number;
};

function wrapperEnv(helpText: string, options: WrapperOptions): NodeJS.ProcessEnv {
  const binDir = makeFakeCrabbox(helpText);
  const gitResponses = { ...defaultGitResponses, ...options.gitResponses };
  const gitBinDir = makeFakeGit(gitResponses);
  return {
    ...process.env,
    PATH: [...(options.extraPathEntries ?? []), binDir, gitBinDir, process.env.PATH ?? ""]
      .filter(Boolean)
      .join(path.delimiter),
    CRABBOX_PROVIDER: "",
    CRABBOX_TARGET: "",
    CRABBOX_TARGET_OS: "",
    CRABBOX_WINDOWS_MODE: "",
    CRABBOX_DEFAULT_CLASS: "",
    CRABBOX_SERVER_TYPE: "",
    CRABBOX_CONFIG: "",
    OPENCLAW_CRABBOX_ALLOW_DIRECT_AWS: "",
    OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES: "0",
    OPENCLAW_CRABBOX_SYNC_TMPDIR: artifactTempDirs.make("openclaw-crabbox-wrapper-sync-"),
    OPENCLAW_CRABBOX_WRAPPER_IGNORE_REPO_BINARY: "1",
    ...(options.configJson
      ? fakeCrabboxEnv({
          CONFIG_JSON: JSON.stringify({
            brokerMode: "managed",
            ...options.configJson,
          }),
        })
      : {}),
    ...(options.configStatus
      ? fakeCrabboxEnv({ CONFIG_STATUS: String(options.configStatus) })
      : {}),
    ...options.env,
    OPENCLAW_FAKE_GIT_RESPONSES: JSON.stringify(gitResponses),
  };
}

type FakeCrabboxOutput = {
  args: string[];
  cwd: string;
  scriptContent?: string;
};

const fakeCrabboxProtocol = "OPENCLAW_FAKE_CRABBOX_V1";

function parseFakeCrabboxOutput(result: ReturnType<typeof runWrapper>): FakeCrabboxOutput {
  if (result.stdout.startsWith(`${fakeCrabboxProtocol}\0`)) {
    const fields = result.stdout.split("\0");
    const count = Number(fields[1]);
    return {
      args: fields.slice(2, 2 + count),
      cwd: fields[2 + count] ?? "",
      scriptContent: fields[3 + count] ?? "",
    };
  }
  return JSON.parse(result.stdout.trim()) as FakeCrabboxOutput;
}

function makeInvocationLog(): string {
  const dir = invocationLogTempDirs.make("openclaw-crabbox-invocations-");
  return path.join(dir, "invocations.jsonl");
}

function readInvocations(logPath: string): string[][] {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

type ParsedWrapperRun = {
  output: ReturnType<typeof parseFakeCrabboxOutput>;
  remoteCommand: string;
  result: ReturnType<typeof runWrapper>;
};

function expectSuccessfulWrapperRun(result: ReturnType<typeof runWrapper>): ParsedWrapperRun {
  expect(result.status, result.stderr).toBe(0);
  const output = parseFakeCrabboxOutput(result);
  const remoteCommand = normalizeShellLineEndings(output.args.at(-1) ?? "");
  return { output, remoteCommand, result };
}

function sourceReceiverPayload(remoteCommand: string): string {
  const forwardedArgs = ' "$@"';
  expect(remoteCommand.endsWith(forwardedArgs)).toBe(true);
  const argv = splitShellArgs(remoteCommand.slice(0, -forwardedArgs.length), {
    rejectShellSyntax: true,
  });
  expect(argv).toHaveLength(5);
  expect(argv?.slice(0, 3)).toEqual(["exec", "node", "-e"]);

  const metadata = {
    sourceSha: "d".repeat(40),
    baseSha: "abc123",
    tree: "e".repeat(40),
    carrier: "f".repeat(40),
    digest: "a".repeat(64),
  };
  const noStaging = () => {
    throw new Error("receiver identity must not acquire or mutate staging");
  };
  const canonical = splitShellArgs(
    remoteSourceBootstrap(
      {
        ...metadata,
        bundlePath: "",
        directory: "",
        cleanup: noStaging,
        staging: {
          recorded: false,
          root: "",
          payload: "",
          prepared: noStaging,
          admitted: noStaging,
          settled: noStaging,
          preserved: noStaging,
          hold: noStaging,
          dispose: noStaging,
        },
      },
      "",
      false,
    ),
    { rejectShellSyntax: true },
  );
  expect(canonical).toHaveLength(4);
  expect(canonical?.slice(0, 2)).toEqual(["node", "-e"]);
  // Validate the unchanged receiver owner independently of the expected command.
  // Decode only its payload envelope; never execute generated receiver code here.
  expect(argv?.[3]).toBe(canonical?.[2]);
  const source: { payload: string } = JSON.parse(argv?.[4] ?? "");
  expect(source).toMatchObject({
    ...metadata,
    alias: "",
    payload: expect.any(String),
    script: false,
  });
  return source.payload;
}

function runArgs(provider: string, ...args: string[]): string[] {
  return ["run", "--provider", provider, ...args];
}

function runSuccessfulDefaultWrapper(args: string[], options: WrapperOptions = {}) {
  return expectSuccessfulWrapperRun(runDefaultWrapper(args, options));
}

function runSuccessfulWrapper(helpText: string, args: string[], options: WrapperOptions = {}) {
  return expectSuccessfulWrapperRun(runWrapper(helpText, args, options));
}

function runBrokerWrapper(args: string[], options: WrapperOptions = {}) {
  return runWrapper(brokerProviderHelp, args, options);
}

function runSuccessfulBrokerWrapper(args: string[], options: WrapperOptions = {}) {
  return expectSuccessfulWrapperRun(runBrokerWrapper(args, options));
}

function managedBrokerConfig(
  provider: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    provider,
    coordinator: "configured-broker",
    brokerMode: "managed",
    brokerAuth: "configured",
    ...overrides,
  };
}

function directBrokerConfig(provider: string): Record<string, unknown> {
  return { provider, coordinator: "", brokerMode: "", brokerAuth: "missing" };
}

function makeClaimFixture() {
  const home = makeTempDir(tempDirs, "openclaw-crabbox-home-", tmpdir());
  const stateRoot = path.join(home, ".local", "state");
  const claimsDir = path.join(stateRoot, "crabbox", "claims");
  mkdirSync(claimsDir, { recursive: true });
  return {
    env: { ...testHomeEnv(home), XDG_STATE_HOME: stateRoot },
    key(id: string) {
      const file = path.join(stateRoot, "crabbox", "testboxes", id, "id_ed25519");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "fake test key\n", "utf8");
    },
    claim(value: { leaseID: string; repoRoot: string } & Record<string, unknown>) {
      const file = path.join(claimsDir, `${value.leaseID}.json`);
      writeJson(file, value, "\n");
      return file;
    },
  };
}

function windowsHydrateArgs(...args: string[]): string[] {
  return ["actions", "hydrate", "--provider", "aws", "--target", "windows", ...args];
}

function runSuccessfulWindowsHydrate(...args: string[]): ParsedWrapperRun {
  return runSuccessfulWrapper(azureProviderHelp, windowsHydrateArgs(...args));
}

function normalizeShellLineEndings(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8_000,
  now = Date.now,
): Promise<void> {
  const started = now();
  while (now() - started < timeoutMs) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  throw new Error("timed out waiting for condition");
}

async function waitForProcessClose(
  child: ChildProcess,
  timeoutMs = 12_000,
): Promise<{ status: number | null; signal: NodeJS.Signals | null }> {
  return await Promise.race([
    new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status, signal }));
    }),
    delay(timeoutMs, undefined, { ref: false }).then(() => {
      throw new Error("timed out waiting for wrapper process close");
    }),
  ]);
}

async function waitForOwnedPidsToExit(pids: Iterable<number | undefined>, signal: AbortSignal) {
  const ownedPids = [...pids];
  while (ownedPids.some((pid) => pid && isProcessAlive(pid))) {
    try {
      await withinTest(delay(10), signal);
    } catch (cause) {
      throw new Error(
        `test aborted waiting for fixture processes to exit: ${ownedPids.join(", ")}`,
        {
          cause,
        },
      );
    }
  }
}

type WrapperCleanupProof =
  | {
      kind: "signal";
      entrypoint: "node" | "pnpm";
      repeated: boolean;
      cooperative?: boolean;
      provider?: "blacksmith-testbox" | "aws";
    }
  | { kind: "readiness" }
  | { kind: "drainInterrupt"; denyGroup?: boolean; failed?: boolean }
  | { kind: "preparation"; cleanupFails?: boolean }
  | { kind: "prepared" }
  | { kind: "stdin"; target: "macos" | "capsule" }
  | {
      kind: "escaped";
      outcome?: "interrupted" | "late" | "signalExit" | "ownerExit" | "failed" | "checkoutMissing";
      sameGroup?: boolean;
      denyGroup?: boolean;
      receiptFailure?: boolean;
      restoreCheckout?: boolean;
    }
  | { kind: "removal"; target: "script" | "source"; exitCode: 0 | 23 };

type WrapperFixtureIdentity = { pid: number; parentPid: number; cwd: string };
type WrapperReadinessPhase = { phase: string; at: number; pid?: number; parentPid?: number };

function expectMirrorDirectories(syncRoot: string, repository: string, allocation?: string) {
  const key = createHash("sha256").update(realpathSync(repository)).digest("hex");
  const mirrors = path.join(syncRoot, "mirrors");
  expect(readdirSync(mirrors).toSorted()).toEqual([".allocation.lock", key].toSorted());
  const slot = path.join(mirrors, key);
  expect(readdirSync(slot).toSorted()).toEqual(["lock", "stage"]);
  for (const file of [path.join(mirrors, ".allocation.lock"), path.join(slot, "lock")]) {
    const stat = lstatSync(file);
    expect(stat.isFile()).toBe(true);
    expect(stat).toMatchObject({ nlink: 1, size: 0 });
    const lock = new DatabaseSync(file, { timeout: 0 });
    try {
      lock.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE; ROLLBACK");
    } finally {
      lock.close();
    }
  }
  const id = readFileSync(path.join(slot, "stage"), "utf8").trim();
  expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  if (allocation) {
    expect(path.basename(allocation)).toBe(`openclaw-crabbox-sync-${id}`);
  }
  expect(readdirSync(syncRoot).toSorted()).toEqual(
    ["mirrors", ...(allocation ? [path.basename(allocation)] : [])].toSorted(),
  );
  return { key, id };
}

function expectOnlySourceMirror(syncRoot: string, repository: string) {
  const allocations = readdirSync(syncRoot).filter((name) => name !== "mirrors");
  expectMirrorDirectories(
    syncRoot,
    repository,
    allocations.length ? path.join(syncRoot, allocations[0]!) : undefined,
  );
}

function expectIdleSourceMirror(
  source: string,
  repository: string,
  syncRoot: string,
  users: "none" | "settled" = "settled",
) {
  const allocation = path.dirname(path.dirname(source));
  const { key, id } = expectMirrorDirectories(syncRoot, repository, allocation);
  expect(lstatSync(source).isDirectory()).toBe(true);
  const receipt = readJson(path.join(allocation, "staging.json"));
  expect(receipt.hold, "source mirror retained for unverified work").toBeUndefined();
  expect(receipt).toMatchObject({
    version: 2,
    id,
    repository: realpathSync(repository),
    kind: "capsule",
    durable: true,
    users,
    state: users === "none" ? "prepared" : "preserved",
    mirror: { key, idle: true },
  });
  expect(receipt.manifest).toBe(
    createHash("sha256")
      .update(readFileSync(path.join(allocation, "manifest.json")))
      .digest("hex"),
  );
  expect(receipt.mirror.database).toBe(
    createHash("sha256")
      .update(JSON.stringify(receipt.witness ?? null) + "\0")
      .update(readFileSync(path.join(allocation, "mirror.sqlite")))
      .digest("hex"),
  );
}

async function runWrapperCleanupProof(
  proof: WrapperCleanupProof,
  testSignal: AbortSignal,
): Promise<void> {
  const outcome = proof.kind === "escaped" ? proof.outcome : undefined;
  const interruptedWriter = outcome === "interrupted";
  const lateWriter = outcome === "late";
  const signalExit = outcome === "signalExit";
  const ownerExit = outcome === "ownerExit";
  const failedWriter =
    outcome === "failed" || (proof.kind === "drainInterrupt" && proof.failed === true);
  const checkoutMissing = outcome === "checkoutMissing";
  const restoreCheckout = proof.kind === "escaped" && proof.restoreCheckout;
  const receiptFailure = proof.kind === "escaped" && proof.receiptFailure;
  const entrypoint = proof.kind === "signal" ? proof.entrypoint : "node";
  const drainInterrupt = proof.kind === "drainInterrupt";
  const denyGroup =
    (proof.kind === "drainInterrupt" || proof.kind === "escaped") && proof.denyGroup;
  const cooperative = drainInterrupt || (proof.kind === "signal" && proof.cooperative);
  const scriptRemoval = proof.kind === "removal" && proof.target === "script";
  const preparationCleanupFailure = proof.kind === "preparation" && proof.cleanupFails;
  const readsStdin = proof.kind === "stdin" || scriptRemoval;
  const retainedLease = !readsStdin;
  const blacksmith = retainedLease && !(proof.kind === "signal" && proof.provider === "aws");
  const leaseId = blacksmith ? "tbx_fixture" : "cbx_999999999999";
  const hasDescendant =
    drainInterrupt ||
    proof.kind === "signal" ||
    proof.kind === "escaped" ||
    proof.kind === "readiness";
  const receipts =
    proof.kind === "signal" && proof.entrypoint === "pnpm" && proof.repeated
      ? await openFixtureReceiptChannel()
      : undefined;
  const fixture = withShimFixture(
    "scripts/crabbox-wrapper.mjs",
    async ({ checkoutRoot: producer, fixtureRoot, implementationPath, wrapperPath }) => {
      const compiledWrapperPath = implementationPath.replace(/\.mts$/u, ".compiled.mjs");
      copyBundledScript(compiledWrapperPath);
      if (denyGroup) {
        const ownerPath = path.join(
          path.dirname(compiledWrapperPath),
          "crabbox-staging-writer-owner.js",
        );
        const original = ownerPath + ".mjs";
        renameSync(ownerPath, original);
        writeFileSync(
          ownerPath,
          `import { installKillGroupSeccompFilter } from ${JSON.stringify(pathToFileURL(require.resolve("@openclaw/proc-safe/test-support")).href)};
installKillGroupSeccompFilter();
await import(${JSON.stringify(pathToFileURL(original).href)});`,
        );
      }
      writeFileSync(
        implementationPath,
        `import ${JSON.stringify(pathToFileURL(compiledWrapperPath).href)};\n`,
      );
      const syncRoot = path.join(fixtureRoot, "sync");
      const scriptTmpRoot = path.join(fixtureRoot, "tmp");
      mkdirSync(scriptTmpRoot);
      const home = path.join(fixtureRoot, "home");
      const stateRoot = path.join(home, ".local", "state");
      const claimPath = path.join(stateRoot, "crabbox", "claims", `${leaseId}.json`);
      const descendantPidPath = path.join(fixtureRoot, "descendant.pid");
      const identityPath = path.join(fixtureRoot, "run.json");
      const preparationPath = path.join(fixtureRoot, "preparation.json");
      const stdinReadyPath = path.join(fixtureRoot, "stdin.ready");
      const runSpawnedPath = path.join(fixtureRoot, "run.spawned");
      const removalFailurePath = path.join(fixtureRoot, "removal.json");
      const releasePath = path.join(fixtureRoot, "escaped.release");
      const wrapperExitPath = path.join(fixtureRoot, "wrapper-exit.json");
      const nativeExitPath = path.join(fixtureRoot, "native-exit.json");
      const unavailableCheckoutPath = path.join(fixtureRoot, "unavailable-checkout");
      const terminalCommandPidPath = path.join(fixtureRoot, "terminal-command.pid");
      const phasesPath = path.join(fixtureRoot, "readiness-phases.json");
      const ownerPreload = path.join(fixtureRoot, "owner.cjs");
      writeFileSync(
        ownerPreload,
        `
const fs = require("node:fs");
const path = require("node:path");
const entry = path.resolve(process.argv[1] || ".");
const phasesPath = ${JSON.stringify(phasesPath)};
const phases = fs.existsSync(phasesPath) ? JSON.parse(fs.readFileSync(phasesPath, "utf8")) : [];
const phase = (name) => {
  phases.push({ phase: name, at: Date.now(), pid: process.pid, parentPid: process.ppid });
  const temporary = phasesPath + "." + process.pid;
  fs.writeFileSync(temporary, JSON.stringify(phases));
  fs.renameSync(temporary, phasesPath);
};
if (entry === ${JSON.stringify(wrapperPath)}) phase("entrypoint started");
if (entry === ${JSON.stringify(wrapperPath)} && ${Boolean(receipts)}) {
  ${receipts ? fixtureReceiptClientSource(receipts.endpoint).replace('import { createConnection as connectFixtureReceipts } from "node:net";', 'const { createConnection: connectFixtureReceipts } = require("node:net");') : ""}
  // Keep pnpm's lifecycle child registered until the second interrupt arrives.
  // The implementation still owns cancellation and publishes its genuine exit.
  void awaitRelease(entry, "release").catch((error) => { console.error(error); process.exitCode = 1; });
  process.on("SIGINT", () => sendReceipt(entry, "SIGINT"));
  const childProcess = require("node:child_process");
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    const child = spawn(command, args, options);
    if (args?.includes(${JSON.stringify(implementationPath)})) {
      child.once("close", (code, signal) => sendReceipt(entry, JSON.stringify({ pid: child.pid, code, signal })));
    }
    return child;
  };
  require("node:module").syncBuiltinESMExports();
}
if (entry === ${JSON.stringify(implementationPath)}) {
  phase("loading wrapper");
  // Stall at phase publication; teardown must already own this PID.
  if (${proof.kind === "readiness"}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  process.once("exit", (code) => fs.writeFileSync(${JSON.stringify(wrapperExitPath)}, JSON.stringify({ code })));
  const childProcess = require("node:child_process");
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    if (args?.[0] === "--version") phase("wrapper loaded; probing Crabbox version");
    if (args?.[0] === "run" && args[1] !== "--help") {
      phase("starting Crabbox run");
      fs.writeFileSync(${JSON.stringify(runSpawnedPath)}, "spawned");
    }
    const child = spawn(command, args, options);
    if (${checkoutMissing} && args?.[0]?.endsWith("crabbox-staging-writer-owner.js")) {
      child.on("message", (message) => {
        if (message !== "ready") setImmediate(() => {
          const temporary = ${JSON.stringify(nativeExitPath)} + "." + process.pid;
          fs.writeFileSync(temporary, JSON.stringify(message));
          fs.renameSync(temporary, ${JSON.stringify(nativeExitPath)});
        });
      });
    }
    if (${receiptFailure} && args?.[0]?.endsWith("crabbox-staging-writer-owner.js")) {
      const receiptPath = fs.readlinkSync("/proc/self/fd/" + options.stdio[3]) + "/writers-" + args[1] + ".closed";
      child.on("message", (message) => {
        if (message !== "ready") fs.mkdirSync(receiptPath);
      });
    }
    if (${ownerExit} && args?.[0]?.endsWith("crabbox-staging-writer-owner.js")) {
      child.on("message", (message) => {
        if (message !== "ready") child.kill("SIGKILL");
      });
    }
    return child;
  };
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (args?.[0] === "sync-plan") phase("preparing source capsule");
    const result = spawnSync(command, args, options);
    if (${proof.kind === "prepared"} && args?.[0] === "sync-plan" && result.status === 0 && !fs.existsSync(${JSON.stringify(preparationPath)})) {
      fs.writeFileSync(${JSON.stringify(preparationPath)}, JSON.stringify({ pid: process.pid, parentPid: process.ppid, cwd: options.cwd }));
      // Queue cancellation while synchronous preparation finishes; the wrapper's
      // first checkpoint must preserve the completed mirror without admitting a run.
      process.kill(process.pid, "SIGTERM");
    }
    return result;
  };
  if (${proof.kind === "stdin"}) {
    const readFile = fs.readFileSync;
    fs.readFileSync = (input, ...args) => {
      if (input === 0) fs.writeFileSync(${JSON.stringify(stdinReadyPath)}, "ready");
      return readFile(input, ...args);
    };
    const consumers = require("node:stream/consumers");
    const consume = consumers.buffer;
    consumers.buffer = (input) => {
      const result = consume(input);
      if (input === process.stdin) fs.writeFileSync(${JSON.stringify(stdinReadyPath)}, "ready");
      return result;
    };
  }
  if (${proof.kind === "removal" || preparationCleanupFailure}) {
    const remove = fs.rmSync;
    fs.rmSync = (file, ...args) => {
      const target = path.resolve(String(file));
      const selected = ${Boolean(preparationCleanupFailure)}
        ? fs.existsSync(${JSON.stringify(preparationPath)}) && target === path.dirname(JSON.parse(fs.readFileSync(${JSON.stringify(preparationPath)}, "utf8")).cwd)
        : ${scriptRemoval}
          ? path.dirname(target) === ${JSON.stringify(scriptTmpRoot)} && path.basename(target).startsWith("openclaw-crabbox-source-script-")
          : (path.basename(target) === "payload" && path.dirname(path.dirname(target)) === ${JSON.stringify(syncRoot)} && path.basename(path.dirname(target)).startsWith("openclaw-crabbox-sync-")) || (path.dirname(target) === ${JSON.stringify(syncRoot)} && path.basename(target).startsWith("openclaw-crabbox-sync-"));
      if (selected) {
        fs.writeFileSync(${JSON.stringify(removalFailurePath)}, JSON.stringify({ path: target }));
        throw Object.assign(new Error("fixture removal denied"), { code: "EACCES", path: target });
      }
      return remove(file, ...args);
    };
  }
  require("node:module").syncBuiltinESMExports();
}
`,
      );
      const capturePath = ".crabbox/captures/signal.txt";
      const captureBytes = Buffer.from("cancellation diagnostic\n");
      const nodeExecPath = resolveTestNodeExecPath();
      const env = {
        ...process.env,
        ...sourceFixtureEnv(home, syncRoot),
        XDG_STATE_HOME: stateRoot,
        TMPDIR: scriptTmpRoot,
        TMP: scriptTmpRoot,
        TEMP: scriptTmpRoot,
        COREPACK_HOME:
          process.env.COREPACK_HOME ||
          path.join(
            process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
            "node",
            "corepack",
          ),
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require ${JSON.stringify(ownerPreload)}`,
        PATH: [
          makeFakeCrabbox(defaultProviderHelp),
          path.dirname(nodeExecPath),
          process.env.PATH ?? "",
        ].join(path.delimiter),
        CRABBOX_PROVIDER: "",
        PNPM_CONFIG_MODULES_DIR: path.join(repoRoot, "node_modules"),
        OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: retainedLease ? claimPath : "",
        OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID: retainedLease ? leaseId : "",
        OPENCLAW_FAKE_CRABBOX_DESCENDANT_PID_PATH: hasDescendant ? descendantPidPath : "",
        OPENCLAW_FAKE_CRABBOX_RUN_IDENTITY_PATH: identityPath,
        OPENCLAW_FAKE_CRABBOX_SYNC_PLAN_READY_PATH:
          proof.kind === "preparation" ? preparationPath : "",
        OPENCLAW_FAKE_CRABBOX_ESCAPED_RELEASE_PATH: proof.kind === "escaped" ? releasePath : "",
        OPENCLAW_FAKE_CRABBOX_SAME_GROUP: proof.kind === "escaped" && proof.sameGroup ? "1" : "",
        OPENCLAW_FAKE_CRABBOX_INTERRUPTED_WRITER: interruptedWriter ? "1" : "",
        OPENCLAW_FAKE_CRABBOX_SIGNAL_EXIT: signalExit ? "1" : "",
        OPENCLAW_FAKE_CRABBOX_WRITER_EXIT: failedWriter ? "23" : "0",
        OPENCLAW_FAKE_CRABBOX_DRAIN_INTERRUPT: drainInterrupt ? "1" : "",
        OPENCLAW_FAKE_CRABBOX_DENY_GROUP: denyGroup ? "1" : "",
        OPENCLAW_FAKE_CRABBOX_DELAYED_ARTIFACT: cooperative ? ".crabbox/captures/shutdown.txt" : "",
        OPENCLAW_FAKE_CRABBOX_RUN_STATUS: proof.kind === "removal" ? String(proof.exitCode) : "0",
        ...(proof.kind === "escaped" && (!outcome || interruptedWriter)
          ? { VITEST: "true", OPENCLAW_TEST_CRABBOX_CHILD_KILL_GRACE_MS: "100" }
          : {}),
        OPENCLAW_FAKE_CRABBOX_ARTIFACTS: JSON.stringify({
          [capturePath]: captureBytes.toString("base64"),
          ...(proof.kind === "removal" && proof.target === "source"
            ? {
                ".crabbox/state/removal-proof":
                  Buffer.from("discard this mirror\n").toString("base64"),
              }
            : {}),
        }),
      };
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: producer, env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      writeJson(path.join(producer, "package.json"), {
        type: "module",
        packageManager: JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
          .packageManager,
        scripts: {
          "crabbox:run": "node scripts/crabbox-wrapper.mjs run",
          "pnpm-path": "node -p process.env.npm_execpath",
        },
      });
      writeFiles(producer, {
        "pnpm-workspace.yaml": "verifyDepsBeforeRun: false\n",
        ".gitignore":
          "scripts/\nnode_modules/\npackage.json\npnpm-lock.yaml\npnpm-workspace.yaml\n.crabbox/\n",
        "fixture.txt": "original source\n",
      });
      git("init", "-q", "-b", "main");
      git("add", ".gitignore", "fixture.txt");
      git("commit", "-qm", "fixture");
      git("remote", "add", "origin", producer);
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      if (interruptedWriter) {
        git("checkout", "--detach", "-q");
        git("commit", "--allow-empty", "-qm", "unreferenced source snapshot");
      }
      const sourceIndex = git("ls-files", "--stage", "-z");
      const args = retainedLease
        ? [
            "--provider",
            blacksmith ? "blacksmith-testbox" : "aws",
            ...(blacksmith ? ["--keep"] : []),
            "--timing-json",
            "--",
            "echo",
            "ok",
          ]
        : [
            "--provider",
            "aws",
            "--target",
            proof.kind === "stdin" && proof.target === "capsule" ? "linux" : "macos",
            "--script-stdin",
            ...(scriptRemoval || (proof.kind === "stdin" && proof.target === "capsule")
              ? ["--", "node", "scripts/check-changed.mjs"]
              : []),
          ];
      let output = "";
      let stop: (() => void) | undefined;
      let forceStop: (() => void) | undefined;
      let entrypointClosed: Promise<unknown> | undefined;
      let finishTerminal: (() => Promise<void>) | undefined;
      let entrypointPid = 0;
      let pnpmRetainsShell = false;
      const pnpmOwnerChain: Array<{ pid: number; parentPid: number; command: string }> = [];
      let identity: WrapperFixtureIdentity | undefined;
      let preparationIdentity: WrapperFixtureIdentity | undefined;
      let descendantPid = 0;
      let checkoutMoved = false;
      let restoredCheckout:
        | { writerAlive: boolean; ownerAlive: boolean; input: string; capture: Buffer }
        | undefined;
      let failure: Error | undefined;
      let readinessFailure: Error | undefined;
      const readinessTimeoutMs = 8_000;
      const waitForReadiness = async (file: string) => {
        try {
          let deliberatelyStalled = false;
          await waitForCondition(
            () => {
              if (proof.kind === "readiness") {
                const phases: WrapperReadinessPhase[] = readJson(phasesPath);
                deliberatelyStalled = phases.some(({ phase }) => phase === "loading wrapper");
              }
              return existsSync(file);
            },
            readinessTimeoutMs,
            () => Date.now() + (deliberatelyStalled ? readinessTimeoutMs : 0),
          );
        } catch (cause) {
          const phases: WrapperReadinessPhase[] = readJson(phasesPath);
          const startedAt = phases[0]!.at;
          readinessFailure = new Error(
            `wrapper readiness not observed within ${readinessTimeoutMs / 1000} s; last observed phase ${phases.at(-1)!.phase}\n${phases.map(({ phase, at }) => `+${at - startedAt} ms: ${phase}`).join("\n")}\n${output}`,
            { cause },
          );
          throw readinessFailure;
        }
      };
      const terminalOwnerPath = path.join(fixtureRoot, "terminal.cjs");
      if (entrypoint === "pnpm") {
        const command = resolvePinnedFixturePnpm(producer, nodeExecPath, [
          "crabbox:run",
          "--",
          ...args,
        ]);
        writeFileSync(
          terminalOwnerPath,
          `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGINT", () => {});
setInterval(() => {}, 1000);
const child = spawn(${JSON.stringify(command.command)}, ${JSON.stringify(command.args)}, { stdio: "inherit" });
if (child.pid) {
  fs.writeFileSync(${JSON.stringify(terminalCommandPidPath + ".tmp")}, String(child.pid));
  fs.renameSync(${JSON.stringify(terminalCommandPidPath + ".tmp")}, ${JSON.stringify(terminalCommandPidPath)});
}
child.once("error", (error) => { console.error(error); process.exit(1); });
child.once("exit", (code, signal) => {
  process.stdout.write("\\nopenclaw-pnpm-exit:" + JSON.stringify({ status: code, signal }) + "\\n");
});
`,
        );
      }
      writeJson(phasesPath, [{ phase: "entrypoint spawn requested", at: Date.now() }]);
      proofBody: try {
        let exited: Promise<{ status: number | null; signal: NodeJS.Signals | null }>;
        if (entrypoint === "pnpm") {
          const terminal = await spawnTerminalPty({
            file: nodeExecPath,
            args: [terminalOwnerPath],
            cwd: producer,
            env: Object.fromEntries(
              Object.entries(env).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
            cols: 80,
            rows: 24,
          });
          entrypointPid = terminal.pid;
          let reportExit!: (result: {
            status: number | null;
            signal: NodeJS.Signals | null;
          }) => void;
          exited = new Promise((resolve) => {
            reportExit = resolve;
          });
          terminal.onData((data) => {
            output += data;
            const receipt = /\r?\nopenclaw-pnpm-exit:(\{[^\r\n]+\})\r?\n/u.exec(output);
            if (receipt?.[1]) {
              output = output.replace(receipt[0], "");
              reportExit(JSON.parse(receipt[1]));
            }
          });
          entrypointClosed = new Promise<void>((resolve) => {
            terminal.onExit(({ exitCode, signal }) => {
              reportExit({ status: signal ? 128 + signal : exitCode, signal: null });
              resolve();
            });
          });
          stop = () => terminal.write("\x03");
          forceStop = () => terminal.kill("SIGKILL");
          finishTerminal = async () => {
            forceStop!();
            await entrypointClosed;
          };
        } else {
          const runner = spawn(process.execPath, [wrapperPath, "run", ...args], {
            cwd: producer,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          entrypointPid = runner.pid ?? 0;
          runner.stdout.on("data", (data) => {
            output += data;
          });
          runner.stderr.on("data", (data) => {
            output += data;
            if (
              restoreCheckout &&
              checkoutMoved &&
              output.includes("temporary full checkout disappeared while Crabbox was running")
            ) {
              renameSync(unavailableCheckoutPath, identity!.cwd);
              checkoutMoved = false;
              restoredCheckout = {
                writerAlive: isProcessAlive(descendantPid),
                ownerAlive: isProcessAlive(identity!.parentPid),
                input: readFileSync(path.join(identity!.cwd, "fixture.txt"), "utf8"),
                capture: readFileSync(path.join(identity!.cwd, capturePath)),
              };
            }
          });
          exited = waitForProcessClose(runner, 20_000);
          entrypointClosed = checkoutMissing
            ? new Promise((resolve) => {
                runner.once("close", resolve);
              })
            : exited;
          stop = () => {
            runner.kill(proof.kind === "stdin" || drainInterrupt ? "SIGINT" : "SIGTERM");
          };
          forceStop = () => {
            runner.kill("SIGKILL");
          };
          if (scriptRemoval) {
            runner.stdin.end("#!/usr/bin/env bash\nprintf 'script input\\n'\n");
          }
        }
        if (proof.kind === "preparation") {
          await waitForReadiness(preparationPath);
          preparationIdentity = readJson(preparationPath);
          expect(existsSync(path.join(preparationIdentity!.cwd, "fixture.txt"))).toBe(true);
          stop();
        } else if (proof.kind === "stdin") {
          await waitForReadiness(stdinReadyPath);
          if (proof.target === "capsule") {
            expect(readdirSync(syncRoot).filter((name) => name !== "mirrors")).toHaveLength(1);
          }
          stop();
        } else if (hasDescendant) {
          await waitForReadiness(descendantPidPath);
          descendantPid = Number.parseInt(readFileSync(descendantPidPath, "utf8"), 10);
          identity = readJson(identityPath);
          expect(isProcessAlive(descendantPid)).toBe(true);
          expect(readJson(claimPath).repoRoot).toBe(identity!.cwd);
          expect(existsSync(identity!.cwd)).toBe(true);
          if (drainInterrupt || lateWriter || checkoutMissing) {
            await waitForOwnedPidsToExit([identity!.pid], testSignal);
          }
          if (checkoutMissing) {
            await waitForReadiness(nativeExitPath);
            expect(readJson(nativeExitPath)).toEqual({ code: 0, signal: null });
            expect(isProcessAlive(descendantPid)).toBe(true);
            renameSync(identity!.cwd, unavailableCheckoutPath);
            checkoutMoved = true;
          }
          if (drainInterrupt) {
            stop();
          } else if (lateWriter) {
            await delay(6_000);
            writeFileSync(releasePath, "release");
          }
          if (interruptedWriter) {
            const phases: WrapperReadinessPhase[] = readJson(phasesPath);
            const producerPid = phases.find(({ phase }) => phase === "loading wrapper")!.pid!;
            const stage = path.dirname(path.dirname(identity!.cwd));
            const receiptPath = path.join(stage, "staging.json");
            const receipt = readFileSync(receiptPath, "utf8");
            const { id, ownerPid, users } = JSON.parse(receipt);
            expect({ ownerPid, users }).toEqual({ ownerPid: producerPid, users: "admitted" });
            process.kill(producerPid, "SIGKILL");
            await waitForOwnedPidsToExit([producerPid], testSignal);
            const inspect = () =>
              spawnSync(nodeExecPath, [wrapperPath, "staging", "inspect", id], {
                cwd: producer,
                env,
                encoding: "utf8",
                timeout: 10_000,
              });
            const live = inspect();
            expect(live.stdout, live.stderr).toContain("Writer settlement was not recorded");
            expect(isProcessAlive(descendantPid)).toBe(true);
            expect(readFileSync(receiptPath, "utf8")).toBe(receipt);
            writeFileSync(releasePath, "release");
            expect(await exited).toEqual({ status: null, signal: "SIGKILL" });
            await waitForOwnedPidsToExit(
              [identity!.pid, identity!.parentPid, descendantPid],
              testSignal,
            );
            expectFileText(fixtureRoot, "escaped.release.read", "original source\n");
            const closed = inspect();
            expect(closed.stdout, closed.stderr).not.toContain(
              "Writer settlement was not recorded",
            );
            expect(JSON.parse(closed.stdout)).toMatchObject({
              id,
              recovered: false,
              reason: expect.stringContaining("No independent retained Git ref is recorded"),
            });
            expect(readFileSync(receiptPath, "utf8")).toBe(receipt);
            expectFileText(producer, "fixture.txt", "original source\n");
            expect(git("ls-files", "--stage", "-z")).toBe(sourceIndex);
            break proofBody;
          }
          if (proof.kind === "signal") {
            if (entrypoint === "pnpm") {
              const phases: WrapperReadinessPhase[] = readJson(phasesPath);
              const shim = phases.find(({ phase }) => phase === "entrypoint started")!;
              const pnpmPid = Number(readFileSync(terminalCommandPidPath, "utf8"));
              expect(shim.parentPid).toBeGreaterThan(1);
              expect(pnpmPid).toBeGreaterThan(1);
              let ownerPid = shim.parentPid;
              const visited = new Set<number>();
              while (ownerPid !== pnpmPid) {
                if (
                  ownerPid === undefined ||
                  !Number.isSafeInteger(ownerPid) ||
                  ownerPid <= 1 ||
                  visited.has(ownerPid)
                ) {
                  throw new Error(
                    `Wrapper shim is not owned by pnpm ${pnpmPid}: ${JSON.stringify(pnpmOwnerChain)}`,
                  );
                }
                visited.add(ownerPid);
                const owner = spawnSync(
                  "ps",
                  ["-o", "ppid=", "-o", "comm=", "-p", String(ownerPid)],
                  { encoding: "utf8" },
                );
                expect(owner.status, owner.stderr).toBe(0);
                const [parentPid, ...command] = owner.stdout.trim().split(/\s+/u);
                const commandName = command.join(" ");
                pnpmOwnerChain.push({
                  pid: ownerPid,
                  parentPid: Number(parentPid),
                  command: commandName,
                });
                pnpmRetainsShell ||= ["sh", "dash", "bash"].includes(path.basename(commandName));
                ownerPid = Number(parentPid);
              }
            }
            if (!pnpmRetainsShell) {
              receipts?.release(wrapperPath, "release");
            }
            stop();
            if (proof.repeated) {
              if (receipts && pnpmRetainsShell) {
                await withinTest(receipts.waitFor(wrapperPath, "SIGINT"), testSignal);
                const phases: WrapperReadinessPhase[] = readJson(phasesPath);
                const wrapperPid = phases.find(({ phase }) => phase === "loading wrapper")!.pid!;
                await withinTest(
                  receipts.waitFor(
                    wrapperPath,
                    JSON.stringify({ pid: wrapperPid, code: 130, signal: null }),
                  ),
                  testSignal,
                );
                expect(readJson(wrapperExitPath), output).toEqual({ code: 130 });
              } else {
                await delay(20);
              }
              stop();
            }
          }
        }
        const result = await exited;
        if (restoreCheckout) {
          expect(restoredCheckout, output).toEqual({
            writerAlive: true,
            ownerAlive: true,
            input: "original source\n",
            capture: captureBytes,
          });
        }
        receipts?.release(wrapperPath, "release");
        if (receipts) {
          await withinTest(receipts.waitForExit(wrapperPath), testSignal);
        }
        if (cooperative && entrypoint === "pnpm") {
          expect(isProcessAlive(entrypointPid), "terminal session still owns cleanup output").toBe(
            true,
          );
        }
        const expectedStatus =
          proof.kind === "escaped" && !signalExit
            ? lateWriter
              ? 0
              : failedWriter
                ? 23
                : 1
            : proof.kind === "removal"
              ? proof.exitCode || 1
              : drainInterrupt || proof.kind === "stdin" || entrypoint === "pnpm"
                ? 130
                : 143;
        const phases: WrapperReadinessPhase[] = readJson(phasesPath);
        const wrapperPid = phases.find(({ phase }) => phase === "loading wrapper")!.pid!;
        await waitForOwnedPidsToExit([wrapperPid], testSignal);
        expect(readJson(wrapperExitPath), output).toEqual({
          code: expectedStatus,
        });
        const retained = path.join(producer, ".crabbox", "wrapper-artifacts");
        if (proof.kind === "preparation" || proof.kind === "prepared" || proof.kind === "stdin") {
          if (proof.kind === "stdin" && proof.target === "capsule") {
            expect(output).toContain("syncing from temporary full checkout");
          }
          expect(existsSync(runSpawnedPath), output).toBe(false);
          expect(existsSync(identityPath)).toBe(false);
          expect(existsSync(claimPath)).toBe(false);
          if (proof.kind === "prepared") {
            preparationIdentity = readJson(preparationPath);
            expect(output).toContain("source mirror cold:");
            expectIdleSourceMirror(preparationIdentity!.cwd, producer, syncRoot, "none");
            expectFileText(preparationIdentity!.cwd, "fixture.txt", "original source\n");
          } else if (preparationCleanupFailure) {
            const payload = path.dirname(preparationIdentity!.cwd);
            const allocation = path.dirname(payload);
            expect(readJson(removalFailurePath)).toEqual({
              path: payload,
            });
            expectMirrorDirectories(syncRoot, producer, allocation);
            expectFileText(preparationIdentity!.cwd, "fixture.txt", "original source\n");
            expect(output).toContain("fixture removal denied");
            expect(output).toContain(allocation);
          } else if (blacksmith && existsSync(syncRoot)) {
            expectMirrorDirectories(syncRoot, producer);
          } else if (proof.kind === "stdin" && proof.target === "capsule") {
            expectOnlySourceMirror(syncRoot, producer);
          } else {
            expect(existsSync(syncRoot) ? readdirSync(syncRoot) : []).toEqual([]);
          }
          expect(
            readdirSync(scriptTmpRoot).filter((name) => name.startsWith("openclaw-crabbox-")),
          ).toEqual([]);
          if (preparationIdentity) {
            expect(isProcessAlive(preparationIdentity.pid)).toBe(false);
          }
        } else if (checkoutMissing) {
          expect(result, output).toEqual({ status: 1, signal: null });
          expect(output).toContain("temporary full checkout disappeared while Crabbox was running");
          if (restoreCheckout) {
            expect(output).not.toContain(
              "temporary full checkout vanished before Crabbox finished syncing",
            );
          } else {
            expect(output).toContain(
              "temporary full checkout vanished before Crabbox finished syncing",
            );
            expectFileText(unavailableCheckoutPath, "fixture.txt", "original source\n");
            expectFileBytes(unavailableCheckoutPath, capturePath, captureBytes);
          }
          await waitForOwnedPidsToExit([identity!.parentPid, descendantPid], testSignal);
          expect(existsSync(releasePath)).toBe(false);
        } else if (receiptFailure) {
          expect(output, output).toContain(
            "[crabbox] child cleanup failed: Managed command exited while its process group remained active",
          );
          expect(output).toContain("[crabbox] staging writer ownership failed: EEXIST");
          expect(output).toContain("child cleanup is unverified; temporary source retained");
          expect(output).toContain(identity!.cwd);
          await waitForOwnedPidsToExit([identity!.parentPid, descendantPid], testSignal);
          const stage = path.dirname(path.dirname(identity!.cwd));
          const receipt = readJson(path.join(stage, "staging.json"));
          const closurePath = path.join(stage, `writers-${receipt.writerGeneration}.closed`);
          expect(lstatSync(closurePath).isDirectory()).toBe(true);
          expect(readJson(claimPath).repoRoot).toBe(identity!.cwd);
          expectFileBytes(identity!.cwd, capturePath, captureBytes);
          expect(existsSync(retained)).toBe(false);
          const inspected = spawnSync(
            nodeExecPath,
            [wrapperPath, "staging", "inspect", receipt.id],
            { cwd: producer, env, encoding: "utf8", timeout: 10_000 },
          );
          expect(inspected.status, inspected.stderr).toBe(0);
          expect(JSON.parse(inspected.stdout)).toMatchObject({
            id: receipt.id,
            recovered: false,
            eligible: false,
          });
        } else if (proof.kind === "escaped" && !lateWriter && !failedWriter && !signalExit) {
          expect(output).toContain("child cleanup failed");
          if (ownerExit) {
            expect(output).toContain("Timed out after 5000 ms");
            const stage = path.dirname(path.dirname(identity!.cwd));
            expect(output).toContain(
              `staging inspect ${readJson(path.join(stage, "staging.json")).id}`,
            );
          }
          expect(output).toContain("child cleanup is unverified; temporary source retained");
          expect(output).toContain(identity!.cwd);
          expect(isProcessAlive(descendantPid)).toBe(true);
          expect(readJson(claimPath).repoRoot).toBe(identity!.cwd);
          expectFileBytes(identity!.cwd, capturePath, captureBytes);
          expect(existsSync(retained)).toBe(false);
          writeFileSync(releasePath, "release");
          await waitForOwnedPidsToExit([descendantPid], testSignal);
          expect(readFileSync(releasePath + ".read", "utf8")).toBe("original source\n");
          if (process.platform === "linux") {
            await waitForOwnedPidsToExit([identity!.parentPid], testSignal);
          }
        } else {
          identity ??= readJson(identityPath);
          expect(isProcessAlive(identity!.pid), output).toBe(false);
          if (lateWriter) {
            expectFileText(fixtureRoot, "escaped.release.read", "original source\n");
          }
          if (hasDescendant) {
            expect(isProcessAlive(descendantPid), output).toBe(false);
          }
          if (retainedLease) {
            expect(readJson(claimPath).repoRoot, output).toBe(producer);
          }
          const invocations = readdirSync(retained);
          expect(invocations).toHaveLength(1);
          const captures = path.join(retained, invocations[0]!, "captures");
          expectFileBytes(captures, "signal.txt", captureBytes);
          if (cooperative) {
            expectFileText(captures, "shutdown.txt", "graceful shutdown\n", output);
            if (drainInterrupt) {
              expectFileText(captures, "shutdown.txt.detached", "graceful shutdown\n", output);
            }
          }
          if (proof.kind === "removal") {
            const failedPath = (readJson(removalFailurePath) as { path: string }).path;
            expect(existsSync(failedPath)).toBe(true);
            expect(output).toContain("fixture removal denied");
            if (proof.target === "source") {
              expect(output).toContain(`temporary checkout cleanup failed at ${identity!.cwd}`);
              expectMirrorDirectories(syncRoot, producer, path.dirname(failedPath));
              expectFileText(identity!.cwd, "fixture.txt", "original source\n");
            } else {
              expect(output).toContain("remote script cleanup failed");
              expect(
                readdirSync(scriptTmpRoot).filter((name) => name.startsWith("openclaw-crabbox-")),
              ).toEqual([path.basename(failedPath)]);
              expectOnlySourceMirror(syncRoot, producer);
            }
          } else {
            expectIdleSourceMirror(identity!.cwd, producer, syncRoot);
            expectFileText(identity!.cwd, "fixture.txt", "original source\n");
            expect(existsSync(path.join(identity!.cwd, ".crabbox"))).toBe(false);
          }
        }
        expectFileText(producer, "fixture.txt", "original source\n");
        expect(git("ls-files", "--stage", "-z")).toBe(sourceIndex);
        if (entrypoint === "pnpm") {
          const exitStatus = result.signal
            ? 128 + osConstants.signals[result.signal]
            : result.status;
          const expectedLauncherStatus =
            proof.kind === "signal" && proof.repeated && pnpmRetainsShell ? 143 : expectedStatus;
          expect(exitStatus, `${output}\npnpm ownership: ${JSON.stringify(pnpmOwnerChain)}`).toBe(
            expectedLauncherStatus,
          );
        } else {
          expect(result, output).toEqual({ status: expectedStatus, signal: null });
        }
        if (finishTerminal) {
          await finishTerminal();
        }
      } catch (error) {
        failure =
          error instanceof Error ? error : new Error("signal proof failed", { cause: error });
        if (checkoutMissing) {
          failure = new Error(`${failure.message}\n${output}`, { cause: failure });
        }
      }
      try {
        if (
          checkoutMoved &&
          existsSync(path.dirname(identity!.cwd)) &&
          !existsSync(identity!.cwd)
        ) {
          renameSync(unavailableCheckoutPath, identity!.cwd);
        }
        try {
          receipts?.release(wrapperPath, "release");
        } catch (cause) {
          failure = new AggregateError(
            failure === undefined ? [cause] : [failure, cause],
            "fixture release failed",
            { cause: failure ?? cause },
          );
        }
        if (proof.kind === "escaped") {
          writeFileSync(releasePath, "release");
        }
        if (entrypointPid !== 0 && (!Number.isSafeInteger(entrypointPid) || entrypointPid <= 1)) {
          throw new Error("invalid fixture entrypoint PID");
        }
        const phases: WrapperReadinessPhase[] = readJson(phasesPath);
        const wrapperPhase = phases.find(({ phase }) => phase === "loading wrapper");
        const wrapperPid = wrapperPhase?.pid ?? 0;
        if (proof.kind === "readiness" && wrapperPid) {
          if (!Number.isSafeInteger(wrapperPid) || wrapperPid <= 1) {
            throw new Error("invalid owned fixture PID");
          }
          expect(wrapperPhase?.parentPid).toBe(entrypointPid);
          process.kill(wrapperPid, "SIGKILL");
          await entrypointClosed;
        }
        if (entrypointPid && isProcessAlive(entrypointPid)) {
          try {
            forceStop?.();
          } catch (error) {
            if (isProcessAlive(entrypointPid)) {
              throw error;
            }
          }
        }
        identity ??= existsSync(identityPath) ? readJson(identityPath) : undefined;
        preparationIdentity ??= existsSync(preparationPath) ? readJson(preparationPath) : undefined;
        descendantPid ||= existsSync(descendantPidPath)
          ? Number.parseInt(readFileSync(descendantPidPath, "utf8"), 10)
          : 0;
        const terminalCommandPid = existsSync(terminalCommandPidPath)
          ? Number.parseInt(readFileSync(terminalCommandPidPath, "utf8"), 10)
          : 0;
        const ownedPids = new Set([
          ...phases.map(({ pid }) => pid),
          entrypointPid,
          terminalCommandPid,
          identity?.pid,
          ...(checkoutMissing ? [identity?.parentPid] : []),
          preparationIdentity?.pid,
          descendantPid,
          ...(drainInterrupt && existsSync(descendantPidPath + ".detached")
            ? [Number(readFileSync(descendantPidPath + ".detached", "utf8"))]
            : []),
        ]);
        for (const pid of ownedPids) {
          if (pid === undefined || pid === 0) {
            continue;
          }
          if (!Number.isSafeInteger(pid) || pid <= 1) {
            throw new Error("invalid owned fixture PID");
          }
          if (isProcessAlive(pid)) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                process.kill(pid, "SIGKILL");
              } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
                  throw error;
                }
              }
            }
          }
        }
        await entrypointClosed;
        await waitForOwnedPidsToExit(ownedPids, testSignal);
        const runReceiptRequired =
          hasDescendant || proof.kind === "removal" || existsSync(runSpawnedPath);
        if (
          failure !== undefined &&
          readinessFailure === undefined &&
          (!wrapperPid ||
            (entrypoint === "pnpm" && !terminalCommandPid) ||
            (runReceiptRequired && !identity) ||
            (hasDescendant && !descendantPid) ||
            ((proof.kind === "preparation" || proof.kind === "prepared") && !preparationIdentity) ||
            (proof.kind === "stdin" && !existsSync(stdinReadyPath)))
        ) {
          throw new Error("fixture ownership receipts are incomplete");
        }
      } catch (cause) {
        throw Object.assign(
          new AggregateError(
            failure === undefined ? [cause] : [failure, cause],
            readinessFailure
              ? `${readinessFailure.message}\nfixture teardown could not be verified`
              : "fixture writers did not settle",
            { cause: failure ?? cause },
          ),
          { processTreeState: "indeterminate" },
        );
      }
      if (failure !== undefined) {
        if (readinessFailure) {
          Object.assign(failure, { processTreeState: "indeterminate" });
        }
        throw failure;
      }
    },
  );
  try {
    await fixture;
  } finally {
    await receipts?.close();
  }
}

function testCrabboxConfigDir(home: string): string {
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "crabbox");
  }
  if (process.platform === "win32") {
    return path.join(home, "AppData", "Roaming", "crabbox");
  }
  return path.join(home, ".config", "crabbox");
}

function testHomeEnv(home: string): Record<string, string> {
  mkdirSync(home, { recursive: true });
  return {
    APPDATA: path.join(home, "AppData", "Roaming"),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: "",
  };
}

function sourceFixtureEnv(home: string, syncRoot: string) {
  return {
    ...testHomeEnv(home),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    OPENCLAW_CRABBOX_WRAPPER_IGNORE_REPO_BINARY: "1",
    OPENCLAW_CRABBOX_SYNC_TMPDIR: syncRoot,
    OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES: "0",
  };
}

function expectGroupedShellCommand(remoteCommand: string, command: string): void {
  expect(remoteCommand).toContain("&& { ");
  expect(remoteCommand).toContain(command);
  if (process.platform !== "win32") {
    expect(remoteCommand).toContain(`${command}\n}`);
  }
}

function expectMacosJsBootstrap(remoteCommand: string, command: string): void {
  expect(remoteCommand).toContain("openclaw_crabbox_bootstrap_macos_js");
  expectGroupedShellCommand(remoteCommand, command);
}

function expectMacosPackageCommand(
  { output, remoteCommand }: ParsedWrapperRun,
  command: string,
  beforeGrouped?: (remoteCommand: string) => void,
): void {
  expect(output.args).toContain("--shell");
  expect(remoteCommand).toContain("openclaw_crabbox_bootstrap_macos_js");
  expect(remoteCommand).toContain("pnpm --version >&2");
  expect(remoteCommand).toContain("openclaw_crabbox_require_macos_swift_63");
  beforeGrouped?.(remoteCommand);
  expectGroupedShellCommand(remoteCommand, command);
}

function runSuccessfulMacosShell(shellScript: string, options: WrapperOptions = {}) {
  return runSuccessfulDefaultWrapper(
    runArgs("aws", "--target", "macos", "--shell", "--", shellScript),
    options,
  );
}

function runSuccessfulMacosCommand(command: string[], options: WrapperOptions = {}) {
  return runSuccessfulDefaultWrapper(
    runArgs("aws", "--target", "macos", "--", ...command),
    options,
  );
}

function runSuccessfulMacosScript(script: string, trailingArgs: string[] = []): ParsedWrapperRun {
  return runSuccessfulDefaultWrapper(
    runArgs("aws", "--target", "macos", "--script-stdin", ...trailingArgs),
    { input: script },
  );
}

type MacosBootstrapCase = {
  name: string;
  includes?: string[];
  excludes?: string[];
  argsIncludes?: string[];
  argsExcludes?: string[];
  stderr?: string[];
  grouped?: string;
  expectedArgs?: string[];
  lastArg?: string;
};

function expectMacosBootstrap(
  { output, remoteCommand, result }: ParsedWrapperRun,
  expected: MacosBootstrapCase,
  script = false,
) {
  const command = script ? output.scriptContent! : remoteCommand;
  for (const text of expected.includes ?? []) {
    expect(command).toContain(text);
  }
  for (const text of expected.excludes ?? []) {
    expect(command).not.toContain(text);
  }
  for (const arg of expected.argsIncludes ?? []) {
    expect(output.args).toContain(arg);
  }
  for (const arg of expected.argsExcludes ?? []) {
    expect(output.args).not.toContain(arg);
  }
  for (const text of expected.stderr ?? []) {
    expect(result.stderr).toContain(text);
  }
  if (expected.grouped !== undefined) {
    expectGroupedShellCommand(command, expected.grouped);
  }
  if (expected.expectedArgs !== undefined) {
    expect(output.args).toEqual(expected.expectedArgs);
  }
  if (expected.lastArg !== undefined) {
    expect(output.args.at(-1)).toBe(expected.lastArg);
  }
}

function runDelegatedClaim(args: string[], env: Record<string, string>) {
  if (process.platform === "win32") {
    return runDefaultWrapper(args, { ...cleanSparseSyncOptions, env });
  }
  const physicalSyncRoot = mkdtempSync(path.join(tmpdir(), "openclaw-crabbox-sync-physical-"));
  const syncRootAlias = `${physicalSyncRoot}-alias`;
  symlinkSync(physicalSyncRoot, syncRootAlias, "dir");
  tempDirs.push(syncRootAlias, physicalSyncRoot);
  const result = runDefaultWrapper(args, {
    ...cleanSparseSyncOptions,
    env: { ...env, OPENCLAW_CRABBOX_SYNC_TMPDIR: syncRootAlias },
  });
  if (result.stdout.trim()) {
    expect(
      parseFakeCrabboxOutput(result).cwd.startsWith(`${realpathSync(physicalSyncRoot)}${path.sep}`),
    ).toBe(true);
  }
  return result;
}

const remoteChangedGateEnvPrefix =
  "OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1 OPENCLAW_CHANGED_LANES_RAW_SYNC=1 CI=1";
const remoteChangedGateExport = `export ${remoteChangedGateEnvPrefix};`;
const remoteChangedGateFetch = "refs/remotes/origin/main";
const sparseChangedGateOptions = {
  gitResponses: {
    [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
    [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
    [GIT_MERGE_BASE_MAIN_HEAD_KEY]: { stdout: "abc123\n" },
  },
} satisfies WrapperOptions;

const cleanSparseSyncOptions = {
  gitResponses: {
    [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
    [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
  },
} satisfies WrapperOptions;

function withSparseSyncRoot(
  name: string,
  env: Record<string, string>,
  check: (fixture: { result: ReturnType<typeof runWrapper>; syncRoot: string }) => void,
): void {
  const syncRoot = path.join(artifactTempDirs.make("openclaw-crabbox-sparse-sync-"), name);
  const result = runDefaultWrapper(runArgs("aws", "--", "echo ok"), {
    ...cleanSparseSyncOptions,
    env: { ...env, OPENCLAW_CRABBOX_SYNC_TMPDIR: syncRoot },
  });
  check({ result, syncRoot });
}

function runSparseShell(shellScript: string) {
  return runSuccessfulDefaultWrapper(
    runArgs("aws", "--shell", "--", shellScript),
    sparseChangedGateOptions,
  );
}

function expectChangedGateGitBootstrap(remoteCommand: string): void {
  expect(remoteCommand).toContain("node -e");
  expect(remoteCommand).toContain(".openclaw-crabbox-changed-gate.bundle");
  expect(remoteCommand).toContain('"baseSha":"abc123"');
  expect(remoteCommand).not.toMatch(/git (?:reset|clean|restore|commit) /u);
  expect(remoteCommand).not.toContain("remote-testbox-sync");
  expect(remoteCommand).not.toContain("; &&");
}

function copyDependencyFingerprint(directory: string) {
  for (const file of [
    ".github/actions/setup-node-env/dependency-fingerprint.mjs",
    "scripts/lib/pnpm-lockfile-documents.mjs",
  ]) {
    const destination = path.join(directory, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(repoRoot, file), destination);
  }
}

function copyBundledScript(destination: string, entry = realBundledWrapperPath) {
  for (const output of [
    entry,
    ...bundledChunkPaths,
    ...(entry === realBundledWrapperPath ? [bundledWriterOwnerPath] : []),
  ]) {
    const target =
      output === entry
        ? destination
        : path.join(
            path.dirname(destination),
            output === bundledWriterOwnerPath
              ? "crabbox-staging-writer-owner.js"
              : path.basename(output),
          );
    try {
      linkSync(output, target);
    } catch {
      copyFileSync(output, target);
    }
  }
}

afterAll(() => {
  for (const output of bundledOutputPaths) {
    rmSync(output, { force: true });
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/crabbox-wrapper", () => {
  beforeAll(async () => {
    mkdirSync(path.dirname(bundledWrapperPath), { recursive: true });
    const wrapperEntry = path.join(repoRoot, "scripts/crabbox-wrapper.mts");
    const stubNamespace = "crabbox-wrapper-fixture";
    const producerStub = path.join(
      makeTempDir(tempDirs, "openclaw-source-owner-stub-"),
      "producer.mjs",
    );
    writeFileSync(
      producerStub,
      String.raw`
      import fs from "node:fs";
      import path from "node:path";
      export function prepareCrabboxSourceCapsule({syncRoot, base}) {
        fs.mkdirSync(syncRoot, {recursive:true});
        const directory = fs.mkdtempSync(path.join(syncRoot,"openclaw-crabbox-sync-"));
        const bundlePath = ".openclaw-crabbox-changed-gate.bundle";
        fs.writeFileSync(path.join(directory,bundlePath), "fixture capsule");
        return {directory,bundlePath,staging:{admitted(){},settled(){},preserved(){},hold(){}},sourceSha:"d".repeat(40),baseSha:base === "origin/main" ? process.env.OPENCLAW_FAKE_GIT_BASE_SHA || "abc123" : base,tree:"e".repeat(40),carrier:"f".repeat(40),digest:"a".repeat(64),cleanup(){fs.rmSync(directory,{recursive:true,force:true});}};
      }
    `,
    );
    const setupEntryName = `crabbox-setup-test-${process.pid}`;
    const writerOwnerEntryName = "crabbox-writer-owner-test-" + process.pid;
    const setupOutput = path.join(path.dirname(realBundledWrapperPath), `${setupEntryName}.mjs`);
    bundledWriterOwnerPath = path.join(
      path.dirname(realBundledWrapperPath),
      writerOwnerEntryName + ".mjs",
    );
    const result = await build({
      bundle: true,
      splitting: true,
      entryPoints: {
        [path.basename(realBundledWrapperPath, ".mjs")]: wrapperEntry,
        [path.basename(bundledWrapperPath, ".mjs")]: stubNamespace,
        [setupEntryName]: path.join(repoRoot, "scripts/crabbox-setup.mts"),
        [writerOwnerEntryName]: path.join(repoRoot, "scripts/crabbox-staging-writer-owner.mts"),
      },
      outdir: path.dirname(bundledWrapperPath),
      entryNames: "[name]",
      chunkNames: `crabbox-wrapper-test-${process.pid}-[name]-[hash]`,
      outExtension: { ".js": ".mjs" },
      metafile: true,
      format: "esm",
      logLevel: "silent",
      platform: "node",
      target: "node22",
      plugins: [
        {
          name: "package-asset-source-owner",
          setup(builder) {
            builder.onResolve(
              { filter: /^(?:@openclaw\/(?:fs-safe|proc-safe)(?:\/|$)|@resvg\/resvg-js$)/ },
              (args) => ({
                path: pathToFileURL(require.resolve(args.path)).href,
                external: true,
              }),
            );
          },
        },
        {
          name: "canonical-state-schemas",
          setup(builder) {
            const schemas = createStateSchemaInlinePlugin(repoRoot);
            builder.onLoad({ filter: /openclaw-(agent|state)-schema\.ts$/ }, ({ path: id }) => {
              const watchFiles: string[] = [];
              const source = schemas.load.handler.call(
                { addWatchFile: (file) => watchFiles.push(file) },
                id,
              );
              return source && { contents: source.code, loader: "js", watchFiles };
            });
          },
        },
        {
          name: "managed-child-source-owner",
          setup(builder) {
            builder.onResolve({ filter: /lib\/managed-child-process\.mts$/ }, (args) => ({
              path: pathToFileURL(path.resolve(args.resolveDir, args.path)).href,
              external: true,
            }));
          },
        },
        {
          name: "source-capsule-fixture",
          setup(builder) {
            builder.onResolve({ filter: /^crabbox-wrapper-fixture$/ }, () => ({
              path: wrapperEntry,
              namespace: stubNamespace,
            }));
            builder.onLoad({ filter: /./, namespace: stubNamespace }, () => ({
              contents: readFileSync(wrapperEntry, "utf8"),
              loader: "ts",
              resolveDir: path.dirname(wrapperEntry),
            }));
            builder.onResolve(
              { filter: /crabbox-source-capsule\.mts$/, namespace: stubNamespace },
              () => ({ path: producerStub }),
            );
          },
        },
      ],
      banner: {
        js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);',
      },
    });
    const outputs = Object.keys(result.metafile.outputs).map((output) => path.resolve(output));
    for (const output of outputs) {
      bundledOutputPaths.add(output);
    }
    bundledChunkPaths = outputs.filter(
      (output) =>
        ![setupOutput, bundledWrapperPath, realBundledWrapperPath, bundledWriterOwnerPath].includes(
          output,
        ),
    );
    bundledSetupPath = path.join(
      makeTempDir(tempDirs, "openclaw-crabbox-setup-"),
      "openclaw/scripts/crabbox-setup.mjs",
    );
    mkdirSync(path.dirname(bundledSetupPath), { recursive: true });
    copyBundledScript(bundledSetupPath, setupOutput);
  });

  it("prepares the supported executable for later workflow steps", () => {
    const directory = invocationLogTempDirs.make("openclaw-crabbox-setup-path-");
    const githubPath = path.join(directory, "github-path");
    const invocationLog = makeInvocationLog();
    const result = spawnSync(process.execPath, [bundledSetupPath], {
      cwd: directory,
      encoding: "utf8",
      env: wrapperEnv(defaultProviderHelp, {
        env: {
          GITHUB_PATH: githubPath,
          OPENCLAW_STATE_DIR: path.join(directory, "state"),
          OPENCLAW_FAKE_CRABBOX_VERSION: "crabbox 999.0.0",
          OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: invocationLog,
        },
      }),
    });

    expect(result.status, result.stderr).toBe(0);
    const binary = path.join(
      makeFakeCrabbox(defaultProviderHelp),
      process.platform === "win32" ? "crabbox.cmd" : "crabbox",
    );
    expect(JSON.parse(result.stdout)).toEqual({ binary, version: "999.0.0" });
    expect(readFileSync(githubPath, "utf8")).toBe(`${path.dirname(binary)}\n`);
    expect(readInvocations(invocationLog)).toEqual([["--version"]]);
    expect(existsSync(path.join(directory, "state"))).toBe(false);
  });

  it.skipIf(process.platform === "win32").each(["blacksmith-testbox"])(
    "upgrades an old binary before metadata and lease commands for %s",
    (provider) => {
      const root = invocationLogTempDirs.make("openclaw-crabbox-version-");
      const stateDir = path.join(root, "state");
      const platform = process.platform;
      const arch = process.arch === "x64" ? "amd64" : process.arch;
      const managed = path.join(
        stateDir,
        "tools/crabbox",
        fakeCrabboxVersion,
        `${platform}-${arch}`,
        "crabbox",
      );
      mkdirSync(path.dirname(managed), { recursive: true });
      const fake = path.join(makeFakeCrabbox(defaultProviderHelp), "crabbox-node");
      const candidate = path.join(root, "bin", "crabbox");
      const candidateLog = makeInvocationLog();
      mkdirSync(path.dirname(candidate));
      writeShellCommand(
        candidate,
        `OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG=${shellQuote(candidateLog)} exec ${shellQuote(fake)} "$@"`,
      );
      writeShellCommand(
        managed,
        `unset OPENCLAW_FAKE_CRABBOX_VERSION\nexec ${shellQuote(fake)} "$@"`,
      );
      const log = makeInvocationLog();
      const options = {
        extraPathEntries: [path.dirname(candidate)],
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_FAKE_CRABBOX_VERSION: "crabbox 0.56.0",
          OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: log,
        },
      };
      const result = runDefaultWrapper(runArgs(provider, "--", "true"), options);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(`version=${fakeCrabboxVersion} provider=${provider}`);
      expect(readInvocations(candidateLog)).toEqual([["--version"]]);
      const calls = readInvocations(log);
      expect(calls[0]).toEqual(["--version"]);
      expect(calls.filter((args) => args[0] === "run" && args[1] === "--help")).toHaveLength(1);
      expect(calls.filter((args) => args[0] === "config" && args[1] === "show")).toHaveLength(1);
      expect(calls.filter((args) => args[0] === "run" && args[1] !== "--help")).toHaveLength(1);
    },
  );

  it.each([
    {
      name: "disabled retention and a keep argument in the payload",
      verb: "run",
      args: ["--keep", "--keep=false", "--stop-after", "always", "--", "echo", "--keep"],
    },
    {
      name: "reuse of an existing lease",
      verb: "run",
      args: ["--id", "cbx_abcdef123456", "--stop-after=never", "--", "echo", "ok"],
    },
    { name: "bounded warmup", verb: "warmup", args: ["--ttl", "15m"] },
  ])("allows AWS orchestration with $name", ({ verb, args }) => {
    runSuccessfulBrokerWrapper([verb, "--provider", "aws", ...args]);
  });

  it("uses the last provider when an explicit Boat route permits warmup keep", () => {
    const { result } = runSuccessfulBrokerWrapper([
      "warmup",
      "--provider",
      "aws",
      "--provider=boat",
      "--keep",
    ]);
    expect(result.stderr).toContain("provider=boat");
  });

  it.each<{
    name: string;
    help?: string;
    args?: string[];
    options?: WrapperOptions;
    includes: string[];
    excludes?: string[];
    matches?: RegExp[];
  }>([
    ...[
      { verb: "run", flags: ["--keep"], flag: "keep" },
      { verb: "run", flags: ["--keep=false", "-keep=TRUE"], flag: "keep" },
      { verb: "run", flags: ["--keep-on-failure=true"], flag: "keep-on-failure" },
      { verb: "run", flags: ["--stop-after", "never"], flag: "stop-after" },
      { verb: "run", flags: ["--stop-after=success"], flag: "stop-after" },
      { verb: "run", flags: ["--stop-after=failure"], flag: "stop-after" },
      { verb: "warmup", flags: ["--keep=true"], flag: "keep" },
    ].map(({ verb, flags, flag }) => ({
      name: `blocks AWS ${verb} retention via ${flags.join(" ")}`,
      args: [verb, "--provider", "aws", ...flags, ...(verb === "run" ? ["--", "echo", "ok"] : [])],
      includes: [`AWS orchestration disallows retention via --${flag}`],
    })),
    {
      name: "blocks keep when the last provider selects AWS",
      args: ["warmup", "--provider", "boat", "--provider=aws", "--keep"],
      includes: ["AWS orchestration disallows retention via --keep"],
    },
    {
      name: "requires the originating provider when reusing a workload-routed lease",
      args: ["run", "--workload", "interactive", "--id", "cbx_existing", "--", "echo ok"],
      includes: ["reusing a workload-routed lease with --id requires --provider"],
    },
    {
      name: "fails closed when provider readiness reports broker auth failure",
      options: {
        env: fakeCrabboxEnv({ PROVIDER_UNAUTHORIZED_PROVIDERS: "aws" }),
      },
      includes: [
        "provider=aws requires managed Crabbox broker authentication for OpenClaw proof",
        "provider (failed): class=broker_auth hint=crabbox_login",
        "login --url https://crabbox.openclaw.ai",
      ],
    },
    {
      name: "fails closed when doctor does not classify an auth failure",
      help: defaultProviderHelp,
      options: {
        env: fakeCrabboxEnv({ UNCLASSIFIED_UNAUTHORIZED_PROVIDERS: "aws" }),
      },
      includes: ["provider=aws failed readiness for OpenClaw proof"],
      excludes: ["login --url"],
    },
    {
      name: "ignores direct-cloud debugging during automatic readiness checks",
      args: ["run", "--workload", "desktop", "--", "echo ok"],
      options: {
        configJson: {
          coordinator: "",
          brokerAuth: "missing",
        },
        env: {
          OPENCLAW_CRABBOX_ALLOW_DIRECT_CLOUD: "1",
          OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS: "azure,aws",
        },
      },
      includes: [
        "no ready provider for workload=desktop",
        "provider readiness azure:doctor exited 1",
      ],
    },
    {
      name: "does not treat an injected Azure Windows default as direct intent",
      args: ["run", "--target", "windows", "--", "echo ok"],
      options: {
        configJson: directBrokerConfig("blacksmith-testbox"),
        env: {
          OPENCLAW_CRABBOX_ALLOW_DIRECT_CLOUD: "1",
          OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS: "azure",
        },
      },
      includes: ["provider=azure failed readiness for OpenClaw proof"],
    },
    {
      name: "requires broker auth for explicit providers inside workload routing",
      args: ["run", "--provider", "azure", "--workload", "desktop", "--", "echo ok"],
      options: {
        configJson: directBrokerConfig("azure"),
        env: fakeCrabboxEnv({ MISSING_BROKER_PROVIDERS: "azure" }),
      },
      includes: ["provider=azure failed readiness for OpenClaw proof"],
    },
    {
      name: "fails closed when no policy provider is ready",
      args: ["run", "--workload", "ci-fast", "--", "echo ok"],
      options: {
        env: fakeCrabboxEnv({ UNREADY_PROVIDERS: "ascii-box,daytona,azure,aws" }),
      },
      includes: [
        "no ready provider for workload=ci-fast",
        "provider readiness",
        "ascii-box:doctor exited 1: provider (failed)",
      ],
      matches: [/recovery: run `\S+crabbox doctor --provider ascii-box --json`/u],
    },
    {
      name: "ignores the legacy direct AWS override",
      help: defaultProviderHelp,
      options: {
        configJson: {
          coordinator: "",
          brokerAuth: "missing",
        },
        env: {
          OPENCLAW_CRABBOX_ALLOW_DIRECT_AWS: "1",
          OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS: "aws",
        },
      },
      includes: ["provider=aws failed readiness for OpenClaw proof"],
    },
    {
      name: "rejects untrusted lease reuse through an explicit provider",
      args: [
        "run",
        "--workload",
        "untrusted",
        "--provider",
        "aws",
        "--id",
        "cbx_trusted",
        "--",
        "echo ok",
      ],
      includes: ["workload=untrusted requires a fresh lease; --id reuse is forbidden"],
    },
    ...(
      [
        ["malformed JSON", "OPENCLAW_FAKE_CRABBOX_MALFORMED_DOCTOR_PROVIDERS"],
        ["malformed schema", "OPENCLAW_FAKE_CRABBOX_INVALID_DOCTOR_PROVIDERS"],
        ["provider mismatch", "OPENCLAW_FAKE_CRABBOX_MISMATCHED_DOCTOR_PROVIDERS"],
        ["missing broker check", "OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS"],
        ["inconsistent exit status", "OPENCLAW_FAKE_CRABBOX_INCONSISTENT_DOCTOR_PROVIDERS"],
      ] as const
    ).map(([name, envName]) => ({
      name: `fails closed on ${name}`,
      options: {
        env: { [envName]: "aws" },
      },
      includes: ["provider=aws failed readiness for OpenClaw proof"],
    })),
    ...[
      {
        name: "explicit",
        args: [
          "run",
          "--provider",
          "blacksmith-testbox",
          "--workload",
          "untrusted",
          "--",
          "echo ok",
        ],
        env: {},
      },
      {
        name: "environment",
        args: ["run", "--workload", "untrusted", "--", "echo ok"],
        env: { CRABBOX_PROVIDER: "blacksmith-testbox" },
      },
    ].map(({ name, args, env }) => ({
      name: `rejects ${name} providers outside the workload eligibility policy`,
      args,
      options: {
        env: {
          ...(env as Record<string, string>),
        },
      },
      includes: [
        "provider=blacksmith-testbox is not eligible for workload=untrusted; allowed=azure,aws",
      ],
    })),
    {
      name: "does not let direct overrides weaken implicit managed azure config",
      args: ["run", "--", "echo ok"],
      options: {
        configJson: managedBrokerConfig("azure", {
          brokerAuth: "missing",
        }),
        env: {
          OPENCLAW_CRABBOX_ALLOW_DIRECT_CLOUD: "1",
          OPENCLAW_FAKE_CRABBOX_UNAUTHORIZED_PROVIDERS: "azure",
        },
      },
      includes: ["provider=azure requires managed Crabbox broker authentication"],
    },
    {
      name: "requires direct-cloud opt-in for explicit azure commands",
      args: ["run", "--provider", "azure", "--", "echo ok"],
      options: {
        configJson: directBrokerConfig("azure"),
        env: fakeCrabboxEnv({ UNAUTHORIZED_PROVIDERS: "azure" }),
      },
      includes: [
        "provider=azure requires managed Crabbox broker authentication",
        "direct azure debugging requires an original `--provider azure`, no `--workload`",
      ],
    },
    {
      name: "does not treat CRABBOX_PROVIDER=daytona as explicit direct intent",
      args: ["run", "--", "echo ok"],
      options: {
        configJson: directBrokerConfig("daytona"),
        env: {
          CRABBOX_PROVIDER: "daytona",
          OPENCLAW_CRABBOX_ALLOW_DIRECT_CLOUD: "1",
          OPENCLAW_FAKE_CRABBOX_MISSING_BROKER_PROVIDERS: "daytona",
        },
      },
      includes: ["provider=daytona failed readiness for OpenClaw proof"],
    },
    ...[
      ["run", "--provider", "aws", "--label", "--help", "--", "echo ok"],
      ["run", "--provider", "aws", "--", "--help"],
      ["run", "--provider", "aws", "node", "--help"],
      ["run", "--provider", "aws", "-", "--help"],
    ].map((args) => ({
      name: `keeps provider gates when help belongs to a payload: ${JSON.stringify(args)}`,
      help: defaultProviderHelp,
      args,
      options: {
        configJson: directBrokerConfig("aws"),
        env: fakeCrabboxEnv({ MISSING_BROKER_PROVIDERS: "aws" }),
      },
      includes: ["provider=aws failed readiness for OpenClaw proof"],
    })),
    {
      name: "does not bypass preparation for a help alias containing a remote payload",
      help: defaultProviderHelp,
      args: ["help", "actions", "hydrate", "--", "echo ok"],
      options: {
        configJson: managedBrokerConfig("bogus"),
      },
      includes: ["selected binary does not advertise provider bogus"],
    },
  ])(
    "$name",
    ({
      help = brokerProviderHelp,
      args = runArgs("aws", "--", "echo ok"),
      options = {},
      includes,
      excludes = [],
      matches = [],
    }) => {
      const result = runWrapper(help, args, options);
      expect(result).toMatchObject({ status: 2, stdout: "" });
      for (const message of includes) {
        expect(result.stderr).toContain(message);
      }
      for (const message of excludes) {
        expect(result.stderr).not.toContain(message);
      }
      for (const pattern of matches) {
        expect(result.stderr).toMatch(pattern);
      }
    },
  );

  it.each([
    { route: "explicit", args: ["--provider", "aws"] },
    { route: "workload", args: ["--workload", "ci-fast"] },
  ])("reports bounded failed doctor checks after a long success prefix ($route)", ({ args }) => {
    const result = runWrapper(brokerProviderHelp, ["run", ...args, "--", "echo ok"], {
      env: fakeCrabboxEnv({
        DOCTOR_RESPONSE: JSON.stringify({
          status: 1,
          report: {
            ok: false,
            checks: [
              { status: "ok", check: "config", message: "private-config-value".repeat(80) },
              {
                status: "failed",
                check: "broker",
                message:
                  "Connection refused \u001b[31mtoken\u001b[0m=example-secret-not-real to\u0000ken=example-control-secret",
                details: {
                  class: "network",
                  hint: "check_network_and_provider_endpoint",
                  error: "private-provider-payload",
                  token: "private-detail-token",
                },
              },
              { status: "missing", check: "ssh" },
              { status: " FaIlEd ", check: "provider", message: "unavailable ".repeat(300) },
              {
                status: "failed",
                check: "coord",
                message: "coordinator GET /v1/health: http 503: service unavailable",
              },
              { status: "failed", check: "extra", message: "omitted-payload" },
            ],
          },
        }),
      }),
    });
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toContain("doctor exited 1: broker (failed): class=network");
    expect(result.stderr).toContain("hint=check_network_and_provider_endpoint Connection refused");
    expect(result.stderr).toContain("ssh (missing)");
    expect(result.stderr).toContain("provider (failed): unavailable");
    expect(result.stderr).toContain(
      "coord (failed): coordinator GET /v1/health: http 503: service unavailable; 1 more failed checks omitted",
    );
    for (const privateText of [
      "private-config-value",
      "example-secret-not-real",
      "example-control-secret",
      "private-provider-payload",
      "private-detail-token",
      "omitted-payload",
      "\u001b",
    ]) {
      expect(result.stderr).not.toContain(privateText);
    }
    const diagnostic = result.stderr.split("\n").find((line) => line.includes("doctor exited"));
    expect(diagnostic?.length).toBeLessThan(2400);
  });

  it("keeps sanitized CLI context when doctor JSON is incomplete", () => {
    const result = runWrapper(brokerProviderHelp, runArgs("aws", "--", "echo ok"), {
      env: fakeCrabboxEnv({
        DOCTOR_RESPONSE: JSON.stringify({
          status: 7,
          stdout: '{"ok":false,"private":"private-partial-report",',
          stderr: "[error] Connection refused token=example-secret-not-real\n",
        }),
      }),
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("invalid doctor JSON (exit 7): [error] Connection refused");
    expect(result.stderr).not.toContain("private-partial-report");
    expect(result.stderr).not.toContain("example-secret-not-real");
  });

  it("reuses the admitted version and runs one provider-scoped doctor per candidate", () => {
    const invocationLog = makeInvocationLog();
    const { output, result } = runSuccessfulBrokerWrapper(
      ["run", "--workload", "desktop", "--", "echo ok"],
      {
        env: fakeCrabboxEnv({
          INVOCATION_LOG: invocationLog,
          VERSION: "crabbox 999.0.0",
          UNREADY_PROVIDERS: "azure",
          WHOAMI_STATUS: "1",
        }),
      },
    );

    expect(output.args).toContain("aws");
    expect(result.stderr).toContain("selected=aws chain=azure,aws");
    const invocations = readInvocations(invocationLog);
    expect(invocations.filter(([command]) => command === "--version")).toEqual([["--version"]]);
    expect(result.stderr).toContain("version=999.0.0");
    expect(invocations.filter(([command]) => command === "doctor").map((args) => args[2])).toEqual([
      "azure",
      "aws",
    ]);
    expect(invocations.filter(([command]) => command === "whoami")).toEqual([]);
  });

  it.each<{
    name: string;
    args: string[];
    options: WrapperOptions;
    provider: string;
    messages?: string[];
    timeoutProbe?: boolean;
  }>([
    {
      name: "selects Boat first for routine CI proof",
      args: ["run", "--workload", "ci-fast", "--no-sync", "--no-hydrate", "--", "echo ok"],
      options: {},
      provider: "ascii-box",
      messages: ["selected=ascii-box chain=ascii-box,daytona,azure,aws"],
    },
    {
      name: "uses the next eligible provider when Boat is not ready",
      args: ["run", "--workload", "ci-proof", "--no-sync", "--no-hydrate", "--", "echo ok"],
      options: { env: fakeCrabboxEnv({ UNREADY_PROVIDERS: "ascii-box" }) },
      provider: "daytona",
      messages: ["selected=daytona chain=ascii-box,daytona,azure,aws", "ascii-box:doctor exited 1"],
    },
    {
      name: "falls through a doctor-reported auth failure to the next provider",
      args: ["run", "--workload", "desktop", "--", "echo ok"],
      options: { env: fakeCrabboxEnv({ UNAUTHORIZED_PROVIDERS: "azure" }) },
      provider: "aws",
      messages: ["selected=aws chain=azure,aws", "azure:doctor exited 1"],
    },
    {
      name: "allows explicit provider runs when broker is ready but another doctor check fails",
      args: ["run", "--provider", "aws", "--", "echo ok"],
      options: { env: fakeCrabboxEnv({ UNREADY_PROVIDERS: "aws" }) },
      provider: "aws",
    },
    {
      name: "lets doctor own its timeout and parses machine output from stdout",
      args: ["run", "--provider", "aws", "--", "echo ok"],
      options: {
        env: fakeCrabboxEnv({
          DOCTOR_DELAY_MS: "250",
          DOCTOR_PROGRESS: "checking provider readiness",
        }),
      },
      timeoutProbe: true,
      provider: "aws",
    },
    {
      name: "allows opted-in explicit direct Azure commands outside workload routing",
      args: ["run", "--provider", "azure", "--", "echo ok"],
      options: {
        configJson: managedBrokerConfig("azure", { brokerAuth: "missing" }),
        env: { OPENCLAW_CRABBOX_ALLOW_DIRECT_CLOUD: "1" },
      },
      provider: "azure",
    },
  ])("$name", ({ args, options, provider, messages = [], timeoutProbe }) => {
    const { output, result } = runSuccessfulBrokerWrapper(args, {
      ...options,
      ...(timeoutProbe ? { nodePreload: testTimingPreload({ spawnTimeoutMs: 100 }) } : {}),
    });
    expect(output.args).toContain(provider);
    for (const message of messages) {
      expect(result.stderr).toContain(message);
    }
  });

  it.each([{ help: defaultProviderHelp, provider: "aws" }])(
    "trusts healthy doctor readiness for $provider",
    ({ help, provider }) => {
      const invocationLog = makeInvocationLog();
      const result = runWrapper(help, runArgs(provider, "--", "echo ok"), {
        configStatus: 1,
        env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog, WHOAMI_STATUS: "1" }),
      });

      expect(result.status).toBe(0);
      expect(readInvocations(invocationLog).filter(([command]) => command === "whoami")).toEqual(
        [],
      );
    },
  );

  it("keeps Blacksmith independent from broker auth probes", () => {
    const invocationLog = makeInvocationLog();
    const result = runDefaultWrapper(runArgs("blacksmith-testbox", "--", "echo ok"), {
      configJson: directBrokerConfig("blacksmith-testbox"),
      env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog, WHOAMI_STATUS: "1" }),
    });

    expect(result.status).toBe(0);
    const invocations = readInvocations(invocationLog);
    expect(invocations.filter(([command]) => command === "doctor")).toEqual([]);
    expect(invocations.filter(([command]) => command === "whoami")).toEqual([]);
  });

  it.each([
    { flags: ["--id", "tbx_unused", "--no-sync"], unsupported: "--no-sync" },
    { flags: ["--stop-after", "never"], unsupported: "--stop-after" },
    { flags: ["--stop-after=always"], unsupported: "--stop-after" },
  ])(
    "rejects unsupported Testbox run options before staging or delegation: $flags",
    ({ flags, unsupported }) => {
      const invocationLog = makeInvocationLog();
      const result = runDefaultWrapper(["run", ...flags, "--", "echo ok"], {
        configJson: { provider: "blacksmith-testbox" },
        env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog, RUN_STATUS: "99" }),
      });

      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain(
        `provider=blacksmith-testbox does not support ${unsupported}`,
      );
      expect(result.stderr).not.toContain("syncing from temporary full checkout");
      expect(
        readInvocations(invocationLog).filter(
          (args) =>
            ["sync-plan", "run", "warmup"].includes(args[0] ?? "") &&
            !(args.length === 2 && args[0] === "run" && args[1] === "--help"),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    { provider: "blacksmith-testbox", flags: ["--script", "missing-script.sh"] },
    { provider: "blacksmith", flags: ["--script-stdin=true"] },
    { provider: "blacksmith-testbox", flags: ["--script-stdin=false", "--script-stdin=true"] },
  ])(
    "rejects uploaded Testbox scripts before source or lease work: $provider $flags",
    ({ provider, flags }) => {
      const invocationLog = makeInvocationLog();
      const result = runDefaultWrapper(runArgs(provider, ...flags), {
        input: "echo uploaded-script-must-not-run\n",
        env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog }),
      });
      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain("does not support --script or --script-stdin");
      expect(result.stderr).toContain("synced script as trailing argv");
      expect(result.stderr).not.toContain("syncing from temporary full checkout");
      expect(
        readInvocations(invocationLog).filter(
          (args) =>
            ["sync-plan", "run", "warmup"].includes(args[0] ?? "") &&
            !(args.length === 2 && args[0] === "run" && args[1] === "--help"),
        ),
      ).toEqual([]);
    },
  );

  it.each([["--script="], ["--script-stdin=true", "--script-stdin=false"]])(
    "keeps disabled or value-only script flags on Testbox command argv: %j",
    (...flags) => {
      const { output, remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs("blacksmith-testbox", ...flags, "--", "echo", "--script-stdin"),
        { input: "must-not-be-read-as-script\n" },
      );
      expect(output.scriptContent).toBe("");
      expect(output.args).not.toContain("--script");
      expect(remoteCommand).toContain("echo --script-stdin");
      for (const flag of flags) {
        expect(output.args).toContain(flag);
      }
    },
  );

  it.each([
    ["--script-stdin=true", "--script-stdin=invalid"],
    ["--script=missing-script.sh", "--script-stdin"],
  ])("preserves invalid or conflicting script flags for Crabbox rejection: %j", (...flags) => {
    const invocationLog = makeInvocationLog();
    const result = runDefaultWrapper(
      runArgs("aws", "--target", "macos", ...flags, "--", "node", "scripts/check-changed.mjs"),
      {
        input: "must-not-be-consumed-as-script\n",
        env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog, RUN_STATUS: "2" }),
      },
    );
    expect(result.status).toBe(2);
    const runs = readInvocations(invocationLog).filter(
      (args) => args[0] === "run" && !(args.length === 2 && args[1] === "--help"),
    );
    expect(runs).toHaveLength(1);
    const expectedFlags = flags.map((flag) =>
      flag === "--script=missing-script.sh"
        ? `--script=${path.join(repoRoot, "missing-script.sh")}`
        : flag,
    );
    const args = runs[0]!;
    const first = args.indexOf(expectedFlags[0]!);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(args.slice(first, first + expectedFlags.length)).toEqual(expectedFlags);
    expect(args.filter((arg) => /^--script(?:-stdin)?(?:=|$)/u.test(arg))).toEqual(
      expectedFlags.filter((arg) => /^--script(?:-stdin)?(?:=|$)/u.test(arg)),
    );
  });

  it.each([
    { provider: "aws", flags: ["--no-sync"], command: ["echo", "ok"] },
    { provider: "blacksmith-testbox", flags: [], command: ["echo", "--no-sync"] },
    { provider: "blacksmith-testbox", flags: ["--label", "--no-sync"], command: ["echo", "ok"] },
  ])(
    "preserves sync flags outside Testbox run options: $provider $flags $command",
    ({ provider, flags, command }) => {
      const { output } = runSuccessfulDefaultWrapper(runArgs(provider, ...flags, "--", ...command));

      if (flags.length > 0) {
        expect(output.args).toContain("--no-sync");
      } else {
        expect(output.args.at(-1)).toContain("echo --no-sync");
      }
    },
  );

  it.each([
    { provider: "aws", flags: ["--stop-after=always"], command: ["echo", "ok"] },
    { provider: "blacksmith-testbox", flags: [], command: ["echo", "--stop-after=always"] },
    { provider: "blacksmith-testbox", flags: ["--label", "--stop-after"], command: ["echo", "ok"] },
    {
      provider: "blacksmith-testbox",
      flags: ["--stop-after=never", "--stop-after="],
      command: ["echo", "ok"],
    },
  ])(
    "preserves supported --stop-after usage: $provider $flags $command",
    ({ provider, flags, command }) => {
      const { output, remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs(provider, ...flags, "--", ...command),
      );
      expect(output.args.filter((arg) => flags.includes(arg))).toEqual(flags);
      expect(remoteCommand).toContain(command.join(" "));
    },
  );

  it.each(
    [
      {
        flags: ["--fresh-pr=openclaw/openclaw#1", "--apply-local-patch"],
        command: ["node", "scripts/check-changed.mjs"],
      },
      { flags: ["--no-sync"], command: ["node", "scripts/source-fixture.mjs"] },
      { flags: ["--sync-only"], command: [] },
      { flags: ["--target", "windows"], command: ["node", "scripts/source-fixture.mjs"] },
    ].flatMap((entry) => ["aws", "boat"].map((provider) => Object.assign({}, entry, { provider }))),
  )("preserves native $provider source selection for $flags", ({ provider, flags, command }) => {
    const { output, remoteCommand } = runSuccessfulDefaultWrapper(
      runArgs(provider, ...flags, "--", ...command),
      {
        gitResponses: {
          [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
          [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
        },
      },
    );
    expect(remoteCommand).not.toContain(".openclaw-crabbox-changed-gate.bundle");
    if (flags.some((flag) => flag.startsWith("--fresh-pr")) || flags.includes("--no-sync")) {
      expect(output.cwd).toBe(repoRoot);
    }
    for (const flag of flags) {
      expect(output.args).toContain(flag);
    }
  });

  it.skipIf(process.platform === "win32").each([
    ["aws", "command"],
    ["aws", "script"],
    ["boat", "command"],
    ["boat", "script"],
  ] as const)("runs native %s no-hydrate %s payloads without Node or pnpm", (provider, mode) => {
    const cwd = invocationLogTempDirs.make("openclaw-raw-aws-");
    const emptyPath = path.join(cwd, "empty-path");
    mkdirSync(emptyPath);
    const script =
      "set -eu\n! command -v node\n! command -v pnpm\nprintf '%s\\n' raw-bootstrap-ran\n";
    const file = path.join(cwd, "bootstrap.sh");
    writeFileSync(file, script);
    const payload = mode === "script" ? ["--script", file] : ["--shell", "--", script];
    const { output, remoteCommand } = runSuccessfulDefaultWrapper(
      runArgs(provider, "--no-hydrate", ...payload),
    );
    expect(output.args).toContain("--no-hydrate");
    const result = spawnSync(
      "/bin/sh",
      ["-c", mode === "script" ? output.scriptContent! : remoteCommand],
      {
        cwd,
        encoding: "utf8",
        env: { PATH: emptyPath },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("raw-bootstrap-ran\n");
    expect(output.args.slice(-payload.length)).toEqual(payload);
    expect(mode === "script" ? output.scriptContent : remoteCommand).toBe(script);
  });

  it.each(
    [
      { flags: ["--no-hydrate=1"], capsule: false },
      { flags: ["--no-hydrate", "--no-hydrate=false"], capsule: true },
      { flags: ["--no-hydrate=false", "--no-hydrate"], capsule: false },
      { flags: ["--label", "--no-hydrate"], capsule: true },
    ].flatMap((entry) => ["aws", "boat"].map((provider) => Object.assign({}, entry, { provider }))),
  )(
    "preserves native $provider hydration option semantics: $flags",
    ({ provider, flags, capsule }) => {
      const { output, remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs(provider, ...flags, "--", "echo", "--no-hydrate"),
      );
      expect(remoteCommand.includes(".openclaw-crabbox-changed-gate.bundle")).toBe(capsule);
      expect(remoteCommand).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
      const index = output.args.indexOf(flags[0]!);
      expect(output.args.slice(index, index + flags.length)).toEqual(flags);
      if (capsule) {
        expect(remoteCommand).toContain("echo --no-hydrate");
      } else {
        expect(output.args.slice(-2)).toEqual(["echo", "--no-hydrate"]);
      }
    },
  );

  it.each<{ source: string; args: string[]; options: WrapperOptions; capsule: boolean }>([
    { source: "Linux alias", args: ["--target", "ubuntu"], options: {}, capsule: true },
    {
      source: "Linux environment",
      args: [],
      options: { env: { CRABBOX_TARGET: "linux" } },
      capsule: true,
    },
    {
      source: "macOS environment",
      args: [],
      options: { env: { CRABBOX_TARGET_OS: "darwin" } },
      capsule: false,
    },
    {
      source: "macOS config",
      args: [],
      options: { configJson: managedBrokerConfig("aws", { target: "osx" }) },
      capsule: false,
    },
    {
      source: "WSL2",
      args: ["--target", "windows", "--windows-mode", "wsl2"],
      options: {},
      capsule: false,
    },
  ])(
    "uses the effective $source target for ordinary AWS capsules",
    ({ args, options, capsule }) => {
      const { output, remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs("aws", ...args, "--", "echo", "ok"),
        options,
      );
      expect(remoteCommand.includes(".openclaw-crabbox-changed-gate.bundle")).toBe(capsule);
      expect(remoteCommand).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
      if (!capsule) {
        expect(output.args.slice(-2)).toEqual(["echo", "ok"]);
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["missing", "overlapping"])(
    "rejects a %s Testbox workspace binding before running the payload",
    (binding) => {
      const { remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs("blacksmith-testbox", "--", "echo", "payload-ran"),
      );
      const cwd = realpathSync(invocationLogTempDirs.make("openclaw-unprepared-testbox-"));
      if (binding === "overlapping") {
        mkdirSync(path.join(cwd, ".git"));
        symlinkSync(cwd, path.join(cwd, ".git", "crabbox-artifact-root"), "dir");
      }
      const result = spawnSync("bash", ["-c", remoteCommand], { cwd, encoding: "utf8" });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        binding === "missing"
          ? "missing prepared Testbox execution workspace"
          : "workspaces overlap",
      );
      expect(result.stdout).not.toContain("payload-ran");
      expect(readdirSync(cwd)).toEqual(binding === "missing" ? [] : [".git"]);
    },
  );

  it.each([false, true])(
    "rejects reused Testboxes without a key at the selected root (custom state=%s)",
    (customState) => {
      const home = invocationLogTempDirs.make("openclaw-crabbox-home-");
      const env = testHomeEnv(home);
      if (customState) {
        env.XDG_STATE_HOME = path.join(home, "selected state");
        env.OPENCLAW_FAKE_CRABBOX_VERSION = `crabbox ${fakeCrabboxVersion}`;
        const legacyKey = path.join(
          testCrabboxConfigDir(home),
          "testboxes",
          "tbx_direct",
          "id_ed25519",
        );
        mkdirSync(path.dirname(legacyKey), { recursive: true });
        writeFileSync(legacyKey, "fake test key\n", "utf8");
      }
      const result = runDefaultWrapper(
        runArgs("blacksmith-testbox", "--id", "tbx_direct", "--", "echo ok"),
        { env },
      );

      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain("provider=blacksmith-testbox --id tbx_direct");
      expect(result.stderr).toContain("has no Crabbox SSH key");
      expect(result.stderr).toContain("direct `blacksmith testbox warmup` leases");
    },
  );

  it.each([
    {
      id: "tbx_default",
      createKey: true,
      state: "",
      version: fakeCrabboxVersion,
      selectedKey: false,
    },
    {
      id: "tbx_selected",
      createKey: true,
      state: "state",
      version: fakeCrabboxVersion,
      selectedKey: true,
    },
    {
      id: "blue-hermit",
      createKey: false,
      state: "",
      version: fakeCrabboxVersion,
      selectedKey: false,
    },
    ...(process.platform === "win32"
      ? [
          {
            id: "tbx_namespaced",
            createKey: true,
            state: "namespaced",
            version: fakeCrabboxVersion,
            selectedKey: true,
          },
        ]
      : []),
  ])(
    "delegates reusable Testbox identity $id to Crabbox $version",
    ({ id, createKey, state, version, selectedKey }) => {
      const home = invocationLogTempDirs.make("openclaw-crabbox-home-");
      const directory = path.join(home, state);
      const env = {
        ...testHomeEnv(home),
        XDG_STATE_HOME: state
          ? state === "namespaced"
            ? path.toNamespacedPath(directory)
            : directory
          : "",
        OPENCLAW_FAKE_CRABBOX_VERSION: `crabbox ${version}`,
      };
      const keyRoot = selectedKey
        ? path.join(env.XDG_STATE_HOME, "crabbox")
        : testCrabboxConfigDir(home);
      if (createKey) {
        const keyPath = path.join(keyRoot, "testboxes", id, "id_ed25519");
        mkdirSync(path.dirname(keyPath), { recursive: true });
        writeFileSync(keyPath, "fake test key\n", "utf8");
      }
      const { output } = runSuccessfulDefaultWrapper(
        runArgs("blacksmith-testbox", "--id", id, "--", "echo ok"),
        { env },
      );
      expect(output.args).toEqual([
        "run",
        "--provider",
        "blacksmith-testbox",
        "--id",
        id,
        "--blacksmith-ref=main",
        "--reclaim",
        "--shell",
        "--",
        expect.stringContaining("'echo ok'"),
      ]);
    },
  );

  it.each([
    "relative-state",
    ...(process.platform === "win32" ? ["C:state", "\\state", "/state"] : []),
  ])("rejects the relative lease key root %j before running a reused Testbox", (stateRoot) => {
    const home = invocationLogTempDirs.make("openclaw-crabbox-home-");
    const id = "tbx_relative";
    const legacyKey = path.join(testCrabboxConfigDir(home), "testboxes", id, "id_ed25519");
    mkdirSync(path.dirname(legacyKey), { recursive: true });
    writeFileSync(legacyKey, "fake test key\n", "utf8");
    const result = runDefaultWrapper(runArgs("blacksmith-testbox", "--id", id, "--", "echo ok"), {
      env: {
        ...testHomeEnv(home),
        XDG_STATE_HOME: stateRoot,
        OPENCLAW_FAKE_CRABBOX_VERSION: `crabbox ${fakeCrabboxVersion}`,
      },
    });
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toContain("XDG_STATE_HOME must be absolute");
  });

  it.each([{ version: fakeCrabboxVersion, stateDirectory: "state " }])(
    "fails before reuse when a Blacksmith Testbox is claimed by another repo ($version, $stateDirectory)",
    ({ version, stateDirectory }) => {
      const home = invocationLogTempDirs.make("openclaw-crabbox-home-");
      const id = "tbx_claimed";
      const stateRoot = path.join(home, ".local", stateDirectory);
      const keyRoot = path.join(stateRoot, "crabbox");
      const keyPath = path.join(keyRoot, "testboxes", id, "id_ed25519");
      mkdirSync(path.dirname(keyPath), { recursive: true });
      writeFileSync(keyPath, "fake test key\n", "utf8");
      const claimPath = path.join(stateRoot, "crabbox", "claims", `${id}.json`);
      mkdirSync(path.dirname(claimPath), { recursive: true });
      writeJson(claimPath, { leaseID: id, repoRoot: "/tmp/other-repo" }, "\n");

      const result = runDefaultWrapper(runArgs("blacksmith-testbox", "--id", id, "--", "echo ok"), {
        env: {
          ...testHomeEnv(home),
          XDG_STATE_HOME: stateRoot,
          OPENCLAW_FAKE_CRABBOX_VERSION: `crabbox ${version}`,
        },
      });

      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain(`lease ${id} is claimed by repo /tmp/other-repo`);
      expect(result.stderr).toContain(`use --reclaim to claim it for ${repoRoot}`);

      const reclaimed = runDefaultWrapper(
        runArgs("blacksmith-testbox", "--id", id, "--reclaim", "--", "echo ok"),
        {
          env: {
            ...testHomeEnv(home),
            XDG_STATE_HOME: stateRoot,
            OPENCLAW_FAKE_CRABBOX_VERSION: `crabbox ${version}`,
          },
        },
      );
      expect(reclaimed.status).toBe(0);
      expect(parseFakeCrabboxOutput(reclaimed).args).toContain("--reclaim");
    },
  );

  it.each([
    { provider: "blacksmith-testbox", id: "tbx_restore_7", status: 7 },
    { provider: "aws", id: "cbx_111111111111", status: 0 },
    { provider: "aws", id: "cbx_111111111111", status: 7 },
    { provider: "aws", id: "cbx_111111111111", requestId: "retained-runner", status: 0 },
    { provider: "boat", id: "cbx_111111111111", status: 0 },
    { provider: "boat", id: "cbx_111111111111", status: 7 },
    { provider: "boat", id: "cbx_111111111111", requestId: "retained-runner", status: 0 },
    {
      provider: "boat",
      id: "cbx_111111111111",
      status: 0,
      labels: { ascii_box_deletion_completed: "completed-witness" },
    },
    {
      provider: "boat",
      id: "cbx_111111111111",
      status: 7,
      labels: { ascii_box_deletion_operation: "" },
    },
    {
      provider: "boat",
      id: "cbx_111111111111",
      status: 7,
      labels: { ascii_box_deletion_operation_binding: "operation-witness" },
    },
  ])(
    "preserves delegated $provider claim ownership after exit $status ($requestId)",
    ({ provider, id, requestId, status, labels }) => {
      const fixture = makeClaimFixture();
      fixture.key(id);
      const originalClaim = {
        leaseID: id,
        repoRoot,
        owner: "preserved-owner",
        metadata: { keep: true },
        ...(provider === "boat" ? { provider: "ascii-box" } : {}),
        ...(labels ? { labels } : {}),
      };
      const claimPath = fixture.claim(originalClaim);

      const result = runDelegatedClaim(
        runArgs(provider, "--id", requestId ?? id, "--", "echo ok"),
        {
          ...fixture.env,
          OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: claimPath,
          ...(status > 0 ? fakeCrabboxEnv({ RUN_STATUS: String(status) }) : {}),
        },
      );

      expect(result.status).toBe(status || (labels ? 1 : 0));
      if (labels) {
        const { cwd } = parseFakeCrabboxOutput(result);
        expect(readFileSync(claimPath, "utf8")).toBe(
          `${JSON.stringify({ ...originalClaim, repoRoot: cwd })}\n`,
        );
        expect(result.stderr).toContain("lease ownership restoration failed");
        expect(result.stderr).toContain("temporary checkout retained");
        expect(existsSync(cwd)).toBe(true);
        return;
      }
      expect(readJson(claimPath)).toEqual(originalClaim);
    },
  );

  it.each([
    { args: ["warmup", "--timing-json=false"], status: 0, retained: true },
    {
      args: [
        "run",
        "--label=decoy",
        "-label=",
        "--keep",
        "--",
        "echo",
        "--id",
        "payload",
        "--keep=false",
        "--blacksmith-job=payload",
      ],
      status: 0,
      retained: true,
    },
    { args: ["run", "--keep=true", "-keep=false", "--", "echo", "ok"], status: 0, retained: false },
    { args: ["run", "--keep=false", "-keep", "--", "echo", "ok"], status: 0, retained: true },
    { args: ["run", "--keep-on-failure", "--", "false"], status: 7, retained: true },
    { args: ["run", "--keep-on-failure", "--", "true"], status: 0, retained: false },
    {
      args: ["run", "--keep-on-failure=true", "-keep-on-failure=false", "--", "false"],
      status: 7,
      retained: false,
    },
  ])("records retained allocation for $args with exit $status", ({ args, status, retained }) => {
    const home = invocationLogTempDirs.make("openclaw-testbox-allocation-");
    const id = "tbx_allocation_fixture";
    const stateRoot = path.join(home, "state");
    const stateDir = path.join(home, "receipts");
    const keyPath = path.join(stateRoot, "crabbox", "testboxes", id, "id_ed25519");
    mkdirSync(path.dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, "fixture key\n");
    const env = {
      ...testHomeEnv(home),
      XDG_STATE_HOME: stateRoot,
      CODEX_THREAD_ID: "private-fixture-session",
      OPENCLAW_FAKE_GIT_HEAD_SHA: "d".repeat(40),
      OPENCLAW_TESTBOX_LEASE_STATE_DIR: stateDir,
      OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID: id,
    };
    const allocated = runDefaultWrapper(
      [args[0]!, "--provider", "blacksmith-testbox", ...args.slice(1)],
      { env: { ...env, OPENCLAW_FAKE_CRABBOX_RUN_STATUS: String(status) } },
    );
    expect(allocated.status, allocated.stderr).toBe(status);
    const delegatedArgs = parseFakeCrabboxOutput(allocated).args;
    expect(delegatedArgs).toContain("--timing-json");
    expect(delegatedArgs.lastIndexOf("--timing-json")).toBeGreaterThan(
      delegatedArgs.indexOf("--timing-json=false"),
    );
    const receiptPath = path.join(stateDir, `${id}.json`);
    const completion = allocated.stderr
      .split("\n")
      .find((line) => line.includes('"event":"testbox-completion"'))!;
    expect(JSON.parse(completion)).toMatchObject({ leaseId: id, exitCode: status, settled: true });
    expect(completion).not.toContain("private-fixture-session");
    expect(completion).not.toContain(repoRoot);

    if (!retained) {
      expect(existsSync(receiptPath)).toBe(false);
      return;
    }
    const receipt = readFileSync(receiptPath, "utf8");
    expect(JSON.parse(receipt)).toMatchObject({ version: 2, caller: "codex" });

    const reused = runDefaultWrapper(
      runArgs("blacksmith-testbox", "--id", id, "--", "echo", "next"),
      { env },
    );
    expect(reused.status, reused.stderr).toBe(0);
    expect(readFileSync(receiptPath, "utf8")).toBe(receipt);
    const foreign = runDefaultWrapper(
      runArgs("blacksmith-testbox", "--id", id, "--", "echo", "next"),
      { env: { ...env, CODEX_THREAD_ID: "another-fixture-session" } },
    );
    expect(foreign.status).toBe(2);
    expect(foreign.stderr).toContain("is stale (taskKey)");
    expect(foreign.stdout).toBe("");
    if (args[0] === "warmup") {
      const preload = path.join(home, "withdraw-receipt.cjs");
      const withdrawalWitness = path.join(home, "receipt-withdrawal.json");
      writeFileSync(
        preload,
        `
const fs = require("node:fs");
const error = console.error;
console.error = function (...args) {
  if (args.some((arg) => String(arg).includes('"event":"testbox-admission"'))) {
    // Complete withdrawal before the wrapper can revalidate its admitted lease.
    fs.rmSync(${JSON.stringify(receiptPath)});
    fs.writeFileSync(${JSON.stringify(withdrawalWitness)}, JSON.stringify({ receiptExists: fs.existsSync(${JSON.stringify(receiptPath)}) }));
  }
  return error.apply(this, args);
};
`,
      );
      const withdrawn = runDefaultWrapper(runArgs("blacksmith-testbox", "--id", id, "--", "true"), {
        env,
        nodePreload: preload,
      });
      expect(readJson(withdrawalWitness)).toEqual({ receiptExists: false });
      expect(withdrawn.status).not.toBe(0);
      expect(withdrawn.stderr).toContain("no allocation receipt");
      expect(withdrawn.stdout).toBe("");
    }
  });

  it.each(["blacksmith-testbox", "aws", "boat"])(
    "restores a created delegated %s claim by captured timing lease id",
    (provider) => {
      const fixture = makeClaimFixture();
      const id = provider !== "blacksmith-testbox" ? "cbx_222222222222" : "tbx_created_timing";
      const decoyId = provider !== "blacksmith-testbox" ? "cbx_888888888888" : "tbx_created_decoy";
      const originalClaim = { leaseID: id, repoRoot, metadata: { keep: true } };
      const decoyClaim = { leaseID: decoyId, repoRoot };
      const claimPath = fixture.claim(originalClaim);
      const decoyPath = fixture.claim(decoyClaim);

      const result = runDelegatedClaim(
        runArgs(
          provider,
          ...(provider === "aws" ? [] : ["--keep"]),
          "--timing-json",
          "--",
          "echo ok",
        ),
        {
          ...fixture.env,
          OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: claimPath,
          OPENCLAW_FAKE_CRABBOX_EXTRA_CLAIM_PATH: decoyPath,
          OPENCLAW_FAKE_CRABBOX_TIMING_LEASE_ID: id,
        },
      );

      expect(result.status).toBe(0);
      expect(readJson(claimPath)).toEqual(originalClaim);
      expect(readJson(decoyPath)).toEqual({
        ...decoyClaim,
        repoRoot: parseFakeCrabboxOutput(result).cwd,
      });
    },
  );

  it.each(["blacksmith-testbox", "aws", "boat"])(
    "restores created delegated %s claims from the temporary checkout fallback",
    (provider) => {
      const fixture = makeClaimFixture();
      const createdClaim = {
        leaseID: provider !== "blacksmith-testbox" ? "cbx_333333333333" : "tbx_created_fallback",
        repoRoot,
        owner: "created",
      };
      const siblingClaim = {
        leaseID: provider !== "blacksmith-testbox" ? "cbx_444444444444" : "tbx_created_sibling",
        repoRoot,
        owner: "sibling",
      };
      const foreignClaim = {
        leaseID: provider !== "blacksmith-testbox" ? "cbx_555555555555" : "tbx_foreign_fallback",
        repoRoot: "/tmp/genuinely-foreign-repo",
      };
      const claimPath = fixture.claim(createdClaim);
      const siblingPath = fixture.claim(siblingClaim);
      const foreignPath = fixture.claim(foreignClaim);

      const result = runDelegatedClaim(
        runArgs(
          provider,
          ...(provider !== "blacksmith-testbox" ? [] : ["--keep"]),
          "--",
          "echo ok",
        ),
        {
          ...fixture.env,
          OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: claimPath,
          OPENCLAW_FAKE_CRABBOX_EXTRA_CLAIM_PATH: siblingPath,
        },
      );

      expect(result.status).toBe(0);
      expect(readJson(claimPath)).toEqual(createdClaim);
      expect(readJson(siblingPath)).toEqual(siblingClaim);
      expect(readJson(foreignPath)).toEqual(foreignClaim);
    },
  );

  it.each(["blacksmith-testbox", "aws", "boat"])(
    "restores a failed delegated %s claim when the lease still exists",
    (provider) => {
      const fixture = makeClaimFixture();
      const originalClaim = {
        leaseID: provider !== "blacksmith-testbox" ? "cbx_666666666666" : "tbx_created_failure",
        repoRoot,
        metadata: provider === "aws" ? { cleanupPending: true } : { keepOnFailure: true },
      };
      const claimPath = fixture.claim(originalClaim);

      const result = runDelegatedClaim(
        runArgs(provider, ...(provider === "aws" ? [] : ["--keep-on-failure"]), "--", "false"),
        {
          ...fixture.env,
          OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: claimPath,
          OPENCLAW_FAKE_CRABBOX_RUN_STATUS: "7",
        },
      );

      expect(result.status).toBe(7);
      expect(readJson(claimPath)).toEqual(originalClaim);
    },
  );

  it.each(["blacksmith-testbox", "aws", "boat"])(
    "leaves genuinely foreign delegated %s claims untouched",
    (provider) => {
      const fixture = makeClaimFixture();
      const id = provider !== "blacksmith-testbox" ? "cbx_777777777777" : "tbx_foreign_claim";
      fixture.key(id);
      const foreignClaim = {
        leaseID: id,
        repoRoot: "/tmp/genuinely-foreign-repo",
        owner: "foreign-owner",
        ...(provider === "boat"
          ? { provider: "ascii-box", labels: { ascii_box_deletion_completed: "" } }
          : {}),
      };
      const claimPath = fixture.claim({ ...foreignClaim, repoRoot });

      const result = runDelegatedClaim(runArgs(provider, "--id", id, "--", "echo ok"), {
        ...fixture.env,
        OPENCLAW_FAKE_CRABBOX_CLAIM_PATH: claimPath,
        OPENCLAW_FAKE_CRABBOX_CLAIM_REPO_ROOT: foreignClaim.repoRoot,
      });

      expect(result.status).toBe(0);
      expect(readJson(claimPath)).toEqual(foreignClaim);
    },
  );

  it.each<{
    name: string;
    args?: string[];
    config?: Record<string, unknown>;
    env?: Record<string, string>;
    warmup?: boolean;
    fast?: boolean;
  }>([
    { name: "new Boat run", fast: true },
    { name: "new fixed Boat warmup", warmup: true, args: ["--lease-id", "cbx_new"], fast: true },
    { name: "explicit class", args: ["--class", "standard"] },
    { name: "explicit native size", args: ["--type=small"] },
    { name: "environment class", env: { CRABBOX_DEFAULT_CLASS: "standard" } },
    { name: "environment size", env: { CRABBOX_SERVER_TYPE: "small" } },
    { name: "alternate config", env: { CRABBOX_CONFIG: "fixture.yaml" } },
    { name: "configured class", config: { class: "large" } },
    { name: "configured native size", config: { serverTypeExplicit: true } },
    { name: "existing Boat lease", args: ["--id", "cbx_existing"] },
    { name: "explicit AWS", args: ["--provider", "aws"] },
    { name: "automatic Windows", args: ["--target", "windows"] },
  ])(
    "preserves repository defaults and sizing for $name",
    ({ args = [], config: overrides, env, warmup, fast = false }) => {
      const config = parse(readFileSync(path.join(repoRoot, ".crabbox.yaml"), "utf8"));
      expect(config).toMatchObject({
        provider: "boat",
        class: "standard",
        asciiBox: { noEnv: true, noSnapshots: true, visibility: "private" },
        actions: { workflow: ".github/workflows/crabbox-hydrate.yml", job: "hydrate" },
        jobs: {
          prewarm: { provider: "boat", class: "fast" },
          changed: { provider: "boat", class: "fast" },
        },
      });
      expect(config.aws).not.toHaveProperty("rootGB");
      const result = runWrapper(
        brokerProviderHelp,
        warmup
          ? ["warmup", ...args]
          : ["run", ...args, "--no-sync", "--no-hydrate", "--", "echo", "ok"],
        { configJson: { ...config, serverTypeExplicit: false, ...overrides }, env },
      );
      expect(result.status, result.stderr).toBe(0);
      const output = parseFakeCrabboxOutput(result);
      expect(output.args.filter((arg) => arg === "fast")).toHaveLength(fast ? 1 : 0);
      expect(output.args).toEqual(expect.arrayContaining(args));
    },
  );

  it.each<[boolean, string[], Record<string, unknown>?, Record<string, string>?]>([
    [true, ["--provider", "aws"]],
    [true, ["--provider", "aws", "--lease-id", "cbx_new"]],
    [true, [], undefined, { CRABBOX_PROVIDER: "aws" }],
    [true, ["--provider", "aws"], undefined, { OPENCLAW_CRABBOX_WORKLOAD: "ci-fast" }],
    [
      true,
      ["--provider", "aws", "--profile=custom"],
      undefined,
      { OPENCLAW_CRABBOX_WORKLOAD: "ci-proof" },
    ],
    [true, ["--provider", "aws"], { capacity: { minMemoryMiB: 8192 } }],
    [false, ["--provider", "aws", "--id", "cbx_existing"]],
    [false, ["--provider", "aws", "--pool=warm"]],
    [false, ["--provider", "aws", "--class", "small"]],
    [false, ["--provider", "aws"], { class: "tiny" }],
    [false, ["--provider", "aws", "--type", "t3.small"]],
    [false, ["--provider", "aws"], { serverTypeExplicit: true }],
    [false, ["--provider", "aws", "--min-memory-mib", "8192"]],
    [false, ["--provider", "aws", "--min-memory-mib=0"]],
    [false, ["--provider", "aws"], { capacity: { minMemoryMiB: 32768 } }],
    [false, ["--provider", "aws", "--profile=other"]],
    [false, ["--provider", "aws", "--target", "windows"]],
    [false, ["--provider", "aws"], undefined, { OPENCLAW_CRABBOX_WORKLOAD: "interactive" }],
    [false, []],
  ])("AWS build memory floor=%s for %j %j %j", (floor, args, overrides, env) => {
    const config = parse(readFileSync(path.join(repoRoot, ".crabbox.yaml"), "utf8"));
    const result = runWrapper(
      brokerProviderHelp,
      args.includes("--lease-id")
        ? ["warmup", ...args]
        : ["run", ...args, "--no-sync", "--no-hydrate", "--", "true"],
      { configJson: { ...config, serverTypeExplicit: false, ...overrides }, env },
    );
    expect(result.status, result.stderr).toBe(0);
    const output = parseFakeCrabboxOutput(result).args;
    const added = output.filter(
      (arg, i) => arg === "16384" && output[i - 1] === "--min-memory-mib",
    );
    expect(added).toHaveLength(floor ? 1 : 0);
    expect(output).toEqual(expect.arrayContaining(args));
  });

  it.each<MacosBootstrapCase & { input: string[]; options?: WrapperOptions }>([
    {
      name: "preflights Swift 6.3 for raw AWS macOS Swift app builds",
      input: ["swift", "build", "--package-path", "apps/macos", "--product", "OpenClaw"],
      includes: [
        "openclaw_crabbox_require_macos_swift_63",
        "/Applications/Xcode_26*.app",
        "/Applications/Xcode-26*.app",
        "/Applications/Xcode_2[7-9]*.app",
        'sudo xcode-select -s "$openclaw_developer"',
        "OpenClaw macOS app proof requires Swift tools 6.3+",
        "xcodebuild -version",
        "OpenClaw macOS app proof requires Xcode 26.4+",
      ],
      excludes: ["openclaw_crabbox_bootstrap_macos_js"],
      argsIncludes: ["--shell"],
      grouped: "swift build --package-path apps/macos --product OpenClaw",
    },
    {
      name: "does not bootstrap JS tooling for env package scripts behind command",
      input: ["command", "env", "-i", "PATH=/usr/bin:/bin", "bash", "scripts/package-mac-app.sh"],
      excludes: ["openclaw_crabbox_bootstrap_macos_js"],
    },
    {
      name: "does not treat node script arguments as changed-gate commands",
      input: ["node", "--trace-warnings", "scripts/other.mjs", "scripts/check-changed.mjs"],
      includes: ["openclaw_crabbox_bootstrap_macos_js"],
      excludes: ["OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1"],
      grouped: "node --trace-warnings scripts/other.mjs scripts/check-changed.mjs",
    },
  ])("$name", (entry) => {
    expectMacosBootstrap(runSuccessfulMacosCommand(entry.input, entry.options), entry);
  });

  it("prefers Azure for unqualified Windows runs", () => {
    const { output, result } = runSuccessfulWrapper(
      azureProviderHelp,
      [
        "run",
        "--target",
        "windows",
        "--windows-mode",
        "wsl2",
        "--",
        "corepack",
        "pnpm",
        "check:changed",
      ],
      {
        gitResponses: {
          [GIT_STATUS_PORCELAIN_KEY]: { stdout: " M scripts/crabbox-wrapper.mts\n" },
          [GIT_MERGE_BASE_MAIN_HEAD_KEY]: { stdout: "abc123\n" },
        },
      },
    );

    const remoteCommand = normalizeShellLineEndings(output.scriptContent!);
    expect(output.args.slice(0, 7)).toEqual([
      "run",
      "--target",
      "windows",
      "--windows-mode",
      "wsl2",
      "--provider",
      "azure",
    ]);
    expect(output.args).toContain("--no-hydrate");
    expect(output.args).toContain("--script");
    expect(output.args).not.toContain("--shell");
    expect(output.args.join(" ")).not.toContain("openclaw_crabbox_bootstrap_wsl2_js");
    expect(remoteCommand).toContain("openclaw_crabbox_bootstrap_wsl2_js");
    expect(remoteCommand).toContain("node-v${node_version}-linux-${node_arch}.tar.gz");
    expect(remoteCommand).toContain("sha256sum -c -");
    expect(remoteCommand).toContain("corepack enable --install-directory");
    expect(remoteCommand).toContain("install-dependencies.sh");
    expect(remoteCommand).toContain("openclaw_crabbox_bootstrap_wsl2_js || exit $?");
    expectChangedGateGitBootstrap(remoteCommand);
    expect(remoteCommand.indexOf("node --version >&2 || return 1")).toBeLessThan(
      remoteCommand.indexOf("node -e"),
    );
    expect(remoteCommand.indexOf("corepack enable --install-directory")).toBeLessThan(
      remoteCommand.indexOf("node -e"),
    );
    expect(remoteCommand.indexOf("node -e")).toBeLessThan(
      remoteCommand.indexOf("pnpm --version >&2"),
    );
    expect(remoteCommand).toContain(
      `{ openclaw_crabbox_env ${remoteChangedGateEnvPrefix} corepack pnpm check:changed\n}`,
    );
    expect(output.cwd).toContain("openclaw-crabbox-sync-");
    expect(result.stderr).toContain("overlaying the local worktree as changes from abc123");
    expect(result.stderr).toContain("provider=azure");
  });

  it("keeps WSL2 non-JavaScript commands on the default hydrate path", () => {
    const { output } = runSuccessfulWrapper(azureProviderHelp, [
      "run",
      "--target",
      "windows",
      "--windows-mode",
      "wsl2",
      "--",
      "echo",
      "ok",
    ]);

    expect(output.args).toEqual([
      "run",
      "--target",
      "windows",
      "--windows-mode",
      "wsl2",
      "--provider",
      "azure",
      "--",
      "echo",
      "ok",
    ]);
  });

  it.each([{ scenario: "Azure advertised", help: azureProviderHelp, leaseArgs: [] }])(
    "preserves the Windows provider env override with $scenario",
    ({ help, leaseArgs }) => {
      const args = ["run", ...leaseArgs, "--target", "windows", "--", "echo ok"];
      const { output, result } = runSuccessfulWrapper(help, args, {
        env: { CRABBOX_PROVIDER: "aws" },
      });
      expect(output.args).toEqual(args);
      expect(result.stderr).toContain("provider=aws");
    },
  );

  it.each([
    {
      name: "generic job with a job-like field value",
      args: ["--field", "--job=custom", "--job", "hydrate", "--id", "cbx_existing"],
      expected: [
        "--field",
        "--job=custom",
        "--job",
        "hydrate-windows-daemon",
        "--id",
        "cbx_existing",
      ],
    },
    {
      name: "assigned job with a job-like field value",
      args: ["--field", "--job", "--job=hydrate", "--id", "cbx_existing"],
      expected: ["--field", "--job", "--job=hydrate-windows-daemon", "--id", "cbx_existing"],
    },
    {
      name: "default job before an untouched payload",
      args: ["--id", "cbx_existing", "--", "--job", "hydrate"],
      expected: [
        "--id",
        "cbx_existing",
        "--job",
        "hydrate-windows-daemon",
        "--",
        "--job",
        "hydrate",
      ],
    },
    { name: "explicit job", args: ["--job", "hydrate-github", "--id", "cbx_existing"] },
    {
      name: "WSL2 job",
      args: ["--windows-mode", "wsl2", "--job", "hydrate", "--id", "cbx_existing"],
    },
  ])("routes Windows hydrate actions: $name", ({ args, expected = args }) => {
    const { output } = runSuccessfulWindowsHydrate(...args);
    expect(output.args).toEqual(windowsHydrateArgs(...expected));
  });

  it("rejects Blacksmith Testbox for Windows-shaped proof", () => {
    for (const args of [
      ["run", "--provider", "blacksmith-testbox", "--target", "windows", "--", "echo ok"],
      [
        "run",
        "--provider",
        "blacksmith-testbox",
        "--target",
        "windows",
        "--windows-mode",
        "wsl2",
        "--",
        "echo ok",
      ],
    ]) {
      const result = runWrapper(azureProviderHelp, args);

      expect(result).toMatchObject({ status: 2, stdout: "" });
      expect(result.stderr).toContain(
        "provider=blacksmith-testbox supports Linux Testbox proof only",
      );
      expect(result.stderr).toContain("windows-testbox-probe.yml");
    }
  });

  it.each([
    { selection: "market", options: ["--target=macos", "--market", "spot"] },
    { selection: "lease", options: ["--target", "macos", "--id", "cbx_existing"] },
  ])("preserves the explicit AWS macOS $selection selection", ({ options }) => {
    const { output } = runSuccessfulDefaultWrapper(runArgs("aws", ...options, "--", "echo ok"));
    expect(output.args).toEqual(["run", "--provider", "aws", ...options, "--", "echo ok"]);
  });

  it("does not bootstrap JS tooling for nested env package scripts that cannot be shimmed", () => {
    for (const args of [
      ["--", "bash", "-lc", "env -i PATH=/usr/bin:/bin bash scripts/package-mac-app.sh"],
      ["--shell", "--", "bash -lc 'env -i PATH=/usr/bin:/bin bash scripts/package-mac-app.sh'"],
    ]) {
      const { remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs("aws", "--target", "macos", ...args),
      );
      expect(remoteCommand).not.toContain("openclaw_crabbox_bootstrap_macos_js");
      expect(remoteCommand).toContain("openclaw_crabbox_require_macos_swift_63");
    }
  });

  it.each([
    [
      "env -i bash scripts/package-mac-app.sh >out.log 2>&1",
      "openclaw_crabbox_env -i bash scripts/package-mac-app.sh >out.log 2>&1",
    ],
    [
      "env -i bash scripts/package-mac-app.sh && echo done",
      "openclaw_crabbox_env -i bash scripts/package-mac-app.sh && echo done",
    ],
    [
      "set -e; env -i bash scripts/package-mac-app.sh",
      "set -e; openclaw_crabbox_env -i bash scripts/package-mac-app.sh",
    ],
    [
      "time env -i bash scripts/package-mac-app.sh",
      "time openclaw_crabbox_env -i bash scripts/package-mac-app.sh",
    ],
    [
      "(env -i bash scripts/package-mac-app.sh)",
      "(openclaw_crabbox_env -i bash scripts/package-mac-app.sh)",
    ],
    [
      "if true; then env -i bash scripts/package-mac-app.sh; fi",
      "if true; then openclaw_crabbox_env -i bash scripts/package-mac-app.sh; fi",
    ],
  ])("preserves package-script shell syntax when rewriting %s", (command, expected) => {
    expectMacosPackageCommand(runSuccessfulMacosShell(command), expected, (remoteCommand) => {
      expect(remoteCommand).not.toContain("'>'");
      expect(remoteCommand).toContain('export OPENCLAW_CRABBOX_BOOTSTRAP_PATH="$PATH";');
    });
  });

  it("does not rewrite heredoc bodies when sanitizing env package scripts", () => {
    const shellCommand = [
      "env -i bash scripts/package-mac-app.sh",
      "cat <<EOF",
      "env -i bash scripts/package-mac-app.sh",
      "EOF",
    ].join("\n");
    const expectedCommand = [
      "openclaw_crabbox_env -i bash scripts/package-mac-app.sh",
      "cat <<EOF",
      "env -i bash scripts/package-mac-app.sh",
      "EOF",
    ].join("\n");
    const run = runSuccessfulMacosShell(shellCommand);
    expectMacosPackageCommand(run, expectedCommand);
    expect(run.remoteCommand).not.toContain("cat <<EOF\nopenclaw_crabbox_env");
  });

  it.each([
    {
      command: ["./tools/env", "-i", "pnpm", "--version"],
      expected: "./tools/env -i pnpm --version",
    },
    {
      command: ["command", "env", "-i", "PATH=/usr/bin:/bin", "pnpm", "--version"],
      expected: "command env -i PATH=/usr/bin:/bin pnpm --version",
    },
    {
      command: ["exec", "env", "-i", "PATH=/usr/bin:/bin", "pnpm", "--version"],
      expected: "exec env -i PATH=/usr/bin:/bin pnpm --version",
    },
    { command: ["env", "-i", "-S", "pnpm --version"], expected: "env -i -S 'pnpm --version'" },
  ])("keeps unshimmable env commands outside JS bootstrap: $expected", ({ command }) => {
    const { output } = runSuccessfulMacosCommand(command);
    expect(output.args.slice(output.args.indexOf("--") + 1)).toEqual(command);
    expect(output.args).not.toContain("--shell");
  });

  it.each<MacosBootstrapCase & { input: string; options?: WrapperOptions }>([
    {
      name: "does not shadow unrelated env calls in AWS macOS shell commands",
      input: "node --version; env -i PATH=/usr/bin:/bin printenv PATH",
      includes: ["openclaw_crabbox_bootstrap_macos_js", "openclaw_crabbox_env"],
      excludes: ['env() { openclaw_crabbox_env "$@"; };'],
      grouped: "node --version; env -i PATH=/usr/bin:/bin printenv PATH",
    },
    {
      name: "groups shell commands so fallbacks cannot mask AWS macOS bootstrap failures",
      input: "pnpm check:changed || true",
      includes: ["openclaw_crabbox_bootstrap_macos_js"],
      grouped: `${remoteChangedGateExport} pnpm check:changed || true`,
    },
    {
      name: "does not mistake quoted remote-child markers for shell changed-gate environment",
      input: 'echo "OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1"; pnpm check:changed',
      options: sparseChangedGateOptions,
      includes: [remoteChangedGateFetch],
      grouped: `${remoteChangedGateExport} echo "OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1"; pnpm check:changed`,
    },
    {
      name: "detects JavaScript commands after hyphenated heredoc delimiters",
      input: "cat <<EOF-JSON\nnode is literal\nEOF-JSON\npnpm --version",
      includes: ["openclaw_crabbox_bootstrap_macos_js"],
      grouped: "cat <<EOF-JSON\nnode is literal\nEOF-JSON\npnpm --version",
    },
    {
      name: "bootstraps raw AWS macOS shell scripts for unquoted heredoc command substitutions",
      input: "cat <<EOF\n$(pnpm --version)\nEOF",
      includes: ["openclaw_crabbox_bootstrap_macos_js"],
      grouped: "cat <<EOF\n$(pnpm --version)\nEOF",
    },
    {
      name: "keeps quoted heredoc command substitutions literal",
      input: "cat <<'EOF'\n$(pnpm --version)\nEOF",
      excludes: ["openclaw_crabbox_bootstrap_macos_js"],
    },
  ])("$name", (entry) => {
    expectMacosBootstrap(runSuccessfulMacosShell(entry.input, entry.options), entry);
  });

  it.each([
    { provider: "aws", target: "macos", targetArgs: [] },
    { provider: "azure", target: "windows", targetArgs: ["--windows-mode", "wsl2"] },
  ])(
    "prepares the capsule installer before a Node changed gate ($provider/$target)",
    ({ provider, target, targetArgs }) => {
      const { output, remoteCommand: renderedCommand } = runSuccessfulWrapper(
        azureProviderHelp,
        runArgs(
          provider,
          "--target",
          target,
          ...targetArgs,
          "--",
          "node",
          "scripts/check-changed.mjs",
        ),
        sparseChangedGateOptions,
      );
      const remoteCommand = normalizeShellLineEndings(output.scriptContent || renderedCommand);
      const node = remoteCommand.indexOf("node --version >&2");
      const shim = remoteCommand.indexOf('corepack enable --install-directory "$PNPM_HOME"');
      const receiver = remoteCommand.indexOf("node -e");
      const manager = remoteCommand.indexOf("pnpm --version >&2");
      expect(node).toBeGreaterThanOrEqual(0);
      expect(shim).toBeGreaterThan(node);
      expect(receiver).toBeGreaterThan(shim);
      expect(manager).toBeGreaterThan(receiver);
      expect(remoteCommand).toContain("install-dependencies.sh");
      const payload =
        "openclaw_crabbox_env " + remoteChangedGateEnvPrefix + " node scripts/check-changed.mjs";
      if (provider === "aws") {
        expectGroupedShellCommand(remoteCommand, payload);
      } else {
        expect(remoteCommand).toContain("{ " + payload + "\n}");
      }
    },
  );

  it.each<MacosBootstrapCase & { input: string; options?: string[] }>([
    {
      name: "bootstraps AWS macOS script-stdin runs before the uploaded script body",
      input: ["set -euo pipefail", "node -v", "pnpm --version"].join("\n"),
      includes: [
        "openclaw_crabbox_bootstrap_macos_js",
        'if [ ! -d "$TMPDIR" ]; then mkdir -p "$TMPDIR"',
        "openclaw_crabbox_bootstrap_macos_js || exit $?",
        'corepack enable --install-directory "$PNPM_HOME"',
        "pnpm --version >&2",
        `\n${["set -euo pipefail", "node -v", "pnpm --version"].join("\n")}`,
      ],
      argsIncludes: ["--script"],
      argsExcludes: ["--script-stdin"],
      stderr: ["bootstrapping pinned user-local JavaScript tooling before the command"],
    },
    {
      name: "preserves AWS macOS script-stdin shebang payloads behind the bootstrap wrapper",
      input: ["#!/usr/bin/env node", "console.log(process.version);"].join("\n"),
      options: ["--", "arg1"],
      includes: [
        "openclaw_crabbox_bootstrap_macos_js || exit $?",
        "cat >\"$tmp_script\" <<'OPENCLAW_CRABBOX_SCRIPT_0'",
        `\n${["#!/usr/bin/env node", "console.log(process.version);"].join("\n")}\nOPENCLAW_CRABBOX_SCRIPT_0\n`,
        'chmod 700 "$tmp_script" || exit $?',
        '"$tmp_script" "$@"',
      ],
      excludes: ["corepack enable", "pnpm --version >&2"],
      argsIncludes: ["--script"],
      argsExcludes: ["--script-stdin"],
      lastArg: "arg1",
    },
    {
      name: "bootstraps AWS macOS script-stdin shell shebang bodies before the uploaded script",
      input: ["#!/usr/bin/env bash", "set -euo pipefail", "pnpm --version", "bun --version"].join(
        "\n",
      ),
      includes: [
        "openclaw_crabbox_bootstrap_macos_js || exit $?",
        'corepack enable --install-directory "$PNPM_HOME"',
        "pnpm --version >&2",
        "bun --version >&2 || return 1",
        `\n${["#!/usr/bin/env bash", "set -euo pipefail", "pnpm --version", "bun --version"].join("\n")}\n`,
      ],
    },
    {
      name: "preflights Swift for AWS macOS script-stdin Swift builds",
      input: ["set -euo pipefail", "swift build --package-path apps/macos --product OpenClaw"].join(
        "\n",
      ),
      includes: [
        "openclaw_crabbox_bootstrap_macos_js",
        "openclaw_crabbox_require_macos_swift_63",
        "openclaw_crabbox_require_macos_swift_63 || exit $?",
        "OpenClaw macOS app proof requires Swift tools 6.3+",
        "OpenClaw macOS app proof requires Xcode 26.4+",
        `\n${["set -euo pipefail", "swift build --package-path apps/macos --product OpenClaw"].join("\n")}`,
      ],
    },
    {
      name: "bootstraps Corepack for AWS macOS script-stdin env shebangs with option values",
      input: ["#!/usr/bin/env -C /tmp -u OPENCLAW_FAKE_VAR pnpm", "--version"].join("\n"),
      includes: [
        "openclaw_crabbox_bootstrap_macos_js || exit $?",
        'corepack enable --install-directory "$PNPM_HOME"',
        "pnpm --version >&2",
        `\n${["#!/usr/bin/env -C /tmp -u OPENCLAW_FAKE_VAR pnpm", "--version"].join("\n")}\n`,
      ],
    },
    {
      name: "bootstraps Bun for AWS macOS script-stdin bun shebangs",
      input: ["#!/usr/bin/env bun", "console.log(Bun.version);"].join("\n"),
      includes: [
        "bun_version=1.5.0",
        'npm install --global --prefix "$bun_root" --fetch-timeout=120000 --fetch-retries=2 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=15000 "bun@${bun_version}"',
        "bun --version >&2 || return 1",
      ],
      excludes: ["corepack enable"],
    },
  ])("$name", (entry) => {
    expectMacosBootstrap(runSuccessfulMacosScript(entry.input, entry.options), entry, true);
  });

  it("does not treat run option values as AWS macOS script-stdin flags", () => {
    const result = runDefaultWrapper(
      runArgs("aws", "--target", "macos", "--label", "--script-stdin", "--", "echo ok"),
      { input: "node -v\n" },
    );

    const output = parseFakeCrabboxOutput(result);
    expect(result.status).toBe(0);
    expect(output.args).toContain("--label");
    expect(output.args).toContain("--script-stdin");
    expect(output.args).not.toContain("--script");
    expect(output.scriptContent).toBe("");
  });

  it.each(
    // prettier-ignore
    [
    ["does not bootstrap raw AWS macOS shell scripts that only mention JavaScript tools", 'echo "node and pnpm are documented here"', true],
    ["does not bootstrap raw AWS macOS shell scripts for command lookup checks", "command -v pnpm", undefined],
  ] as const,
  )("%s", (_name, shellScript, expectSingleShell) => {
    const { output, remoteCommand } = runSuccessfulMacosShell(shellScript);
    if (expectSingleShell) {
      expect(output.args.filter((arg) => arg === "--shell")).toHaveLength(1);
    }
    expect(remoteCommand).not.toContain("openclaw_crabbox_bootstrap_macos_js");
  });

  it("does not bootstrap non-macOS AWS JavaScript commands", () => {
    const { output, remoteCommand } = runSuccessfulDefaultWrapper(
      runArgs("aws", "--target", "linux", "--", "pnpm", "--version"),
    );
    expect(remoteCommand).not.toContain("openclaw_crabbox_bootstrap_macos_js");
    expect(output.args.slice(0, 5)).toEqual(["run", "--provider", "aws", "--target", "linux"]);
    expect(remoteCommand).toContain(".openclaw-crabbox-changed-gate.bundle");
    expect(remoteCommand).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
    expect(sourceReceiverPayload(remoteCommand)).toBe("pnpm --version");
  });

  it("rejects unknown owners and malformed source receiver payload envelopes", () => {
    const { remoteCommand } = runSuccessfulDefaultWrapper(
      runArgs("aws", "--target", "linux", "--", "pnpm", "--version"),
    );
    expect(sourceReceiverPayload(remoteCommand)).toBe("pnpm --version");
    const argv = splitShellArgs(remoteCommand.slice(0, -' "$@"'.length), {
      rejectShellSyntax: true,
    })!;
    const source = JSON.parse(argv[4]!);
    const render = (words: string[]) => `${words.map(shellQuote).join(" ")} "$@"`;
    const envelope = (value: unknown) => render([...argv.slice(0, 4), JSON.stringify(value)]);
    for (const invalid of [
      render(argv.slice(1)),
      render(["exec", "node", "-p", ...argv.slice(3)]),
      render(["exec", "node", "-e", "process.exit(0)", argv[4]!]),
      render([...argv.slice(0, 4), "{"]),
      envelope({ ...source, script: true }),
      envelope({ ...source, payload: undefined }),
      envelope({ ...source, payload: 23 }),
      envelope({ ...source, alias: "origin/other" }),
      render([...argv, "extra"]),
      `${remoteCommand}; echo unexpected`,
      `${remoteCommand}; echo "$@"`,
    ]) {
      expect(() => sourceReceiverPayload(invalid)).toThrow();
    }
  });

  it.each([
    {
      provider: "aws",
      command: ["corepack pnpm check:changed"],
      shell: true,
      expected: "corepack pnpm check:changed",
    },
    {
      provider: "aws",
      command: ["pnpm", "--filter", "@openclaw/discord", "test"],
      shell: false,
      expected: "pnpm --filter '@openclaw/discord' test",
    },
  ] as const)(
    "restores hydrated modules for $provider Windows commands: $expected",
    ({ provider, command, shell, expected }) => {
      const run = runSuccessfulWrapper(
        "provider: hetzner, aws, azure, local-container\n",
        runArgs(
          provider,
          "--target",
          "windows",
          "--windows-mode",
          "normal",
          "--id",
          "cbx_test",
          ...(shell ? ["--shell"] : []),
          "--",
          ...command,
        ),
      );
      expect(run.output.args).toContain("--shell");
      expect(run.remoteCommand).toContain(
        "$env:CRABBOX_PNPM_MODULES_DIR) { $env:CRABBOX_PNPM_MODULES_DIR } else { $env:PNPM_CONFIG_MODULES_DIR }",
      );
      expect(run.remoteCommand).toContain("hydrated pnpm modules directory does not exist");
      expect(run.remoteCommand).toContain('mklink /J "$openclawSelfModules" "$openclawModulesDir"');
      expect(run.remoteCommand).toContain(
        'mklink /J "$openclawWorkspaceModules" "$openclawModulesDir"',
      );
      expect(run.remoteCommand).toContain(expected);
    },
  );

  it.each([
    {
      source: "environment",
      args: ["--provider", "aws"],
      options: { env: { CRABBOX_TARGET: "windows" } },
    },
    {
      source: "config",
      args: [],
      options: {
        configJson: managedBrokerConfig("aws", { target: "windows", windowsMode: "normal" }),
      },
    },
  ])("preserves $source-selected native Windows argv", ({ args, options }) => {
    const { output } = runSuccessfulDefaultWrapper(["run", ...args, "--", "echo", "ok"], options);
    expect(output.args).not.toContain("--shell");
    expect(output.args.slice(-2)).toEqual(["echo", "ok"]);
  });

  it("keeps env-selected WSL2 runs on the POSIX bootstrap path", () => {
    const { output } = runSuccessfulDefaultWrapper(
      runArgs("aws", "--", "corepack", "pnpm", "check:changed"),
      {
        env: {
          CRABBOX_TARGET: "windows",
          CRABBOX_WINDOWS_MODE: "wsl2",
        },
      },
    );

    expect(output.args).toContain("--script");
    expect(output.args).not.toContain("--shell");
    expect(output.scriptContent).toContain("openclaw_crabbox_bootstrap_wsl2_js");
  });

  const itWithPosixLinkedWorktreeFixture = process.platform === "win32" ? it.skip : it;

  itWithPosixLinkedWorktreeFixture(
    "finds a Crabbox checkout next to the Git common dir in linked worktrees",
    () => {
      const fakeWorkspaceParent = mkdtempSync(path.join(tmpdir(), "openclaw-linked-worktree-"));
      tempDirs.push(fakeWorkspaceParent);
      const gitCommonDir = path.join(fakeWorkspaceParent, "openclaw", ".git");
      const crabboxBinDir = path.join(fakeWorkspaceParent, "crabbox", "bin");
      mkdirSync(gitCommonDir, { recursive: true });
      writeFakeCrabbox(crabboxBinDir, "provider: aws\n");
      const gitResponses = {
        [GIT_COMMON_DIR_KEY]: { stdout: `${gitCommonDir}\n` },
      };
      const gitBinDir = makeFakeGit(gitResponses);
      const nodeExecPath = resolveTestNodeExecPath();

      const result = spawnSync(
        nodeExecPath,
        ["scripts/crabbox-wrapper.mjs", "run", "--provider", "aws", "--no-sync", "--", "echo ok"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            OPENCLAW_CRABBOX_WRAPPER_IGNORE_REPO_BINARY: "1",
            OPENCLAW_FAKE_GIT_RESPONSES: JSON.stringify(gitResponses),
            PATH: [gitBinDir, path.dirname(nodeExecPath)].join(path.delimiter),
          },
        },
      );

      expect(result.status).toBe(0);
      expect(parseFakeCrabboxOutput(result).args).toContain("aws");
    },
  );

  if (process.platform === "win32") {
    it("preserves shell metacharacters through Windows Crabbox command shims", () => {
      const remoteCommand = "pnpm build && pnpm test | more < in.txt > out.txt %PATH%";
      const result = runWrapper("provider: aws\n", runArgs("aws", "--shell", "--", remoteCommand));

      expect(result.status).toBe(0);
      expect(parseFakeCrabboxOutput(result).args).toEqual([
        "run",
        "--provider",
        "aws",
        "--shell",
        "--",
        remoteCommand,
      ]);
    });
  }

  if (process.platform !== "win32") {
    it("keeps POSIX PATH lookup semantics for non-executable entries", () => {
      const staleBinDir = mkdtempSync(path.join(tmpdir(), "openclaw-stale-crabbox-"));
      tempDirs.push(staleBinDir);
      writeFileSync(path.join(staleBinDir, "crabbox"), "not executable\n", "utf8");
      const result = runWrapper("provider: aws\n", runArgs("aws", "--", "echo ok"), {
        extraPathEntries: [staleBinDir],
      });

      expect(result.status).toBe(0);
      expect(parseFakeCrabboxOutput(result).args).toContain("aws");
    });
  }

  it("falls back to normal sync decisions when git is missing from PATH", () => {
    const result = runDefaultWrapper(runArgs("aws", "--", "echo ok"), {
      gitResponses: {
        [GIT_COMMON_DIR_KEY]: { status: 1 },
        [GIT_CONFIG_SPARSE_KEY]: { status: 1 },
        [GIT_SPARSE_LIST_KEY]: { status: 1 },
      },
    });

    expect(result.status).toBe(0);
    expect(parseFakeCrabboxOutput(result).args).toContain("aws");
  });

  it.each([
    { canonical: "tensorlake", aliases: ["tensorlake", "tl", "tensorlake-sbx"] },
    { canonical: "ascii-box", aliases: ["ascii-box", "ascii", "asciibox", "boat"] },
  ])("requires advertised $canonical support for aliases", ({ canonical, aliases }) => {
    for (const advertised of [false, true]) {
      const providers = parseProvidersFromHelp(
        `provider: aws${advertised ? `, ${canonical}` : ""}\n`,
      );
      for (const provider of aliases) {
        expect(isProviderAdvertised(provider, providers), provider).toBe(advertised);
      }
    }
  });

  it("passes an advertised Boat provider argument to Crabbox unchanged", () => {
    const args = runArgs("boat", "--", "echo ok");
    const result = runWrapper("provider: ascii-box\n", args);

    expect(result.status).toBe(0);
    expect(parseFakeCrabboxOutput(result).args.slice(0, 3)).toEqual(["run", "--provider", "boat"]);
  });

  it.each([
    ["run", "--help"],
    ["actions", "hydrate", "--help"],
    ["warmup", "--keep", "--help"],
    ["help", "actions", "hydrate"],
    ["run", "--label", "--", "--help"],
  ])("prints help without provider checks or sparse checkout preparation: %j", (...args) => {
    const logPath = makeInvocationLog();
    writeFileSync(logPath, "");
    const syncRoot = path.join(path.dirname(logPath), "sync");
    const result = runDefaultWrapper(args, {
      ...cleanSparseSyncOptions,
      configJson: managedBrokerConfig("aws"),
      env: {
        OPENCLAW_CRABBOX_SYNC_TMPDIR: syncRoot,
        OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: logPath,
      },
    });

    expect(result.status).toBe(0);
    const commandLength = args[0] === "actions" ? 2 : 1;
    if (args.length === commandLength + 1) {
      const optionHelp =
        args[0] === "run"
          ? fakeRunValueOptionHelp
          : args[0] === "warmup"
            ? fakeWarmupValueOptionHelp
            : fakeHydrateValueOptionHelp;
      expect(result.stdout).toBe(`${defaultProviderHelp}${optionHelp}`);
    } else {
      expect(parseFakeCrabboxOutput(result).args).toEqual(args);
    }
    expect(existsSync(syncRoot)).toBe(false);
    expect(
      readInvocations(logPath).filter(([command]) => command === "config" || command === "doctor"),
    ).toEqual([]);
  });

  it("retries a cold Crabbox whose run --help is slower than the default probe timeout", () => {
    const helpText = "provider: hetzner, aws, local-container, blacksmith-testbox, or cloudflare\n";
    const result = runWrapper(helpText, ["--version"], {
      env: { CRABBOX_PROVIDER: "aws", OPENCLAW_TEST_CRABBOX_METADATA_PROBE_TIMEOUT_MS: "25" },
      extraPathEntries: [makeSlowHelpCrabbox(helpText, 80)],
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("could not parse provider list");
    expect(result.stderr).not.toContain("selected binary failed --help sanity checks");
    expect(result.stderr).toContain(
      "providers=hetzner,aws,local-container,blacksmith-testbox,cloudflare",
    );
  });

  it.each([
    {
      scenario: "Blacksmith maintained workflow",
      provider: "blacksmith-testbox",
      args: ["--blacksmith-ref", "main"],
      command: ["corepack", "pnpm", "check:changed"],
    },
    { scenario: "local container", provider: "local-container", args: [], command: ["echo ok"] },
    {
      scenario: "existing AWS lease",
      provider: "aws",
      args: ["--id", "cbx_existing"],
      command: ["echo ok"],
      reclaim: true,
    },
  ])(
    "syncs a clean sparse checkout through a full worktree: $scenario",
    ({ provider, args, command, reclaim }) => {
      const { output, result } = runSuccessfulDefaultWrapper(
        runArgs(provider, ...args, "--", ...command),
        cleanSparseSyncOptions,
      );
      expect(result.stderr).toContain("syncing from temporary full checkout");
      expect(output.cwd).toContain("openclaw-crabbox-sync-");
      expect(output.args).not.toContain("--no-sync");
      if (reclaim) {
        expect(output.args).toContain("--reclaim");
      }
    },
  );

  it.each([
    ["warmup", "--blacksmith-ref=main", "--blacksmith-ref", "feature-branch"],
    ["run", "-blacksmith-ref=feature-branch", "--sync-only"],
  ])("refuses historical Testbox workflow allocation before delegation: %s", (...args) => {
    const invocationLog = makeInvocationLog();
    const result = runDefaultWrapper([...args, "--provider", "blacksmith-testbox"], {
      env: fakeCrabboxEnv({ INVOCATION_LOG: invocationLog }),
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Testbox workflow ref must be main");
    expect(
      readInvocations(invocationLog).some(
        (invocation) =>
          ["run", "warmup"].includes(invocation[0] ?? "") && !invocation.includes("--help"),
      ),
    ).toBe(false);
  });

  it.each([
    {
      workflow: "ci-check-focused-testbox.yml",
      refs: ["--blacksmith-ref=old-workflow", "-blacksmith-ref", "main"],
    },
  ])(
    "pins Testbox policy independently of configured refs and payload arguments: %j",
    ({ workflow, refs }) => {
      const { output, result } = runSuccessfulDefaultWrapper(
        runArgs(
          "blacksmith-testbox",
          ...refs,
          "--blacksmith-workflow",
          `.github/workflows/${workflow}`,
          "--blacksmith-job",
          "check",
          "--",
          "echo",
          "--blacksmith-ref",
          "historical-source",
        ),
        {
          configJson: { provider: "blacksmith-testbox", blacksmith: { ref: "old-workflow" } },
          env: { CRABBOX_BLACKSMITH_REF: "old-environment-ref" },
        },
      );
      const optionEnd = output.args.indexOf("--");
      expect(output.args.slice(0, optionEnd)).toContain("--blacksmith-ref=main");
      expect(output.args.slice(0, optionEnd)).toEqual(
        expect.arrayContaining([
          "--blacksmith-workflow",
          `.github/workflows/${workflow}`,
          "--blacksmith-job",
          "check",
        ]),
      );
      expect(output.args.at(-1)).toContain("historical-source");
      expect(result.stderr).toContain("use PR CI or a safe local scope");
      expect(result.stderr).not.toContain("pass another --provider");
    },
  );

  it("uses an explicit release base for changed-gate sync and remote Git metadata", () => {
    const { remoteCommand, result } = runSuccessfulDefaultWrapper(
      runArgs(
        "aws",
        "--",
        "corepack",
        "pnpm",
        "check:changed",
        "--base",
        "origin/release/2026.7.2",
        "--head",
        "HEAD",
      ),
      {
        env: { OPENCLAW_FAKE_GIT_BASE_SHA: "release123" },
        gitResponses: {
          [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
          [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
          [GIT_CHECK_RELEASE_REF_KEY]: { stdout: "" },
          [GIT_MERGE_BASE_RELEASE_HEAD_KEY]: { stdout: "release123\n" },
        },
      },
    );
    expect(result.stderr).toContain("overlaying the local worktree as changes from release123");
    expect(remoteCommand).toContain('"baseSha":"release123"');
    expect(remoteCommand).toContain("refs/remotes/origin/release/2026.7.2");
    expect(remoteCommand).toContain(
      "corepack pnpm check:changed --base origin/release/2026.7.2 --head HEAD",
    );
  });

  it("redacts only the Testbox caller command after materializing its source", () => {
    for (const provider of ["blacksmith-testbox", "aws"]) {
      const { remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs(provider, "--", "corepack", "pnpm", "check:changed"),
        sparseChangedGateOptions,
      );
      const stage = "exec node scripts/crabbox-remote-redact.mjs -- bash -c ";
      if (provider === "blacksmith-testbox") {
        expect(remoteCommand).toMatch(/^export CI=true; openclaw_source_root=/u);
        expect(remoteCommand).toContain(`cd "$openclaw_source_root" || exit $?; ${stage}`);
        expect(remoteCommand).toMatch(/-- bash -c '.*corepack pnpm check:changed'$/u);
      } else {
        expect(remoteCommand).toContain('"baseSha":"abc123"');
        expect(remoteCommand).not.toContain(stage);
      }
    }
  });

  it.each(["origin/main~1", "abc123"])("rejects a non-recreatable changed-gate base %s", (base) => {
    const result = runDefaultWrapper(
      runArgs("aws", "--", "corepack", "pnpm", "check:changed", "--base", base),
      {
        gitResponses: {
          [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
          [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
        },
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `remote changed-gate sync requires an exact origin/<branch> or full commit SHA base; received: ${base}`,
    );
  });

  it.each(["check", "run check"])(
    "preserves the captured base through nested pnpm %s",
    (command) => {
      const base = "b".repeat(40);
      const { remoteCommand } = runSuccessfulDefaultWrapper(
        runArgs(
          "blacksmith-testbox",
          "--",
          "env",
          "CI=1",
          "/bin/bash",
          "-c",
          `corepack pnpm build && corepack pnpm ${command} --base ${base} && corepack pnpm test`,
        ),
        {
          gitResponses: { [`merge-base\u0000${base}\u0000HEAD`]: { stdout: base + "\n" } },
        },
      );
      expect(remoteCommand).toContain(`"baseSha":"${base}"`);
      expect(remoteCommand).toContain(`pnpm ${command} --base ${base}`);
      expect(remoteCommand).not.toContain("OPENCLAW_CHANGED_LANES_RAW_SYNC=1");
    },
  );

  it("refuses a literal check base outside the candidate ancestry", () => {
    const base = "b".repeat(40);
    const result = runDefaultWrapper(
      runArgs("blacksmith-testbox", "--", "pnpm", "check", "--base", base),
      {
        gitResponses: { [`merge-base\u0000${base}\u0000HEAD`]: { stdout: "a".repeat(40) + "\n" } },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("explicit changed-gate commit must be an ancestor of HEAD");
    expect(result.stdout).toBe("");
  });

  it("rejects compound changed gates with incompatible bases", () => {
    const result = runDefaultWrapper(
      runArgs(
        "aws",
        "--shell",
        "--",
        "pnpm check:changed --base origin/release/2026.7.2 && pnpm check:changed --base origin/hotfix",
      ),
      {
        gitResponses: {
          [GIT_CONFIG_SPARSE_KEY]: { stdout: "true\n" },
          [GIT_STATUS_PORCELAIN_KEY]: { stdout: "" },
        },
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "remote changed-gate sync requires one base; received: origin/release/2026.7.2, origin/hotfix",
    );
  });

  it.skipIf(process.platform === "win32").each([
    ["mkdir", "mkdir", "mkdirSync", "EACCES", -13],
    ["tagged write", "write file", "writeSync", "UNKNOWN", -122],
    ["directory open", "write file", "openSync", "EISDIR", -21],
    ["readonly write", "write file", "writeSync", "EBADF", -9],
    ["symlink", "symlink", "symlinkSync", "EPERM", -1],
    ["symlink blob", "write symlink blob", "writeFileSync", "ENOSPC", -28],
    ["chmod", "chmod", "chmodSync", "EPERM", -1],
    ["short writes", "copy", "writeSync", undefined, undefined],
    ["read after prefix", "copy", "readSync", "EIO", -5],
    ["unknown read", "copy", "readSync", "UNKNOWN", -122],
    ["growth lookalike", "copy", "readSync", "too-large", undefined],
    ["helper lookalike", "copy", "readSync", "helper-failed", undefined],
    ["growth", "source change", "readSync", "too-large", undefined],
    ["zero write", "write file", "writeSync", "helper-failed", undefined],
    ["early EOF", "source change", "readSync", undefined, undefined],
  ] as const)(
    "handles source capsule %s without publishing partial source",
    (fault, operation, method, code, errno) => {
      const root = invocationLogTempDirs.make("openclaw-capsule-write-failure-");
      const producer = path.join(root, "producer");
      const syncRoot = path.join(root, "sync");
      const invocationLog = path.join(root, "invocations.jsonl");
      const capturedBundle = path.join(root, "captured.bundle");
      const sourcePath = 'nested/diagnostic"line\n.txt';
      const link = operation.includes("symlink");
      const env = {
        ...sourceFixtureEnv(path.join(root, "home"), syncRoot),
        PATH: [
          makeFakeCrabbox(defaultProviderHelp),
          path.dirname(process.execPath),
          process.env.PATH ?? "",
        ].join(path.delimiter),
        OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: invocationLog,
        OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO: capturedBundle,
      };
      mkdirSync(producer);
      const git = (args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: producer,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      git(["init", "-q", "-b", "main", "--template="]);
      git(["remote", "add", "origin", producer]);
      writeFileSync(path.join(producer, ".gitignore"), ".tmp/\n");
      mkdirSync(path.join(producer, "nested"));
      writeFileSync(path.join(producer, "data.txt"), "source bytes\n");
      if (link) {
        symlinkSync("../data.txt", path.join(producer, sourcePath));
      } else {
        writeFileSync(path.join(producer, sourcePath), "executable source bytes\n", {
          mode: 0o755,
        });
      }
      git(["add", "-A"]);
      git(["commit", "-qm", "base"]);
      const head = git(["rev-parse", "HEAD"]);
      git(["update-ref", "refs/remotes/origin/main", head.trim()]);
      const index = git(["ls-files", "--stage", "-z"]);
      const sourceBytes = link
        ? readlinkSync(path.join(producer, sourcePath), { encoding: "buffer" })
        : readFileSync(path.join(producer, sourcePath));
      const sourceMode = lstatSync(path.join(producer, sourcePath)).mode;
      const wrapper = path.join(producer, ".tmp", "wrapper.mjs");
      mkdirSync(path.dirname(wrapper));
      copyBundledScript(wrapper);
      const preload = path.join(root, "write-failure.cjs");
      writeFileSync(
        preload,
        `
const fs = require("node:fs");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const fault = ${JSON.stringify(fault)};
const operation = ${JSON.stringify(operation)};
const method = ${JSON.stringify(method)};
const sourcePath = ${JSON.stringify(sourcePath)};
const source = ${JSON.stringify(path.join(producer, sourcePath))};
const originalOpen = fs.openSync, originalClose = fs.closeSync;
const originalReadFile = fs.readFileSync;
const originalRead = fs.readSync, originalWrite = fs.writeSync;
const original = fs[method];
const owned = new Set();
let sourceFd, targetFd, target, failure, diagnostic, opened = 0, closed = 0;
let writes = 0, written = 0, targetBytes, grew = false;
const selectedTarget = (file) => file.startsWith(${JSON.stringify(syncRoot + path.sep)}) &&
  file.endsWith(path.join("source", sourcePath));
fs.openSync = (file, ...args) => {
  if (fault === "directory open" && selectedTarget(String(file))) {
    try { return originalOpen(${JSON.stringify(syncRoot)}, "w"); }
    catch (error) { failure = error; throw error; }
  }
  const fd = originalOpen(file, ...args);
  if (file === source || selectedTarget(String(file))) {
    owned.add(fd); opened++;
    if (file === source) sourceFd = fd;
    else { targetFd = fd; target = String(file); }
  }
  return fd;
};
fs.closeSync = (fd) => {
  if (fd === targetFd) {
    const inspectionFd = originalOpen(target, "r");
    try { targetBytes = originalReadFile(inspectionFd).toString("base64"); }
    finally { originalClose(inspectionFd); }
  }
  const result = originalClose(fd);
  if (owned.delete(fd)) closed++;
  if (fd === sourceFd) sourceFd = undefined;
  if (fd === targetFd) targetFd = undefined;
  return result;
};
fs.readFileSync = (file, ...args) => {
  if (fault === "short writes" && file === sourceFd)
    throw new Error("fixture source copy must use bounded reads");
  return originalReadFile(file, ...args);
};
fs.readSync = (fd, buffer, offset, length, position) => {
  if (fd === sourceFd) {
    if (fault === "growth" && written > 0 && !grew) {
      const growthFd = originalOpen(source, "a");
      try { originalWrite(growthFd, Buffer.from("x"), 0, 1, null); }
      finally { originalClose(growthFd); }
      grew = true;
    }
    if (fault === "early EOF") {
      if (written > 0) return 0;
      length = Math.min(length, 3);
    }
    if (fault === "read after prefix" && written === 0)
      length = Math.min(length, 3);
    if ((fault === "read after prefix" && written > 0) ||
        ["unknown read", "growth lookalike", "helper lookalike"].includes(fault)) {
      failure = Object.assign(new Error("fixture filesystem failure"), {
        code: ${JSON.stringify(code)}, errno: ${errno},
        ...(fault === "read after prefix" ? { syscall: "read" } : {}),
        ...(fault.endsWith("lookalike") ? { name: "FsSafeError" } : {})
      });
      throw failure;
    }
  }
  return originalRead(fd, buffer, offset, length, position);
};
fs.writeSync = (fd, buffer, offset, length, position) => {
  if (fd === targetFd) {
    writes++;
    if (fault === "readonly write") {
      try { return originalWrite(sourceFd, buffer, offset, length, position); }
      catch (error) { failure = error; throw error; }
    }
    if (fault === "tagged write") {
      failure = Object.assign(new Error("fixture filesystem failure"), {
        code: "UNKNOWN", errno: -122, syscall: "write"
      });
      throw failure;
    }
    if (fault === "zero write") return 0;
    const count = originalWrite(fd, buffer, offset,
      fault === "short writes" ? Math.min(length, 3) : length, position);
    written += count;
    return count;
  }
  return originalWrite(fd, buffer, offset, length, position);
};
if (!["openSync", "readSync", "writeSync"].includes(method)) fs[method] = (...args) => {
  const file = String(args[method === "symlinkSync" ? 1 : 0]);
  const selected = operation === "write symlink blob"
    ? path.dirname(file).endsWith(path.sep + "links")
    : file.endsWith(path.join("source", operation === "mkdir" ? path.dirname(sourcePath) : sourcePath));
  if (file.startsWith(${JSON.stringify(syncRoot + path.sep)}) && selected) {
    failure = Object.assign(new Error("fixture filesystem failure"), { code: ${JSON.stringify(code)}, errno: ${errno} });
    throw failure;
  }
  return original(...args);
};
syncBuiltinESMExports();
process.on("uncaughtExceptionMonitor", (error) => {
  const underlying = failure ?? error.cause ?? error;
  diagnostic = {
    message: error.message, code: underlying.code, errno: underlying.errno, syscall: underlying.syscall,
    sameError: error === failure, causeIsOriginal: failure !== undefined && error.cause === failure,
    cause: error.cause && { name: error.cause.name, code: error.cause.code }
  };
});
process.on("exit", () => {
  process.stderr.write("CAPSULE_IO " + JSON.stringify({
    diagnostic, opened, closed, outstanding: owned.size, writes, written, targetBytes, grew
  }) + "\\n");
});
`,
      );
      const result = spawnSync(
        process.execPath,
        [
          "--require",
          preload,
          wrapper,
          "run",
          "--provider",
          "aws",
          "--target",
          "linux",
          "--",
          "pnpm",
          "check:changed",
        ],
        { cwd: producer, env, encoding: "utf8", timeout: 10_000 },
      );
      expect(result.error).toBeUndefined();
      const record = result.stderr.split("\n").find((line) => line.startsWith("CAPSULE_IO "));
      expect(record, result.stderr).toBeDefined();
      const observed = JSON.parse(record!.slice("CAPSULE_IO ".length));
      expect(observed.outstanding).toBe(0);
      expect(observed.closed).toBe(observed.opened);
      if (!link && operation !== "mkdir" && fault !== "short writes") {
        expect(observed.opened).toBe(fault === "directory open" ? 1 : 2);
      }
      if (fault === "short writes") {
        expect(observed.diagnostic?.message).not.toBe("fixture source copy must use bounded reads");
        expectSuccessfulWrapperRun(result);
        expect(observed.diagnostic).toBeUndefined();
        expect(observed.opened).toBe(2);
        expect(observed.writes).toBeGreaterThan(1);
        expect(observed.written).toBe(sourceBytes.length);
        expect(Buffer.from(observed.targetBytes, "base64")).toEqual(sourceBytes);
        expect(existsSync(capturedBundle)).toBe(true);
        expectOnlySourceMirror(syncRoot, producer);
      } else {
        expect(result).toMatchObject({ status: 1, stdout: "" });
        expect(
          readInvocations(invocationLog).some(
            (args) => args[0] === "sync-plan" || (args[0] === "run" && args[1] !== "--help"),
          ),
        ).toBe(false);
        expect(existsSync(capturedBundle)).toBe(false);
        expectOnlySourceMirror(syncRoot, producer);
        if (fault === "growth") {
          expect(observed.grew).toBe(true);
          expectFileBytes(producer, sourcePath, Buffer.concat([sourceBytes, Buffer.from("x")]));
          writeFileSync(path.join(producer, sourcePath), sourceBytes);
        }
      }
      expect(git(["rev-parse", "HEAD"])).toBe(head);
      expect(git(["ls-files", "--stage", "-z"])).toBe(index);
      expect(git(["status", "--porcelain=v1", "-z"])).toBe("");
      expect(lstatSync(path.join(producer, sourcePath)).mode).toBe(sourceMode);
      expect(
        link
          ? readlinkSync(path.join(producer, sourcePath), { encoding: "buffer" })
          : readFileSync(path.join(producer, sourcePath)),
      ).toEqual(sourceBytes);
      if (fault === "short writes") {
        return;
      }
      const diagnostic = observed.diagnostic;
      expect(diagnostic).toBeDefined();
      expect(diagnostic.code).toBe(code);
      expect(diagnostic.errno).toBe(errno);
      if (fault === "read after prefix" || fault === "early EOF") {
        expect(observed.written).toBe(3);
        expect(Buffer.from(observed.targetBytes, "base64")).toEqual(sourceBytes.subarray(0, 3));
      }
      if (operation === "copy") {
        expect(diagnostic).toMatchObject({
          sameError: true,
          causeIsOriginal: false,
          message: "fixture filesystem failure",
        });
        return;
      }
      if (operation === "source change") {
        expect(diagnostic.message).toBe(
          `source changed while freezing ${JSON.stringify(sourcePath)}; retry after edits finish`,
        );
        expect(diagnostic.cause).toEqual(
          fault === "growth" ? { name: "FsSafeError", code: "too-large" } : undefined,
        );
        return;
      }
      expect(diagnostic.message).toContain(
        `source capsule: ${operation} failed for ${JSON.stringify(sourcePath)}`,
      );
      if (fault === "zero write") {
        expect(diagnostic.message).toContain('code="helper-failed"');
        expect(diagnostic.cause).toEqual({ name: "FsSafeError", code: "helper-failed" });
      } else {
        expect(diagnostic.message).toContain(`code=${JSON.stringify(code)}, errno=${errno}`);
        expect(diagnostic.causeIsOriginal).toBe(true);
      }
      if (fault === "directory open") {
        expect(diagnostic.syscall).toBe("open");
      }
      if (fault === "readonly write" || fault === "tagged write") {
        expect(diagnostic.syscall).toBe("write");
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["aws", true, "transport"],
    ["aws", false, "transport"],
    ["aws", false, "arbitrary"],
    ["aws", false, "native-git-lifetime"],
    ["aws", false, "unpublished"],
    ["boat", false, "arbitrary"],
    ["boat", false, "native-git-lifetime"],
    ["boat", false, "unpublished"],
    ["blacksmith-testbox", false, "unpublished"],
    ["aws", false, "unchanged"],
    ["blacksmith-testbox", true, "transport"],
    ["blacksmith-testbox", false, "transport"],
    ["blacksmith-testbox", false, "prepared-partial"],
    ["blacksmith-testbox", false, "unchanged"],
    ["blacksmith-testbox", false, "unrelated-staging"],
    ["blacksmith-testbox", false, "captured-base"],
    ["blacksmith-testbox", false, "native-sync"],
    ["blacksmith-testbox", false, "graph"],
    ["blacksmith-testbox", false, "frozen"],
    ["blacksmith-testbox", false, "lifecycle"],
    ["blacksmith-testbox", false, "lifecycle-staged-extra"],
    ["blacksmith-testbox", false, "lifecycle-base-ref"],
  ] as const)(
    "transports verified source and dependencies (provider=%s, shallow=%s, scenario=%s)",
    (provider, shallow, scenario) => {
      const root = makeTempDir(tempDirs, "openclaw-changed-gate-real-git-");
      const installsDependencies =
        scenario === "graph" || scenario === "frozen" || scenario.startsWith("lifecycle");
      const origin = path.join(root, "origin");
      const producer = path.join(root, "producer");
      const capturedBundle = path.join(root, "captured.bundle");
      const deletedOwned = [
        "committed-deleted.ignored",
        "staged-deleted.ignored",
        "index-only-deleted.ignored",
        "deleted-dir.ignored/owned.txt",
      ];
      const retainedPrivate = ["protected-deleted.ignored", "runtime.ignored"];
      const replacedHistory = provider === "aws" && shallow;
      const deletionReferent = path.join(root, "deletion-referent");
      mkdirSync(deletionReferent);
      writeFileSync(path.join(deletionReferent, "canary.txt"), "private referent\n");
      const fakeBin = makeFakeCrabbox(defaultProviderHelp);
      const home = path.join(root, "home");
      const nodeExecPath = resolveTestNodeExecPath();
      const executableDirs = [fakeBin, path.dirname(nodeExecPath), process.env.PATH ?? ""];
      if (scenario === "native-git-lifetime") {
        const systemGit = execFileSync("/bin/sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim();
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, ".gitconfig"), '[filter "unrelated"]\n\tclean = cat\n');
        const gitBin = path.join(root, "git-bin");
        mkdirSync(gitBin);
        executableDirs.unshift(gitBin);
        // The native preparation probe intentionally clears Git environment overrides.
        writeShellCommand(
          path.join(gitBin, "git"),
          `export GIT_CONFIG_NOSYSTEM=1\nexport GIT_CONFIG_GLOBAL=/dev/null\nexec ${shellQuote(systemGit)} "$@"`,
        );
      }
      const env = {
        ...sourceFixtureEnv(home, path.join(root, "sync")),
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        PATH: executableDirs.join(path.delimiter),
        GIT_OPTIONAL_LOCKS: "0",
        OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO: capturedBundle,
        OPENCLAW_FAKE_CRABBOX_NATIVE_SYNC_CAPTURE:
          provider === "blacksmith-testbox" || scenario === "unpublished"
            ? path.join(root, "native-sync.json")
            : "",
        OPENCLAW_FAKE_CRABBOX_PRIVACY_PATHS: JSON.stringify([
          "private-canary.txt",
          "protected-deleted.ignored",
        ]),
      };
      const runCommand = (
        command: string,
        args: string[],
        options: Omit<SpawnSyncOptionsWithStringEncoding, "encoding"> = {},
      ) => {
        const startedAt = Date.now();
        const result = spawnSync(command, args, {
          cwd: producer,
          env,
          encoding: "utf8",
          ...options,
        });
        return { ...result, elapsedMs: Date.now() - startedAt };
      };
      const failureDetail = (result: ReturnType<typeof runCommand>) =>
        `${result.stderr}\n${result.error?.message ?? "no spawn error"}; signal=${result.signal}; elapsed=${result.elapsedMs}ms`;
      const expectRejectedBeforeUpload = (result: ReturnType<typeof runCommand>) => {
        const detail = failureDetail(result);
        expect(result.error, detail).toBeUndefined();
        expect(result.status, detail).toBeTypeOf("number");
        expect(result.status, detail).not.toBe(0);
        expect(existsSync(capturedBundle)).toBe(false);
      };
      const git = (cwd: string, args: string[]) => {
        const result = runCommand("git", args, { cwd, timeout: 10_000 });
        expect(result.status, `${args.join(" ")}\n${failureDetail(result)}`).toBe(0);
        return result.stdout.trim();
      };
      mkdirSync(path.join(origin, "scripts"), { recursive: true });
      git(origin, ["init", "-q", "-b", "main"]);
      copyDependencyFingerprint(origin);
      writeFileSync(
        path.join(origin, "package.json"),
        '{"name":"transport-fixture","private":true}\n',
      );
      writeFileSync(
        path.join(origin, ".gitignore"),
        ".tmp/\n*.ignored\n!reincluded.ignored\n" +
          (installsDependencies ? "" : "/pnpm-lock.yaml\n"),
      );
      writeFiles(origin, {
        ".gitattributes": "* text=auto eol=lf\n",
        ".crabbox.yaml":
          "sync:\n  exclude:\n    - private-canary.txt\n    - protected-deleted.ignored\n",
      });
      const restored = "old content beyond the receiver's shallow history\n";
      mkdirSync(path.join(origin, "restored"));
      writeFileSync(path.join(origin, "restored", "old.txt"), restored);
      git(origin, ["add", "-A"]);
      git(origin, ["commit", "-qm", "old content"]);
      rmSync(path.join(origin, "restored"), { recursive: true });
      git(origin, ["add", "-A"]);
      git(origin, ["commit", "-qm", "remove old content"]);
      git(origin, ["commit", "--allow-empty", "-qm", "advance history"]);
      const unchanged = Buffer.concat(
        Array.from({ length: 24576 }, (_, index) =>
          createHash("sha256").update(`unchanged-${index}`).digest(),
        ),
      );
      writeFileSync(path.join(origin, "unchanged.bin"), unchanged);
      const hiddenPath = "sparse-only/data.bin";
      const hiddenBytes = Buffer.from([0, 255, 13, 10, 128]);
      mkdirSync(path.join(origin, "sparse-only"));
      writeFileSync(path.join(origin, hiddenPath), hiddenBytes);
      for (const file of ["owner.txt", "deleted.txt", "rename-before.txt", "mode.sh"]) {
        writeFileSync(path.join(origin, file), "base\n");
      }
      if (scenario === "unchanged") {
        chmodSync(path.join(origin, "mode.sh"), 0o755);
      }
      writeFiles(origin, {
        "tracked.ignored": "tracked ignored base\n",
        "reincluded.ignored": "reincluded base\n",
      });
      if (replacedHistory) {
        writeFileSync(path.join(origin, "removed-kind.ignored"), "old file kind\n");
        git(origin, ["add", "-f", "removed-kind.ignored"]);
      }
      writeFileSync(path.join(origin, "raw-crlf.txt"), "base\n");
      mkdirSync(path.join(origin, "source-dir"));
      writeFileSync(path.join(origin, "source-dir", "kept.txt"), "source directory\n");
      symlinkSync("source-dir", path.join(origin, "directory-alias"), "dir");
      symlinkSync("owner.txt", path.join(origin, "alias"));
      git(origin, ["add", "-f", "tracked.ignored"]);
      writeFileSync(
        path.join(origin, "scripts/check-changed.mjs"),
        [
          'import fs from "node:fs";',
          'import { execFileSync } from "node:child_process";',
          "if (process.env.TRANSPORT_FIXTURE_ARGV) fs.writeFileSync(process.env.TRANSPORT_FIXTURE_ARGV, JSON.stringify(process.argv.slice(2)));",
          "if (process.env.TRANSPORT_FIXTURE_GIT) {",
          // The payload retains the injected Git context; its observer must
          // inspect the cwd repository instead of the unrelated injected owner.
          "  const env = { ...process.env };",
          '  for (const key of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\\n")) delete env[key];',
          '  const git = args => execFileSync("git", args, { encoding: "utf8", env }).trim();',
          '  const parent = git(["rev-parse", "HEAD^"]);',
          '  const baseArg = process.argv.indexOf("--base");',
          '  const commands = [["rev-parse", "HEAD^"], ["rev-list", "--count", "HEAD"], ["rev-parse", "HEAD"], ["ls-tree", "HEAD", "alias"], ["ls-tree", "HEAD", "mode.sh"], ["ls-tree", "HEAD", "source-dir"], ["ls-files", "-z"], ["ls-files", "--others", "--exclude-standard"], ["diff", "--no-renames", "--name-only", parent, "HEAD"]];',
          '  if (baseArg !== -1) commands.push(["rev-parse", process.argv[baseArg + 1]]);',
          '  fs.writeFileSync(process.env.TRANSPORT_FIXTURE_GIT, JSON.stringify({ tree: git(["rev-parse", "HEAD^{tree}"]), status: git(["status", "--porcelain=v1"]), commands: Object.fromEntries(commands.map(args => [JSON.stringify(args), git(args)])) }));',
          "}",
          'process.stdout.write("transport fixture reached\\n");',
          "",
        ].join("\n"),
      );
      copyFileSync(
        path.join(origin, "scripts/check-changed.mjs"),
        path.join(origin, "scripts/source-fixture.mjs"),
      );
      writeFileSync(
        path.join(origin, "scripts/crabbox-remote-redact.mjs"),
        'import { spawnSync } from "node:child_process"; const [, command, ...args] = process.argv.slice(2); process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);\n',
      );
      if (scenario === "captured-base") {
        const check = [
          'import { execFileSync } from "node:child_process";',
          'const base = process.argv[process.argv.indexOf("--base") + 1];',
          'const changed = execFileSync("git", ["diff", "--name-only", base, "HEAD"], { encoding: "utf8" }).trim().split("\\n");',
          "process.stdout.write(JSON.stringify({ base, changed }));",
        ].join("\n");
        for (const file of ["scripts/check.mts", "scripts/check-changed.mjs"]) {
          writeFileSync(path.join(origin, file), check);
        }
      }
      git(origin, ["add", "-A"]);
      git(origin, ["commit", "-qm", "base"]);
      const base = git(origin, ["rev-parse", "HEAD"]);
      const partial = provider === "blacksmith-testbox" && shallow;
      git(origin, ["config", "uploadpack.allowFilter", "true"]);
      git(root, [
        "clone",
        "-q",
        ...(shallow ? ["--depth=1"] : []),
        ...(partial ? ["--filter=blob:none", "--no-checkout"] : []),
        `file://${origin}`,
        producer,
      ]);
      if (partial) {
        git(producer, ["sparse-checkout", "set", "--no-cone", "/*", "!/sparse-only/"]);
        git(producer, ["read-tree", "-mu", "HEAD"]);
        const hiddenObject = git(origin, ["rev-parse", `HEAD:${hiddenPath}`]);
        expect(git(producer, ["rev-list", "--objects", "--all", "--missing=print"])).toContain(
          `?${hiddenObject}`,
        );
      }
      if (!installsDependencies) {
        writeFileSync(
          path.join(producer, "pnpm-lock.yaml"),
          "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
        );
      }
      expect(git(producer, ["rev-parse", "--is-shallow-repository"])).toBe(String(shallow));
      const alias = provider === "aws" && scenario !== "arbitrary" ? "origin/release/fixture" : "";
      if (alias) {
        git(producer, ["update-ref", `refs/remotes/${alias}`, base]);
      }
      if (!shallow) {
        git(producer, ["repack", "-adb"]);
        expect(
          readdirSync(path.join(producer, ".git", "objects", "pack")).some((file) =>
            file.endsWith(".bitmap"),
          ),
        ).toBe(true);
      }
      const fixtureWrapper = path.join(producer, ".tmp", "crabbox-wrapper.mjs");
      mkdirSync(path.dirname(fixtureWrapper), { recursive: true });
      copyBundledScript(fixtureWrapper);
      const sourceCommand =
        provider === "blacksmith-testbox" || scenario === "arbitrary"
          ? "scripts/source-fixture.mjs"
          : "scripts/check-changed.mjs";
      const special = "space ' quote ; $(touch injected) `touch injected` & |";
      const sourceArgs = alias ? ["--base", alias, special] : [special];
      const sourceArgv = ["node", sourceCommand, ...sourceArgs];
      const shellCommand = sourceArgv.map(shellQuote).join(" ");
      const scriptBody = '#!/usr/bin/env bash\nexec "$@"\n';
      const scriptInput = path.join(root, "input.sh");
      writeFileSync(scriptInput, scriptBody);
      const completionProbe =
        scenario === "unrelated-staging" ? path.join(root, "staging-probe.cjs") : undefined;
      const stagingScans = path.join(root, "staging-scans");
      if (completionProbe) {
        mkdirSync(path.join(root, "sync"), { recursive: true });
        writeFileSync(
          completionProbe,
          `const fs=require('node:fs');const original=fs.opendirSync;
fs.opendirSync=function(directory,...args){if(fs.realpathSync(directory)===${JSON.stringify(realpathSync(path.join(root, "sync")))})fs.appendFileSync(${JSON.stringify(stagingScans)},'scan\\n');return original.call(this,directory,...args);};
require('node:module').syncBuiltinESMExports();`,
        );
      }
      const runSender = (
        mode: "direct" | "shell" | "script" | "stdin" = "direct",
        delegatedArgs?: string[],
      ) => {
        const payload =
          mode === "script"
            ? ["--script", scriptInput, "--", ...sourceArgv]
            : mode === "stdin"
              ? ["--script-stdin", "--", ...sourceArgv]
              : mode === "shell"
                ? ["--shell", "--", `true; ${shellCommand}`]
                : ["--", "node", sourceCommand, ...sourceArgs];
        const result = runCommand(
          process.execPath,
          [fixtureWrapper, ...(delegatedArgs ?? ["run", "--provider", provider, ...payload])],
          {
            env: completionProbe
              ? {
                  ...env,
                  NODE_OPTIONS:
                    `${process.env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(completionProbe)}`.trim(),
                }
              : env,
            input: mode === "stdin" ? readFileSync(scriptInput, "utf8") : undefined,
            timeout: 10_000,
          },
        );
        expect(result.status, failureDetail(result)).toBe(0);
        const run = expectSuccessfulWrapperRun(result);
        let changed: string[] = [];
        if (provider === "blacksmith-testbox") {
          const native = readJson(env.OPENCLAW_FAKE_CRABBOX_NATIVE_SYNC_CAPTURE);
          const source = git(producer, ["rev-parse", "HEAD"]);
          expect(native).toMatchObject({
            base: scenario === "captured-base" || scenario === "native-sync" ? base : source,
            source,
            head: source,
          });
          expect(native.changed).toContain(".openclaw-crabbox-changed-gate.bundle");
          changed = native.changed;
        }
        if (provider === "boat") {
          expect(existsSync(run.output.cwd)).toBe(false);
          expect(readdirSync(path.join(root, "sync"))).toEqual([]);
        } else {
          expectIdleSourceMirror(run.output.cwd, producer, path.join(root, "sync"));
          expectFileBytes(
            run.output.cwd,
            "owner.txt",
            readFileSync(path.join(producer, "owner.txt")),
          );
        }
        return {
          stderr: result.stderr,
          remoteCommand: run.output.scriptContent || run.remoteCommand,
          sourceFlags: run.output.args
            .slice(0, run.output.args.indexOf("--"))
            .filter((arg) => /^--script(?:-stdin)?(?:=|$)/u.test(arg)),
          remoteArgs: run.output.scriptContent
            ? run.output.args.slice(run.output.args.indexOf("--") + 1)
            : [],
          bundle: readFileSync(capturedBundle),
          changed,
        };
      };
      const receive = (
        name: string,
        {
          remoteCommand,
          bundle,
          sourceFlags = [],
        }: { remoteCommand: string; bundle?: Buffer; sourceFlags?: string[] },
        {
          source = origin,
          extraEnv = {},
          nativeSeed = true,
          remoteArgs = [],
          interrupt = false,
          prepareReceiver,
        }: {
          source?: string;
          extraEnv?: NodeJS.ProcessEnv;
          nativeSeed?: boolean;
          remoteArgs?: string[];
          interrupt?: boolean | "closed-pipes";
          prepareReceiver?: (receiver: string) => void;
        } = {},
      ) => {
        const receiver = path.join(root, name);
        if (!existsSync(receiver) && source === origin && nativeSeed) {
          git(root, ["clone", "-q", `file://${origin}`, receiver]);
          if (lstatSync(path.join(producer, "source-dir")).isSymbolicLink()) {
            rmSync(path.join(receiver, "source-dir"), { recursive: true });
            symlinkSync(
              readlinkSync(path.join(producer, "source-dir"), { encoding: "buffer" }),
              path.join(receiver, "source-dir"),
              "dir",
            );
          }
          for (const file of [
            "tracked.ignored",
            "reincluded.ignored",
            "unchanged.bin",
            "alias",
            "directory-alias",
          ]) {
            rmSync(path.join(receiver, file), { force: true });
          }
          writeFileSync(path.join(receiver, "owner.txt"), "native stale bytes\n");
          chmodSync(path.join(receiver, "mode.sh"), 0o644);
          for (const file of [...deletedOwned, ...retainedPrivate]) {
            mkdirSync(path.dirname(path.join(receiver, file)), { recursive: true });
            if (file === deletedOwned[2]) {
              symlinkSync(deletionReferent, path.join(receiver, file), "dir");
            } else {
              writeFileSync(path.join(receiver, file), "stale ignored bytes\n");
            }
          }
          writeFileSync(
            path.join(receiver, "deleted-dir.ignored", "runtime.txt"),
            "private runtime\n",
          );
          if (replacedHistory) {
            rmSync(path.join(receiver, "removed-kind.ignored"));
            mkdirSync(path.join(receiver, "removed-kind.ignored"));
            writeFileSync(
              path.join(receiver, "removed-kind.ignored", "owned.txt"),
              "stale child\n",
            );
          }
        } else if (!existsSync(receiver)) {
          mkdirSync(receiver);
        }
        prepareReceiver?.(receiver);
        const transport =
          provider === "blacksmith-testbox" ? path.join(root, `${name}-transport`) : receiver;
        if (transport !== receiver && !existsSync(transport)) {
          mkdirSync(path.join(transport, ".git"), { recursive: true });
          symlinkSync(
            realpathSync(receiver),
            path.join(transport, ".git", "crabbox-artifact-root"),
            "dir",
          );
        }
        if (bundle) {
          writeFileSync(path.join(transport, ".openclaw-crabbox-changed-gate.bundle"), bundle);
        }
        const scriptFile = path.join(root, name + "-command.sh");
        if (sourceFlags.length) {
          writeFileSync(scriptFile, remoteCommand);
        }
        const receiverArgs = sourceFlags.length
          ? [scriptFile, ...remoteArgs]
          : ["-c", remoteCommand, "receiver-script", ...remoteArgs];
        const terminator = [
          'const {spawn}=require("node:child_process");',
          `const closedPipes=${JSON.stringify(interrupt === "closed-pipes")};`,
          'const child=spawn("bash",process.argv.slice(1),{stdio:["inherit","pipe",closedPipes?"pipe":"inherit"]});',
          'if(process.env.PIPE_ERRORS)process.stdout.write("receiver-pid="+child.pid+"\\n");',
          'if(closedPipes)child.stderr.on("data",chunk=>process.stderr.write(chunk));',
          'let output="",sent=false; child.stdout.on("data",chunk=>{process.stdout.write(chunk);output+=chunk;if(!sent&&/payload-ready(?: \\d+)?\\n/.test(output)){sent=true;if(closedPipes){let closed=0;for(const stream of [child.stdout,child.stderr]){stream.once("close",()=>{if(++closed===2)child.kill("SIGTERM");});stream.destroy();}}else child.kill("SIGTERM");}});',
          'child.on("close",(code)=>process.exit(code??1));',
        ].join("");
        const result = runCommand(
          interrupt ? process.execPath : "bash",
          interrupt ? ["-e", terminator, "--", ...receiverArgs] : receiverArgs,
          {
            cwd: transport,
            timeout: 10_000,
            env: {
              ...env,
              GIT_CONFIG_COUNT: "2",
              GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
              GIT_CONFIG_VALUE_0: "https://github.com/openclaw/openclaw.git",
              GIT_CONFIG_KEY_1: "protocol.file.allow",
              GIT_CONFIG_VALUE_1: "always",
              ...extraEnv,
            },
          },
        );
        expect(result.error, failureDetail(result)).toBeUndefined();
        if (transport !== receiver && result.status === 0) {
          expect(readlinkSync(path.join(transport, ".git", "crabbox-artifact-root"))).toBe(
            realpathSync(receiver),
          );
          expect(existsSync(path.join(transport, "owner.txt"))).toBe(false);
        }
        return { receiver, result };
      };
      if (scenario === "unrelated-staging") {
        runSender();
        expect(
          existsSync(stagingScans),
          "normal completion must not inspect unrelated staging",
        ).toBe(false);
        return;
      }
      if (scenario === "native-sync") {
        writeFileSync(path.join(producer, "committed-only.txt"), "committed source\n");
        git(producer, ["add", "committed-only.txt"]);
        git(producer, ["commit", "-qm", "committed source"]);
        for (const args of [[], ["--sync-only"], ["--sync-only", "--", ...sourceArgv]]) {
          const sent = runSender("direct", ["run", "--provider", provider, ...args]);
          expect(sent.changed).toContain("committed-only.txt");
        }
        return;
      }
      if (scenario === "captured-base") {
        const sharedBase = git(producer, ["rev-parse", base + "^"]);
        git(producer, ["update-ref", "refs/remotes/origin/main", sharedBase]);
        writeFileSync(path.join(producer, "owner.txt"), "candidate change\n");
        git(producer, ["add", "owner.txt"]);
        git(producer, ["commit", "-qm", "candidate change"]);
        for (const [name, file] of [
          ["check", "scripts/check.mts"],
          ["changed", "scripts/check-changed.mjs"],
        ] as const) {
          const candidate = runSender("direct", [
            "run",
            "--provider",
            provider,
            "--",
            "node",
            file,
            "--base",
            base,
          ]);
          const imported = receive(`captured-base-${name}`, candidate);
          expect(imported.result.status, failureDetail(imported.result)).toBe(0);
          expect(JSON.parse(imported.result.stdout)).toEqual({ base, changed: ["owner.txt"] });
          expect(git(imported.receiver, ["rev-parse", "origin/main"])).toBe(base);
          expect(git(imported.receiver, ["rev-parse", "HEAD^"])).toBe(base);
        }
        expect(git(producer, ["rev-parse", "origin/main"])).toBe(sharedBase);
        expect(git(producer, ["diff", "--name-only", sharedBase, "HEAD"])).toContain("mode.sh");
        return;
      }
      if (scenario === "unpublished") {
        const committedFiles: Record<string, string> = {};
        if (provider === "blacksmith-testbox") {
          mkdirSync(path.join(producer, "committed"));
          for (let index = 0; index < 201; index++) {
            committedFiles[`committed/${index}.txt`] = `committed ${index}\n`;
          }
        }
        writeFiles(producer, committedFiles);
        writeFileSync(path.join(producer, "owner.txt"), "unpublished source\n");
        chmodSync(path.join(producer, "mode.sh"), 0o755);
        rmSync(path.join(producer, "deleted.txt"));
        git(producer, ["add", "-A"]);
        git(producer, ["commit", "-qm", "unpublished candidate"]);
        const source = git(producer, ["rev-parse", "HEAD"]);
        writeFileSync(path.join(producer, "owner.txt"), "dirty unpublished source\n");
        expect(runCommand("git", ["cat-file", "-e", source], { cwd: origin }).status).not.toBe(0);
        const payload = [
          'const {execFileSync}=require("node:child_process");',
          'const fs=require("node:fs");',
          'const git=(args)=>execFileSync("git",args,{encoding:"utf8"}).trim();',
          'console.log(JSON.stringify({head:git(["rev-parse","HEAD"]),parent:git(["rev-parse","HEAD^"]),owner:fs.readFileSync("owner.txt","utf8"),mode:fs.statSync("mode.sh").mode&0o777,deleted:fs.existsSync("deleted.txt")}));',
        ].join("");
        const index = readFileSync(path.join(producer, ".git", "index"));
        const status = git(producer, ["status", "--porcelain=v1"]);
        const sent = runSender("direct", [
          "run",
          "--provider",
          provider,
          "--",
          "node",
          "-e",
          payload,
        ]);
        const transport = readJson(env.OPENCLAW_FAKE_CRABBOX_NATIVE_SYNC_CAPTURE);
        if (provider === "blacksmith-testbox") {
          expect(transport).toMatchObject({ base: source, source, head: source });
          expect(transport.changed).toEqual([".openclaw-crabbox-changed-gate.bundle", "owner.txt"]);
        } else {
          expect(transport).toMatchObject({ base, source: base, head: base });
        }
        expect(transport.changed).not.toContain("unchanged.bin");
        const imported = receive("unpublished", sent);
        expect(imported.result.status, failureDetail(imported.result)).toBe(0);
        const observed = JSON.parse(imported.result.stdout);
        expect(observed).toMatchObject({
          parent: base,
          owner: "dirty unpublished source\n",
          mode: 0o755,
          deleted: false,
        });
        expect(observed.head).not.toBe(base);
        expect(observed.head).not.toBe(source);
        expect(imported.result.stderr).toContain(source);
        expect(git(imported.receiver, ["rev-parse", "HEAD"])).toBe(
          provider === "blacksmith-testbox" ? observed.head : base,
        );
        for (const [file, content] of Object.entries(committedFiles)) {
          expectFileText(imported.receiver, file, content);
        }
        expect(git(producer, ["rev-parse", "HEAD"])).toBe(source);
        expectFileText(producer, "owner.txt", "dirty unpublished source\n");
        expect(readFileSync(path.join(producer, ".git", "index"))).toEqual(index);
        expect(git(producer, ["status", "--porcelain=v1"])).toBe(status);
        return;
      }
      if (scenario === "native-git-lifetime") {
        const filterCanary = path.join(root, "receiver-filter-called");
        const configSelector = path.join(root, "receiver-config-selector");
        writeFileSync(configSelector, "");
        const template = path.join(root, "receiver-template");
        mkdirSync(path.join(template, "info"), { recursive: true });
        writeFileSync(
          path.join(template, "config"),
          Buffer.from('[remote "\xe9"]\nurl = https://example.invalid/unrelated\n', "latin1"),
        );
        writeFileSync(path.join(template, "info", "attributes"), "owner.txt -diff\n");
        const filterEnv = {
          GIT_CONFIG_COUNT: "4",
          GIT_CONFIG_KEY_2: "filter.receiver-probe.clean",
          GIT_CONFIG_VALUE_2: `touch ${shellQuote(filterCanary)}; cat`,
          GIT_CONFIG_KEY_3: "filter.receiver-probe.required",
          GIT_CONFIG_VALUE_3: "true",
          GIT_TEMPLATE_DIR: template,
          GIT_CONFIG: configSelector,
          RECEIVER_FILTER_CANARY: filterCanary,
        };
        const sourceAttributes = readFileSync(path.join(producer, ".gitattributes"), "utf8");
        const receiver = path.join(root, "native-reused");
        git(root, ["clone", "-q", `file://${origin}`, receiver]);
        const nativeGit = path.join(receiver, ".git");
        mkdirSync(path.join(nativeGit, "crabbox"));
        writeFileSync(path.join(nativeGit, "crabbox", "manifest"), "native sync receipt\n");
        const nativeStat = lstatSync(nativeGit);
        const nativeHead = git(receiver, ["rev-parse", "HEAD"]);
        const nativeIndex = readFileSync(path.join(nativeGit, "index"));
        const payload = [
          'const {execFileSync}=require("node:child_process");',
          'const fs=require("node:fs");',
          'const assert=require("node:assert/strict");',
          'if(process.env.RECEIVER_FILTER_CANARY)assert.equal(fs.existsSync(process.env.RECEIVER_FILTER_CANARY),false,"refresh must not run filters");',
          'if(process.env.RECEIVER_FILTER_CANARY)assert.equal(fs.readFileSync(".git/info/attributes","utf8"),"owner.txt -diff\\n");',
          'const git=(args)=>execFileSync("git",args,{encoding:"utf8"}).trim();',
          'assert.match(git(["check-attr","filter","--","owner.txt"]),/^owner\\.txt: filter:(?: (?:receiver-probe|with=equals))?$/);',
          'for(const file of ["owner.txt","unchanged.bin"]){',
          'const cached=git(["ls-files","--debug","--",file]);',
          'assert.match(cached,/mtime: [1-9][0-9]*:/,"source index mtime: "+file);',
          'assert.equal(Number(/size: ([0-9]+)/.exec(cached)?.[1]),fs.lstatSync(file).size,"source index size: "+file);',
          "}",
          'const status=git(["status","--porcelain","--untracked-files=all"]);',
          'fs.writeFileSync("payload-untracked.txt","probe\\n");',
          'let untracked;try{untracked=git(["status","--porcelain","--untracked-files=all"]);}finally{fs.unlinkSync("payload-untracked.txt");}',
          'console.log(JSON.stringify({head:git(["rev-parse","HEAD"]),parent:git(["rev-parse","HEAD^"]),owner:fs.readFileSync("owner.txt","utf8"),args:process.argv.slice(1),status,untracked}));',
        ].join("");
        for (const mode of ["direct", "shell", "script", "stdin"] as const) {
          const driver =
            mode === "direct" ? "" : mode === "shell" ? "with=equals" : "receiver-probe";
          writeFileSync(
            path.join(producer, ".gitattributes"),
            sourceAttributes + `owner.txt filter=${driver}\nunchanged.bin filter=${driver}\n`,
          );
          writeFileSync(path.join(producer, "owner.txt"), mode + " source\n");
          chmodSync(path.join(producer, "mode.sh"), mode === "direct" ? 0o755 : 0o644);
          if (mode === "shell") {
            rmSync(path.join(producer, "deleted.txt"));
          }
          if (mode === "script" || mode === "stdin") {
            writeFileSync(
              scriptInput,
              "#!/usr/bin/env bash\n#" + "x".repeat(140_000) + '\nexec "$@"\n',
            );
          }
          const command = ["node", "-e", payload, special];
          const args =
            mode === "direct"
              ? ["--", ...command]
              : mode === "shell"
                ? ["--shell", "--", command.map(shellQuote).join(" ")]
                : mode === "script"
                  ? ["--script", scriptInput, "--", ...command]
                  : ["--script-stdin", "--", ...command];
          const sent = runSender(mode, ["run", "--provider", provider, ...args]);
          if (mode === "script" || mode === "stdin") {
            expect(sent.remoteArgs).toEqual(command);
          }
          rmSync(filterCanary, { force: true });
          const imported = receive("native-reused", sent, {
            remoteArgs: sent.remoteArgs,
            extraEnv: {
              ...filterEnv,
              GIT_CONFIG_KEY_2: `filter.${driver}.clean`,
              GIT_CONFIG_KEY_3: `filter.${driver}.required`,
            },
          });
          expect(imported.result.status, failureDetail(imported.result)).toBe(0);
          expect(imported.result.stdout, mode + "\n" + failureDetail(imported.result)).toMatch(
            /^\{/u,
          );
          const observed = JSON.parse(imported.result.stdout);
          expect(observed).toMatchObject({
            parent: base,
            owner: mode + " source\n",
            args: [special],
            status: "",
            untracked: "?? payload-untracked.txt",
          });
          expect(observed.head).not.toBe(nativeHead);
          expect(lstatSync(path.join(receiver, "mode.sh")).mode & 0o100).toBe(
            mode === "direct" ? 0o100 : 0,
          );
          expect(existsSync(path.join(receiver, "deleted.txt"))).toBe(mode === "direct");
          if (mode === "stdin") {
            writeFileSync(
              path.join(template, "config"),
              Buffer.from('[filter "\xe9"]\nclean = cat\n', "latin1"),
            );
            const rejected = receive("native-reused", sent, {
              remoteArgs: sent.remoteArgs,
              extraEnv: { ...filterEnv, LC_ALL: "en_US.UTF-8" },
            });
            expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
            expect(rejected.result.stderr).toContain("unsupported non-UTF-8 Git filter metadata");
          }
          expect(
            lstatSync(nativeGit).ino,
            "native transport Git owner must survive source payloads",
          ).toBe(nativeStat.ino);
          expect(git(receiver, ["rev-parse", "HEAD"])).toBe(nativeHead);
          expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
          expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
          if (mode === "direct") {
            expect(git(receiver, ["rev-parse", "HEAD^{tree}"])).toBe(
              git(origin, ["rev-parse", "HEAD^{tree}"]),
            );
            const repeated = receive("native-reused", sent, { remoteArgs: sent.remoteArgs });
            expect(repeated.result.status, failureDetail(repeated.result)).toBe(0);
            expect(JSON.parse(repeated.result.stdout)).toEqual(observed);
            expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
            expect(git(receiver, ["rev-parse", "HEAD"])).toBe(nativeHead);
            expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
            expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
          }
          expect(
            readdirSync(receiver).filter((name) => name.startsWith(".openclaw-source-")),
          ).toEqual([]);
        }
        const exactBytes =
          '#!/usr/bin/env node\nprocess.stdout.write(require("node:fs").readFileSync(__filename));';
        writeFileSync(scriptInput, exactBytes);
        const noFinalNewline = runSender("script", [
          "run",
          "--provider",
          provider,
          "--script",
          scriptInput,
        ]);
        const exactScript = receive("native-reused", noFinalNewline);
        expect(exactScript.result.status, failureDetail(exactScript.result)).toBe(0);
        expect(exactScript.result.stdout).toBe(exactBytes);
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        const failing = runSender("shell", [
          "run",
          "--provider",
          provider,
          "--shell",
          "--",
          "exec node -e " + shellQuote(payload + "process.exit(37);"),
        ]);
        const failed = receive("native-reused", failing);
        expect(failed.result.status, failureDetail(failed.result)).toBe(37);
        expect(JSON.parse(failed.result.stdout).parent).toBe(base);
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
        expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
        const background = runSender("shell", [
          "run",
          "--provider",
          provider,
          "--shell",
          "--",
          "exec node -e " +
            shellQuote(
              [
                'const {spawn}=require("node:child_process");',
                'const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});',
                "console.log(child.pid);process.exit(0);",
              ].join(""),
            ),
        ]);
        const backgroundResult = receive("native-reused", background);
        expect(backgroundResult.result.status, failureDetail(backgroundResult.result)).toBe(0);
        expect(isProcessAlive(Number(backgroundResult.result.stdout.trim()))).toBe(false);
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        const terminated = runSender("shell", [
          "run",
          "--provider",
          provider,
          "--shell",
          "--",
          "exec node -e " +
            shellQuote(
              [
                'process.on("SIGTERM",()=>setTimeout(()=>{console.log("payload-closed");process.exit(0);},50));',
                'console.log("payload-ready");setInterval(()=>{},1000);',
              ].join(""),
            ),
        ]);
        const stopped = receive("native-reused", terminated, { interrupt: true });
        expect(stopped.result.status, failureDetail(stopped.result)).toBe(143);
        expect(stopped.result.stdout).toBe("payload-ready\npayload-closed\n");
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
        expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
        const ignoring = runSender("shell", [
          "run",
          "--provider",
          provider,
          "--shell",
          "--",
          "exec node -e " +
            shellQuote(
              'process.on("SIGTERM",()=>{});console.log("payload-ready");setInterval(()=>{},1000);',
            ),
        ]);
        const killed = receive("native-reused", ignoring, { interrupt: true });
        expect(killed.result.status, failureDetail(killed.result)).toBe(143);
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
        expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
        const pipeMonitor = path.join(root, "pipe-monitor.cjs");
        const pipeErrors = path.join(root, "pipe-errors.jsonl");
        writeFileSync(
          pipeMonitor,
          'process.on("uncaughtExceptionMonitor",error=>{if(error.code==="EPIPE")require("node:fs").appendFileSync(process.env.PIPE_ERRORS,JSON.stringify({pid:process.pid,code:error.code})+"\\n");});',
        );
        for (const closedPipes of [false, true]) {
          const quietTermination = runSender("shell", [
            "run",
            "--provider",
            provider,
            "--shell",
            "--",
            "exec node -e " +
              shellQuote(
                'process.on("SIGTERM",()=>process.exit(0));console.log("payload-ready "+process.pid);setInterval(()=>{},1000);',
              ),
          ]);
          const observed = receive("native-reused", quietTermination, {
            interrupt: closedPipes ? "closed-pipes" : true,
            extraEnv: { NODE_OPTIONS: `--require ${pipeMonitor}`, PIPE_ERRORS: pipeErrors },
          });
          const childPid = Number(/payload-ready (\d+)/u.exec(observed.result.stdout)?.[1]);
          const receiverPid = Number(/receiver-pid=(\d+)/u.exec(observed.result.stdout)?.[1]);
          const backups = readdirSync(receiver).filter((name) =>
            name.startsWith(".openclaw-source-"),
          );
          const head = runCommand("git", ["rev-parse", "HEAD"], { cwd: receiver });
          const index = path.join(nativeGit, "index");
          const manifest = path.join(nativeGit, "crabbox", "manifest");
          const pipeFacts = {
            closedPipes,
            receiverPid,
            receiverExit: observed.result.status,
            childGone: Number.isInteger(childPid) && childPid > 0 && !isProcessAlive(childPid),
            gitInodeRestored: existsSync(nativeGit) && lstatSync(nativeGit).ino === nativeStat.ino,
            gitHeadRestored: head.status === 0 && head.stdout.trim() === nativeHead,
            gitIndexRestored: existsSync(index) && readFileSync(index).equals(nativeIndex),
            gitMetadataRestored:
              existsSync(manifest) && readFileSync(manifest, "utf8") === "native sync receipt\n",
            gitDirectoryPresent: existsSync(nativeGit),
            gitMetadataPresent: existsSync(path.join(nativeGit, "crabbox")),
            nativeBackupPresent: backups.some((name) =>
              existsSync(path.join(receiver, name, "native-git")),
            ),
            backupGone: backups.length === 0,
            pipeErrors: existsSync(pipeErrors)
              ? readFileSync(pipeErrors, "utf8")
                  .trim()
                  .split("\n")
                  .map((line) => JSON.parse(line))
                  .filter((error) => error.pid === receiverPid)
              : [],
          };
          try {
            expect(pipeFacts).toMatchObject({
              receiverExit: 143,
              childGone: true,
              gitInodeRestored: true,
              gitHeadRestored: true,
              gitIndexRestored: true,
              gitMetadataRestored: true,
              backupGone: true,
              pipeErrors: [],
            });
          } finally {
            if (Number.isInteger(childPid) && childPid > 0 && isProcessAlive(childPid)) {
              process.kill(childPid, "SIGKILL");
            }
          }
        }
        const installer = ".github/actions/setup-node-env/install-dependencies.sh";
        mkdirSync(path.dirname(path.join(producer, installer)), { recursive: true });
        writeFileSync(
          path.join(producer, installer),
          "#!/bin/bash\nprintf 'installer drift\\n' > owner.txt\n",
        );
        git(producer, ["add", "-f", "pnpm-lock.yaml"]);
        const rejected = receive("native-reused", runSender());
        expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
        expect(rejected.result.stdout).toBe("");
        expect(rejected.result.stderr).toContain("source bytes mismatch: owner.txt");
        expect(lstatSync(nativeGit).ino).toBe(nativeStat.ino);
        expect(readFileSync(path.join(nativeGit, "index"))).toEqual(nativeIndex);
        expectFileText(nativeGit, "crabbox/manifest", "native sync receipt\n");
        return;
      }
      if (scenario === "unchanged") {
        expect(git(producer, ["ls-files", "--stage", "--", "mode.sh"])).toMatch(/^100755 /u);
        const sent = runSender();
        const first = receive("reused", sent);
        expect(first.result.status, failureDetail(first.result)).toBe(0);
        expect(git(first.receiver, ["rev-parse", "--is-shallow-repository"])).toBe(
          provider === "aws" ? "false" : "true",
        );
        const capturedMode = git(first.receiver, ["ls-tree", "HEAD", "--", "mode.sh"]);
        expect(capturedMode).toMatch(/^100755 blob /u);
        const retained = ["unchanged.bin", "alias", "directory-alias"].map((file) => ({
          file,
          stat: lstatSync(path.join(first.receiver, file)),
        }));
        linkSync(path.join(first.receiver, "unchanged.bin"), path.join(root, "retained-inode"));
        writeFileSync(path.join(first.receiver, "owner.txt"), "stale physical bytes\n");
        chmodSync(path.join(first.receiver, "mode.sh"), 0o644);
        rmSync(path.join(first.receiver, "raw-crlf.txt"));
        symlinkSync(deletionReferent, path.join(first.receiver, "raw-crlf.txt"), "dir");
        const reused = receive("reused", sent, { source: path.join(root, "unavailable-origin") });
        expect(reused.result.status, failureDetail(reused.result)).toBe(0);
        expect(reused.result.stdout).toBe("transport fixture reached\n");
        expect(git(reused.receiver, ["rev-parse", "origin/main"])).toBe(base);
        expect(git(reused.receiver, ["rev-parse", provider === "aws" ? "HEAD" : "HEAD^"])).toBe(
          base,
        );
        expect(existsSync(path.join(reused.receiver, ".git/objects/info/alternates"))).toBe(false);
        expect(git(reused.receiver, ["ls-tree", "HEAD", "--", "mode.sh"])).toBe(capturedMode);
        for (const { file, stat } of retained) {
          const current = lstatSync(path.join(reused.receiver, file));
          expect({ dev: current.dev, ino: current.ino, mtimeMs: current.mtimeMs }, file).toEqual({
            dev: stat.dev,
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
          });
        }
        for (const file of ["owner.txt", "raw-crlf.txt"]) {
          expect(lstatSync(path.join(reused.receiver, file)).isFile()).toBe(true);
          expectFileBytes(reused.receiver, file, readFileSync(path.join(producer, file)));
        }
        expect(lstatSync(path.join(reused.receiver, "mode.sh")).mode & 0o100).toBe(0o100);
        expectFileText(deletionReferent, "canary.txt", "private referent\n");
        git(reused.receiver, ["fsck", "--connectivity-only", "--no-dangling"]);
        return;
      }
      if (installsDependencies) {
        const installOwner = ".github/actions/setup-node-env/install-dependencies.sh";
        const ownerPath = path.join(repoRoot, installOwner);
        const action: { runs: { steps: Array<{ name?: string; run?: string }> } } = parse(
          readFileSync(path.join(repoRoot, ".github/actions/setup-node-env/action.yml"), "utf8"),
        );
        const installStep = action.runs.steps.find((step) => step.name === "Install dependencies");
        if (!installStep?.run) {
          throw new Error("Missing canonical install recipe");
        }
        const installer: string = existsSync(ownerPath)
          ? readFileSync(ownerPath, "utf8")
          : "#!/usr/bin/env bash\n" + installStep.run;
        const { packageManager }: { packageManager: string } = readJson(
          path.join(repoRoot, "package.json"),
        );
        const { environment } = pnpmLockfileDocuments(
          readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8"),
        );
        const dependencyRoot =
          preparedDependencyRoot ?? dependencyTempDirs.make("openclaw-capsule-dependencies-");
        const hydratedSource = path.join(dependencyRoot, "a");
        const selectedSource = path.join(dependencyRoot, "b");
        const dependencyBin = path.join(dependencyRoot, "bin");
        mkdirSync(dependencyBin, { recursive: true });
        const dependencyEnv = {
          ...env,
          CI: "true",
          PATH: [dependencyBin, path.dirname(nodeExecPath), env.PATH].join(path.delimiter),
          COREPACK_HOME: path.join(dependencyRoot, "corepack"),
          PNPM_CONFIG_STORE_DIR: path.join(dependencyRoot, "store"),
          PNPM_CONFIG_CACHE_DIR: path.join(dependencyRoot, "cache"),
        };
        const rootManifest = {
          name: "capsule-dependency-fixture",
          private: true,
          packageManager,
          scripts: { "pnpm-path": "node -p process.env.npm_execpath" },
        };
        const consumerManifest = (graph: "a" | "b") => ({
          name: "capsule-dependency-consumer",
          private: true,
          dependencies: { "capsule-proof-dep": "file:../../fixture-deps/" + graph },
        });
        const writeDependencySource = (directory: string, graph: "a" | "b") => {
          for (const version of ["a", "b"]) {
            const dependency = path.join(directory, "fixture-deps", version);
            mkdirSync(dependency, { recursive: true });
            writeJson(path.join(dependency, "package.json"), {
              name: "capsule-proof-dep",
              version: version === "a" ? "1.0.0" : "2.0.0",
              main: "index.cjs",
            });
            writeFileSync(
              path.join(dependency, "index.cjs"),
              "module.exports = 'graph-" + version + "';\n",
            );
          }
          writeJson(path.join(directory, "package.json"), rootManifest);
          mkdirSync(path.join(directory, "packages/consumer"), { recursive: true });
          writeJson(
            path.join(directory, "packages/consumer/package.json"),
            consumerManifest(graph),
          );
          writeFileSync(path.join(directory, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
          if (environment !== null) {
            writeFileSync(
              path.join(directory, "pnpm-lock.yaml"),
              "---\n" + environment + "\n---\n",
            );
          }
          mkdirSync(path.join(directory, ".capsule-proof"), { recursive: true });
          writeFileSync(
            path.join(directory, ".gitignore"),
            readFileSync(path.join(origin, ".gitignore"), "utf8") +
              "\nnode_modules/\n.capsule-proof/\n",
          );
        };
        if (!preparedDependencyRoot) {
          copyFileSync(
            nodeExecPath,
            path.join(dependencyBin, "node"),
            fsConstants.COPYFILE_FICLONE,
          );
          const nodeLibraryDirectory = path.resolve(
            path.dirname(realpathSync(nodeExecPath)),
            "../lib",
          );
          if (existsSync(nodeLibraryDirectory)) {
            symlinkSync(nodeLibraryDirectory, path.join(dependencyRoot, "lib"), "dir");
          }
          writeDependencySource(hydratedSource, "a");
          writeDependencySource(selectedSource, "b");
        }
        const pnpm = resolvePinnedFixturePnpm(hydratedSource, nodeExecPath);
        writeShellCommand(
          path.join(dependencyBin, "pnpm"),
          `exec ${[pnpm.command, ...pnpm.args].map(shellQuote).join(" ")} "$@"`,
        );
        const runPnpm = (directory: string, args: string[]) => {
          const result = runCommand(pnpm.command, [...pnpm.args, ...args], {
            cwd: directory,
            env: dependencyEnv,
          });
          expect(result.error, failureDetail(result)).toBeUndefined();
          expect(result.status, failureDetail(result)).toBe(0);
          expect(result.stderr).not.toContain("ERR_PNPM_BAD_CONFIG_DEP");
          return result;
        };
        if (!preparedDependencyRoot) {
          const version = runPnpm(hydratedSource, ["--version"]);
          expect("pnpm@" + version.stdout.trim()).toBe(packageManager.split("+")[0]);
          runPnpm(hydratedSource, ["install", "--lockfile-only"]);
          runPnpm(hydratedSource, ["install", "--frozen-lockfile"]);
          runPnpm(selectedSource, ["install", "--lockfile-only"]);
          preparedDependencyRoot = dependencyRoot;
        }
        const copyOptions = { recursive: true, verbatimSymlinks: true };
        cpSync(selectedSource, producer, copyOptions);
        mkdirSync(path.dirname(path.join(producer, installOwner)), { recursive: true });
        writeFileSync(
          path.join(producer, installOwner),
          'test "${PNPM_CONFIG_FROZEN_LOCKFILE:-}" = true || exit 73\n' + installer,
        );
        writeFileSync(
          path.join(producer, sourceCommand),
          [
            'import fs from "node:fs";',
            'import { createRequire } from "node:module";',
            'const actual = createRequire(new URL("../packages/consumer/package.json", import.meta.url))("capsule-proof-dep");',
            'if (actual !== "graph-b") throw new Error("capsule dependency mismatch: " + actual);',
            'fs.writeFileSync(".capsule-proof/payload", actual);',
            'process.stdout.write("capsule graph-b\\n");',
          ].join("\n") + "\n",
        );
        if (scenario === "frozen") {
          writeJson(path.join(producer, "packages/consumer/package.json"), consumerManifest("a"));
        } else if (scenario.startsWith("lifecycle")) {
          const mutation =
            scenario === "lifecycle-staged-extra"
              ? [
                  'import fs from "node:fs";',
                  'import { execFileSync } from "node:child_process";',
                  'fs.writeFileSync("lifecycle-extra.mjs", "export const lifecycleExtra = true;\\n");',
                  'execFileSync("git", ["add", "--", "lifecycle-extra.mjs"]);',
                  'fs.writeFileSync(".capsule-proof/lifecycle", "staged-extra");',
                ]
              : scenario === "lifecycle-base-ref"
                ? [
                    'import fs from "node:fs";',
                    'import { execFileSync } from "node:child_process";',
                    'const git = (args) => execFileSync("git", args, { encoding: "utf8" });',
                    'const before = git(["rev-parse", "refs/remotes/origin/main"]).trim();',
                    'const head = git(["rev-parse", "HEAD"]).trim();',
                    'const indexBefore = git(["ls-files", "--stage", "-v", "-z"]);',
                    'execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);',
                    'const after = git(["rev-parse", "refs/remotes/origin/main"]).trim();',
                    'const indexAfter = git(["ls-files", "--stage", "-v", "-z"]);',
                    'fs.writeFileSync(".capsule-proof/lifecycle", JSON.stringify({ before, head, after, indexBefore, indexAfter }));',
                  ]
                : [
                    'import fs from "node:fs";',
                    'fs.writeFileSync(".capsule-proof/lifecycle", "ran");',
                    'fs.writeFileSync("owner.txt", "lifecycle source drift\\n");',
                  ];
          writeFileSync(
            path.join(producer, "scripts/postinstall-bundled-plugins.mjs"),
            mutation.join("\n") + "\n",
          );
          for (const file of [
            "check-install-dependency-ownership.mjs",
            "preinstall-package-manager-warning.mjs",
            "prepare-git-hooks.mjs",
          ]) {
            writeFileSync(path.join(producer, "scripts", file), "");
          }
          writeJson(path.join(producer, "package.json"), {
            ...rootManifest,
            scripts: {
              "pnpm:devPreinstall": "node scripts/check-install-dependency-ownership.mjs",
              preinstall: "node scripts/preinstall-package-manager-warning.mjs",
              postinstall: "node scripts/postinstall-bundled-plugins.mjs",
              prepare: "node scripts/prepare-git-hooks.mjs",
            },
          });
        }
        const selectedOwner = readFileSync(path.join(producer, "owner.txt"), "utf8");
        const frozen = runSender();
        let preparedGraph = "";
        const imported = receive("dependency-" + scenario, frozen, {
          extraEnv: { ...dependencyEnv, COREPACK_ENABLE_NETWORK: "0" },
          prepareReceiver: (receiver) => {
            cpSync(hydratedSource, receiver, copyOptions);
            const probe = runCommand(
              process.execPath,
              [
                "-e",
                'const dependency = require("node:module").createRequire(process.cwd() + "/packages/consumer/package.json"); process.stdout.write(JSON.stringify({ graph: dependency("capsule-proof-dep"), file: dependency.resolve("capsule-proof-dep") }))',
              ],
              { cwd: receiver, env: dependencyEnv },
            );
            expect(probe.error, failureDetail(probe)).toBeUndefined();
            expect(probe.status, failureDetail(probe)).toBe(0);
            const prepared: { graph: string; file: string } = JSON.parse(probe.stdout);
            preparedGraph = prepared.graph;
            expect(prepared.file.startsWith(receiver + path.sep)).toBe(true);
          },
        });
        expect(preparedGraph).toBe("graph-a");
        expect(imported.result.stderr).toContain(
          path.join(realpathSync(dependencyBin), "node") + "\n",
        );
        const payload = path.join(imported.receiver, ".capsule-proof/payload");
        if (scenario === "graph") {
          expect(imported.result.status, failureDetail(imported.result)).toBe(0);
          expect(imported.result.stdout).toBe("capsule graph-b\n");
          expect(readFileSync(payload, "utf8")).toBe("graph-b");
          expect(imported.result.stderr).toContain("[crabbox] verified source=");
        } else {
          if (scenario === "lifecycle-staged-extra" || scenario === "lifecycle-base-ref") {
            expectFileText(imported.receiver, "owner.txt", selectedOwner);
            const lifecycle = readFileSync(
              path.join(imported.receiver, ".capsule-proof/lifecycle"),
              "utf8",
            );
            if (scenario === "lifecycle-staged-extra") {
              expect(lifecycle).toBe("staged-extra");
              expectFileText(
                imported.receiver,
                "lifecycle-extra.mjs",
                "export const lifecycleExtra = true;\n",
              );
              expect(git(imported.receiver, ["diff", "--cached", "--name-only"])).toBe(
                "lifecycle-extra.mjs",
              );
            } else {
              const mutation: {
                before: string;
                head: string;
                after: string;
                indexBefore: string;
                indexAfter: string;
              } = JSON.parse(lifecycle);
              expect(mutation.before).not.toBe(mutation.head);
              expect(mutation.after).toBe(mutation.head);
              expect(git(imported.receiver, ["rev-parse", "refs/remotes/origin/main"])).toBe(
                mutation.head,
              );
              expect(mutation.indexAfter).toBe(mutation.indexBefore);
              expect(git(imported.receiver, ["ls-files", "--others", "--exclude-standard"])).toBe(
                "",
              );
            }
          }
          expect(imported.result.status, failureDetail(imported.result)).toBe(2);
          expect(existsSync(payload)).toBe(false);
          expect(imported.result.stderr).not.toContain("[crabbox] verified source=");
          if (scenario === "frozen") {
            expect(imported.result.stdout + imported.result.stderr).toContain(
              'Cannot install with "frozen-lockfile"',
            );
            expect(imported.result.stdout + imported.result.stderr).toContain(
              'importers["packages/consumer"]',
            );
            expect(imported.result.stderr).toContain(
              "selected-source frozen install failed; payload was not run",
            );
          } else if (scenario === "lifecycle") {
            expectFileText(imported.receiver, ".capsule-proof/lifecycle", "ran");
            expectFileText(imported.receiver, "owner.txt", "lifecycle source drift\n");
            expect(imported.result.stderr).toContain("source bytes mismatch: owner.txt");
          } else {
            expect(imported.result.stderr).toContain(
              scenario === "lifecycle-staged-extra"
                ? "source index mismatch"
                : "source comparison ref mismatch: refs/remotes/origin/main",
            );
          }
        }
        return;
      }
      if (scenario === "arbitrary") {
        for (const [name, args] of [
          ["node", ["node", sourceCommand, special]],
          ["bash", ["bash", "-c", 'exec node "$1" "$2"', "fixture", sourceCommand, special]],
        ] as const) {
          const sent = runSender("direct", ["run", "--provider", provider, "--", ...args]);
          const argvPath = path.join(root, `${name}-argv.json`);
          const gitPath = path.join(root, `${name}-git.json`);
          const accepted = receive(name, sent, {
            extraEnv: { TRANSPORT_FIXTURE_ARGV: argvPath, TRANSPORT_FIXTURE_GIT: gitPath },
            nativeSeed: false,
          });
          expect(accepted.result.status, failureDetail(accepted.result)).toBe(0);
          expect(accepted.result.stdout).toBe("transport fixture reached\n");
          expect(readJson(argvPath)).toEqual([special]);
          expect(readJson(gitPath)).toMatchObject({
            tree: git(producer, ["rev-parse", "HEAD^{tree}"]),
            status: "",
          });
          expect(existsSync(path.join(accepted.receiver, "injected"))).toBe(false);
          expect(existsSync(path.join(accepted.receiver, ".git"))).toBe(false);
          const rejected = receive(
            `${name}-missing`,
            { ...sent, bundle: undefined },
            { nativeSeed: false },
          );
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stdout).toBe("");
          expect(existsSync(path.join(rejected.receiver, ".git"))).toBe(false);
        }
        return;
      }
      const empty = runSender();
      expect(empty.bundle.length).toBeGreaterThan(0);
      const unchangedRun = receive("unchanged", empty);
      expect(unchangedRun.result.status, failureDetail(unchangedRun.result)).toBe(0);
      expect(git(unchangedRun.receiver, ["rev-parse", "HEAD^{tree}"])).toBe(
        git(origin, ["rev-parse", "HEAD^{tree}"]),
      );

      if (provider === "aws" && !shallow) {
        const policy = "sync:\n  exclude:\n    - private-canary.txt\n";
        const invocationLog = path.join(root, "policy-invocations.jsonl");
        const runWithPolicy = (config: string) => {
          rmSync(capturedBundle, { force: true });
          writeFileSync(invocationLog, "");
          return runCommand(
            process.execPath,
            [fixtureWrapper, "run", "--provider", provider, "--", "node", sourceCommand],
            {
              env: {
                ...env,
                CRABBOX_CONFIG: config,
                OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: invocationLog,
              },
              timeout: 10_000,
            },
          );
        };
        const expectPolicyRefusal = (result: ReturnType<typeof runCommand>) => {
          expectRejectedBeforeUpload(result);
          expect(
            readInvocations(invocationLog).filter(
              (args) => args[0] === "run" && args[1] !== "--help",
            ),
          ).toEqual([]);
          expectOnlySourceMirror(path.join(root, "sync"), producer);
        };
        for (const [kind, location] of [
          ["leaf", "external"],
          ["leaf", "internal"],
          ["ancestor", "external"],
          ["ancestor", "internal"],
        ] as const) {
          const target = path.join(
            location === "internal" ? producer : root,
            `${kind}-${location}-target.ignored`,
          );
          const policyAlias = path.join(producer, `${kind}-${location}-policy.ignored`);
          const config = path.join(policyAlias, "config.yaml");
          mkdirSync(target);
          writeFileSync(path.join(target, "config.yaml"), policy);
          if (kind === "leaf") {
            mkdirSync(policyAlias);
            symlinkSync(path.join(target, "config.yaml"), config);
          } else {
            symlinkSync(target, policyAlias, "dir");
          }
          try {
            const rejected = runWithPolicy(config);
            expectPolicyRefusal(rejected);
            expect(rejected.stderr).toContain("repository policy");
            expect(rejected.stderr).toContain(path.relative(producer, config));
            expect(readInvocations(invocationLog).some((args) => args[0] === "sync-plan")).toBe(
              false,
            );
            expect(lstatSync(kind === "leaf" ? config : policyAlias).isSymbolicLink()).toBe(true);
            expectFileText(target, "config.yaml", policy);
          } finally {
            rmSync(policyAlias, { recursive: true, force: true });
            rmSync(target, { recursive: true, force: true });
          }
        }
        const directoryPolicy = path.join(producer, "directory-policy.ignored");
        mkdirSync(directoryPolicy);
        try {
          const rejected = runWithPolicy(directoryPolicy);
          expectPolicyRefusal(rejected);
          expect(rejected.stderr).toContain("non-regular repository policy");
          expect(readInvocations(invocationLog).some((args) => args[0] === "sync-plan")).toBe(
            false,
          );
          expect(lstatSync(directoryPolicy).isDirectory()).toBe(true);
        } finally {
          rmSync(directoryPolicy, { recursive: true });
        }
        const missing = runWithPolicy(path.join(producer, "missing-policy.ignored/config.yaml"));
        const missingRun = expectSuccessfulWrapperRun(missing);
        expect(existsSync(capturedBundle)).toBe(true);
        expect(readInvocations(invocationLog).some((args) => args[0] === "sync-plan")).toBe(true);
        expectIdleSourceMirror(missingRun.output.cwd, producer, path.join(root, "sync"));

        const regularPath = path.join(producer, "fixture-policy.yaml");
        writeFileSync(regularPath, policy);
        try {
          const regular = expectSuccessfulWrapperRun(runWithPolicy(regularPath));
          const retained = receive("regular-policy", {
            ...regular,
            bundle: readFileSync(capturedBundle),
          });
          expect(retained.result.status, failureDetail(retained.result)).toBe(0);
          expectFileText(retained.receiver, "fixture-policy.yaml", policy);
          expectIdleSourceMirror(regular.output.cwd, producer, path.join(root, "sync"));
        } finally {
          rmSync(regularPath);
        }
        const ignoredPath = path.join(producer, "runtime-policy.ignored");
        writeFileSync(ignoredPath, policy);
        try {
          const excluded = runWithPolicy(ignoredPath);
          expectPolicyRefusal(excluded);
          expect(excluded.stderr).toContain("excluded repository runtime configuration");
          expect(readInvocations(invocationLog).some((args) => args[0] === "sync-plan")).toBe(true);
          expect(readFileSync(ignoredPath, "utf8")).toBe(policy);
        } finally {
          rmSync(ignoredPath);
        }
      }

      writeFileSync(path.join(producer, "owner.txt"), "committed\n");
      git(producer, ["add", "owner.txt"]);
      writeFileSync(path.join(producer, "committed-only.txt"), "committed source\n");
      git(producer, ["add", "committed-only.txt"]);
      if (replacedHistory) {
        rmSync(path.join(producer, "removed-kind.ignored"));
        mkdirSync(path.join(producer, "removed-kind.ignored"));
        writeFileSync(
          path.join(producer, "removed-kind.ignored", "owned.txt"),
          "new directory kind\n",
        );
        git(producer, ["add", "-A", "-f", "removed-kind.ignored"]);
      }
      for (const file of [...deletedOwned.slice(0, 2), deletedOwned[3]!, retainedPrivate[0]!]) {
        mkdirSync(path.dirname(path.join(producer, file)), { recursive: true });
        writeFileSync(path.join(producer, file), "branch-owned source\n");
        git(producer, ["add", "-f", file]);
      }
      git(producer, ["commit", "-qm", "committed change"]);
      if (replacedHistory) {
        rmSync(path.join(producer, "removed-kind.ignored"), { recursive: true });
      }
      writeFileSync(path.join(producer, deletedOwned[2]!), "new staged ignored source\n");
      git(producer, ["add", "-f", deletedOwned[2]!]);
      for (const file of [...deletedOwned, retainedPrivate[0]!]) {
        rmSync(path.join(producer, file));
      }
      git(producer, ["add", "-u", "staged-deleted.ignored"]);
      writeFiles(producer, { "owner.txt": "unstaged\n", "untracked.txt": "untracked\n" });
      mkdirSync(path.join(producer, "restored"));
      writeFileSync(path.join(producer, "restored", "old.txt"), restored);
      rmSync(path.join(producer, "deleted.txt"));
      renameSync(path.join(producer, "rename-before.txt"), path.join(producer, "renamed.txt"));
      chmodSync(path.join(producer, "mode.sh"), 0o755);
      writeFiles(producer, {
        "tracked.ignored": "changed tracked ignored\r\n",
        "reincluded.ignored": "changed reincluded\r\n",
        "raw-crlf.txt": "raw bytes\r\nsecond line\r\n",
      });
      writeFileSync(
        path.join(producer, "dirty.bin"),
        Buffer.concat(
          Array.from({ length: 12288 }, (_, index) =>
            createHash("sha256").update(`dirty-${index}`).digest(),
          ),
        ),
      );
      writeFileSync(path.join(producer, "staged.ignored"), "new ignored staged\r\n");
      git(producer, ["add", "-f", "staged.ignored"]);
      const external = path.join(root, "external");
      mkdirSync(external);
      writeFiles(external, {
        "canary.txt": "external referent must stay local\n",
        "kept.txt": "shadowed tracked referent must stay local\n",
      });
      rmSync(path.join(producer, "source-dir"), { recursive: true });
      symlinkSync(external, path.join(producer, "source-dir"), "dir");
      rmSync(path.join(producer, "directory-alias"));
      symlinkSync(external, path.join(producer, "directory-alias"), "dir");
      rmSync(path.join(producer, "alias"));
      symlinkSync(Buffer.from([46, 47, 255, 10]), path.join(producer, "alias"));
      const privatePaths = [
        "private-canary.txt",
        "global-canary.txt",
        "info-canary.txt",
        "secret.ignored",
      ];
      writeFileSync(path.join(producer, ".git", "info", "exclude"), "info-canary.txt\n");
      mkdirSync(home, { recursive: true });
      const globalExclude = path.join(home, "git-exclude");
      const localExcludes =
        provider === "aws" && !shallow
          ? "relative"
          : provider === "blacksmith-testbox" && shallow
            ? "empty"
            : "";
      writeFileSync(globalExclude, "global-canary.txt\n" + (localExcludes ? "keep.txt\n" : ""));
      writeFileSync(path.join(home, ".gitconfig"), `[core]\n excludesFile = ${globalExclude}\n`);
      env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig");
      if (localExcludes) {
        writeFileSync(path.join(producer, "keep.txt"), "eligible under the local override\n");
        const policy = path.join(root, "local-exclude-policy");
        writeFileSync(policy, "global-canary.txt\n");
        symlinkSync(policy, path.join(producer, "exclusion-policy"));
        writeFileSync(
          path.join(producer, ".git", "info", "exclude"),
          "info-canary.txt\nexclusion-policy\nglobal-canary.txt\n",
        );
        git(producer, [
          "config",
          "--local",
          "core.excludesFile",
          localExcludes === "empty" ? "" : "exclusion-policy",
        ]);
      }
      for (const file of privatePaths) {
        writeFileSync(path.join(producer, file), "private fixture canary\n");
      }
      git(producer, ["add", "mode.sh", "rename-before.txt", "renamed.txt"]);
      const sparse = provider === "blacksmith-testbox";
      if (sparse) {
        git(producer, ["sparse-checkout", "set", "--no-cone", "/*", "!/sparse-only/"]);
        expect(existsSync(path.join(producer, hiddenPath))).toBe(false);
      }
      const headBefore = git(producer, ["rev-parse", "HEAD"]);
      const indexBefore = readFileSync(path.join(producer, ".git", "index"));
      const statusBefore = git(producer, ["status", "--porcelain=v1"]);
      const shallowBefore = shallow
        ? readFileSync(path.join(producer, ".git", "shallow"))
        : undefined;
      const selected = git(producer, [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ])
        .split("\0")
        .filter((file) => file && !privatePaths.includes(file) && file !== "source-dir/kept.txt")
        .filter((file) => {
          try {
            return !lstatSync(path.join(producer, file)).isDirectory();
          } catch {
            return false;
          }
        });
      const sourceManifest = (directory: string, files: string[]) =>
        [...new Set(files)].toSorted().map((file): [string, string, string] => {
          const fullPath = path.join(directory, file);
          const stat = lstatSync(fullPath);
          const symlink = stat.isSymbolicLink();
          return [
            file,
            symlink ? "120000" : stat.mode & 0o100 ? "100755" : "100644",
            createHash("sha256")
              .update(
                symlink ? readlinkSync(fullPath, { encoding: "buffer" }) : readFileSync(fullPath),
              )
              .digest("hex"),
          ];
        });
      const expectedManifest = sourceManifest(producer, selected);
      if (sparse) {
        expectedManifest.push(...sourceManifest(origin, [hiddenPath]));
      }
      expectedManifest.sort((left, right) => left[0].localeCompare(right[0]));
      const candidate = runSender();
      expect(candidate.stderr).toContain(
        provider === "aws" && !shallow ? "source mirror cold:" : "source mirror warm:",
      );
      if (provider === "blacksmith-testbox") {
        expect(candidate.changed).toEqual(
          expect.arrayContaining([
            "owner.txt",
            "deleted.txt",
            "rename-before.txt",
            "renamed.txt",
            "staged.ignored",
            "untracked.txt",
          ]),
        );
        expect(candidate.changed).not.toContain("committed-only.txt");
        expect(candidate.changed).not.toContain("unchanged.bin");
        for (const file of privatePaths) {
          expect(candidate.changed).not.toContain(file);
        }
      }
      expect(candidate.bundle.length).toBeGreaterThan(256 * 1024);
      expect(candidate.bundle.length).toBeLessThan(512 * 1024);
      expect(git(producer, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(readFileSync(path.join(producer, ".git", "index"))).toEqual(indexBefore);
      expect(git(producer, ["status", "--porcelain=v1"])).toBe(statusBefore);
      expect(
        shallow
          ? readFileSync(path.join(producer, ".git", "shallow"))
          : existsSync(path.join(producer, ".git", "shallow")),
      ).toEqual(shallowBefore ?? false);

      if (scenario === "prepared-partial") {
        const missingBlob = git(origin, ["rev-parse", `${base}:unchanged.bin`]);
        const preparePartialReceiver = (receiver: string) => {
          rmSync(receiver, { recursive: true, force: true });
          git(root, [
            "clone",
            "-q",
            "--filter=blob:none",
            "--no-checkout",
            `file://${origin}`,
            receiver,
          ]);
          for (const entry of readdirSync(origin)) {
            if (entry === ".git") {
              continue;
            }
            cpSync(path.join(origin, entry), path.join(receiver, entry), {
              recursive: true,
              verbatimSymlinks: true,
            });
          }
          git(receiver, ["remote", "set-url", "origin", `file://${root}/unavailable-promisor`]);
          const missing = runCommand("git", ["cat-file", "-e", missingBlob], {
            cwd: receiver,
            env: { ...env, GIT_NO_LAZY_FETCH: "1" },
          });
          expect(missing.status, failureDetail(missing)).not.toBe(0);
          expect(git(receiver, ["rev-parse", "--is-shallow-repository"])).toBe("false");
          expect(git(receiver, ["rev-parse", "refs/remotes/origin/main"])).toBe(base);
        };
        const importedPartial = receive("prepared-partial", candidate, {
          prepareReceiver: preparePartialReceiver,
        });
        expect(importedPartial.result.status, failureDetail(importedPartial.result)).toBe(0);
        expect(importedPartial.result.stdout).toBe("transport fixture reached\n");
        expect(git(importedPartial.receiver, ["rev-parse", "HEAD^"])).toBe(base);
        expect(git(importedPartial.receiver, ["rev-parse", "refs/remotes/origin/main"])).toBe(base);
        const importedBlob = runCommand("git", ["cat-file", "-e", missingBlob], {
          cwd: importedPartial.receiver,
          env: { ...env, GIT_NO_LAZY_FETCH: "1" },
        });
        expect(importedBlob.status, failureDetail(importedBlob)).toBe(0);
        expectFileBytes(importedPartial.receiver, "unchanged.bin", unchanged);
        git(importedPartial.receiver, ["fsck", "--connectivity-only", "--no-dangling"]);

        for (const condition of ["missing", "mismatched"] as const) {
          const rejected = receive(`prepared-partial-${condition}`, candidate, {
            source: path.join(root, "unavailable-canonical"),
            prepareReceiver: (receiver) => {
              preparePartialReceiver(receiver);
              if (condition === "missing") {
                git(receiver, ["update-ref", "-d", "refs/remotes/origin/main"]);
              } else {
                git(receiver, ["update-ref", "refs/remotes/origin/main", `${base}^`]);
              }
            },
          });
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stdout).not.toContain("transport fixture reached");
          expect(
            readdirSync(rejected.receiver).filter((file) => file.startsWith(".openclaw-source-")),
          ).toEqual([]);
        }
        return;
      }

      const newerFiles = [
        "newer-source.txt",
        "newer-source-link",
        "newer-directory/owned.txt",
        "newer-directory/.gitignore",
        "newer-directory/hidden/.gitignore",
        "newer-directory/hidden/generated.js",
      ];
      const newerCaches = [
        "newer-directory/cache.ignored",
        "newer-directory/changed-cache.ignored",
        "newer-directory/.cache.ignored/.gitignore",
        "newer-directory/.changed-cache.ignored/.gitignore",
        "newer-directory/.untracked-cache.ignored/.gitignore",
      ];
      const prepareNewerReceiver = (receiver: string) => {
        writeFileSync(path.join(receiver, newerFiles[0]!), "newer workflow source\n");
        symlinkSync("newer-source.txt", path.join(receiver, newerFiles[1]!));
        mkdirSync(path.join(receiver, "newer-directory"));
        writeFileSync(path.join(receiver, newerFiles[2]!), "newer nested source\n");
        mkdirSync(path.join(receiver, "newer-directory/hidden"));
        writeFileSync(path.join(receiver, newerFiles[3]!), "hidden/\n!*.ignored\n");
        writeFileSync(path.join(receiver, newerFiles[4]!), "generated.js\n");
        writeFileSync(path.join(receiver, newerFiles[5]!), "newer hidden source\n");
        writeFileSync(path.join(receiver, "newer-private.ignored"), "retained private bytes\n");
        for (const file of newerCaches) {
          mkdirSync(path.dirname(path.join(receiver, file)), { recursive: true });
          writeFileSync(path.join(receiver, file), "retained cache bytes\n");
        }
        git(receiver, [
          "add",
          "-f",
          ...newerFiles,
          ...newerCaches.slice(0, -1),
          "newer-private.ignored",
        ]);
        git(receiver, ["commit", "-qm", "newer workflow source"]);
        git(receiver, ["update-index", "--force-remove", ...newerFiles]);
        writeFileSync(path.join(receiver, "newer-private.ignored"), "changed private bytes\n");
        writeFileSync(path.join(receiver, newerCaches[1]!), "changed cache bytes\n");
        writeFileSync(path.join(receiver, newerCaches[3]!), "changed cache bytes\n");
      };
      const candidateGitPath = path.join(root, "candidate-git.json");
      let nativeGitBefore: { inode: number; head: string; index: Buffer } | undefined;
      const imported = receive("candidate", candidate, {
        extraEnv: {
          TRANSPORT_FIXTURE_GIT: candidateGitPath,
          GIT_DIR: path.join(root, "unrelated-git"),
          GIT_WORK_TREE: root,
          GIT_INDEX_FILE: path.join(root, "unrelated-index"),
          GIT_COMMON_DIR: path.join(root, "unrelated-common"),
          GIT_OBJECT_DIRECTORY: path.join(root, "unrelated-objects"),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(root, "unrelated-alternates"),
        },
        prepareReceiver: (receiver) => {
          if (provider === "blacksmith-testbox") {
            prepareNewerReceiver(receiver);
          } else {
            nativeGitBefore = {
              inode: lstatSync(path.join(receiver, ".git")).ino,
              head: git(receiver, ["rev-parse", "HEAD"]),
              index: readFileSync(path.join(receiver, ".git", "index")),
            };
          }
        },
      });
      expect(imported.result.status, failureDetail(imported.result)).toBe(0);
      expect(imported.result.stdout).toBe("transport fixture reached\n");
      expect(existsSync(path.join(imported.receiver, "injected"))).toBe(false);
      if (provider === "blacksmith-testbox") {
        for (const file of newerFiles) {
          expect(() => lstatSync(path.join(imported.receiver, file))).toThrow();
        }
        for (const [index, file] of newerCaches.entries()) {
          expectFileText(
            imported.receiver,
            file,
            index === 1 || index === 3 ? "changed cache bytes\n" : "retained cache bytes\n",
          );
        }
        expectFileText(imported.receiver, "newer-private.ignored", "changed private bytes\n");
      }
      // Carrier Git belongs to the running payload; AWS restores its native Git
      // afterward, while retaining the verified source bytes for the next run.
      const payloadGit = (args: string[]): string =>
        readJson(candidateGitPath).commands[JSON.stringify(args)];
      expect(payloadGit(["rev-parse", "HEAD^"])).toBe(base);
      expect(payloadGit(["rev-list", "--count", "HEAD"])).toBe("3");
      if (alias) {
        expect(payloadGit(["rev-parse", alias])).toBe(base);
      }
      if (nativeGitBefore) {
        expect(lstatSync(path.join(imported.receiver, ".git")).ino).toBe(nativeGitBefore.inode);
        expect(git(imported.receiver, ["rev-parse", "HEAD"])).toBe(nativeGitBefore.head);
        expect(readFileSync(path.join(imported.receiver, ".git", "index"))).toEqual(
          nativeGitBefore.index,
        );
      }
      expectFileBytes(imported.receiver, hiddenPath, hiddenBytes);
      expectFileBytes(imported.receiver, "unchanged.bin", unchanged);
      expectFileText(imported.receiver, "renamed.txt", "base\n");
      expect(imported.result.stderr).toContain(headBefore);
      expect(payloadGit(["rev-parse", "HEAD"])).not.toBe(headBefore);
      expect(existsSync(path.join(imported.receiver, "deleted.txt"))).toBe(false);
      expect(existsSync(path.join(imported.receiver, "rename-before.txt"))).toBe(false);
      for (const file of deletedOwned) {
        expect(existsSync(path.join(imported.receiver, file)), file).toBe(false);
      }
      if (replacedHistory) {
        expect(existsSync(path.join(imported.receiver, "removed-kind.ignored"))).toBe(false);
      }
      for (const file of retainedPrivate) {
        expectFileText(imported.receiver, file, "stale ignored bytes\n");
      }
      expect(
        readFileSync(path.join(imported.receiver, "deleted-dir.ignored", "runtime.txt"), "utf8"),
      ).toBe("private runtime\n");
      expectFileText(deletionReferent, "canary.txt", "private referent\n");
      if (localExcludes) {
        expectFileText(imported.receiver, "keep.txt", "eligible under the local override\n");
        expect(existsSync(path.join(imported.receiver, "exclusion-policy"))).toBe(false);
      }
      expect(payloadGit(["ls-tree", "HEAD", "alias"])).toMatch(/^120000 blob /u);
      expect(payloadGit(["ls-tree", "HEAD", "mode.sh"])).toMatch(/^100755 blob /u);
      const remotePaths = payloadGit(["ls-files", "-z"]).split("\0").filter(Boolean);
      expect(
        sourceManifest(imported.receiver, remotePaths).toSorted((left, right) =>
          left[0].localeCompare(right[0]),
        ),
      ).toEqual(expectedManifest);
      expect(payloadGit(["ls-files", "--others", "--exclude-standard"])).toBe("");
      for (const file of privatePaths) {
        expect(existsSync(path.join(imported.receiver, file)), file).toBe(false);
      }
      expectFileText(external, "canary.txt", "external referent must stay local\n");
      expectFileText(external, "kept.txt", "shadowed tracked referent must stay local\n");
      expect(payloadGit(["ls-tree", "HEAD", "source-dir"])).toMatch(/^120000 blob /u);
      expect(payloadGit(["diff", "--no-renames", "--name-only", base, "HEAD"]).split("\n")).toEqual(
        expect.arrayContaining([
          "raw-crlf.txt",
          "tracked.ignored",
          "reincluded.ignored",
          "staged.ignored",
          "deleted.txt",
          "mode.sh",
          "alias",
          "directory-alias",
        ]),
      );

      if (provider === "aws" && !shallow) {
        for (const { name, mode, flags } of [
          { name: "file", mode: "script", flags: ["--script", scriptInput] },
          { name: "stdin", mode: "stdin", flags: ["--script-stdin"] },
          { name: "stdin-empty-file-after", mode: "stdin", flags: ["--script-stdin", "--script="] },
          {
            name: "empty-file-before-stdin",
            mode: "stdin",
            flags: ["--script=", "--script-stdin"],
          },
          {
            name: "repeated-stdin",
            mode: "stdin",
            flags: ["--script-stdin", "--script-stdin=true"],
          },
          {
            name: "file-disabled-stdin",
            mode: "script",
            flags: ["--script-stdin", "--script-stdin=false", "--script", scriptInput],
          },
        ] as const) {
          const script = runSender(mode, [
            "run",
            "--provider",
            provider,
            ...flags,
            "--",
            ...sourceArgv,
          ]);
          expect(script.sourceFlags).toEqual(["--script"]);
          const argvPath = path.join(root, `${name}-argv.json`);
          const accepted = receive(`${name}-candidate`, script, {
            extraEnv: { TRANSPORT_FIXTURE_ARGV: argvPath },
            remoteArgs: script.remoteArgs,
          });
          expect(accepted.result.status, failureDetail(accepted.result)).toBe(0);
          expect(accepted.result.stdout).toBe("transport fixture reached\n");
          expect(readJson(argvPath)).toEqual(sourceArgs);
          expect(existsSync(path.join(accepted.receiver, "injected"))).toBe(false);
          expect(
            sourceManifest(accepted.receiver, remotePaths).toSorted((left, right) =>
              left[0].localeCompare(right[0]),
            ),
          ).toEqual(expectedManifest);
          rmSync(argvPath);
          const rejected = receive(
            `${name}-missing-capsule`,
            { ...script, bundle: undefined },
            {
              extraEnv: { TRANSPORT_FIXTURE_ARGV: argvPath },
              nativeSeed: false,
              remoteArgs: script.remoteArgs,
            },
          );
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stdout).toBe("");
          expect(existsSync(argvPath)).toBe(false);
          expect(existsSync(path.join(rejected.receiver, ".git"))).toBe(false);
        }
      }
      if (provider === "blacksmith-testbox" && !shallow) {
        const errnoFor = (code: string) =>
          [...getSystemErrorMap()].find(([, [name]]) => name === code)?.[0];
        const gitText = {
          ref: "fatal: couldn't find remote ref fixture\n",
          object: "fatal: pack has bad object at offset 12\n",
          dns: "fatal: unable to access 'https://private.invalid/repo': Could not resolve host: private.invalid\n",
          connection:
            "fatal: unable to access 'https://private.invalid/repo': Failed to connect to private.invalid port 443\n",
          auth: "fatal: Authentication failed for 'https://private.invalid/repo'\n",
          nearAuth: "warning: authentication failed later PRIVATE_SENTINEL\n",
          nearRef: "fatal: couldn't find remote reference PRIVATE_SENTINEL\n",
        };
        const fetchFailures = [
          ["index-refresh", "permission-denied", "EACCES"],
          ["base-fetch", "no-space", "ENOSPC"],
          ["capsule-fetch", "permission-denied", "EACCES"],
          ["base-fetch", "permission-denied", "EPERM"],
          ["capsule-fetch", "command-unavailable", "ENOENT"],
          ["base-fetch", "output-limit", "ENOBUFS"],
          ["capsule-fetch", "terminated", undefined, "SIGTERM"],
          ["base-fetch", "remote-ref-missing", undefined, undefined, gitText.ref],
          ["capsule-fetch", "invalid-object-data", undefined, undefined, gitText.object],
          ["base-fetch", "dns", undefined, undefined, gitText.dns],
          ["capsule-fetch", "connection", undefined, undefined, gitText.connection],
          ["base-fetch", "auth", undefined, undefined, gitText.auth],
          ["capsule-fetch", "unknown", undefined, undefined, gitText.nearAuth],
          ["base-fetch", "unknown", undefined, undefined, gitText.nearRef],
        ] as const;
        for (const [index, [phase, cause, code, signal, stderr]] of fetchFailures.entries()) {
          const preload = path.join(root, `fetch-failure-${index}.cjs`);
          const errno = code ? errnoFor(code) : undefined;
          writeFileSync(
            preload,
            `const cp = require("node:child_process");
const original = cp.spawnSync;
const fault = ${JSON.stringify({ phase, code, errno, signal, stderr })};
cp.spawnSync = (command, args, options) => {
  const fetchIndex = args.indexOf("fetch");
  const matches = fault.phase === "index-refresh"
    ? args.includes("update-index") && args.includes("--refresh")
    : fetchIndex >= 0 && args.slice(fetchIndex + 1).some(arg => arg.endsWith(":refs/remotes/origin/main")) === (fault.phase === "base-fetch");
  if (command !== "git" || !matches)
    return original(command, args, options);
  return { status: fault.code || fault.signal ? null : 128, signal: fault.signal ?? null,
    stdout: Buffer.alloc(0), stderr: Buffer.from(fault.stderr ?? "PRIVATE_SENTINEL\\n"),
    error: fault.code ? Object.assign(new Error("PRIVATE_ERROR_MESSAGE"), { code: fault.code, errno: fault.errno }) : undefined };
};\n`,
          );
          const argvPath = path.join(root, `fetch-failure-${index}.json`);
          let priorIndex: Buffer | undefined;
          const rejected = receive(`fetch-failure-${index}`, candidate, {
            extraEnv: { NODE_OPTIONS: `--require=${preload}`, TRANSPORT_FIXTURE_ARGV: argvPath },
            prepareReceiver: (receiver) => {
              priorIndex = readFileSync(path.join(receiver, ".git", "index"));
            },
          });
          const prefix = "[crabbox] source verification failed: source Git operation failed: ";
          const line = rejected.result.stderr.split("\n").find((entry) => entry.startsWith(prefix));
          expect(line, failureDetail(rejected.result)).toBeDefined();
          expect(JSON.parse(line!.slice(prefix.length))).toEqual({
            phase,
            baseSha: base,
            status: code || signal ? null : 128,
            signal: signal ?? null,
            spawnError: Boolean(code),
            code: code ?? null,
            errno: errno ?? null,
            cause,
          });
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stdout).toBe("");
          expect(rejected.result.stderr).not.toMatch(/PRIVATE_|private\.invalid/u);
          expect(existsSync(argvPath)).toBe(false);
          expect(git(rejected.receiver, ["rev-parse", "HEAD"])).toBe(base);
          expect(readFileSync(path.join(rejected.receiver, ".git", "index"))).toEqual(priorIndex);
          if (phase !== "index-refresh") {
            expectFileText(rejected.receiver, "owner.txt", "native stale bytes\n");
          }
          expect(
            readdirSync(rejected.receiver).filter((file) => file.startsWith(".openclaw-source-")),
          ).toEqual([]);
        }
        for (const [fault, file, message] of [
          ["bytes", "newer-source.txt", "source bytes mismatch"],
          ["mode", "newer-source.txt", "source mode mismatch"],
          ["kind", "newer-source.txt", "source mode mismatch"],
          ["link", "newer-source-link", "source bytes mismatch"],
          ["parent", "newer-directory", "unexpected source entry"],
          ["untracked", "unowned.txt", "unexpected source entry"],
          ["index", "unowned.txt", "unexpected source entry"],
          ["hidden-untracked", "newer-directory/hidden/unknown.js", "unexpected source entry"],
          ["hidden-bytes", "newer-directory/hidden/generated.js", "source bytes mismatch"],
        ] as const) {
          let retained: ReturnType<typeof sourceManifest> = [];
          let priorHead = "";
          const rejected = receive(`newer-${fault}`, candidate, {
            prepareReceiver: (receiver) => {
              prepareNewerReceiver(receiver);
              priorHead = git(receiver, ["rev-parse", "HEAD"]);
              const fullPath = path.join(receiver, file);
              if (fault === "mode") {
                chmodSync(fullPath, 0o755);
              } else if (fault === "kind" || fault === "link" || fault === "parent") {
                rmSync(fullPath, { recursive: true });
                symlinkSync(
                  fault === "parent" ? deletionReferent : path.join(deletionReferent, "canary.txt"),
                  fullPath,
                );
              } else {
                writeFileSync(fullPath, "retained changed bytes\n");
              }
              if (fault === "index") {
                git(receiver, ["add", file]);
              }
              retained = sourceManifest(receiver, [file]);
            },
          });
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stderr, fault).toContain(message);
          expect(rejected.result.stdout, fault).not.toContain("transport fixture reached");
          expect(
            sourceManifest(
              rejected.receiver,
              retained.map(([retainedFile]) => retainedFile),
            ),
            fault,
          ).toEqual(retained);
          expect(git(rejected.receiver, ["rev-parse", "HEAD"]), fault).toBe(priorHead);
          expectFileText(deletionReferent, "canary.txt", "private referent\n");
        }
        const corrupt = Buffer.from(candidate.bundle);
        const lastIndex = corrupt.length - 1;
        corrupt.writeUInt8(corrupt.readUInt8(lastIndex) ^ 1, lastIndex);
        const wrongBase = git(imported.receiver, [
          "commit-tree",
          `${base}^{tree}`,
          "-m",
          "other base",
        ]);
        const wrongCarrier = git(imported.receiver, [
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          wrongBase,
          "-m",
          "other prerequisite",
        ]);
        git(imported.receiver, ["update-ref", "HEAD", wrongCarrier]);
        const emptyTree = git(imported.receiver, ["hash-object", "-w", "-t", "tree", "--stdin"]);
        const emptyCarrier = git(imported.receiver, [
          "commit-tree",
          emptyTree,
          "-p",
          base,
          "-m",
          "empty source fixture",
        ]);
        git(imported.receiver, ["update-ref", "refs/openclaw/source-capsule", emptyCarrier]);
        const emptyTreeBundle = path.join(root, "empty-tree.bundle");
        git(imported.receiver, [
          "bundle",
          "create",
          emptyTreeBundle,
          "refs/openclaw/source-capsule",
          `^${base}`,
        ]);
        const wrongBundle = path.join(root, "wrong-base.bundle");
        git(imported.receiver, ["bundle", "create", wrongBundle, "HEAD", `^${wrongBase}`]);
        for (const [name, bundle] of [
          ["missing-bundle", undefined],
          ["empty-bundle", Buffer.alloc(0)],
          ["valid-empty-tree-bundle", readFileSync(emptyTreeBundle)],
          ["stale-valid-bundle", empty.bundle],
          ["truncated-bundle", candidate.bundle.subarray(0, candidate.bundle.length / 2)],
          ["wrong-base-bundle", readFileSync(wrongBundle)],
          ["corrupt-bundle", corrupt],
        ] as const) {
          const rejected = receive(name, { ...candidate, bundle }, { nativeSeed: false });
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stdout).not.toContain("transport fixture reached");
          expect(existsSync(path.join(rejected.receiver, ".git"))).toBe(false);
        }
        const shell = runSender("shell");
        const acceptedShell = receive("shell-candidate", shell);
        expect(acceptedShell.result.status, failureDetail(acceptedShell.result)).toBe(0);
        expect(acceptedShell.result.stdout).toBe("transport fixture reached\n");
        expect(existsSync(path.join(acceptedShell.receiver, "injected"))).toBe(false);
        const rejectedShell = receive(
          "shell-missing-capsule",
          { ...shell, bundle: undefined },
          { nativeSeed: false },
        );
        expect(rejectedShell.result.status, failureDetail(rejectedShell.result)).toBe(2);
        expect(rejectedShell.result.stdout).toBe("");
        expect(existsSync(path.join(rejectedShell.receiver, ".git"))).toBe(false);
        for (const extraEnv of [
          fakeCrabboxEnv({ SELECTION_COUNT_DELTA: "1" }),
          fakeCrabboxEnv({ SELECTION_UNKNOWN_PATH: "1" }),
          fakeCrabboxEnv({
            PRIVACY_PATHS: JSON.stringify(["private-canary.txt", "tracked.ignored"]),
          }),
        ]) {
          rmSync(capturedBundle, { force: true });
          const rejected = runCommand(
            process.execPath,
            [fixtureWrapper, "run", "--provider", provider, "--", "node", sourceCommand],
            { env: { ...env, ...extraEnv }, timeout: 10_000 },
          );
          expectRejectedBeforeUpload(rejected);
        }
        for (const mutation of ["mode", "bytes", "deletion"]) {
          const preload = path.join(root, `mutate-${mutation}.cjs`);
          writeFileSync(
            preload,
            `const fs = require("node:fs"); const chmod = fs.chmodSync; fs.chmodSync = (file, mode) => { chmod(file, mode); if (file === "mode.sh") { ${mutation === "mode" ? "chmod(file, mode & ~0o100)" : mutation === "deletion" ? 'fs.writeFileSync("committed-deleted.ignored", "stale restored source")' : 'fs.appendFileSync(file, "corrupted after materialization")'}; } };`,
          );
          let priorIndex: Buffer | undefined;
          const rejected = receive(`receiver-${mutation}-mismatch`, candidate, {
            extraEnv: { NODE_OPTIONS: `--require=${preload}` },
            prepareReceiver: (receiver) => {
              priorIndex = readFileSync(path.join(receiver, ".git", "index"));
            },
          });
          expect(rejected.result.status, failureDetail(rejected.result)).toBe(2);
          expect(rejected.result.stderr).toContain(`source ${mutation} mismatch`);
          expect(rejected.result.stdout).not.toContain("transport fixture reached");
          expect(git(rejected.receiver, ["rev-parse", "HEAD"])).toBe(base);
          expect(readFileSync(path.join(rejected.receiver, ".git", "index"))).toEqual(priorIndex);
        }
        const reserved = path.join(producer, ".openclaw-crabbox-changed-gate.bundle");
        const victim = path.join(external, "canary.txt");
        symlinkSync(victim, reserved);
        rmSync(capturedBundle, { force: true });
        const reservedRejection = runCommand(
          process.execPath,
          [fixtureWrapper, "run", "--provider", provider, "--", "node", sourceCommand],
          { timeout: 10_000 },
        );
        expectRejectedBeforeUpload(reservedRejection);
        expect(readFileSync(victim, "utf8")).toBe("external referent must stay local\n");
        rmSync(reserved);
        const emptyOrigin = path.join(root, "empty-origin");
        mkdirSync(emptyOrigin);
        git(emptyOrigin, ["init", "-q", "--bare"]);
        const missingBase = receive("missing-base", candidate, { source: emptyOrigin });
        expect(missingBase.result.status, failureDetail(missingBase.result)).toBe(2);
        expect(missingBase.result.stdout).not.toContain("transport fixture reached");
        const blob = git(producer, ["rev-parse", "HEAD:mode.sh"]);
        const invalidPathEntry = Buffer.concat([
          Buffer.from(`100644 ${blob}\tinvalid-`),
          Buffer.from([255]),
          Buffer.from(".txt\0"),
        ]);
        const indexed = runCommand("git", ["update-index", "-z", "--index-info"], {
          input: invalidPathEntry,
          timeout: 10_000,
        });
        expect(indexed.status, failureDetail(indexed)).toBe(0);
        rmSync(capturedBundle, { force: true });
        const invalidPathRejection = runCommand(
          process.execPath,
          [fixtureWrapper, "run", "--provider", provider, "--", "node", sourceCommand],
          { timeout: 10_000 },
        );
        expectRejectedBeforeUpload(invalidPathRejection);
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "selects a real source capsule through a Crabbox .cmd shim",
    () => {
      const root = invocationLogTempDirs.make("openclaw-capsule-cmd-");
      const producer = path.join(root, "producer");
      const capturedBundle = path.join(root, "captured.bundle");
      const invocationLog = path.join(root, "invocations.jsonl");
      const fakeBin = makeFakeCrabbox(defaultProviderHelp);
      expect(existsSync(path.join(fakeBin, "crabbox.cmd"))).toBe(true);
      const emptyGitConfig = path.join(root, "empty.gitconfig");
      writeFileSync(emptyGitConfig, "");
      const env = {
        ...sourceFixtureEnv(path.join(root, "home"), path.join(root, "sync")),
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ""].join(
          path.delimiter,
        ),
        GIT_CONFIG_GLOBAL: emptyGitConfig,
        OPENCLAW_FAKE_CRABBOX_COPY_CHANGED_GATE_BUNDLE_TO: capturedBundle,
        OPENCLAW_FAKE_CRABBOX_INVOCATION_LOG: invocationLog,
      };
      mkdirSync(producer);
      const git = (args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: producer,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      git(["init", "-q", "-b", "main"]);
      git(["remote", "add", "origin", producer]);
      writeFileSync(path.join(producer, ".gitignore"), ".tmp/\n");
      writeJson(path.join(producer, "package.json"), { packageManager: "pnpm@12.0.0" });
      git(["add", "-A"]);
      git(["commit", "-qm", "base"]);
      git(["update-ref", "refs/remotes/origin/main", git(["rev-parse", "HEAD"])]);
      const wrapper = path.join(producer, ".tmp", "crabbox-wrapper.mjs");
      mkdirSync(path.dirname(wrapper));
      copyBundledScript(wrapper);
      const result = spawnSync(
        process.execPath,
        [wrapper, "run", "--provider", "aws", "--target", "linux", "--", "pnpm", "check:changed"],
        { cwd: producer, env, encoding: "utf8", timeout: 10_000 },
      );
      const run = expectSuccessfulWrapperRun(result);
      expect(readInvocations(invocationLog)).toContainEqual([
        "sync-plan",
        "--json",
        "--limit",
        "2147483647",
      ]);
      expect(readFileSync(capturedBundle).length).toBeGreaterThan(0);
      expect(git(["bundle", "list-heads", capturedBundle])).toMatch(
        / refs\/openclaw\/source-capsule$/u,
      );
      expect(existsSync(run.output.cwd)).toBe(false);
      expect(readdirSync(path.join(root, "sync"))).toEqual([]);
    },
  );

  it("preserves macOS JS and Git bootstraps for sparse shell changed gates with setup", () => {
    const shellScript = ["set -euo pipefail", "pnpm check:changed"].join("\n");
    const { output, remoteCommand } = runSuccessfulMacosShell(
      shellScript,
      sparseChangedGateOptions,
    );
    expect(output.args.filter((arg) => arg === "--shell")).toHaveLength(1);
    expect(remoteCommand).toContain("node -e");
    expectMacosJsBootstrap(remoteCommand, `${remoteChangedGateExport} ${shellScript}`);
  });

  it.each([
    {
      name: "preserves sparse changed-gate Git bootstrap for assignment-prefix command substitutions",
      shellScript: "TOOL_ROOT=$(pwd) pnpm check:changed",
    },
    {
      name: "preserves sparse changed-gate Git bootstrap for command-prefixed shell commands",
      shellScript: "command pnpm check:changed",
    },
    {
      expectFetch: true,
      name: "preserves sparse changed-gate Git bootstrap for bash -lc shell commands",
      shellScript:
        "env CI=1 NODE_OPTIONS=--max-old-space-size=4096 bash -lc 'set -euo pipefail; pnpm check:changed'",
    },
    {
      name: "preserves sparse changed-gate Git bootstrap for shell option values before -c",
      shellScript: "bash -o pipefail -c 'pnpm check:changed'",
    },
    {
      name: "preserves sparse changed-gate Git bootstrap for grouped shell options before -c",
      shellScript: "bash -eo pipefail -c 'pnpm check:changed'",
    },
    {
      name: "preserves sparse changed-gate Git bootstrap for absolute time-prefixed shell commands",
      shellScript: "/usr/bin/time -l pnpm check:changed",
    },
  ])("$name", ({ expectFetch, shellScript }) => {
    const { remoteCommand } = runSparseShell(shellScript);

    expect(remoteCommand).toContain("node -e");
    if (expectFetch) {
      expect(remoteCommand).toContain(remoteChangedGateFetch);
    }
    expect(sourceReceiverPayload(remoteCommand)).toBe(`${remoteChangedGateExport} ${shellScript}`);
  });

  it.each([
    {
      target: "node",
      command: [
        "timeout",
        "1200s",
        "node",
        "scripts/check-changed.mjs",
        "--base",
        "origin/main",
        "--head",
        "HEAD",
      ],
      payload:
        "env OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1 OPENCLAW_CHANGED_LANES_RAW_SYNC=1 CI=1 timeout 1200s node scripts/check-changed.mjs --base origin/main --head HEAD",
    },
    {
      target: "shell",
      command: ["timeout", "1200s", "bash", "-lc", "pnpm check:changed"],
      payload:
        "env OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1 OPENCLAW_CHANGED_LANES_RAW_SYNC=1 CI=1 timeout 1200s bash -lc 'pnpm check:changed'",
    },
    {
      target: "env -i",
      command: ["env", "-i", "pnpm", "check:changed"],
      payload:
        "env -i OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1 OPENCLAW_CHANGED_LANES_RAW_SYNC=1 CI=1 pnpm check:changed",
    },
  ])("preserves direct $target changed gates after Git bootstrap", ({ command, payload }) => {
    const { output, remoteCommand } = runSuccessfulDefaultWrapper(
      runArgs("aws", "--", ...command),
      sparseChangedGateOptions,
    );
    expect(output.args).toContain("--shell");
    expect(remoteCommand).toContain("node -e");
    expect(sourceReceiverPayload(remoteCommand)).toBe(payload);
  });

  it.each([
    {
      command: ["./tools/env", "-i", "pnpm", "check:changed"],
      name: "does not mark custom env executables outside the sanitized env",
    },
    {
      command: ["FOO=1", "env", "-i", "pnpm", "check:changed"],
      name: "does not mark assignment-prefixed env -i changed gates outside the sanitized env",
    },
    {
      command: ["timeout", "1200s", "env", "-i", "CI=1", "pnpm", "check:changed"],
      name: "does not mark timeout-prefixed env -i changed gates outside the sanitized env",
    },
    {
      command: ["env", "env", "-i", "pnpm", "check:changed"],
      name: "does not mark nested env -i changed gates outside the sanitized env",
    },
    {
      command: ["--shell", "--", "bash -lc 'env -i CI=1 pnpm check:changed'"],
      name: "does not mark shell env -i changed gates outside the sanitized env",
      shell: true,
    },
  ])("$name", ({ command, shell }) => {
    const result = runDefaultWrapper(
      runArgs("aws", ...(shell ? command : ["--", ...command])),
      sparseChangedGateOptions,
    );
    const output = parseFakeCrabboxOutput(result);
    const renderedCommand = normalizeShellLineEndings(output.args.at(-1) ?? "");

    expect(result.status).toBe(0);
    expect(renderedCommand).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
    expect(renderedCommand).toContain(".openclaw-crabbox-changed-gate.bundle");
    const payload = sourceReceiverPayload(renderedCommand);
    expect(payload).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
    expect(payload).toBe(shell ? command.at(-1) : command.join(" "));
  });

  it.each([
    {
      name: "does not treat quoted sparse shell text as a changed gate",
      shellScript: 'cat <<EOF\npnpm check:changed\nEOF\necho "docs; pnpm check:changed"',
    },
  ])("$name", ({ shellScript }) => {
    const { remoteCommand } = runSparseShell(shellScript);

    expect(remoteCommand).toContain(".openclaw-crabbox-changed-gate.bundle");
    expect(remoteCommand).not.toContain("OPENCLAW_CHECK_CHANGED_REMOTE_CHILD=1");
    expect(sourceReceiverPayload(remoteCommand)).toBe(shellScript);
  });

  it("does not inject the POSIX changed-gate bootstrap for Windows targets", () => {
    const { output } = runSuccessfulDefaultWrapper(
      runArgs("aws", "--target", "windows", "--", "corepack", "pnpm", "check:changed"),
      sparseChangedGateOptions,
    );
    expect(output.args).toEqual([
      "run",
      "--provider",
      "aws",
      "--target",
      "windows",
      "--",
      "corepack",
      "pnpm",
      "check:changed",
    ]);
  });

  it("keeps overlapping sparse-sync fixtures from deleting each other's files", () => {
    const name = ".crabbox-test-isolation-sync-root";
    withSparseSyncRoot(name, {}, ({ result, syncRoot }) => {
      expectSuccessfulWrapperRun(result);
      const marker = path.join(syncRoot, "active-fixture.txt");
      writeFileSync(marker, "owned by the outer fixture");
      withSparseSyncRoot(name, {}, ({ result: innerResult }) => {
        expectSuccessfulWrapperRun(innerResult);
        expect(readFileSync(marker, "utf8")).toBe("owned by the outer fixture");
      });
      expect(readFileSync(marker, "utf8")).toBe("owned by the outer fixture");
    });
  });

  it.skipIf(process.platform === "win32").each([
    { kind: "capsule", args: [] },
    { kind: "full checkout", args: ["--no-hydrate"] },
  ])("cleans idle mirrors before the $kind disk guard refuses admission", ({ args }) => {
    const syncRoot = artifactTempDirs.make("openclaw-crabbox-admission-");
    const owner = createMirrorStaging(syncRoot, repoRoot);
    expect(owner).toBeDefined();
    const source = path.join(owner!.staging.payload, "source");
    mkdirSync(source);
    writeFileSync(path.join(source, "source.txt"), "disposable fixture source");
    writeFileSync(path.join(owner!.staging.root, "mirror.sqlite"), "closed fixture cache");
    owner!.staging.prepared({ files: [], deleted: [] });
    owner!.finish();
    const receiptPath = path.join(owner!.staging.root, "staging.json");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    receipt.mirror.lastUsed = 0;
    writeFileSync(receiptPath, JSON.stringify(receipt));
    const result = runDefaultWrapper(runArgs("aws", ...args, "--", "echo ok"), {
      ...cleanSparseSyncOptions,
      env: {
        OPENCLAW_CRABBOX_SYNC_TMPDIR: syncRoot,
        OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES: "999999999999999",
      },
      timeoutMs: 30_000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("insufficient free disk");
    expect(result.stderr).toContain("source mirror cleanup: removed 1");
    expect(existsSync(owner!.staging.root)).toBe(false);
  });

  it.each([
    {
      root: ".crabbox-test-low-disk-sync-root",
      value: "999999999999999",
      includes: [
        "insufficient free disk for Crabbox sparse-sync full checkout",
        "OPENCLAW_CRABBOX_SYNC_TMPDIR",
        "OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES",
      ],
    },
    {
      root: ".crabbox-test-invalid-disk-sync-root",
      value: "1024mb",
      includes: [
        'OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES must be a non-negative integer byte count, got "1024mb"',
      ],
    },
    {
      root: ".crabbox-test-unsafe-disk-sync-root",
      value: String(Number.MAX_SAFE_INTEGER + 1),
      includes: [
        "OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES must be a safe non-negative integer byte count",
      ],
    },
  ])("rejects unusable sparse-sync disk limits: $value", ({ root, value, includes }) => {
    withSparseSyncRoot(
      root,
      { OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES: value },
      ({ result, syncRoot }) => {
        expect(result.status).toBe(1);
        for (const text of includes) {
          expect(result.stderr).toContain(text);
        }
        expect(readdirSync(syncRoot)).toEqual([]);
      },
    );
  });

  it.skipIf(process.platform === "win32")(
    "reports a pnpm-path failure and disposes the unlaunched fixture",
    async ({ signal }) => {
      const dir = makeTempDir(tempDirs, "openclaw-pnpm-probe-");
      const pnpm = path.join(dir, "pnpm.cjs");
      const checkout = path.join(dir, "checkout-path");
      writeFileSync(
        pnpm,
        `require("node:fs").writeFileSync(${JSON.stringify(checkout)}, process.cwd());
console.error("pnpm-path unavailable"); process.exitCode = 1;`,
      );
      await expect(
        withEnvAsync({ npm_execpath: pnpm }, () =>
          runWrapperCleanupProof({ kind: "signal", entrypoint: "pnpm", repeated: true }, signal),
        ),
      ).rejects.toThrow("pnpm-path unavailable");
      expect(existsSync(path.dirname(readFileSync(checkout, "utf8")))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports the readiness deadline and last phase without inventing a writer failure",
    async ({ signal }) => {
      let failure: Error | undefined;
      try {
        await runWrapperCleanupProof({ kind: "readiness" }, signal);
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        failure = error;
      }
      if (!failure) {
        throw new Error("held wrapper unexpectedly became ready");
      }
      const retained = /retained fixture (.+) and output /u.exec(failure.message)?.[1];
      expect(retained).toBeDefined();
      if (!retained) {
        throw failure;
      }
      try {
        expect(failure.message).toContain(
          "wrapper readiness not observed within 8 s; last observed phase loading wrapper",
        );
        expect(failure.message).not.toContain("fixture teardown could not be verified");
        expect(failure.message).not.toContain("fixture writers did not settle");
        expect(failure.message).not.toContain("fixture ownership receipts are incomplete");
        expect(existsSync(path.join(retained, "run.spawned"))).toBe(false);
      } finally {
        const phases: WrapperReadinessPhase[] = readJson(
          path.join(retained, "readiness-phases.json"),
        );
        expect(phases.at(-1)?.phase).toBe("loading wrapper");
        expect(phases.filter(({ pid }) => pid).every(({ pid }) => !isProcessAlive(pid!))).toBe(
          true,
        );
        rmSync(retained, { recursive: true, force: true });
      }
    },
    25_000,
  );

  it.skipIf(process.platform === "win32").for<WrapperCleanupProof>([
    { kind: "signal", entrypoint: "node", repeated: true },
    { kind: "signal", entrypoint: "pnpm", repeated: true },
    {
      kind: "signal",
      entrypoint: "pnpm",
      repeated: false,
      cooperative: true,
      provider: "blacksmith-testbox",
    },
    { kind: "signal", entrypoint: "pnpm", repeated: false, cooperative: true, provider: "aws" },
    { kind: "preparation" },
    { kind: "preparation", cleanupFails: true },
    { kind: "prepared" },
    { kind: "stdin", target: "macos" },
    { kind: "stdin", target: "capsule" },
    { kind: "escaped" },
    ...(process.platform === "linux"
      ? [
          { kind: "escaped" as const, outcome: "late" as const },
          { kind: "escaped" as const, outcome: "late" as const, sameGroup: true },
          {
            kind: "escaped" as const,
            outcome: "late" as const,
            sameGroup: true,
            denyGroup: true,
          },
          { kind: "escaped" as const, outcome: "checkoutMissing" as const, sameGroup: true },
          {
            kind: "escaped" as const,
            outcome: "checkoutMissing" as const,
            sameGroup: true,
            restoreCheckout: true,
          },
          { kind: "drainInterrupt" as const },
          { kind: "drainInterrupt" as const, denyGroup: true },
          { kind: "drainInterrupt" as const, failed: true },
          { kind: "drainInterrupt" as const, failed: true, denyGroup: true },
          { kind: "escaped" as const, outcome: "signalExit" as const },
          { kind: "escaped" as const, outcome: "ownerExit" as const },
          { kind: "escaped" as const, outcome: "failed" as const },
          {
            kind: "escaped" as const,
            outcome: "failed" as const,
            sameGroup: true,
            receiptFailure: true,
          },
          { kind: "escaped" as const, outcome: "interrupted" as const },
        ]
      : []),
    { kind: "removal", target: "script", exitCode: 0 },
    { kind: "removal", target: "source", exitCode: 23 },
  ])(
    "settles wrapper cancellation and cleanup: %j",
    { timeout: 25_000 },
    async (proof, { signal }) => {
      await runWrapperCleanupProof(proof, signal);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each<{ name: string; env: Record<string, string>; includes: string[]; exitCode?: number }>([
      {
        name: "while Crabbox is running",
        env: {
          OPENCLAW_CRABBOX_SYNC_KEEPALIVE_MS: "10",
          OPENCLAW_FAKE_CRABBOX_DELETE_CWD_ONCE: "1",
        },
        includes: [
          "temporary full checkout disappeared while Crabbox was running",
          "child cwd cannot be repaired",
        ],
      },
      {
        name: "before successful child exit",
        env: {
          OPENCLAW_CRABBOX_SYNC_KEEPALIVE_MS: "60000",
          OPENCLAW_FAKE_CRABBOX_DELETE_CWD_AND_EXIT: "1",
        },
        includes: ["temporary full checkout vanished before Crabbox finished syncing"],
        exitCode: 1,
      },
    ])("fails when the temporary checkout disappears $name", ({ env, includes, exitCode }) => {
    const result = runDefaultWrapper(runArgs("aws", "--", "echo ok"), {
      ...cleanSparseSyncOptions,
      env,
    });
    expect(result.status).not.toBe(0);
    if (exitCode !== undefined) {
      expect(result.status).toBe(exitCode);
    }
    for (const text of includes) {
      expect(result.stderr).toContain(text);
    }
  });

  it("keeps local artifact paths rooted at the original checkout", () => {
    const { output } = runSuccessfulDefaultWrapper(
      runArgs(
        "blacksmith-testbox",
        "--blacksmith-ref",
        "main",
        "--capture-stdout=.artifacts/stdout.log",
        "--capture-stderr",
        ".artifacts/stderr.log",
        "--download",
        "/tmp/proof=.artifacts/proof",
        "--download-on-failure=/tmp/failure=.artifacts/failure",
        "--download-on-failure",
        "/tmp/second=.artifacts/second",
        "--",
        "echo ok",
      ),
      cleanSparseSyncOptions,
    );

    expect(output.cwd).toContain("openclaw-crabbox-sync-");
    expect(output.args).toContain(
      `--capture-stdout=${path.join(repoRoot, ".artifacts/stdout.log")}`,
    );
    expect(output.args).toContain(path.join(repoRoot, ".artifacts/stderr.log"));
    expect(output.args).toContain(`/tmp/proof=${path.join(repoRoot, ".artifacts/proof")}`);
    expect(output.args).toContain(
      `--download-on-failure=/tmp/failure=${path.join(repoRoot, ".artifacts/failure")}`,
    );
    expect(output.args).toContain(`/tmp/second=${path.join(repoRoot, ".artifacts/second")}`);
  });

  it.each([
    { mode: "capsule", artifacts: "both", exitCode: 23, fault: undefined },
    { mode: "sparse", artifacts: "both", exitCode: 23, fault: undefined },
    { mode: "capsule", artifacts: "runs", exitCode: 0, fault: undefined },
    { mode: "capsule", artifacts: "none", exitCode: 0, fault: undefined },
    { mode: "direct", artifacts: "captures", exitCode: 23, fault: undefined },
    { mode: "capsule", artifacts: "both", exitCode: 0, fault: "destination file" },
    { mode: "capsule", artifacts: "both", exitCode: 23, fault: "claim restoration" },
    ...(process.platform === "win32"
      ? []
      : [
          "source root link",
          "source captures link",
          "nested file link",
          "destination root link",
          "destination parent dangling link",
          "nested fifo",
        ]
    ).map((fault) => ({ mode: "capsule", artifacts: "both", exitCode: 0, fault })),
  ])(
    "retains native artifacts through the wrapper ($mode, $artifacts, exit=$exitCode, fault=$fault)",
    ({ mode, artifacts, exitCode, fault }) => {
      const root = realpathSync(artifactTempDirs.make("openclaw-wrapper-artifacts-"));
      const producer = path.join(root, "repo");
      const syncRoot = path.join(root, "sync");
      const fixtureWrapper = path.join(producer, ".tmp", "crabbox-wrapper.mjs");
      mkdirSync(path.dirname(fixtureWrapper), { recursive: true });
      copyBundledScript(fixtureWrapper);
      const env = {
        ...sourceFixtureEnv(path.join(root, "home"), syncRoot),
        XDG_STATE_HOME: path.join(root, "home", ".local", "state"),
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
        PATH: [makeFakeCrabbox(defaultProviderHelp), process.env.PATH ?? ""].join(path.delimiter),
        CRABBOX_PROVIDER: "",
        CRABBOX_TARGET: "",
        CRABBOX_TARGET_OS: "",
        CRABBOX_WINDOWS_MODE: "",
        OPENCLAW_FAKE_CRABBOX_RUN_STATUS: String(exitCode),
      };
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: producer, env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      copyDependencyFingerprint(producer);
      writeFiles(producer, {
        "package.json": '{"name":"artifact-fixture","private":true}\n',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
        ".gitignore": ".tmp/\n.crabbox\n",
        "fixture.txt": "source fixture\n",
      });
      git(
        "add",
        ".gitignore",
        "fixture.txt",
        "package.json",
        "pnpm-lock.yaml",
        ".github",
        "scripts",
      );
      git("commit", "-qm", "fixture");
      git("remote", "add", "origin", producer);
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      if (mode === "sparse") {
        git(
          "sparse-checkout",
          "set",
          "--no-cone",
          "/fixture.txt",
          "/.github/actions/setup-node-env/dependency-fingerprint.mjs",
          "/scripts/lib/pnpm-lockfile-documents.mjs",
        );
      }
      const capturePath = ".crabbox/captures/tbx_fixture-20260904T190427Z.tar.gz";
      const runPath = ".crabbox/runs/run_fixture/proof/nested.json";
      const bundleInput = path.join(root, "bundle-input");
      mkdirSync(bundleInput);
      const logBytes = Buffer.from("synthetic failure\r\n\u001b[31mraw diagnostic\u001b[0m\n");
      writeFileSync(path.join(bundleInput, "stdout.log"), logBytes);
      const bundle = path.join(root, "failure.tar.gz");
      const packed = spawnSync("tar", ["-czf", bundle, "-C", bundleInput, "stdout.log"], { env });
      expect(packed.status).toBe(0);
      const bytes = readFileSync(bundle);
      const files = [
        ...(artifacts === "captures" || artifacts === "both" ? [capturePath] : []),
        ...(artifacts === "runs" || artifacts === "both" ? [runPath] : []),
      ];
      const previousFile = path.join(
        producer,
        mode === "direct" ? ".crabbox/captures/older.tgz" : capturePath,
      );
      mkdirSync(path.dirname(previousFile), { recursive: true });
      writeFileSync(previousFile, "prior evidence\n");
      const retainedRoot = path.join(producer, ".crabbox", "wrapper-artifacts");
      const outside = path.join(root, "outside");
      mkdirSync(outside);
      const sentinel = "synthetic-private-data-must-not-be-printed";
      const sentinelPath = path.join(outside, "private.txt");
      writeFileSync(sentinelPath, sentinel);
      const artifactLinks: Record<string, string> = {};
      const missing = path.join(root, "missing");
      if (fault === "destination file") {
        writeFileSync(retainedRoot, "not a directory\n");
      } else if (fault?.startsWith("destination")) {
        const target = fault.includes("dangling") ? missing : outside;
        if (fault.includes("root")) {
          renameSync(path.join(producer, ".crabbox"), path.join(root, "prior-crabbox"));
          symlinkSync(target, path.join(producer, ".crabbox"), "dir");
        } else {
          symlinkSync(target, retainedRoot, "dir");
        }
      } else if (fault?.startsWith("source")) {
        const file = fault.includes("root") ? ".crabbox" : ".crabbox/captures";
        artifactLinks[file] = fault.includes("dangling") ? missing : outside;
      } else if (fault?.startsWith("nested") && fault !== "nested fifo") {
        artifactLinks[".crabbox/captures/linked-artifact"] = sentinelPath;
      }
      const retainedDirectories: string[] = [];
      const attempts = mode === "capsule" && artifacts === "both" && !fault ? 2 : 1;
      const emittedFiles = fault?.startsWith("source") && fault.includes("dangling") ? [] : files;
      const ignoredFiles = [".crabbox/credentials/token", ".crabbox/state/claim", ".crabbox/env"];
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const result = spawnSync(
          process.execPath,
          [
            fixtureWrapper,
            "run",
            "--provider",
            mode === "capsule" ? "blacksmith-testbox" : "local-container",
            ...(fault === "claim restoration"
              ? ["--keep", "--label", "artifact-fixture", "--timing-json"]
              : []),
            "--",
            "false",
          ],
          {
            cwd: producer,
            env: {
              ...env,
              OPENCLAW_FAKE_CRABBOX_ARTIFACT_LINKS: JSON.stringify(artifactLinks),
              ...(fault === "claim restoration"
                ? fakeCrabboxEnv({
                    CLAIM_PATH: path.join(
                      env.XDG_STATE_HOME,
                      "crabbox",
                      "claims",
                      "tbx_fixture.json",
                    ),
                    TIMING_LEASE_ID: "tbx_fixture",
                    CORRUPT_CLAIM: "1",
                  })
                : {}),
              ...(fault === "nested fifo"
                ? fakeCrabboxEnv({ ARTIFACT_FIFO: ".crabbox/captures/pipe" })
                : {}),
              OPENCLAW_FAKE_CRABBOX_ARTIFACTS: JSON.stringify(
                Object.fromEntries([
                  ...emittedFiles.map((file) => [file, bytes.toString("base64")]),
                  ...(fault?.includes("dangling") && fault.startsWith("source")
                    ? []
                    : ignoredFiles.map((file) => [file, Buffer.from(sentinel).toString("base64")])),
                ]),
              ),
            },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.stdout, result.stderr).not.toBe("");
        const output = parseFakeCrabboxOutput(result);
        const previousPath = fault?.startsWith("destination root")
          ? path.join(root, "prior-crabbox", path.relative(".crabbox", capturePath))
          : previousFile;
        expect(readFileSync(previousPath, "utf8")).toBe("prior evidence\n");
        expect(readFileSync(sentinelPath, "utf8")).toBe(sentinel);
        expect(result.stdout + result.stderr).not.toContain(sentinel);
        if (fault) {
          expect(result.status, result.stderr).toBe(exitCode || 1);
          expect(result.stderr).toContain("temporary checkout retained");
          expect(result.stderr).toContain(output.cwd);
          expect(existsSync(output.cwd)).toBe(true);
          for (const file of emittedFiles) {
            expectFileBytes(output.cwd, file, bytes);
          }
          if (fault === "claim restoration") {
            expect(result.stderr).toContain("lease ownership restoration failed");
            expect(result.stderr).toContain("preserved temporary artifacts:");
            const retained = readdirSync(retainedRoot);
            expect(retained).toHaveLength(1);
            for (const file of emittedFiles) {
              expect(
                readFileSync(
                  path.join(retainedRoot, retained[0]!, path.relative(".crabbox", file)),
                ),
              ).toEqual(bytes);
            }
          } else if (fault === "destination file") {
            expect(readFileSync(retainedRoot, "utf8")).toBe("not a directory\n");
          } else if (fault.startsWith("destination")) {
            expect(readdirSync(outside)).toEqual(["private.txt"]);
            expect(existsSync(missing)).toBe(false);
          } else {
            expect(existsSync(retainedRoot) ? readdirSync(retainedRoot) : []).toEqual([]);
          }
          if (fault !== "claim restoration") {
            expect(result.stderr).not.toContain("preserved temporary artifacts:");
          }
          continue;
        }
        expect(result.status, result.stderr).toBe(exitCode);
        if (mode === "direct") {
          expect(output.cwd).toBe(producer);
          expect(existsSync(retainedRoot)).toBe(false);
          for (const file of files) {
            expectFileBytes(producer, file, bytes);
          }
        } else {
          expect(output.cwd).not.toBe(producer);
          expect(existsSync(output.cwd)).toBe(false);
          if (mode === "capsule" && process.platform !== "win32") {
            expectMirrorDirectories(syncRoot, producer);
          } else {
            expect(readdirSync(syncRoot)).toEqual([]);
          }
          if (files.length === 0) {
            expect(existsSync(retainedRoot)).toBe(false);
          } else {
            const relocated = result.stderr.match(/preserved temporary artifacts: (.+) -> (.+)/u);
            expect(relocated?.[1]).toBe(path.join(output.cwd, ".crabbox"));
            const retained = path.resolve(producer, relocated![2]!);
            expect(retainedDirectories).not.toContain(retained);
            retainedDirectories.push(retained);
            for (const directory of retainedDirectories) {
              if (process.platform !== "win32") {
                expect(lstatSync(directory).mode & 0o777).toBe(0o700);
              }
              expect(new Set(readdirSync(directory))).toEqual(
                new Set(files.map((file) => file.split("/")[1])),
              );
              for (const file of files) {
                const retainedFile = path.join(directory, path.relative(".crabbox", file));
                expect(readFileSync(retainedFile)).toEqual(bytes);
                expect(lstatSync(retainedFile).isFile()).toBe(true);
                if (file === capturePath) {
                  const unpacked = spawnSync("tar", ["-xOf", retainedFile, "stdout.log"], { env });
                  expect(unpacked.status).toBe(0);
                  expect(unpacked.stdout).toEqual(logBytes);
                }
                if (process.platform !== "win32") {
                  expect(lstatSync(retainedFile).mode & 0o777).toBe(0o600);
                  expect(lstatSync(path.dirname(retainedFile)).mode & 0o777).toBe(0o700);
                  expect(lstatSync(retainedFile).uid).toBe(process.getuid?.());
                }
              }
            }
          }
        }
      }
      expect(git("status", "--porcelain")).toBe("");
    },
  );

  it.skipIf(process.platform !== "linux").each([
    { provider: "aws", lease: ["--id", "cbx_999999999999"], ownerSupported: true },
    { provider: "aws", lease: ["--id", "cbx_999999999999"], ownerSupported: false },
    { provider: "aws", lease: [], ownerSupported: true },
    { provider: "aws", lease: [], ownerSupported: false },
    { provider: "blacksmith-testbox", lease: ["--keep"], ownerSupported: false },
  ])(
    "keeps persistent lease SSH outside the staging writer ($provider $lease, owner=$ownerSupported)",
    ({ provider, lease, ownerSupported }) => {
      const retained = provider === "aws" && lease.length > 0;
      const masters = provider === "aws" && ownerSupported;
      const root = realpathSync(artifactTempDirs.make("openclaw-wrapper-transport-"));
      const producer = path.join(root, "repo");
      const fixtureWrapper = path.join(producer, ".tmp", "crabbox-wrapper.mjs");
      mkdirSync(path.dirname(fixtureWrapper), { recursive: true });
      copyBundledScript(fixtureWrapper);
      const masterPidPath = path.join(root, "lease-master.pid");
      const ownerInvocationPath = path.join(root, "owner-invocation.json");
      const env = {
        ...sourceFixtureEnv(path.join(root, "home"), path.join(root, "sync")),
        XDG_STATE_HOME: path.join(root, "home", ".local", "state"),
        PATH: [makeFakeCrabbox(defaultProviderHelp), process.env.PATH ?? ""].join(path.delimiter),
        CRABBOX_PROVIDER: "",
        CRABBOX_TARGET: "",
        CRABBOX_TARGET_OS: "",
        CRABBOX_WINDOWS_MODE: "",
        VITEST: "true",
        OPENCLAW_TEST_CRABBOX_CHILD_KILL_GRACE_MS: "1000",
        ...fakeCrabboxEnv({
          LEASE_MASTER_PID_PATH: masters ? masterPidPath : "",
          TRANSPORT_OWNER_UNSUPPORTED: ownerSupported ? "" : "1",
          TRANSPORT_OWNER_INVOCATION_PATH: ownerInvocationPath,
        }),
      };
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: producer, env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
      };
      git("init", "-q", "-b", "main");
      copyDependencyFingerprint(producer);
      writeFiles(producer, {
        "package.json": '{"name":"transport-fixture","private":true}\n',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
        ".gitignore": ".tmp/\n.crabbox\n",
        "fixture.txt": "source fixture\n",
      });
      git(
        "add",
        ".gitignore",
        "fixture.txt",
        "package.json",
        "pnpm-lock.yaml",
        ".github",
        "scripts",
      );
      git("commit", "-qm", "fixture");
      git("remote", "add", "origin", producer);
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      try {
        const result = spawnSync(
          process.execPath,
          [fixtureWrapper, "run", "--provider", provider, ...lease, "--", "true"],
          { cwd: producer, env, encoding: "utf8", timeout: 10_000 },
        );
        if (retained && !ownerSupported) {
          expect(result.status, result.stderr).toBe(2);
          expect(result.stderr).toContain("__ssh-transport-owner support");
          expect(result.stdout).toBe("");
          return;
        }
        expect(result.status, result.stderr).toBe(0);
        const run = parseFakeCrabboxOutput(result);
        if (masters) {
          expect(isProcessAlive(Number(readFileSync(masterPidPath, "utf8")))).toBe(true);
          expect(readJson(ownerInvocationPath)).toEqual({
            args: ["--provider", "aws"],
            cwd: run.cwd,
          });
        }
      } finally {
        if (existsSync(masterPidPath)) {
          process.kill(Number(readFileSync(masterPidPath, "utf8")), "SIGKILL");
        }
      }
    },
  );

  it("uses the temporary full checkout for sparse sync-only runs", () => {
    const { output, result } = runSuccessfulDefaultWrapper(
      runArgs("blacksmith-testbox", "--blacksmith-ref", "main", "--sync-only"),
      cleanSparseSyncOptions,
    );

    expect(result.stderr).toContain("syncing from temporary full checkout");
    expect(output.cwd).toContain("openclaw-crabbox-sync-");
  });
});
