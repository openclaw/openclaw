#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  evaluateInstalledPackageBudget,
  measureInstalledPackageTree,
} from "../../../check-openclaw-installed-package-budget.mts";
import { isCommandCancellation, runCancelableCommand } from "../../../lib/cancelable-command.mts";
import { toErrorObject } from "../../../lib/error-format.mts";
import { hasUnjoinedWork, runManagedCommand } from "../../../lib/managed-child-process.mts";
import { resolveNpmJsonString } from "../../../lib/npm-json-output.mts";
import { createPackageDistContentInventoryEntry } from "../../../lib/package-dist-inventory-contract.mts";
import {
  classifyReleaseTrain,
  compareReleaseVersions,
  parseReleaseVersion,
} from "../../../lib/release-version.mjs";
import { applyMockOpenAiModelConfig } from "../fixtures/mock-openai-config.mjs";
import {
  packFirstHopUpdateFixture,
  packTransformedFixture,
  resolveFixturePaths,
  stampFixtureVersion,
  updateFixtureContentInventory,
} from "../update-first-hop-package-fixtures.mjs";
import { gatewayListenerPid } from "./gateway-listener-pid.mjs";
import { assertNoIncognitoArtifacts } from "./incognito-artifacts.mjs";
import { readDatabase } from "./observations.mjs";
import { provePublishedDriverScopedRestore } from "./published-driver-scoped-restore.mjs";
import {
  assertPublishedDriverReclaimed,
  inspectPublishedDriverSqlite,
  publishedDriverSqliteTargets,
  seedPublishedDriverLegacySqlite,
  seedPublishedDriverSessionSources,
} from "./published-driver-sqlite.mjs";
import {
  assertPublishedDriverResidentVerification,
  publishedDriverActivationPath,
  publishedDriverFixtureVersion,
  readPublishedDriverConfigBackup,
  withPublishedDriverUpdate,
} from "./published-driver-update.mjs";
import { seedSavedFailureAlert } from "./saved-failure-alert.mjs";
import { readSqliteStoreFacts } from "./schema-store-facts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const [candidateArg, artifactsArg, driverTag = "latest", observation] = process.argv.slice(2);
const differential = observation === "differential";
const savedFailureAlert = observation === "saved-failure-alert";
const stockCron = observation === "stock-cron";
const legacySqlite = process.env.OPENCLAW_PUBLISHED_DRIVER_LEGACY_SQLITE === "1";
const scopedRestore = process.env.OPENCLAW_PUBLISHED_DRIVER_SCOPED_RESTORE === "1";
const crashGateway = process.env.OPENCLAW_PUBLISHED_DRIVER_CRASH_GATEWAY === "1";
const linkedRoot = process.env.OPENCLAW_PUBLISHED_DRIVER_LINKED_ROOT === "1";
const ownedPrefix = process.env.OPENCLAW_PUBLISHED_DRIVER_OWNED_PREFIX === "1";
const followUp = process.env.OPENCLAW_PUBLISHED_DRIVER_FOLLOW_UP ?? "";
assert(["", "switch", "rollback"].includes(followUp), "Unknown follow-up mode");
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
  OPENCLAW_SKIP_PROVIDERS: savedFailureAlert ? "0" : "1",
  OPENCLAW_SKIP_CHANNELS: savedFailureAlert ? "0" : "1",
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

function describeLinkedRoot() {
  const stat = fs.lstatSync(packageRoot);
  return {
    packageRoot: stat.isSymbolicLink()
      ? { type: "link", target: fs.readlinkSync(packageRoot) }
      : { type: stat.isDirectory() ? "directory" : "file" },
    resolved: fs.realpathSync(packageRoot),
  };
}

