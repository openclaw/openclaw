#!/usr/bin/env node
// One managed update across the published-driver/candidate boundary, with synthetic state only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateInstalledPackageBudget,
  measureInstalledPackageTree,
} from "../../../check-openclaw-installed-package-budget.mts";
import { runCancelableCommand } from "../../../lib/cancelable-command.mts";
import { toErrorObject } from "../../../lib/error-format.mts";
import { hasUnjoinedWork, runManagedCommand } from "../../../lib/managed-child-process.mts";
import { createPackageDistContentInventoryEntry } from "../../../lib/package-dist-inventory-contract.mts";
import {
  classifyReleaseTrain,
  compareReleaseVersions,
  parseReleaseVersion,
} from "../../../lib/release-version.mjs";
import {
  packFirstHopUpdateFixture,
  packTransformedFixture,
  resolveFixturePaths,
  stampFixtureVersion,
  updateFixtureContentInventory,
} from "../update-first-hop-package-fixtures.mjs";
import { gatewayListenerPid } from "./gateway-listener-pid.mjs";
import { assertNoIncognitoArtifacts } from "./incognito-artifacts.mjs";
import { provePublishedDriverScopedRestore } from "./published-driver-scoped-restore.mjs";
import {
  assertPublishedDriverReclaimed,
  inspectPublishedDriverSqlite,
  publishedDriverSqliteTargets,
  seedPublishedDriverLegacySqlite,
  seedPublishedDriverSessionSources,
} from "./published-driver-sqlite.mjs";
import {
  publishedDriverFixtureVersion,
  withPublishedDriverUpdate,
} from "./published-driver-update.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const [candidateArg, artifactsArg, driverTag = "latest"] = process.argv.slice(2);
const legacySqlite = process.env.OPENCLAW_PUBLISHED_DRIVER_LEGACY_SQLITE === "1";
const scopedRestore = process.env.OPENCLAW_PUBLISHED_DRIVER_SCOPED_RESTORE === "1";
const crashGateway = process.env.OPENCLAW_PUBLISHED_DRIVER_CRASH_GATEWAY === "1";
const linkedRoot = process.env.OPENCLAW_PUBLISHED_DRIVER_LINKED_ROOT === "1";
// An install-cli.sh-shaped prefix (`tools/node-v<version>` beside a `tools/node` link) is one
// OpenClaw owns, so an updater with release directories converts it on its first update.
const ownedPrefix = process.env.OPENCLAW_PUBLISHED_DRIVER_OWNED_PREFIX === "1";
// After the published updater's update: the candidate updates itself once more ("switch"),
// or fails its Gateway trial and rolls back ("rollback").
const followUp = process.env.OPENCLAW_PUBLISHED_DRIVER_FOLLOW_UP ?? "";
// "rebind" checks the candidate replaces the release that a published updater bound the service
// to, its restart rebinds the service to the package path, and the next update switches.
// "launcher" replaces the prefix launcher with an absolute link the candidate does not stage: the
// release switch would change a file outside the release, so the update takes the swap, and a
// second update adopts the layout again. "in-place" starts like "rebind" but stops the Gateway
// and updates with --no-restart, so the service cannot be rebound: the selected release is replaced.
assert(
  ["", "switch", "rollback", "rebind", "launcher", "in-place"].includes(followUp),
  "Unknown follow-up mode",
);
assert.equal(process.platform, "linux", "The managed-service fixture requires Linux");
assert(fs.existsSync("/.dockerenv"), "Run through the bare Docker E2E runner");
const accountHome = os.userInfo().homedir;
assert.equal(accountHome, "/home/appuser", "Expected the disposable E2E account");
assert(candidateArg && artifactsArg, "Expected candidate tarball and artifact directory");
const requestedDriver = parseReleaseVersion(driverTag);
assert(
  driverTag === "latest" ||
    (requestedDriver &&
      ["stable", "extended-stable"].includes(classifyReleaseTrain(requestedDriver))),
  "Driver must be a published stable version",
);
const candidate = fs.realpathSync(candidateArg);
const artifacts = path.resolve(artifactsArg);
fs.mkdirSync(artifacts, { recursive: true });
// The caller's absolute deadline includes image preparation. Keep diagnostics
// inside it so the outer Docker owner cannot remove the fixture during capture.
const cellDeadline = Number(process.env.CELL_DEADLINE_EPOCH_SECONDS) * 1000;
assert(
  Number.isSafeInteger(cellDeadline) && cellDeadline > 0,
  "Expected the caller's cell deadline",
);
const workDeadline = cellDeadline - 60_000;
let commandSignal;
const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-published-driver-"));
const prefix = ownedPrefix
  ? path.join(runtime, "tools", `node-v${process.versions.node}`)
  : path.join(runtime, "npm");