async function run(name, command, args, allowFailure = false, commandEnv = env, cwd = root) {
  const started = Date.now();
  const diagnostic = name === "recorded-run" || name === "stop-service";
  const deadline = diagnostic ? cellDeadline - 5_000 : workDeadline;
  const cap = name === "recorded-run" ? 20_000 : name === "stop-service" ? 5_000 : Infinity;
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
      cwd,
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
    savedFailureAlert ? "120000" : "30000",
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
  let alertFixture;
  let reportSavedAlertSuccess;
  let mockController;
  let mockCompletion;
  let providerApi;
  const providerRequests = [];
  const failures = [];
  const followUps = [];
  let fingerprint;
  let observedFailure;
  let observedTarget;
  try {
    let driverVersion = driverTag;
    if (driverTag === "latest") {
      await run("resolve-driver", "npm", ["view", "openclaw@latest", "version", "--json"]);
      driverVersion = resolveNpmJsonString(
        JSON.parse(fs.readFileSync(path.join(artifacts, "resolve-driver.stdout"), "utf8")),
      );
      assert(
        driverVersion,
        "npm latest must return a version string or a single-element string array",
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
    const fixtureVersion = publishedDriverFixtureVersion(build.version, driverVersion);
    if (fixtureVersion !== build.version) {
      candidatePackage = await relabelCandidate(build.version, fixtureVersion);
      build = { ...build, version: fixtureVersion };
    }
    const driverBuild =
      differential || legacySqlite || reportsRun || savedFailureAlert
        ? readJson(path.join(packageRoot, "dist/build-info.json"))
        : undefined;
    if (differential) {
      assert(build.buildId, "Differential target needs a build ID");
      assert.notEqual(
        build.buildId,
        driverBuild.buildId,
        "Choose an earlier driver for a real update",
      );
    }
    writeJson("inputs", {
      driverVersion,
      ...(savedFailureAlert ? { scenario: "saved-failure-alert" } : {}),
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

    if (differential && driverVersion === "2026.9.9") {
      const offlineEnv = {
        HOME: accountHome,
        PATH: env.PATH,
        TMPDIR: env.TMPDIR,
        CI: "1",
        OPENCLAW_CONFIG_PATH: env.OPENCLAW_CONFIG_PATH,
        OPENCLAW_STATE_DIR: state,
        npm_config_prefix: prefix,
        npm_config_cache: env.npm_config_cache,
      };
      const cli = path.join(bin, "openclaw");
      await run("driver-version", cli, ["--version"], false, offlineEnv, accountHome);
      fs.writeFileSync(
        env.OPENCLAW_CONFIG_PATH,
        '{"gateway":{"mode":"local","bind":"loopback"}}\n',
      );
      const updated = await run(
        "update",
        cli,
        [
          "update",
          "--timeout",
          "2100",
          "--tag",
          candidatePackage,
          "--yes",
          "--no-restart",
          "--json",
        ],
        true,
        offlineEnv,
        accountHome,
      );
      const result = output("update");
      const doctor = result.steps.find((step) => step.name === "openclaw doctor");
      assert(doctor && Number.isInteger(doctor.exitCode), "Update did not reach its Doctor child");
      const installedExpectedBuild =
        readJson(path.join(packageRoot, "dist/build-info.json")).buildId === build.buildId;
      const integrity = readDatabase(
        path.join(state, "state/openclaw.sqlite"),
        (db) => db.prepare("PRAGMA quick_check").get().quick_check,
      );
      const signatures = (doctor.failureFacts ?? []).map((fact) => fact.check + ": " + fact.code);
      if (
        /Update migration could not take exclusive access to .*openclaw\.sqlite: another connection still has it open/u.test(
          [doctor.stderrTail, doctor.stdoutTail].join("\n"),
        )
      ) {
        signatures.push("Doctor: exclusive access to shared SQLite blocked by an open connection");
      }
      const success =
        updated.status === 0 &&
        result.status === "ok" &&
        doctor.exitCode === 0 &&
        installedExpectedBuild &&
        integrity === "ok";
      fs.rmSync(runtime, { recursive: true, force: true });
      writeJson("differential", {
        mode: "no-restart",
        reportedStatus: result.status,
        reason: result.reason ?? null,
        doctorExit: doctor.exitCode,
        doctorDurationMs: doctor.durationMs,
        errorSignatures: signatures,
        installedExpectedBuild,
        integrity,
        productFailure: !success,
      });
      return success ? 0 : updated.status || 1;
    }

    const port = await freePort();
    const token = "published-driver-synthetic-token";
    const probe = async (name, version) => {
      const args = [
        "gateway",
        "probe",
        "--url",
        `ws://127.0.0.1:${port}`,
        "--token",
        token,
        "--json",
      ];
      await run(name, "openclaw", args, version === undefined);
      const target = output(name).targets.find((entry) => entry.url === `ws://127.0.0.1:${port}`);
      assert(target, "Gateway probe omitted the explicit target");
      if (version !== undefined) {
        assert.equal(target.connect.ok, true);
        assert.equal(target.server.version, version);
      }
      return target;
    };
    let config = {
      gateway: {
        mode: "local",
        port,
        bind: "loopback",
        auth: { mode: "token", token },
        reload: { mode: "off" },
      },
      plugins: { enabled: savedFailureAlert },
      agents: {
        ownership: "explicit",
        ...(savedFailureAlert ? {} : { defaults: { heartbeat: { every: "0m" } } }),
        entries: {
          main: { workspace: path.join(runtime, "workspaces", "main") },
          second: { workspace: path.join(runtime, "workspaces", "second") },
        },
      },
    };
    if (stockCron) {
      await run("stock-setup", "openclaw", [
        "setup",
        "--baseline",
        "--workspace",
        path.join(runtime, "workspaces", "main"),
        "--json",
      ]);
      config = { ...readJson(env.OPENCLAW_CONFIG_PATH), gateway: config.gateway };
    }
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
    if (legacySqlite || process.env.GITHUB_EVENT_NAME !== "pull_request") {
      await run("seed-state", "openclaw", ["doctor", "--fix", "--non-interactive"]);
    }
    if (legacySqlite) {
      writeJson("sqlite-seeded", seedPublishedDriverLegacySqlite(state));
    }
    if (savedFailureAlert) {
      await run("saved-alert-plugin-install", "openclaw", [
        "plugins",
        "install",
        `npm:@openclaw/slack@${driverVersion}`,
      ]);
      const mockPort = await freePort();
      const mockLog = fs.openSync(path.join(artifacts, "saved-alert-model.log"), "w");
      env.OPENAI_API_KEY = "sk-openclaw-upgrade-survivor";
      mockController = new AbortController();
      mockCompletion = runManagedCommand({
        bin: process.execPath,
        args: ["scripts/e2e/mock-openai-server.mjs"],
        cwd: root,
        env: {
          ...env,
          MOCK_PORT: String(mockPort),
          MOCK_REQUEST_LOG: path.join(artifacts, "saved-alert-model-requests.jsonl"),
        },
        stdio: ["ignore", mockLog, mockLog],
        signal: AbortSignal.any([commandSignal, mockController.signal]),
        timeoutMs: Math.max(1, workDeadline - Date.now()),
        requireProcessTreeExit: true,
      })
        .then(
          (exitCode) => new Error(`Saved-alert mock model exited unexpectedly: ${exitCode}`),
          (/** @type {unknown} */ error) => error,
        )
        .finally(() => fs.closeSync(mockLog));
      await run("saved-alert-model-ready", "bash", [
        "-c",
        'source "$1"; openclaw_e2e_wait_mock_openai "$2"',
        "fixture",
        "scripts/lib/openclaw-e2e-instance.sh",
        String(mockPort),
      ]);
      providerApi = createServer(async (req, res) => {
        req.resume();
        const method = req.url.split("?")[0].split("/").at(-1);
        providerRequests.push({ method, at: new Date().toISOString() });
        let response;
        if (method === "auth.test") {
          response = {
            ok: true,
            url: "https://proof.slack.com/",
            team: "Proof",
            team_id: "T123456789",
            user: "proof",
            user_id: "U123456789",
            bot_id: "B123456789",
          };
        } else if (method === "getMe") {
          response = {
            ok: true,
            result: {
              id: 123456789,
              is_bot: true,
              first_name: "Proof",
              username: "saved_alert_fixture_bot",
            },
          };
        } else if (method === "getUpdates") {
          await delay(250);
          response = { ok: true, result: [] };
        } else if (["deleteWebhook", "deleteMyCommands", "setMyCommands"].includes(method)) {
          response = { ok: true, result: true };
        }
        if (!res.destroyed) {
          res.writeHead(response ? 200 : 404, { "content-type": "application/json" });
          res.end(
            JSON.stringify(response ?? { ok: false, error: "Unexpected fixture API method" }),
          );
        }
      });
      await new Promise((resolve, reject) => {
        providerApi.once("error", reject);
        providerApi.listen(0, "127.0.0.1", resolve);
      });
      const apiRoot = `http://127.0.0.1:${providerApi.address().port}`;
      env.SLACK_API_URL = apiRoot + "/api/";
      const configured = readJson(env.OPENCLAW_CONFIG_PATH);
      applyMockOpenAiModelConfig(configured, { mockPort });
      configured.plugins.allow = [
        ...new Set([...(configured.plugins.allow ?? []), "slack", "telegram", "openai"]),
      ];
      configured.plugins.entries ??= {};
      configured.plugins.entries.telegram = { enabled: true };
      configured.channels = {
        slack: {
          enabled: true,
          mode: "http",
          signingSecret: "synthetic-saved-alert-signing-secret",
          defaultAccount: "reports",
          accounts: {
            reports: { botToken: "xoxb-synthetic-reports", webhookPath: "/slack/reports" },
            alerts: { botToken: "xoxb-synthetic-alerts", webhookPath: "/slack/alerts" },
          },
        },
        telegram: {
          enabled: true,
          defaultAccount: "reports",
          accounts: { reports: { botToken: "123456789:synthetic-saved-alert", apiRoot } },
        },
      };
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, `${JSON.stringify(configured)}\n`);
      await run("saved-alert-config-validate", "openclaw", ["config", "validate"]);
    }
    await run("install-service", "openclaw", ["gateway", "install", "--force", "--json"]);
    await ready("before-ready", port);
    let baselineServer;
    if (legacySqlite || savedFailureAlert) {
      const serving = await probe("running-before", driverVersion);
      baselineServer = serving.server;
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
    const inspectSavedAlertOffline = async (name, inspect, expected) => {
      await run(name + "-stop", path.join(bin, "systemctl"), [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
      try {
        inspect();
      } finally {
        await run(name + "-start", path.join(bin, "systemctl"), [
          "--user",
          "start",
          "openclaw-gateway.service",
        ]);
        await ready(name + "-ready", port);
        const resumed = await probe(name + "-version", expected.version);
        if (expected.buildId !== undefined) {
          assert.equal(resumed.server.buildId, expected.buildId);
        }
      }
    };
    if (savedFailureAlert) {
      alertFixture = await seedSavedFailureAlert({
        gateway,
        state,
        servicePidFile: env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE,
        writeJson,
      });
      await inspectSavedAlertOffline(
        "saved-alert-baseline",
        () => alertFixture.captureOriginalOffline(),
        baselineServer,
      );
    }
    const servicePid = async (name, previousPid) => {
      const supervisorPid = fs.readFileSync(
        env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE,
        "utf8",
      );
      if (!reportsRun) {
        return supervisorPid;
      }
      const { pid } = await gateway(name, "status", {});
      return gatewayListenerPid(Number(supervisorPid.trim()), port, pid, previousPid);
    };
    const beforePid = await servicePid("gateway-before");
    let stockReminder;
    if (stockCron) {
      stockReminder = await gateway("stock-reminder", "cron.add", {
        name: "Annual review",
        schedule: { kind: "cron", expr: "0 12 1 1 *", tz: "UTC" },
        sessionTarget: "main",
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "Review the annual project plan." },
      });
      const { jobs } = await gateway("stock-cron-before", "cron.list", { includeDisabled: true });
      assert(
        jobs.some((job) => job.declarationKey === "memory-core:memory-dreaming-promotion"),
        "Stock baseline did not create managed Dreaming",
      );
      assert(
        jobs.some((job) => job.payload.kind === "heartbeat"),
        "Stock baseline did not create its heartbeat",
      );
    }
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
    const cloudModel = "deepseek-v4.1-flash:cloud";
    if (scopedRestore) {
      const beforeUpdate = readJson(env.OPENCLAW_CONFIG_PATH);
      beforeUpdate.agents.entries.main.sandbox = { mode: "all", scope: "session" };
      beforeUpdate.agents.entries.fresh = {};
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
    if (linkedRoot) {
      writeJson("linked-root-after", describeLinkedRoot());
    }
    if (updateFailure) {
      failures.push(updateFailure);
      if (hasUnjoinedWork(updateFailure)) {
        throw updateFailure;
      }
    }
    await run("recorded-run", "openclaw", ["update", "status", "--json"]);
    if (differential && typeof update?.status === "number") {
      const recorded = output("recorded-run").lastRun;
      if (!updateFailure) {
        await ready("after-ready", port);
      }
      observedTarget = await probe("running-version");
      const servingExpectedBuild =
        observedTarget.connect.ok === true && observedTarget.server?.buildId === build.buildId;
      const rollback = recorded?.verification?.rollbackOutcome?.status ?? null;
      const signatures = new Set();
      for (const step of recorded?.steps ?? []) {
        for (const fact of step.failureFacts ?? []) {
          signatures.add(`${fact.check}: ${fact.code}`);
        }
        if (step.status === "failed") {
          signatures.add("failed step: " + step.step);
        }
      }
      let reportedStatus = null;
      try {
        reportedStatus = output("update").status ?? null;
      } catch (error) {
        if (!updateFailure) {
          throw error;
        }
      }
      fingerprint = {
        reportedStatus,
        servingExpectedBuild,
        status: recorded?.status ?? null,
        rollback,
        errorSignatures: [...signatures],
      };
      if (
        updateFailure ||
        !servingExpectedBuild ||
        recorded?.status !== "succeeded" ||
        rollback === "succeeded" ||
        rollback === "failed"
      ) {
        observedFailure =
          updateFailure ??
          new Error("Update did not leave the requested build serving successfully");
        throw observedFailure;
      }
    }
    if (updateFailure) {
      throw updateFailure;
    }
    const result = output("update");
    const resultRun = reportsRun ? result : result.run;
    const recorded = output("recorded-run").lastRun;
    assert(recorded, "Update omitted its durable run");
    assert.equal(update.status, 0, "Published updater failed");
    assert.equal(result.status, reportsRun ? "succeeded" : "ok");
    assert.equal(recorded.runId, resultRun?.runId, "Status read a different update run");
    assert.equal(recorded.phase, "finished");
    assert.equal(recorded.status, "succeeded");
    assert.equal(result.after?.version, build.version);
    const selectedPackageRelease = output("recorded-run").packageReleases?.find(
      (release) => release.selected,
    );
    servingPackageRoot = reportsRun ? output("recorded-run").update.root : packageRoot;
    assert.deepEqual(readJson(path.join(servingPackageRoot, "dist/build-info.json")), build);
    if (reportsRun) {
      assertPublishedDriverResidentVerification(recorded.verification, build);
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
    assert.equal(fs.readFileSync(orphanSidecar, "utf8"), orphanSidecarBytes);
    if (!observedTarget) {
      await ready("after-ready", port);
    }
    const target = observedTarget ?? (await probe("running-version", build.version));
    assert.equal(target.server.version, build.version);
    assert.notEqual(
      await servicePid("gateway-after", beforePid),
      beforePid,
      "Update did not replace the managed service",
    );
    if (legacySqlite || reportsRun || savedFailureAlert) {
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
    if (alertFixture) {
      await inspectSavedAlertOffline(
        "saved-alert-roundtrip",
        () => alertFixture.assertRetainedOffline(),
        build,
      );
      await alertFixture.move();
      await inspectSavedAlertOffline(
        "saved-alert-moved",
        () => alertFixture.captureMovedOffline(),
        build,
      );
      await alertFixture.afterRestart();
    }
    if (stockReminder) {
      const { jobs } = await gateway("stock-cron-after", "cron.list", { includeDisabled: true });
      const reminder = jobs.find((job) => job.id === stockReminder.id);
      assert(reminder, "Update lost the authored reminder");
      assert.deepEqual(reminder.payload, stockReminder.payload);
      assert.deepEqual(reminder.schedule, stockReminder.schedule);
      assert.equal(reminder.enabled, stockReminder.enabled);
      assert.equal(reminder.agentId, stockReminder.agentId);
      assert(
        jobs.every((job) => job.declarationKey !== "memory-core:memory-dreaming-promotion"),
        "Update left managed Dreaming pending",
      );
    }
    if (sqliteBefore) {
      const converted =
        publishedDriverActivationPath({
          updateSteps: result.steps,
          recordedSteps: recorded.steps,
          selectedRelease: selectedPackageRelease,
        }) === "candidate-doctor";
      const seededSqlite = readJson(path.join(artifacts, "sqlite-seeded.json"));
      writeJson("sqlite-after-update", inspectPublishedDriverSqlite(state, converted ? 2 : 0));
      await run("stop-before-repeat", path.join(bin, "systemctl"), [
        "--user",
        "stop",
        "openclaw-gateway.service",
      ]);
      const settledSqlite = inspectPublishedDriverSqlite(state, converted ? 2 : 0);
      writeJson("sqlite-after-stop", settledSqlite);
      if (converted) {
        assertPublishedDriverReclaimed(seededSqlite, settledSqlite);
      } else {
        assert.deepEqual(
          settledSqlite.map((database) => database.logicalSha256),
          seededSqlite.map((database) => database.logicalSha256),
          "Resident activation changed a store",
        );
      }
      env.OPENCLAW_UPDATE_IN_PROGRESS = "1";
      try {
        await run("repeat-maintenance", process.execPath, [
          path.join(fs.realpathSync(servingPackageRoot), "openclaw.mjs"),
          "doctor",
          "--fix",
          "--non-interactive",
        ]);
      } finally {
        delete env.OPENCLAW_UPDATE_IN_PROGRESS;
      }
      const repeatedSqlite = inspectPublishedDriverSqlite(state, 2);
      writeJson("sqlite-after-repeat", repeatedSqlite);
      assert.equal(
        fs
          .readFileSync(path.join(artifacts, "repeat-maintenance.stdout"), "utf8")
          .includes("Enabling incremental SQLite reclamation once:"),
        !converted,
        converted
          ? "Second maintenance repeated conversion"
          : "Candidate Doctor did not convert after resident activation",
      );
      if (!converted) {
        assertPublishedDriverReclaimed(seededSqlite, repeatedSqlite);
        await run("restart-after-repeat", path.join(bin, "systemctl"), [
          "--user",
          "start",
          "openclaw-gateway.service",
        ]);
        await ready("after-repeat-ready", port);
        await run("stop-after-repeat", path.join(bin, "systemctl"), [
          "--user",
          "stop",
          "openclaw-gateway.service",
        ]);
      }
    }
    assert.deepEqual(
      evaluateInstalledPackageBudget(installedTree),
      [],
      `Candidate package exceeds the 2026.9.3-9.8 updater compatibility budget (${installedTree.entries} entries, ${installedTree.bytes} bytes); see docs/ci/release-validation/package-acceptance.md#installed-package-tree-budget`,
    );
    if (scopedRestore) {
      const afterUpdate = readJson(env.OPENCLAW_CONFIG_PATH);
      assert.equal(
        afterUpdate.models.providers.ollama.models.find((row) => row.id === cloudModel)?.maxTokens,
        1_048_576,
        "Unattended update removed or changed the saved Ollama Cloud output cap",
      );
      assert.deepEqual(
        readPublishedDriverConfigBackup({
          configPath: env.OPENCLAW_CONFIG_PATH,
          packageRoot: selectedPackageRelease?.path,
          reportsRun,
        }).plugins.entries["memory-wiki"].config,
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
      const firstReleaseRoot = fs.realpathSync(servingPackageRoot);
      const firstBytes = () =>
        ["package.json", "dist/build-info.json"].map((file) =>
          fs.readFileSync(path.join(firstReleaseRoot, file), "utf8"),
        );
      const firstBefore = firstBytes();
      const configBeforeFollowUp = readJson(env.OPENCLAW_CONFIG_PATH);
      const second = path.join(runtime, "openclaw-follow-up.tgz");
      const fixture =
        followUp === "rollback"
          ? packFailingGatewayTrialFixture(candidatePackage, second)
          : packFirstHopUpdateFixture(candidatePackage, second, 1);
      writeJson("follow-up-candidate", fixture);
      const switched = await updateTo("follow-up-update", second);
      await run("follow-up-status", "openclaw", ["update", "status", "--json"]);
      const status = output("follow-up-status");
      writeJson("follow-up-releases", status.packageReleases ?? null);
      assert.deepEqual(firstBytes(), firstBefore, "The previous release changed");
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
          selected: firstReleaseRoot,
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
        const secondRelease = (status.packageReleases ?? []).find((release) => release.selected);
        assert(secondRelease, "Public status omitted the selected candidate release");
        assert.equal(secondRelease.version, fixture.targetVersion);
        assert.equal(fs.realpathSync(status.update.root), secondRelease.path);
        assert.equal(status.releaseStatus.selectedRelease?.path, secondRelease.path);
        await ready("follow-up-ready", port);
        await probe("follow-up-running-version", fixture.targetVersion);
        followUps.push({ mode: followUp, selected: secondRelease.id, previous: firstReleaseRoot });
      }
      for (const session of sessions.filter(({ kind }) => kind === "durable")) {
        const history = await gateway(`${session.kind}-after-follow-up`, "chat.history", {
          ...session.params,
          limit: 20,
        });
        assert.equal(history.sessionId, session.sessionId, "Rollback changed the durable session");
        assert(JSON.stringify(history.messages).includes(session.marker), "Durable content lost");
      }
    }
    const reportSuccess = () => {
      writeJson("summary", {
        followUps,
        ...(savedFailureAlert ? { scenario: "saved-failure-alert" } : {}),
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
    };
    if (savedFailureAlert) {
      reportSavedAlertSuccess = reportSuccess;
    } else {
      reportSuccess();
    }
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
      if (alertFixture && failures.length === 0) {
        alertFixture.assertPersistedOffline();
      }
      if (fingerprint && failures.every((error) => error === observedFailure)) {
        const stores = publishedDriverSqliteTargets(state)
          .filter((target) => fs.existsSync(target.path))
          .map((target) => {
            const { role, agentId, version, minReader } = readSqliteStoreFacts(target.path);
            return { role, agentId, version, minReader };
          });
        assert(stores.length > 0, "No committed SQLite store available after the update");
        fingerprint.stores = stores;
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (providerApi) {
    try {
      providerApi.closeAllConnections();
      await new Promise((resolve, reject) => {
        providerApi.close((error) => {
          if (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          } else {
            resolve();
          }
        });
      });
      writeJson("saved-alert-provider-requests", providerRequests);
    } catch (error) {
      failures.push(error);
    }
  }
  if (mockCompletion) {
    mockController.abort();
    const error = await mockCompletion;
    writeJson("saved-alert-model-cleanup", {
      processTreeState: hasUnjoinedWork(error) ? "unjoined" : "terminated",
      expectedStop: isCommandCancellation(error),
      ...(isCommandCancellation(error) ? {} : { error: String(error) }),
    });
    if (!isCommandCancellation(error)) {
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
  if (fingerprint?.stores && failures.every((error) => error === observedFailure)) {
    writeJson("differential", {
      ...fingerprint,
      productFailure: Boolean(observedFailure),
    });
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
  reportSavedAlertSuccess?.();
  return 0;
});