if (ownedPrefix) {
  fs.mkdirSync(prefix, { recursive: true });
  fs.symlinkSync(path.basename(prefix), path.join(runtime, "tools", "node"));
}
const state = path.join(accountHome, ".openclaw");
assert(!fs.existsSync(state), "The published-driver cell requires a fresh account home");
const packageRoot = path.join(prefix, "lib/node_modules/openclaw");
let servingPackageRoot = packageRoot;
const bin = path.join(prefix, "bin");
const env = {
  PATH: `${bin}:${process.env.PATH}`,
  HOME: accountHome,
  TMPDIR: path.join(runtime, "tmp"),
  CI: "true",
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  OPENCLAW_NO_ONBOARD: "1",
  OPENCLAW_NO_PROMPT: "1",
  OPENCLAW_SKIP_PROVIDERS: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  npm_config_prefix: prefix,
  NPM_CONFIG_PREFIX: prefix,
  npm_config_cache: path.join(runtime, "npm-cache"),
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_loglevel: "error",
  XDG_RUNTIME_DIR: path.join(bin, "runtime"),
  DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(bin, "runtime/bus")}`,
  OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_LOG: path.join(artifacts, "systemctl.log"),
  OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE: path.join(runtime, "service.pid"),
  OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG: path.join(artifacts, "gateway.log"),
};
for (const directory of [env.HOME, env.TMPDIR, state, bin]) {
  fs.mkdirSync(directory, { recursive: true });
}

function writeJson(name, value) {
  fs.writeFileSync(path.join(artifacts, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Where the package path points, and what each release directory holds. This is a record of
 * what an updater left, so it never throws: an unreadable part is recorded as such.
 */
function describeLinkedRoot() {
  const servingPrefix =
    servingPackageRoot === packageRoot ? prefix : path.dirname(servingPackageRoot);
  const modulesPath = servingPackageRoot === packageRoot ? "lib/node_modules" : "";
  const read = (inspect) => {
    try {
      return inspect();
    } catch (error) {
      return { unreadable: error?.code ?? String(error) };
    }
  };
  return {
    packageRoot: read(() => {
      const stat = fs.lstatSync(servingPackageRoot);
      return stat.isSymbolicLink()
        ? { type: "link", target: fs.readlinkSync(servingPackageRoot) }
        : { type: stat.isDirectory() ? "directory" : "file" };
    }),
    resolved: read(() => path.relative(servingPrefix, fs.realpathSync(servingPackageRoot))),
    releases: read(() =>
      Object.fromEntries(
        fs.readdirSync(path.join(servingPrefix, "releases")).map((name) => [
          name,
          read(() => {
            const modules = path.join(servingPrefix, "releases", name, modulesPath);
            const manifest = path.join(modules, "openclaw/package.json");
            return {
              version: fs.existsSync(manifest) ? readJson(manifest).version : null,
              entries: fs.readdirSync(modules).toSorted(),
            };
          }),
        ]),
      ),
    ),
  };
}

async function run(name, command, args, allowFailure = false, commandEnv = env) {
  const started = Date.now();
  const diagnostic = name === "recorded-run" || name === "stop-service";
  const deadline = diagnostic ? cellDeadline - 5_000 : workDeadline;
  const cap = name === "recorded-run" ? 20_000 : name === "stop-service" ? 5_000 : Infinity;
  // Each managed command can spend another 5s terminating and 5s draining.
  const timeoutMs = Math.min(cap, deadline - started - (diagnostic ? 10_000 : 0));
  fs.writeFileSync(path.join(artifacts, "phase.txt"), `${name}\n`);
  const out = fs.openSync(path.join(artifacts, `${name}.stdout`), "w");
  const err = fs.openSync(path.join(artifacts, `${name}.stderr`), "w");
  const result = { status: null, signal: null, receivedSignal: null, exitCode: null };
  let failure;
  try {
    if (timeoutMs <= 0) {
      throw Object.assign(new Error(`${name} exhausted the cell budget`), { code: "ETIMEDOUT" });
    }
    result.exitCode = await runManagedCommand({
      bin: command,
      args,
      cwd: root,
      env: commandEnv,
      stdio: ["ignore", out, err],
      signal: diagnostic ? undefined : commandSignal,
      timeoutMs,
      timeoutKillGraceMs: 5_000,
      signalKillGraceMs: 5_000,
      abortKillGraceMs: 5_000,
      cleanupDrainTimeoutMs: 5_000,
      requireProcessTreeExit: true,
      onReady: (child) =>
        child.once("exit", (status, signal) => {
          result.status = status;
          result.signal = signal;
        }),
      onSignal: (signal) => {
        result.receivedSignal = signal;
      },
    });
  } catch (error) {
    failure = toErrorObject(error, `${name} failed`);
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
  const exitCode = failure?.code === "ETIMEDOUT" ? 124 : result.exitCode || 1;
  console.log(`${name}: exit=${result.status} durationMs=${Date.now() - started}`);
  writeJson(`${name}-exit`, {
    ...result,
    durationMs: Date.now() - started,
    error: failure ? String(failure) : undefined,
    code: failure?.code,
    processTreeState: hasUnjoinedWork(failure) ? "unjoined" : "terminated",
  });
  if (failure) {
    throw Object.assign(failure, { command: name, exitCode });
  }
  if (!allowFailure && result.exitCode !== 0) {
    throw Object.assign(new Error(`${name} failed; see ${artifacts}/${name}.stderr`), {
      command: name,
      exitCode,
    });
  }
  return result;
}

function output(name) {
  const text = fs.readFileSync(path.join(artifacts, `${name}.stdout`), "utf8");
  return JSON.parse(text.slice(text.indexOf("{")));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function packFailingGatewayTrialFixture(candidateTarball, outputTarball) {
  return {
    method: "candidate-failing-gateway-trial-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (packageDir, sourceVersion) => {
      const version = parseReleaseVersion(sourceVersion);
      assert(version, "The trial fixture requires a calendar-version candidate");
      stampFixtureVersion(
        packageDir,
        `${version.year}.${version.month}.${version.patch + 1}-first-hop.1`,
      );
      const relative = "dist/index.js";
      const entry = path.join(packageDir, relative);
      const source = fs.readFileSync(entry, "utf8");
      const start = source.startsWith("#!") ? source.indexOf("\n") + 1 : 0;
      const crash = `if (process.env.OPENCLAW_LAUNCHER_IPC === "1" && process.argv.includes("gateway")) { console.error("fixture: release trial Gateway exits before listening"); process.exit(1); }\n`;
      fs.writeFileSync(entry, source.slice(0, start) + crash + source.slice(start));
      const bytes = fs.readFileSync(entry);
      updateFixtureContentInventory(resolveFixturePaths(packageDir), (entries) =>
        entries.map((item) =>
          item.path === relative
            ? createPackageDistContentInventoryEntry(
                relative,
                {
                  bytes: bytes.byteLength,
                  digest: createHash("sha256").update(bytes).digest("hex"),
                },
                fs.statSync(entry).mode,
              )
            : item,
        ),
      );
    }),
  };
}

async function relabelCandidate(from, to) {
  const dir = path.join(runtime, "candidate-relabel");
  fs.mkdirSync(dir, { recursive: true });
  await run("candidate-relabel-extract", "tar", ["-xf", candidate, "-C", dir]);
  stampFixtureVersion(path.join(dir, "package"), to);
  const relabeled = path.join(runtime, "openclaw-candidate-relabeled.tgz");
  await run("candidate-relabel-pack", "tar", ["-czf", relabeled, "-C", dir, "package"]);
  writeJson("candidate-relabel", { from, to, package: relabeled });
  return relabeled;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => {
    server.close((error) =>
      error ? reject(toErrorObject(error, "Port close failed")) : resolve(),
    );
  });
  return port;
}

async function ready(name, port) {
  await run(name, process.execPath, [
    "scripts/e2e/lib/upgrade-survivor/probe-gateway.mjs",
    "--base-url",
    `http://127.0.0.1:${port}`,
    "--path",
    "/readyz",
    "--expect",
    "ready",
    "--timeout-ms",
    "30000",
    "--attempt-timeout-ms",
    "1000",
    "--out",
    path.join(artifacts, `${name}.json`),
  ]);
  assert.equal(readJson(path.join(artifacts, `${name}.json`)).status, 200);
}

process.exitCode = await runCancelableCommand(async (signal) => {
  commandSignal = signal;
  let fixtureInstalled = false;
  const failures = [];
  const followUps = [];
  try {
    let driverVersion = driverTag;
    if (driverTag === "latest") {
      await run("resolve-driver", "npm", ["view", "openclaw@latest", "version", "--json"]);
      driverVersion = JSON.parse(
        fs.readFileSync(path.join(artifacts, "resolve-driver.stdout"), "utf8"),
      );
    }
    const driverRelease = parseReleaseVersion(driverVersion);
    assert(
      driverRelease && ["stable", "extended-stable"].includes(classifyReleaseTrain(driverRelease)),
      "Driver must resolve to a final release",
    );
    const reportsRun = compareReleaseVersions(driverVersion, "2026.12.1") >= 0;
    const driverSeed = "/tmp/published-driver-cache/driver.tar";
    if (fs.existsSync(driverSeed)) {
      await run("restore-driver", "tar", ["-xf", driverSeed, "-C", prefix]);
    } else {
      await run("install-driver", "npm", [
        "install",
        "-g",
        `openclaw@${driverVersion}`,
        "--no-fund",
        "--no-audit",
      ]);
    }
    assert.equal(readJson(path.join(packageRoot, "package.json")).version, driverVersion);
    if (linkedRoot) {
      // Proposed layout, not shipped: each release in its own directory behind a linked
      // package path. A downgrade from such a release would leave a published updater on that
      // layout, and it must still update.
      const releaseRoot = path.join(prefix, "releases", driverVersion, "lib/node_modules/openclaw");
      fs.mkdirSync(path.dirname(releaseRoot), { recursive: true });
      fs.renameSync(packageRoot, releaseRoot);
      fs.symlinkSync(path.relative(path.dirname(packageRoot), releaseRoot), packageRoot);
      assert.equal(readJson(path.join(packageRoot, "package.json")).version, driverVersion);
      writeJson("linked-root-before", describeLinkedRoot());
    }
    await run("candidate-build", "tar", ["-xOf", candidate, "package/dist/build-info.json"]);
    let build = output("candidate-build");
    let candidatePackage = candidate;
    // Main can lag its published driver between a release and its forward-port.
    // Relabel only this synthetic fixture, preserving an actual selector upgrade.
    const fixtureVersion = publishedDriverFixtureVersion(build.version, driverVersion);
    if (fixtureVersion !== build.version) {
      candidatePackage = await relabelCandidate(build.version, fixtureVersion);
      build = { ...build, version: fixtureVersion };
    }
    const driverBuild =
      legacySqlite || reportsRun
        ? readJson(path.join(packageRoot, "dist/build-info.json"))
        : undefined;
    writeJson("inputs", {
      driverVersion,
      candidate: build,
      ...(legacySqlite
        ? {
            driverBuild,
            expectedSqliteStores: publishedDriverSqliteTargets(state),
          }
        : {}),
    });

    const updateTo = async (name, tarball, extra = []) => {
      await run(name + "-target", "tar", ["-xOf", tarball, "package/dist/build-info.json"]);
      return withPublishedDriverUpdate({
        fromVersion: readJson(path.join(servingPackageRoot, "package.json")).version,
        toVersion: output(name + "-target").version,
        tarball,
        env,
        runtime,
        signal: commandSignal,
        timeoutMs: Math.max(1, workDeadline - Date.now()),
        extra,
        run: (args, updateEnv) => run(name, "openclaw", args, true, updateEnv),
      });
    };

    const port = await freePort();
    const token = "published-driver-synthetic-token";
    const probe = async (name, version) => {
      await run(name, "openclaw", [
        "gateway",
        "probe",
        "--url",
        `ws://127.0.0.1:${port}`,
        "--token",
        token,
        "--json",
      ]);
      const target = output(name).targets.find((entry) => entry.url === `ws://127.0.0.1:${port}`);
      assert.equal(target?.connect.ok, true);
      assert.equal(target.server.version, version);
      return target;
    };
    const config = {
      gateway: {
        mode: "local",
        port,
        bind: "loopback",
        auth: { mode: "token", token },
        reload: { mode: "off" },
      },
      plugins: { enabled: false },
      agents: {
        ownership: "explicit",
        defaults: { heartbeat: { every: "0m" } },
        entries: {
          main: { workspace: path.join(runtime, "workspaces", "main") },
          second: { workspace: path.join(runtime, "workspaces", "second") },
        },
      },
    };
    for (const agent of Object.values(config.agents.entries)) {
      fs.mkdirSync(agent.workspace, { recursive: true });
    }
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, `${JSON.stringify(config)}\n`);
    await run("fixture", "bash", [
      "-c",
      'source "$1"; install_update_restart_systemctl_shim absent',
      "fixture",
      "scripts/e2e/lib/upgrade-survivor/update-restart-auth.sh",
    ]);
    fixtureInstalled = true;
    if (legacySqlite) {
      seedPublishedDriverSessionSources(state);
    }
    // PRs start from the serving Gateway's state; main/release proofs also seed
    // Doctor's broader repair state before exercising the same managed update.
    if (legacySqlite || process.env.GITHUB_EVENT_NAME !== "pull_request") {
      await run("seed-state", "openclaw", ["doctor", "--fix", "--non-interactive"]);
    }
    if (legacySqlite) {
      writeJson("sqlite-seeded", seedPublishedDriverLegacySqlite(state));
    }
    await run("install-service", "openclaw", ["gateway", "install", "--force", "--json"]);
    await ready("before-ready", port);
    if (legacySqlite) {
      const serving = await probe("running-before", driverVersion);
      const buildComparable =
        typeof serving.server.buildId === "string" && typeof driverBuild.buildId === "string";
      if (buildComparable) {
        assert.equal(serving.server.buildId, driverBuild.buildId);
      }
      writeJson("baseline-serving-identity", {
        installed: driverBuild,
        serving: serving.server,
        verification: buildComparable ? "version-and-build-id" : "version-only",
        ...(!buildComparable
          ? { limit: "Published driver did not expose both installed and serving build IDs" }
          : {}),
      });
    }
    const servicePid = () => {
      const supervisorPid = fs.readFileSync(
        env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE,
        "utf8",
      );
      return reportsRun ? gatewayListenerPid(Number(supervisorPid.trim()), port) : supervisorPid;
    };
    const beforePid = servicePid();
    const gateway = async (name, method, params) => {
      await run(name, "openclaw", [
        "gateway",
        "call",
        method,
        "--url",
        `ws://127.0.0.1:${port}`,
        "--token",
        token,
        "--timeout",
        "30000",
        "--json",
        "--params",
        JSON.stringify(params),
      ]);
      return output(name);
    };
    const sessions = [];
    for (const incognito of [false, true]) {
      const kind = incognito ? "incognito" : "durable";
      const marker = `published-driver-${kind}-${randomUUID()}`;
      const created = await gateway(`${kind}-create`, "sessions.create", {
        agentId: "main",
        ...(incognito ? { incognito: true } : { key: "agent:main:update-cell" }),
      });
      assert(created.ok && created.key && created.sessionId);
      assert.equal(created.runStarted, false, "Fixture unexpectedly started inference");
      if (incognito) {
        assert.equal(created.entry.incognito, true);
      }
      const params = { agentId: "main", sessionKey: created.key };
      const injected = await gateway(`${kind}-inject`, "chat.inject", {
        ...params,
        message: marker,
      });
      assert(injected.ok && injected.messageId);
      const history = await gateway(`${kind}-before`, "chat.history", { ...params, limit: 20 });
      assert.equal(history.sessionId, created.sessionId);
      assert(
        JSON.stringify(history.messages).includes(marker),
        `${kind} content missing before update`,
      );
      sessions.push({ kind, marker, params, sessionId: created.sessionId });
    }
    const inspectIncognito = (name) => {
      // Published updaters swap inside the directory behind a linked package path, so their
      // backups land beside the link's target.
      const packageParents = [
        path.dirname(packageRoot),
        ...(linkedRoot ? [path.dirname(fs.realpathSync(packageRoot))] : []),
      ];
      const backups = packageParents.flatMap((parent) =>
        fs
          .readdirSync(parent)
          .filter((entry) => /^\.openclaw[.-]package-(?:backup|activation)-/u.test(entry))
          .map((entry) => path.join(parent, entry)),
      );
      writeJson(name, assertNoIncognitoArtifacts([state, ...backups], sessions[1].marker));
    };
    inspectIncognito("incognito-artifacts-before");
    // Seed retained 2026.9.7 state after baseline setup: newer published Doctors
    // reject these sidecars, while candidate repair must carry them unchanged.
    const orphanSidecar = path.join(state, "credentials/auth-profiles", `${"e".repeat(32)}.json`);
    const orphanSidecarBytes = `${JSON.stringify({
      version: 1,
      profileId: "openai-codex:default",
      provider: "openai-codex",
      encrypted: {
        algorithm: "aes-256-gcm",
        iv: "c3ludGg=",
        tag: "c3ludGg=",
        ciphertext: "c3ludGg=",
      },
    })}\n`;
    fs.mkdirSync(path.dirname(orphanSidecar), { recursive: true });
    fs.writeFileSync(orphanSidecar, orphanSidecarBytes, { mode: 0o600 });
    if (crashGateway) {
      // The service pid file names its supervisor, not the Gateway holding state.
      const lockPath = path.join(
        state,
        "tmp",
        `openclaw-${process.getuid()}`,
        "gateway.state.lock",
      );
      const holder = readJson(lockPath);
      process.kill(holder.pid, "SIGKILL");
      await run("verify-crash", process.execPath, [
        "--input-type=module",
        "-e",
        "import fs from 'node:fs'; const until = Date.now() + 5000; while (fs.existsSync('/proc/' + process.argv[1])) { if (Date.now() >= until) process.exit(1); await new Promise(r => setTimeout(r, 10)); }",
        String(holder.pid),
      ]);
      // Settle the supervisor before its restart timer, without a clean Gateway shutdown.
      await run("stop-crashed-service", "systemctl", [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
      const retained = readJson(lockPath);
      assert.equal(retained.ownerId, holder.ownerId, "Crash lost its legacy lock");
      writeJson("crashed-gateway-lock", { lockPath, holder: retained });
    }
    const retainedWikiConfig = {
      ingest: { autoCompile: false },
      render: { createBacklinks: false },
      obsidian: { useOfficialCli: false },
    };
    const legacyWikiConfig = {
      ingest: { ...retainedWikiConfig.ingest, maxConcurrentJobs: 4, allowUrlIngest: false },
      render: { ...retainedWikiConfig.render, preserveHumanBlocks: false },
      obsidian: { ...retainedWikiConfig.obsidian, openAfterWrites: true },
    };
    // Ollama setup in 2026.11.6 saved the full window as the output cap. A user
    // can author the same value; the published updater's --yes is not consent to remove it.
    const cloudModel = "deepseek-v4.1-flash:cloud";
    if (scopedRestore) {
      const beforeUpdate = readJson(env.OPENCLAW_CONFIG_PATH);
      beforeUpdate.plugins.entries ??= {};
      beforeUpdate.plugins.entries["memory-wiki"] = { config: legacyWikiConfig };
      beforeUpdate.models ??= {};
      beforeUpdate.models.providers ??= {};
      beforeUpdate.models.providers.ollama = {
        api: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        models: [
          { id: cloudModel, name: cloudModel, contextWindow: 1_048_576, maxTokens: 1_048_576 },
        ],
      };
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, `${JSON.stringify(beforeUpdate)}\n`);
    }
    let update;
    let updateFailure;
    const sqliteBefore = legacySqlite ? inspectPublishedDriverSqlite(state, 0) : undefined;
    if (sqliteBefore) {
      writeJson("sqlite-before-update", sqliteBefore);
    }
    try {
      update = await updateTo("update", candidatePackage);
      if (update.exitCode !== 0) {
        updateFailure = Object.assign(new Error("Published updater failed"), {
          command: "update",
          exitCode: update.exitCode || 1,
        });
      }
    } catch (error) {
      updateFailure = toErrorObject(error, "Published updater failed");
    }
    // Record the layout the updater left whether or not it succeeded: a published updater that
    // cannot handle a linked package path is the failure this mode exists to explain.
    if (linkedRoot) {
      writeJson("linked-root-after", describeLinkedRoot());
    }
    // Public status belongs after updater settlement and before fixture teardown.
    // A failed query is secondary to the original update outcome.
    if (updateFailure) {
      failures.push(updateFailure);
      if (hasUnjoinedWork(updateFailure)) {
        throw updateFailure;
      }
    }
    await run("recorded-run", "openclaw", ["update", "status", "--json"]);
    if (updateFailure) {
      throw updateFailure;
    }
    const result = output("update");
    // Since 2026.12.1 the driver's JSON output is the durable run, not its legacy wrapper.
    const resultRun = reportsRun ? result : result.run;
    const recorded = output("recorded-run").lastRun;
    assert(recorded, "Update omitted its durable run");
    for (const record of [resultRun, recorded].filter(Boolean)) {
      assert(
        !/candidate-startup-failed|authority-check-failed/i.test(JSON.stringify(record)),
        "Update recorded startup or authority failure",
      );
      for (const step of record.steps ?? []) {
        if (step.step?.startsWith("warning:")) {
          assert(
            !/canary|identity|lease/i.test(JSON.stringify(step)),
            `Update boundary warning: ${JSON.stringify(step)}`,
          );
        }
      }
    }
    assert.equal(update.status, 0, "Published updater failed");
    assert.equal(result.status, reportsRun ? "succeeded" : "ok");
    assert.equal(recorded.runId, resultRun?.runId, "Status read a different update run");
    assert.equal(recorded.phase, "finished");
    assert.equal(recorded.status, "succeeded");
    assert.equal(result.after?.version, build.version);
    // This driver degrades past the walk cap that 2026.9.x updaters enforce, so check the tree
    // it installed against the release budget those updaters still need. Public update status
    // resolves product-owned release slots; do not import product internals into this harness.
    const selectedPackageRelease = output("recorded-run").packageReleases?.find(
      (release) => release.selected,
    );
    servingPackageRoot = reportsRun ? output("recorded-run").update.root : packageRoot;
    assert.deepEqual(readJson(path.join(servingPackageRoot, "dist/build-info.json")), build);
    if (reportsRun) {
      assert.equal(selectedPackageRelease?.leased, true, "Selected release is not serving");
      assert.deepEqual(readJson(path.join(packageRoot, "dist/build-info.json")), driverBuild);
    }
    if (selectedPackageRelease) {
      assert.equal(
        fs.realpathSync(servingPackageRoot),
        selectedPackageRelease.path,
        "Update status selected a different serving package root",
      );
    }
    const installedTree = await measureInstalledPackageTree(fs.realpathSync(servingPackageRoot));
    writeJson("installed-tree", {
      entries: installedTree.entries,
      bytes: installedTree.bytes,
      contributors: installedTree.contributors.slice(0, 10),
    });
    assert.deepEqual(
      evaluateInstalledPackageBudget(installedTree),
      [],
      `Installed candidate tree exceeds the release budget (${installedTree.entries} entries, ${installedTree.bytes} bytes); see docs/ci/release-validation/package-acceptance.md#installed-package-tree-budget`,
    );
    assert.equal(fs.readFileSync(orphanSidecar, "utf8"), orphanSidecarBytes);
    assert.notEqual(servicePid(), beforePid, "Update did not replace the managed service");
    await ready("after-ready", port);
    const target = await probe("running-version", build.version);
    if (legacySqlite || reportsRun) {
      assert.equal(typeof build.buildId, "string", "Candidate build identity is missing");
      assert.equal(target.server.buildId, build.buildId);
    }
    for (const session of sessions) {
      const history = await gateway(`${session.kind}-after`, "chat.history", {
        ...session.params,
        limit: 20,
      });
      if (session.kind === "incognito") {
        assert.deepEqual(history.messages, [], "Incognito content survived restart");
      } else {
        assert.equal(history.sessionId, session.sessionId);
        assert(JSON.stringify(history.messages).includes(session.marker), "Durable content lost");
      }
    }
    inspectIncognito("incognito-artifacts-after");
    if (sqliteBefore) {
      const sqliteAfter = inspectPublishedDriverSqlite(state, 2);
      writeJson("sqlite-after-update", sqliteAfter);
      await run("stop-before-repeat", path.join(bin, "systemctl"), [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
      const settledSqlite = inspectPublishedDriverSqlite(state, 2);
      writeJson("sqlite-after-stop", settledSqlite);
      assertPublishedDriverReclaimed(
        readJson(path.join(artifacts, "sqlite-seeded.json")),
        settledSqlite,
      );
      env.OPENCLAW_UPDATE_IN_PROGRESS = "1";
      try {
        await run("repeat-maintenance", "openclaw", ["doctor", "--fix", "--non-interactive"]);
      } finally {
        delete env.OPENCLAW_UPDATE_IN_PROGRESS;
      }
      writeJson("sqlite-after-repeat", inspectPublishedDriverSqlite(state, 2));
      assert(
        !fs
          .readFileSync(path.join(artifacts, "repeat-maintenance.stdout"), "utf8")
          .includes("Enabling incremental SQLite reclamation once:"),
        "Second maintenance repeated conversion",
      );
    }
    if (scopedRestore) {
      const afterUpdate = readJson(env.OPENCLAW_CONFIG_PATH);
      assert.equal(
        afterUpdate.models.providers.ollama.models.find((row) => row.id === cloudModel)?.maxTokens,
        1_048_576,
        "Unattended update removed or changed the saved Ollama Cloud output cap",
      );
      let configBackup = env.OPENCLAW_CONFIG_PATH + ".pre-update";
      if (reportsRun) {
        // The resident launcher restores the preimage named by this release's trial manifest.
        const manifest = readJson(path.join(path.dirname(selectedPackageRelease.path), ".restore"));
        assert.equal(manifest.runId, recorded.runId, "Config backup belongs to another update");
        configBackup = manifest.files.find(
          (entry) => entry.live === env.OPENCLAW_CONFIG_PATH,
        )?.preimage;
        assert(configBackup, "Restore manifest omitted the original config");
      }
      assert.deepEqual(
        readJson(configBackup).plugins.entries["memory-wiki"].config,
        legacyWikiConfig,
        "Update backup lost the original Memory Wiki settings",
      );
      assert.deepEqual(
        afterUpdate.plugins.entries["memory-wiki"].config,
        retainedWikiConfig,
        "Update must remove only the retired Memory Wiki settings",
      );
      await run("stop-before-scoped-restore", path.join(bin, "systemctl"), [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
      await provePublishedDriverScopedRestore({
        packageRoot: servingPackageRoot,
        state,
        env,
        artifacts,
        run,
        writeJson,
      });
    }

    if (followUp) {
      // Each follow-up runs the installed updater, so it exercises the candidate's own code.
      const releaseOf = (version) =>
        Object.entries(describeLinkedRoot().releases ?? {}).find(
          ([name, entry]) => !name.startsWith(".") && entry.version === version,
        )?.[0];
      const selectedRelease = () => {
        const servingPrefix =
          servingPackageRoot === packageRoot ? prefix : path.dirname(servingPackageRoot);
        const resolved = path
          .relative(servingPrefix, fs.realpathSync(servingPackageRoot))
          .split(path.sep);
        return resolved[0] === "releases" ? resolved[1] : undefined;
      };
      const before = describeLinkedRoot();
      writeJson("release-layout-before-follow-up", before);
      if (followUp === "rebind" || followUp === "in-place") {
        // The state under test: the published updater bound the service to a release path.
        const unitBefore = fs.readFileSync(
          path.join(accountHome, ".config/systemd/user/openclaw-gateway.service"),
          "utf8",
        );
        writeJson("service-unit-before-follow-up", { unit: unitBefore });
        assert(
          unitBefore.includes(`${path.sep}releases${path.sep}`),
          "The published updater did not bind the service to a release path",
        );
      }
      const firstBytes = () =>
        ["package.json", "dist/build-info.json"].map((file) =>
          fs.readFileSync(path.join(fs.realpathSync(servingPackageRoot), file), "utf8"),
        );
      const firstBefore = firstBytes();
      const firstReleaseRoot = fs.realpathSync(servingPackageRoot);
      const configBeforeFollowUp = readJson(env.OPENCLAW_CONFIG_PATH);
      const temporaryLinks = () =>
        fs
          .readdirSync(path.dirname(servingPackageRoot))
          .filter((name) => name.startsWith(".openclaw.release-link-"));
      const second = path.join(runtime, "openclaw-follow-up.tgz");
      const fixture =
        followUp === "rollback"
          ? packFailingGatewayTrialFixture(candidatePackage, second)
          : packFirstHopUpdateFixture(candidatePackage, second, 1);
      writeJson("follow-up-candidate", fixture);
      const npmLauncher = "../lib/node_modules/openclaw/openclaw.mjs";
      if (followUp === "launcher") {
        // Another installer's absolute launcher: npm stages the relative one, so the
        // release switch would change a file outside the release.
        assert.equal(fs.readlinkSync(path.join(bin, "openclaw")), npmLauncher);
        fs.rmSync(path.join(bin, "openclaw"));
        fs.symlinkSync(path.join(servingPackageRoot, "openclaw.mjs"), path.join(bin, "openclaw"));
      }
      if (followUp === "in-place") {
        // With the Gateway running, its 30-second installation check can restart it into the
        // replaced package while update Doctor stops it; Doctor then fails the update. That race
        // belongs to every --no-restart package update, not to this layout, so this cell
        // checks the in-place replacement without it.
        await run("follow-up-stop", path.join(bin, "systemctl"), [
          "--user",
          "stop",
          "openclaw-gateway.service",
        ]);
      }
      const switched = await updateTo(
        "follow-up-update",
        second,
        followUp === "in-place" ? ["--no-restart"] : [],
      );
      const after = describeLinkedRoot();
      writeJson("release-layout-after-follow-up", after);
      const serviceUnit = () =>
        fs.readFileSync(
          path.join(accountHome, ".config/systemd/user/openclaw-gateway.service"),
          "utf8",
        );
      if (followUp === "rebind") {
        // The release the service starts is replaced in place, and the restart rebinds the
        // service to the package path.
        assert.equal(switched.exitCode, 0, "The update of a release-bound service failed");
        assert.equal(output("follow-up-update").status, "ok");
        assert.deepEqual(
          after.packageRoot,
          before.packageRoot,
          "The in-place update moved the link",
        );
        assert.equal(
          readJson(path.join(firstReleaseRoot, "package.json")).version,
          fixture.targetVersion,
          "The selected release was not updated",
        );
        const rebound = serviceUnit();
        writeJson("follow-up-service-unit", { unit: rebound });
        assert(
          !rebound.includes(`${path.sep}releases${path.sep}`),
          "The restart did not rebind the service to the package path",
        );
        await ready("follow-up-ready", port);
        await probe("follow-up-running-version", fixture.targetVersion);
        // With the service on the package path, the next update switches releases.
        const third = path.join(runtime, "openclaw-follow-up-2.tgz");
        const next = packFirstHopUpdateFixture(candidatePackage, third, 2);
        writeJson("follow-up-candidate-2", next);
        const switchedNext = await updateTo("follow-up-switch", third);
        writeJson("release-layout-after-switch", describeLinkedRoot());
        assert.equal(switchedNext.exitCode, 0, "The update after the rebind failed");
        assert.equal(selectedRelease(), releaseOf(next.targetVersion), "The link did not switch");
        assert(
          !serviceUnit().includes(`${path.sep}releases${path.sep}`),
          "The service names a release path after the switch",
        );
        assert.deepEqual(temporaryLinks(), [], "The switch left a temporary link");
        await ready("follow-up-switch-ready", port);
        await probe("follow-up-switch-running-version", next.targetVersion);
        followUps.push({ mode: followUp, rebound: true, selected: selectedRelease() });
      } else if (followUp === "in-place") {
        // Without a restart the service cannot be rebound; the release it starts is replaced.
        assert.equal(switched.exitCode, 0, "The in-place update failed");
        assert.equal(output("follow-up-update").status, "ok");
        assert.deepEqual(
          after.packageRoot,
          before.packageRoot,
          "The in-place update moved the link",
        );
        assert.equal(
          fs.realpathSync(servingPackageRoot),
          firstReleaseRoot,
          "Another release is selected",
        );
        assert.equal(
          readJson(path.join(firstReleaseRoot, "package.json")).version,
          fixture.targetVersion,
          "The selected release was not updated",
        );
        // A release behind its link is replaced without a journal. The image has a
        // system perl, so the exchange publishes and the two moves do not run.
        assert.match(
          (output("follow-up-update").steps ?? []).find(({ name }) => name === "package-swap")
            ?.stdoutTail ?? "",
          /published by an atomic exchange \(/u,
          "The in-place replacement did not use the atomic exchange",
        );
        assert.match(
          fs.readFileSync(path.join(artifacts, "follow-up-update.stdout"), "utf8") +
            fs.readFileSync(path.join(artifacts, "follow-up-update.stderr"), "utf8"),
          /gateway install --force/u,
          "The rebind command was not reported",
        );
        assert.deepEqual(temporaryLinks(), [], "The update left a temporary link");
        await run("follow-up-restart", path.join(bin, "systemctl"), [
          "--user",
          "restart",
          "openclaw-gateway.service",
        ]);
        await ready("follow-up-ready", port);
        await probe("follow-up-running-version", fixture.targetVersion);
        followUps.push({ mode: followUp, link: after.packageRoot });
      } else if (followUp === "launcher") {
        // The added launcher rules out a switch; the swap replaces the package path instead.
        assert.equal(switched.exitCode, 0, "The update with an added launcher failed");
        assert.equal(output("follow-up-update").status, "ok");
        assert.equal(after.packageRoot.type, "directory", "The swap did not replace the link");
        assert.match(
          JSON.stringify(output("follow-up-update").steps ?? []),
          /release layout was not used/u,
          "The fallback was not recorded",
        );
        // That swap publishes a plain directory through the publication journal. The image
        // has a system perl, so the exchange publishes and the two moves do not run.
        assert.match(
          fs.readFileSync(path.join(artifacts, "follow-up-update.stderr"), "utf8"),
          /Package publication recovery: /u,
          "The fallback swap prepared no publication journal",
        );
        assert.match(
          (output("follow-up-update").steps ?? []).find(({ name }) => name === "package-swap")
            ?.stdoutTail ?? "",
          /published by an atomic exchange \(/u,
          "The journaled publication did not use the atomic exchange",
        );
        assert.equal(
          fs.readlinkSync(path.join(bin, "openclaw")),
          npmLauncher,
          "The swap did not replace the launcher",
        );
        // Stage cleanup removed the release directory the candidate was staged in.
        assert.deepEqual(
          Object.entries(after.releases ?? {}).filter(
            ([name, entry]) => !name.startsWith(".") && !entry.version,
          ),
          [],
          "The fallback left an empty release directory",
        );
        await ready("follow-up-ready", port);
        await probe("follow-up-running-version", fixture.targetVersion);
        // The next update adopts the directory and switches releases again.
        const third = path.join(runtime, "openclaw-follow-up-2.tgz");
        const next = packFirstHopUpdateFixture(candidatePackage, third, 2);
        writeJson("follow-up-candidate-2", next);
        const adopted = await updateTo("follow-up-adopt", third);
        const afterAdopt = describeLinkedRoot();
        writeJson("release-layout-after-adopt", afterAdopt);
        assert.equal(adopted.exitCode, 0, "The update after the fallback failed");
        assert.equal(afterAdopt.packageRoot.type, "link", "The next update did not adopt");
        assert.equal(selectedRelease(), releaseOf(next.targetVersion));
        assert(releaseOf(fixture.targetVersion), "The adopted release is not retained");
        assert(
          !serviceUnit().includes(`${path.sep}releases${path.sep}`),
          "The service names a release path",
        );
        assert.deepEqual(temporaryLinks(), [], "The switch left a temporary link");
        await ready("follow-up-adopt-ready", port);
        await probe("follow-up-adopt-running-version", next.targetVersion);
        followUps.push({ mode: followUp, fallback: after.packageRoot, adopted: selectedRelease() });
      } else {
        await run("follow-up-status", "openclaw", ["update", "status", "--json"]);
        const status = output("follow-up-status");
        writeJson("follow-up-releases", status.packageReleases ?? null);
        assert.equal(after.packageRoot.type, "link", "The candidate did not leave a release link");
        assert(
          !JSON.stringify(status.lastRun ?? {}).includes("packageRelease"),
          "Public run history exposed the release record",
        );
        // An unstamped main candidate can share the published driver's version.
        // Keep the exact release selected after the first update, not the first version match.
        const firstRelease = selectedPackageRelease?.id ?? releaseOf(build.version);
        assert(firstRelease, "The first candidate is not retained as a release");
        // The service must name the package path; a release path would pin it. In "rebind" a
        // published updater wrote a release path, and the candidate's restart rebinds it.
        const unit = serviceUnit();
        writeJson("follow-up-service-unit", { unit });
        assert(
          !unit.includes(`${path.sep}releases${path.sep}`),
          "The service names a release path",
        );
        assert.deepEqual(temporaryLinks(), [], "The switch left a temporary link");
        // The previous release is never written: compare the bytes it served before.
        assert.deepEqual(
          ["package.json", "dist/build-info.json"].map((file) =>
            fs.readFileSync(
              path.join(
                (status.packageReleases ?? []).find((release) => release.id === firstRelease)
                  ?.path ?? firstReleaseRoot,
                file,
              ),
              "utf8",
            ),
          ),
          firstBefore,
          "The previous release changed",
        );
        if (followUp === "rollback") {
          const trial = status.releaseStatus?.trial;
          assert(trial, "Rollback omitted its release trial");
          assert.equal(trial.phase, "rolled-back", "The launcher did not roll back the trial");
          assert.equal(trial.outcome?.status, "rolled-back");
          assert.match(trial.outcome?.reason ?? "", /new build failed to start/u);
          assert.match(
            trial.outcome?.stderrTail ?? "",
            /fixture: release trial Gateway exits before listening/u,
            "The injected candidate failure was not reached",
          );
          assert.match(
            fs.readFileSync(env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_DAEMON_LOG, "utf8"),
            /new build failed to start; switched back to /u,
            "The launcher did not report its switch-back",
          );
          assert.notEqual(switched.exitCode, 0, "The faulted update reported success");
          assert.equal(fs.realpathSync(trial.previous), firstReleaseRoot);
          assert.equal(fs.realpathSync(status.update.root), firstReleaseRoot);
          assert.equal(status.releaseStatus.selectedRelease?.path, firstReleaseRoot);
          const receipt = status.lastRun;
          assert(receipt, "Rollback omitted its durable receipt");
          assert.equal(receipt.runId, output("follow-up-update").runId);
          assert.notEqual(receipt.runId, recorded.runId, "Status still reports the initial update");
          assert.equal(receipt.phase, "finished", "Rollback receipt is not terminal");
          assert(
            ["failed", "rolled-back"].includes(receipt.status),
            "Rollback receipt reports success",
          );
          assert.match(receipt.reason ?? "", /new build failed to start/u);
          assert.equal(receipt.verification?.rollbackOutcome?.status, "succeeded");
          assert.equal(status.activeRun ?? null, null, "Rollback left an active update");
          assert(
            !["pending", "trial", "restoring"].includes(status.releaseStatus?.trial?.phase),
            "Rollback left an unsettled release trial",
          );
          assert.deepEqual(
            readJson(env.OPENCLAW_CONFIG_PATH),
            configBeforeFollowUp,
            "Rollback left configuration half-migrated",
          );
          writeJson("rollback-receipt", receipt);
          await ready("follow-up-ready", port);
          await probe("follow-up-running-version", build.version);
          followUps.push({
            mode: followUp,
            selected: firstRelease,
            exitCode: switched.exitCode,
            runId: receipt.runId,
            phase: receipt.phase,
            status: receipt.status,
            reason: receipt.reason,
            readyz: 200,
            runningVersion: build.version,
            configRestored: true,
          });
        } else {
          assert.equal(switched.exitCode, 0, "The candidate's own update failed");
          assert.equal(output("follow-up-update").status, "succeeded");
          const trial = status.releaseStatus?.trial;
          assert.equal(trial?.phase, "committed", "The candidate trial did not commit");
          assert.equal(fs.realpathSync(trial.previous), firstReleaseRoot);
          const secondRelease = (status.packageReleases ?? []).find((release) => release.selected);
          assert(secondRelease, "Public status omitted the selected candidate release");
          assert.equal(secondRelease.version, fixture.targetVersion);
          assert.equal(fs.realpathSync(status.update.root), secondRelease.path);
          assert.equal(status.releaseStatus.selectedRelease?.path, secondRelease.path);
          // A first conversion can move the serving slot to the state-owned release prefix.
          // Public inventories are scoped to that slot, not to every older installation prefix.
          const retained =
            path.resolve(status.update.root) === path.resolve(output("recorded-run").update.root)
              ? (output("recorded-run").packageReleases ?? []).map(({ id }) => id)
              : [];
          assert.deepEqual(
            (status.packageReleases ?? [])
              .map(({ id, selected }) => ({ id, selected }))
              .toSorted((left, right) => left.id.localeCompare(right.id)),
            [...new Set([...retained, secondRelease.id])]
              .map((id) => ({ id, selected: id === secondRelease.id }))
              .toSorted((left, right) => left.id.localeCompare(right.id)),
          );
          await ready("follow-up-ready", port);
          await probe("follow-up-running-version", fixture.targetVersion);
          followUps.push({ mode: followUp, selected: secondRelease.id, previous: firstRelease });
        }
        for (const session of sessions.filter(({ kind }) => kind === "durable")) {
          const history = await gateway(`${session.kind}-after-follow-up`, "chat.history", {
            ...session.params,
            limit: 20,
          });
          assert.equal(
            history.sessionId,
            session.sessionId,
            "Rollback changed the durable session",
          );
          assert(JSON.stringify(history.messages).includes(session.marker), "Durable content lost");
        }
      }
    }
    writeJson("summary", {
      followUps,
      driverVersion,
      candidate: build,
      runId: recorded.runId,
      phase: recorded.phase,
      readyz: 200,
      runningVersion: target.server.version,
    });
    console.log(
      `PASS published ${driverVersion} → candidate ${build.version} (${build.commit}): finished, readyz=200, running version verified`,
    );
  } catch (error) {
    if (!failures.includes(error)) {
      failures.push(error);
    }
  }
  if (!failures.some(hasUnjoinedWork) && fixtureInstalled) {
    try {
      await run("stop-service", path.join(bin, "systemctl"), [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.some((error) => hasUnjoinedWork(error) || error.command === "stop-service")) {
    writeJson("retained-runtime", {
      runtime,
      reason: "Owned work or service cleanup did not settle",
    });
  } else {
    try {
      fs.rmSync(runtime, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    const failure =
      failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "Published-driver cell failed", { cause: failures[0] });
    console.error(failure);
    writeJson("failure", {
      failures: failures.map((error) => ({
        command: error.command,
        message: String(error),
        exitCode: error.exitCode,
        unjoined: hasUnjoinedWork(error),
      })),
    });
    fs.writeFileSync(path.join(artifacts, "phase.txt"), `${failures[0].command ?? "assertions"}\n`);
    if (hasUnjoinedWork(failure)) {
      throw failure;
    }
    return failures[0].exitCode || 1;
  }
  return 0;
});
