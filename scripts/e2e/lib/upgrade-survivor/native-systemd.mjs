#!/usr/bin/env node
// Native managed-service proof with shared survivor seeds and assertions.
// Run as root on a disposable Linux Crabbox guest; never on an operator host.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { stampFixtureVersion } from "../update-first-hop-package-fixtures.mjs";
import {
  assertNativeRootPackageOnly,
  assertNativeUnit,
  assertNativeUpdate,
  measureNativeDowntime,
  planNativeUpgradeSurvivor,
  prepareNativeRuntimePath,
} from "./native-systemd-contract.mjs";

const cliArgs = process.argv.slice(2);
const system = cliArgs[0] === "--system";
if (system) {
  cliArgs.shift();
}
const [candidateArg, artifactsArg, ...baselines] = cliArgs;
const selectedBaselines = candidateArg === "--plan" ? cliArgs.slice(1) : baselines;
const plan = planNativeUpgradeSurvivor({
  baselines: selectedBaselines.length ? selectedBaselines : system ? ["2026.11.12"] : undefined,
});
if (candidateArg === "--plan") {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}
assert.equal(process.platform, "linux");
assert.equal(process.getuid(), 0, "Run as root on a disposable Linux Crabbox guest");
assert(!fs.existsSync("/.dockerenv"), "Native systemd proof requires a VM");
assert(
  candidateArg && artifactsArg,
  "Usage: native-systemd.mjs [--system] candidate.tgz artifacts [baseline versions...]",
);
const artifacts = path.resolve(artifactsArg);
fs.mkdirSync(artifacts, { recursive: true });
const harness = path.dirname(import.meta.filename);
const runtime = fs.mkdtempSync("/tmp/openclaw-survivor-systemd-");
fs.chmodSync(runtime, 0o755);
const runtimePath = prepareNativeRuntimePath(runtime);
const candidateFile = path.join(runtime, "candidate.tgz");
fs.copyFileSync(path.resolve(candidateArg), candidateFile);
fs.chmodSync(candidateFile, 0o644);
// The service account cannot traverse the hosted runner's private checkout home.
// Copy the inspector's complete local import closure into our accessible runtime.
const inspectorRoot = path.join(runtime, "inspector");
if (system) {
  for (const relative of [
    "e2e/lib/upgrade-survivor/native-systemd-contract.mjs",
    "e2e/lib/upgrade-survivor/observations.mjs",
    "lib/release-version.mjs",
  ]) {
    const destination = path.join(inspectorRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
    fs.copyFileSync(path.resolve(harness, "../../..", relative), destination);
    fs.chmodSync(destination, 0o644);
  }
}
const summary = {
  flow: system ? "systemd-system" : "systemd-user",
  candidateSha256: createHash("sha256").update(fs.readFileSync(candidateFile)).digest("hex"),
  cases: [],
};
const save = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
let cellDir = artifacts;
function run(
  name,
  command,
  args,
  { env = process.env, cwd = runtime, timeout = 180_000, allowFailure = false } = {},
) {
  fs.writeFileSync(path.join(cellDir, "phase.txt"), `${name}\n`);
  const stdout = fs.openSync(path.join(cellDir, `${name}.stdout`), "w");
  const stderr = fs.openSync(path.join(cellDir, `${name}.stderr`), "w");
  let result;
  try {
    result = spawnSync(command, args, {
      env,
      cwd,
      timeout,
      killSignal: "SIGTERM",
      stdio: ["ignore", stdout, stderr],
    });
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
  save(path.join(cellDir, `${name}.result.json`), {
    exitCode: result.status,
    signal: result.signal,
    error: result.error?.message,
  });
  if (!allowFailure) {
    const detail = [".stderr", ".stdout"]
      .map((suffix) => fs.readFileSync(path.join(cellDir, `${name}${suffix}`), "utf8").trim())
      .filter(Boolean)
      .join("\n");
    assert.equal(result.status, 0, `${name} failed (exit ${result.status}):\n${detail}`);
  }
  return { ...result, stdout: fs.readFileSync(path.join(cellDir, `${name}.stdout`), "utf8") };
}
const candidate = JSON.parse(
  run("candidate-identity", "tar", ["-xOf", candidateFile, "package/dist/build-info.json"]).stdout,
);
assert(candidate.version && candidate.buildId, "Candidate build identity missing");
summary.candidate = candidate;
save(path.join(artifacts, "plan.json"), plan);
try {
  if (system) {
    run("user-create", "useradd", ["--create-home", "--shell", "/bin/bash", "openclaw"]);
  }
  for (const row of plan) {
    cellDir = path.join(artifacts, row.version);
    fs.mkdirSync(cellDir);
    const user = system ? "openclaw" : `ocsurv${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const home = `/home/${user}`;
    if (!system) {
      run("user-create", "useradd", ["--create-home", "--shell", "/bin/bash", user]);
    }
    const uid = run("uid", "id", ["-u", user]).stdout.trim();
    const state = `${home}/.openclaw`;
    const workspace = `${home}/workspace`;
    const prefix = system ? `${runtime}/global` : `${home}/npm`;
    const cli = `${prefix}/bin/openclaw`;
    const packageRoot = `${prefix}/lib/node_modules/openclaw`;
    if (system) {
      assert(!fs.existsSync("/root/.openclaw"), "Root state exists before proof");
    }
    const env = {
      HOME: home,
      USER: user,
      LOGNAME: user,
      PATH: `${prefix}/bin:${runtimePath}`,
      XDG_RUNTIME_DIR: `/run/user/${uid}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: `${state}/openclaw.json`,
      OPENCLAW_TEST_WORKSPACE_DIR: workspace,
      OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "base",
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: row.version,
      npm_config_prefix: prefix,
      CI: "1",
    };
    const asUser = (name, command, args, options) =>
      run(
        name,
        "runuser",
        [
          "-u",
          user,
          "--",
          "env",
          "-i",
          ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
          command,
          ...args,
        ],
        { cwd: home, ...options },
      );
    const oracle = (name, command, args = []) =>
      run(name, process.execPath, [path.join(harness, "assertions.mjs"), command, ...args], {
        env: { ...env, PATH: process.env.PATH },
      });
    const unit = (name, allowFailure = false) => {
      const output = (system ? run : asUser)(
        name,
        "systemctl",
        [
          ...(system ? [] : ["--user"]),
          "show",
          "openclaw-gateway.service",
          "--property=MainPID,ControlGroup,ActiveState,SubState,FragmentPath",
        ],
        { allowFailure },
      ).stdout;
      const facts = Object.fromEntries(
        output
          .trim()
          .split("\n")
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      save(path.join(cellDir, `${name}.json`), facts);
      return facts;
    };
    const record = { ...row, home, uid, status: "failed" };
    summary.cases.push(record);
    let linger = false;
    let pluginRegistry;
    let pluginRegistryPort = 0;
    let publicationWatcher;
    const stopPublicationWatcher = async () => {
      if (!publicationWatcher) {
        return;
      }
      const { child, completion, log } = publicationWatcher;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await completion.catch(() => {});
      fs.closeSync(log);
      publicationWatcher = undefined;
    };
    const stopPluginRegistry = async () => {
      if (!pluginRegistry) {
        return;
      }
      const { child, log } = pluginRegistry;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
      fs.closeSync(log);
      pluginRegistry = undefined;
    };
    const assertUnit = (facts) => {
      if (system) {
        assert.equal(facts.ActiveState, "active");
        assert.equal(facts.SubState, "running");
        assert.equal(facts.FragmentPath, "/etc/systemd/system/openclaw-gateway.service");
        assert.equal(facts.ControlGroup, "/system.slice/openclaw-gateway.service");
      } else {
        assertNativeUnit(facts, { home, uid });
      }
      assert(Number(facts.MainPID) > 0);
      const status = fs.readFileSync(`/proc/${facts.MainPID}/status`, "utf8");
      assert.deepEqual(
        status
          .match(/^Uid:\s+(.+)$/m)?.[1]
          .trim()
          .split(/\s+/),
        [uid, uid, uid, uid],
      );
    };
    try {
      if (!system) {
        run("linger", "loginctl", ["enable-linger", user]);
        linger = true;
        run("user-manager", "systemctl", ["start", `user@${uid}.service`]);
      }
      asUser("mkdir", "mkdir", ["-p", state, workspace, ...(system ? [] : [prefix])]);
      record.runtime = JSON.parse(
        asUser("runtime", "node", [
          "-p",
          "JSON.stringify({version:process.version,execPath:process.execPath,sqlite:process.versions.sqlite})",
        ]).stdout,
      );
      assert.equal(
        record.runtime.version,
        process.version,
        "Fixture runtime differs from controller",
      );
      record.npmVersion = asUser("npm-version", "npm", ["--version"]).stdout.trim();
      (system ? run : asUser)(
        "baseline-install",
        "npm",
        ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", row.baseline],
        { timeout: 900_000, ...(system ? { env: { ...process.env, PATH: env.PATH } } : {}) },
      );
      const baseline = JSON.parse(fs.readFileSync(`${packageRoot}/dist/build-info.json`, "utf8"));
      if (system) {
        assert.equal(fs.statSync(packageRoot).uid, 0, "Global install is not root-owned");
      }
      assert.equal(baseline.version, row.version);
      record.baselineIdentity = baseline;
      oracle("seed", "seed", [packageRoot]);
      const token = "synthetic-native-survivor-token";
      const port = 19751;
      save(`${state}/openclaw.json`, {
        gateway: {
          mode: "local",
          bind: "loopback",
          port,
          auth: { mode: "token", token },
          reload: { mode: "off" },
        },
        plugins: { enabled: false },
        agents: { defaults: { workspace, heartbeat: { every: "0m" } } },
      });
      run("seed-owner", "chown", ["-R", `${user}:${user}`, state, workspace]);
      // The shared seed includes legacy sessions. Prepare them with the actual
      // baseline before requiring a healthy native predecessor for the update.
      asUser("baseline-doctor", cli, ["doctor", "--fix", "--non-interactive"]);
      if (system) {
        // Model the operator-owned global install and system service, not a user manager.
        fs.writeFileSync(
          "/etc/systemd/system/openclaw-gateway.service",
          [
            "[Unit]",
            "Description=OpenClaw system upgrade proof",
            "After=network.target",
            "[Service]",
            `User=${user}`,
            `WorkingDirectory=${home}`,
            `Environment=HOME=${home}`,
            `Environment=PATH=${env.PATH}`,
            `ExecStart=${runtime}/node ${packageRoot}/dist/index.js gateway --port ${port}`,
            "Restart=on-failure",
            "[Install]",
            "WantedBy=multi-user.target",
            "",
          ].join("\n"),
        );
        run("service-reload", "systemctl", ["daemon-reload"]);
        run("service-start", "systemctl", ["start", "openclaw-gateway.service"]);
      } else {
        asUser("service-install", cli, [
          "gateway",
          "install",
          "--force",
          "--runtime",
          "node",
          "--port",
          String(port),
          "--token",
          token,
          "--json",
        ]);
      }
      const probe = (stage) => {
        for (const [endpoint, expectation] of [
          ["healthz", "live"],
          ["readyz", "ready"],
        ]) {
          run(
            `${stage}-${endpoint}`,
            process.execPath,
            [
              path.join(harness, "probe-gateway.mjs"),
              "--base-url",
              `http://127.0.0.1:${port}`,
              "--path",
              `/${endpoint}`,
              "--expect",
              expectation,
              "--timeout-ms",
              "180000",
              "--out",
              path.join(cellDir, `${stage}-${endpoint}.json`),
            ],
            { timeout: 190_000 },
          );
        }
        return JSON.parse(
          asUser(`${stage}-rpc`, cli, [
            "gateway",
            "status",
            "--url",
            `ws://127.0.0.1:${port}`,
            "--token",
            token,
            "--require-rpc",
            "--timeout",
            "30000",
            "--json",
          ]).stdout,
        );
      };
      record.beforeRpc = probe("before");
      record.before = unit("before-unit");
      assertUnit(record.before);
      assert.equal(record.beforeRpc.rpc?.ok, true);
      assert.equal(record.beforeRpc.rpc.server.buildId, baseline.buildId);
      if (system) {
        const rootEnv = {
          HOME: "/root",
          USER: "root",
          LOGNAME: "root",
          PATH: env.PATH,
          npm_config_prefix: prefix,
          CI: "1",
        };
        const inspectState = (stage) =>
          JSON.parse(
            asUser(`${stage}-state`, "node", [
              "--input-type=module",
              "-e",
              `import { inspectNativeSystemState } from ${JSON.stringify(
                pathToFileURL(
                  path.join(inspectorRoot, "e2e/lib/upgrade-survivor/native-systemd-contract.mjs"),
                ).href,
              )}; console.log(JSON.stringify(inspectNativeSystemState(${JSON.stringify({
                state,
                uid,
                packageRoot,
              })})));`,
            ]).stdout,
          );
        const stampedDirectory = path.join(runtime, `second-candidate-${row.version}`);
        fs.mkdirSync(stampedDirectory, { recursive: true });
        run("second-candidate-extract", "tar", ["-xf", candidateFile, "-C", stampedDirectory]);
        const release = /^(\d{4})\.(\d+)\.(\d+)/u.exec(candidate.version);
        assert(release, "Candidate must have a calendar version");
        const secondVersion = `${release[1]}.${release[2]}.${Number(release[3]) + 1}-first-hop.0`;
        stampFixtureVersion(path.join(stampedDirectory, "package"), secondVersion);
        const secondFile = path.join(runtime, "second-candidate.tgz");
        run("second-candidate-pack", "tar", [
          "-czf",
          secondFile,
          "-C",
          stampedDirectory,
          "package",
        ]);
        record.secondCandidate = { ...candidate, version: secondVersion };
        record.secondCandidateSha256 = createHash("sha256")
          .update(fs.readFileSync(secondFile))
          .digest("hex");
        const pluginId = "survivor-root-service-plugin";
        const pluginEventsFile = path.join(state, "root-service-plugin-events.jsonl");
        const publicationFlag = path.join(runtime, `plugin-publication-${row.version}.flag`);
        const publicationReceipt = path.join(cellDir, "plugin-publication-gate.json");
        const pluginFacts = {
          packageName: pluginId,
          oldVersion: "1.0.0",
          newVersion: "2.0.0",
          checks: Object.fromEntries(
            [
              "outdatedPluginInstalledAndEnabled",
              "publicationAfterOldUnitStopped",
              "newerPluginInstalled",
              "reloadedInServiceAccountGateway",
              "registrationUidIsServiceAccount",
              "noRootPluginOrStateTree",
              "stateLocationAndOwnership",
              "candidateSchemas",
            ].map((name) => [name, { status: "not-run" }]),
          ),
        };
        const pluginCheck = (name, passed, actual) => {
          pluginFacts.checks[name] = { status: passed ? "passed" : "failed", actual };
        };
        const pluginTarball = (version) => path.join(runtime, `${pluginId}-${version}.tgz`);
        const servePlugin = async (versions) => {
          await stopPluginRegistry();
          const log = fs.openSync(
            path.join(cellDir, `plugin-registry-${versions.length}.log`),
            "w",
          );
          const child = spawn(
            process.execPath,
            [
              path.resolve(harness, "../plugins/npm-registry-server.mjs"),
              path.join(runtime, "plugin-registry.port"),
              ...versions.flatMap((version) => [pluginId, version, pluginTarball(version)]),
            ],
            {
              env: {
                PATH: env.PATH,
                OPENCLAW_NPM_REGISTRY_UPSTREAM: "https://registry.npmjs.org",
                OPENCLAW_NPM_REGISTRY_BIND_HOST: "127.0.0.1",
                OPENCLAW_NPM_REGISTRY_PORT: String(pluginRegistryPort),
                OPENCLAW_NPM_REGISTRY_PUBLICATION_GATE_FILE: publicationFlag,
              },
              stdio: ["ignore", log, log, "ipc"],
            },
          );
          pluginRegistry = { child, log };
          [pluginRegistryPort] = await Promise.race([
            once(child, "message"),
            once(child, "exit").then(([code]) => {
              throw new Error(`Plugin fixture registry exited before readiness: ${code}`);
            }),
          ]);
          return `http://127.0.0.1:${pluginRegistryPort}`;
        };
        const watchPublication = async () => {
          const cursorOutput = run("plugin-publication-cursor", "journalctl", [
            "--unit=openclaw-gateway.service",
            "--lines=1",
            "--output=json",
            "--no-pager",
            "--quiet",
          ]).stdout.trim();
          const cursor = JSON.parse(cursorOutput.split("\n").at(-1)).__CURSOR;
          assert(cursor, "Unit journal cursor missing before B");
          pluginFacts.publicationCursor = cursor;
          const log = fs.openSync(path.join(cellDir, "plugin-publication-watcher.log"), "w");
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
            import { spawn } from "node:child_process";
            import { once } from "node:events";
            import fs from "node:fs";
            import { createInterface } from "node:readline";
            const journal = spawn("journalctl", ${JSON.stringify([
              "--unit=openclaw-gateway.service",
              "--follow",
              "--lines=all",
              "--output=json",
              "--no-pager",
              "--quiet",
            ])}.concat(${JSON.stringify(`--after-cursor=${cursor}`)}),
              { stdio: ["ignore", "pipe", "inherit"] });
            const joined = once(journal, "exit");
            let aborted = false;
            let observed = false;
            process.once("SIGTERM", () => {
              aborted = true;
              journal.kill("SIGTERM");
            });
            try {
              await once(journal, "spawn");
              process.send({ ready: true });
              for await (const line of createInterface({ input: journal.stdout, crlfDelay: Infinity })) {
                const event = JSON.parse(line);
                if (event._PID !== "1" ||
                  event.MESSAGE !== "openclaw-gateway.service: Deactivated successfully.") continue;
                const fact = {
                  status: "published-after-unit-deactivated",
                  oldGatewayPid: ${JSON.stringify(pluginFacts.beforeRpc.pid)},
                  armedAfterCursor: ${JSON.stringify(cursor)},
                  observedAtMs: Date.now(),
                  journal: event,
                };
                fs.writeFileSync(${JSON.stringify(publicationFlag)}, JSON.stringify(fact) + "\\n");
                fs.writeFileSync(${JSON.stringify(publicationReceipt)}, JSON.stringify({
                  ...fact, flagMtimeMs: fs.statSync(${JSON.stringify(publicationFlag)}).mtimeMs,
                }, null, 2) + "\\n");
                observed = true;
                break;
              }
            } finally {
              if (journal.exitCode === null && journal.signalCode === null) journal.kill("SIGTERM");
              await joined;
            }
            if (!observed && !aborted) throw new Error("Unit journal ended before deactivation");
            process.disconnect();
          `,
            ],
            {
              env: { PATH: env.PATH },
              stdio: ["ignore", log, log, "ipc"],
            },
          );
          const completion = once(child, "exit");
          void completion.catch(() => {});
          publicationWatcher = { child, completion, log };
          await Promise.race([
            once(child, "message"),
            completion.then(([code]) => {
              throw new Error(`Publication watcher exited before readiness: ${code}`);
            }),
          ]);
        };
        const pluginRpc = (stage) => {
          const help = asUser(`${stage}-plugin-rpc-help`, cli, [
            "gateway",
            "call",
            "--help",
          ]).stdout;
          const url = `ws://127.0.0.1:${port}`;
          const address = help.includes("--expect-url")
            ? ["--expect-url", url]
            : ["--url", url, "--token", token];
          const result = asUser(
            `${stage}-plugin-rpc`,
            cli,
            [
              "gateway",
              "call",
              "survivor.root.service.version",
              ...address,
              "--params",
              "{}",
              "--json",
            ],
            { allowFailure: true },
          );
          try {
            return JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
          } catch {
            return { error: result.stdout, exitCode: result.status };
          }
        };
        const waitPluginEvents = (stage, version) =>
          JSON.parse(
            asUser(
              `${stage}-plugin-events`,
              "node",
              [
                "--input-type=module",
                "-e",
                `
            import fs from "node:fs";
            import { setTimeout as delay } from "node:timers/promises";
            const deadline = Date.now() + 300000;
            let events = [];
            do {
              events = fs.existsSync(${JSON.stringify(pluginEventsFile)})
                ? fs.readFileSync(${JSON.stringify(pluginEventsFile)}, "utf8")
                  .trim().split("\\n").filter(Boolean).map(JSON.parse) : [];
              if (events.some(event => event.version === ${JSON.stringify(version)} &&
                event.argv.includes("gateway"))) break;
              await delay(100);
            } while (Date.now() < deadline);
            console.log(JSON.stringify(events));
          `,
              ],
              { timeout: 310_000 },
            ).stdout,
          );
        const pluginInventory = (stage) => {
          const result = asUser(
            `${stage}-plugin-inspect`,
            cli,
            ["plugins", "inspect", pluginId, "--runtime", "--json"],
            { allowFailure: true },
          );
          try {
            return JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
          } catch {
            return { error: result.stdout, exitCode: result.status };
          }
        };
        const preparePlugin = async () => {
          record.pluginRefresh = pluginFacts;
          for (const version of [pluginFacts.oldVersion, pluginFacts.newVersion]) {
            const directory = path.join(runtime, `plugin-${version}`, "package");
            fs.mkdirSync(directory, { recursive: true });
            save(path.join(directory, "package.json"), {
              name: pluginId,
              version,
              type: "module",
              openclaw: { extensions: ["./index.mjs"] },
            });
            save(path.join(directory, "openclaw.plugin.json"), {
              id: pluginId,
              activation: { onStartup: true },
              configSchema: { type: "object", additionalProperties: false, properties: {} },
            });
            fs.writeFileSync(
              path.join(directory, "index.mjs"),
              `
              import fs from "node:fs";
              export default {
                id: ${JSON.stringify(pluginId)},
                register(api) {
                  const observation = {
                    version: ${JSON.stringify(version)}, pid: process.pid,
                    registeredAtMs: Date.now(),
                    uid: process.getuid(), home: process.env.HOME,
                    argv: process.argv, moduleUrl: import.meta.url,
                    cgroup: fs.readFileSync("/proc/self/cgroup", "utf8"),
                  };
                  fs.appendFileSync(${JSON.stringify(pluginEventsFile)},
                    JSON.stringify(observation) + "\\n");
                  api.registerGatewayMethod("survivor.root.service.version",
                    ({ respond }) => respond(true, observation), { scope: "operator.read" });
                },
              };
            `,
            );
            run(`plugin-pack-${version}`, "tar", [
              "-czf",
              pluginTarball(version),
              "-C",
              path.dirname(directory),
              "package",
            ]);
          }
          const registry = await servePlugin([pluginFacts.oldVersion, pluginFacts.newVersion]);
          pluginFacts.registry = registry;
          Object.assign(env, { npm_config_registry: registry, NPM_CONFIG_REGISTRY: registry });
          // Ordinary npm configuration, also inherited by the service's plugin owner.
          asUser("plugin-npm-config", "node", [
            "--input-type=module",
            "-e",
            `
            import fs from "node:fs";
            fs.writeFileSync(${JSON.stringify(path.join(home, ".npmrc"))},
              ${JSON.stringify(`registry=${registry}\n`)});
          `,
          ]);
          asUser("plugin-install-old", cli, [
            "plugins",
            "install",
            `npm:${pluginId}@latest`,
            "--force",
            "--accept-capabilities",
          ]);
          asUser("plugin-enable", "node", [
            "--input-type=module",
            "-e",
            `
            import fs from "node:fs";
            const file = ${JSON.stringify(path.join(state, "openclaw.json"))};
            const config = JSON.parse(fs.readFileSync(file, "utf8"));
            config.plugins = { ...config.plugins, enabled: true, allow: [${JSON.stringify(pluginId)}],
              entries: { ...config.plugins?.entries, [${JSON.stringify(pluginId)}]: { enabled: true } } };
            fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\\n");
          `,
          ]);
          const dropIn = "/etc/systemd/system/openclaw-gateway.service.d";
          fs.mkdirSync(dropIn, { recursive: true });
          fs.writeFileSync(
            path.join(dropIn, "plugin-registry.conf"),
            `[Service]\nEnvironment=npm_config_registry=${registry}\nEnvironment=NPM_CONFIG_REGISTRY=${registry}\n`,
          );
          run("plugin-unit-reload", "systemctl", ["daemon-reload"]);
          run("plugin-warm-restart", "systemctl", ["restart", "openclaw-gateway.service"]);
          probe("plugin-old");
          pluginFacts.beforeEvents = waitPluginEvents("before", pluginFacts.oldVersion);
          pluginFacts.beforeRpc = pluginRpc("before");
          pluginFacts.beforeInventory = pluginInventory("before");
          const oldInstall = pluginFacts.beforeInventory.install;
          pluginCheck(
            "outdatedPluginInstalledAndEnabled",
            (oldInstall?.resolvedVersion ?? oldInstall?.version) === pluginFacts.oldVersion &&
              oldInstall?.source === "npm" &&
              pluginFacts.beforeInventory.plugin?.enabled === true &&
              pluginFacts.beforeRpc.version === pluginFacts.oldVersion &&
              pluginFacts.beforeRpc.uid === Number(uid),
            { install: oldInstall, rpc: pluginFacts.beforeRpc },
          );
          assert.equal(pluginFacts.checks.outdatedPluginInstalledAndEnabled.status, "passed");
          // The old Gateway may still be doing its ordinary boot maintenance.
          // Expose v2 only when systemd records that unit's deactivation during B.
          await watchPublication();
        };
        record.steps = [
          { step: "A-manual-package-replacement", target: candidate, status: "not-run" },
          {
            step: "B-root-package-only-updater",
            target: record.secondCandidate,
            status: "not-run",
          },
        ];
        for (const [index, receipt] of record.steps.entries()) {
          const { step, target } = receipt;
          const targetFile = index === 0 ? candidateFile : secondFile;
          receipt.status = "failed";
          if (index === 1) {
            receipt.pluginRefresh = pluginFacts;
            await preparePlugin();
          }
          receipt.instrumentation = {
            tool: "strace",
            syscalls:
              "execve,execveat,open,openat,openat2,creat,chown,fchown,fchownat,lchown,mkdir,mkdirat",
            downtimeIncludesTracingOverhead: true,
          };
          const samples = path.join(cellDir, `${step}-availability.jsonl`);
          // A separate process keeps sampling while synchronous npm/update runs.
          const monitor = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
            import fs from "node:fs";
            async function sample() {
              const started = Date.now();
              const ok = await fetch("http://127.0.0.1:${port}/readyz", {
                signal: AbortSignal.timeout(1000),
              }).then(r => r.ok, () => false);
              fs.appendFileSync(${JSON.stringify(samples)},
                JSON.stringify({at: Date.now(), started, ok}) + "\\n");
              return ok;
            }
            if (!await sample()) process.exit(1);
            process.stdout.write("ready\\n");
            setInterval(sample, 100);
          `,
            ],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          try {
            await Promise.race([
              once(monitor.stdout, "data"),
              once(monitor, "exit").then(([code]) => {
                throw new Error("Availability monitor exited before ready: " + code);
              }),
            ]);
            receipt.before = unit(`${step}-before-unit`);
            assertUnit(receipt.before);
            const trace = path.join(cellDir, `${step}-root.trace`);
            const traced = (name, command, args) =>
              run(
                name,
                "strace",
                [
                  "-f",
                  "-s",
                  "4096",
                  "-e",
                  `trace=${receipt.instrumentation.syscalls}`,
                  "-o",
                  trace,
                  command,
                  ...args,
                ],
                { env: rootEnv, timeout: 900_000 },
              );
            if (step.startsWith("A-")) {
              run(`${step}-stop`, "systemctl", ["stop", "openclaw-gateway.service"]);
              assert.equal(unit(`${step}-stopped-unit`).MainPID, "0");
              // Match the documented older-updater manual route's npm flags.
              const [major, minor] = record.npmVersion.split(".").map(Number);
              traced(`${step}-install`, "npm", [
                "install",
                "-g",
                targetFile,
                ...(major > 11 || (major === 11 && minor > 15) ? ["--allow-scripts=openclaw"] : []),
              ]);
              run(
                `${step}-reset-failed`,
                "systemctl",
                ["reset-failed", "openclaw-gateway.service"],
                {
                  allowFailure: true,
                },
              );
              run(`${step}-start`, "systemctl", ["start", "openclaw-gateway.service"]);
            } else {
              // The candidate CLI, not the harness, must replace and restart.
              const update = traced(`${step}-update`, cli, [
                "update",
                "--tag",
                targetFile,
                "--yes",
                "--json",
                "--timeout",
                "900",
              ]);
              receipt.update = JSON.parse(update.stdout);
              assert.equal(receipt.update.status, "ok");
              assert.equal(receipt.update.after?.version, target.version);
              assert.equal(
                receipt.update.run,
                undefined,
                "Package-only route recorded a state update",
              );
            }
            receipt.rpc = probe(step);
            receipt.after = unit(`${step}-after-unit`);
            assertUnit(receipt.after);
            assert.notEqual(receipt.before.MainPID, receipt.after.MainPID, "Unit did not restart");
            assert.equal(receipt.rpc.rpc?.ok, true, "Authenticated Gateway RPC failed");
            assert.equal(receipt.rpc.rpc.server.version, target.version);
            assert.equal(receipt.rpc.rpc.server.buildId, target.buildId);
            const installed = JSON.parse(
              fs.readFileSync(`${packageRoot}/dist/build-info.json`, "utf8"),
            );
            assert.deepEqual(installed, target, "Global package was not replaced");
            assert.equal(fs.statSync(packageRoot).uid, 0, "Global package lost root ownership");
            const traceInput = fs.createReadStream(trace, { encoding: "utf8" });
            try {
              for await (const line of createInterface({
                input: traceInput,
                crlfDelay: Infinity,
              })) {
                assertNativeRootPackageOnly(line, state);
              }
            } finally {
              traceInput.destroy();
            }
            receipt.rootStateCreated = fs.existsSync("/root/.openclaw");
            assert.equal(receipt.rootStateCreated, false, "Route created /root/.openclaw");
            if (index === 1) {
              pluginFacts.events = waitPluginEvents("after", pluginFacts.newVersion);
              pluginFacts.publicationGate = fs.existsSync(publicationReceipt)
                ? JSON.parse(fs.readFileSync(publicationReceipt, "utf8"))
                : { status: "not-observed" };
              pluginCheck(
                "publicationAfterOldUnitStopped",
                pluginFacts.publicationGate.status === "published-after-unit-deactivated" &&
                  pluginFacts.publicationGate.oldGatewayPid === pluginFacts.beforeRpc.pid &&
                  pluginFacts.publicationGate.armedAfterCursor === pluginFacts.publicationCursor &&
                  pluginFacts.publicationGate.journal?._PID === "1" &&
                  pluginFacts.publicationGate.journal?.MESSAGE ===
                    "openclaw-gateway.service: Deactivated successfully.",
                pluginFacts.publicationGate,
              );
              pluginFacts.rpc = pluginRpc("after");
              pluginFacts.inventory = pluginInventory("after");
              const install = pluginFacts.inventory.install;
              const installPath = install?.installPath ?? "";
              pluginFacts.diskVersion = asUser(
                "plugin-disk-version",
                "node",
                [
                  "--input-type=module",
                  "-e",
                  `import fs from "node:fs"; console.log(JSON.parse(fs.readFileSync(
                  ${JSON.stringify(path.join(installPath, "package.json"))}, "utf8")).version);`,
                ],
                { allowFailure: true },
              ).stdout.trim();
              pluginCheck(
                "newerPluginInstalled",
                (install?.resolvedVersion ?? install?.version) === pluginFacts.newVersion &&
                  pluginFacts.diskVersion === pluginFacts.newVersion &&
                  install?.source === "npm" &&
                  installPath.startsWith(`${state}/`),
                { install, diskVersion: pluginFacts.diskVersion },
              );
              const live = pluginFacts.events.filter(
                (event) => event.pid === pluginFacts.rpc.pid && event.argv.includes("gateway"),
              );
              const oldIndex = live.findIndex((event) => event.version === pluginFacts.oldVersion);
              const newIndex = live.findIndex((event) => event.version === pluginFacts.newVersion);
              pluginCheck(
                "reloadedInServiceAccountGateway",
                pluginFacts.rpc.version === pluginFacts.newVersion &&
                  pluginFacts.rpc.uid === Number(uid) &&
                  pluginFacts.rpc.home === home &&
                  pluginFacts.rpc.cgroup?.includes(receipt.after.ControlGroup) &&
                  oldIndex >= 0 &&
                  newIndex > oldIndex,
                { rpc: pluginFacts.rpc, registrations: live },
              );
              pluginCheck(
                "registrationUidIsServiceAccount",
                pluginFacts.events.length > 0 &&
                  pluginFacts.events.every((event) => event.uid === Number(uid)),
                [...new Set(pluginFacts.events.map((event) => event.uid))],
              );
              pluginCheck(
                "noRootPluginOrStateTree",
                !fs.existsSync("/root/.openclaw") && installPath.startsWith(`${state}/`),
                { rootStateDirectory: "/root/.openclaw", installPath },
              );
              pluginCheck("stateLocationAndOwnership", false, "Inspection not completed");
              pluginCheck("candidateSchemas", false, "Inspection not completed");
            }
            receipt.state = inspectState(step);
            if (index === 1) {
              pluginCheck("stateLocationAndOwnership", true, { state, uid: receipt.state.uid });
              pluginCheck("candidateSchemas", true, receipt.state.schemas);
            }
            oracle(`${step}-state-survived`, "assert-state");
            oracle(`${step}-approvals-survived`, "assert-exec-approvals");
            if (index === 1) {
              assert(
                Object.values(pluginFacts.checks).every((check) => check.status === "passed"),
                `Plugin refresh checks failed: ${JSON.stringify(pluginFacts.checks)}`,
              );
            }
            receipt.status = "passed";
          } catch (error) {
            receipt.failedStep = fs.readFileSync(path.join(cellDir, "phase.txt"), "utf8").trim();
            receipt.error = String(error);
            throw error;
          } finally {
            if (index === 1) {
              await stopPublicationWatcher();
            }
            if (monitor.exitCode === null && monitor.signalCode === null) {
              monitor.kill();
              await once(monitor, "exit");
            }
            try {
              receipt.availability = measureNativeDowntime(
                fs.readFileSync(samples, "utf8").trim().split("\n").map(JSON.parse),
              );
            } catch (error) {
              receipt.monitorError = String(error);
              receipt.status = "failed";
            }
            if (receipt.status === "passed") {
              assert.equal(receipt.availability.outageOngoing, false, "Gateway outage is ongoing");
            }
            save(path.join(artifacts, "summary.json"), summary);
            console.log(
              `${step}: ${receipt.status}; downtimeMs=${receipt.availability?.downtimeMs}`,
            );
            if (index === 1) {
              console.log(`Plugin refresh checks: ${JSON.stringify(pluginFacts.checks)}`);
            }
          }
          assert.equal(receipt.monitorError, undefined, "Availability monitor failed");
        }
        record.outcome = "manual-then-root-package-only-update";
      } else {
        // Only the installed published updater may stop/restart the user service.
        const update = asUser(
          "update",
          cli,
          [
            "update",
            ...row.updateArgs,
            "--tag",
            candidateFile,
            "--yes",
            "--json",
            "--timeout",
            "1500",
          ],
          { timeout: 1800_000, allowFailure: true },
        );
        record.updateExitCode = update.status;
        record.update = JSON.parse(update.stdout);
        assert.equal(update.status, 0, `Published updater failed: ${record.update.reason}`);
        record.afterRpc = probe("after");
        record.after = unit("after-unit");
        assertUnit(record.after);
        assertNativeUpdate({
          result: record.update,
          before: record.before,
          after: record.after,
          rpc: record.afterRpc,
          candidate,
        });
        record.outcome = "updated";
        oracle("state-survived", "assert-state");
        oracle("approvals-survived", "assert-exec-approvals");
      }
    } catch (error) {
      record.error = String(error);
      throw error;
    } finally {
      await stopPublicationWatcher();
      asUser("recorded-run", cli, ["update", "status", "--json"], { allowFailure: true });
      (system ? run : asUser)(
        "journal",
        "journalctl",
        [
          system ? "--unit=openclaw-gateway.service" : "--user-unit=openclaw-gateway.service",
          "--no-pager",
          "-n",
          "250",
        ],
        { allowFailure: true },
      );
      unit("final-unit", true);
      (system ? run : asUser)(
        "stop",
        "systemctl",
        [...(system ? [] : ["--user"]), "stop", "openclaw-gateway.service"],
        {
          allowFailure: true,
        },
      );
      const stopped = unit("stopped-unit", true);
      record.stopped = stopped;
      save(path.join(artifacts, "summary.json"), summary);
      await stopPluginRegistry();
      assert.equal(stopped.MainPID, "0", "Owned native service did not stop");
      if (system) {
        fs.rmSync("/etc/systemd/system/openclaw-gateway.service.d/plugin-registry.conf", {
          force: true,
        });
        run("plugin-drop-in-reload", "systemctl", ["daemon-reload"]);
      }
      if (linger) {
        run("disable-linger", "loginctl", ["disable-linger", user]);
      }
      if (system) {
        for (const directory of [state, workspace, prefix, "/root/.openclaw"]) {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      }
    }
    record.status = "passed";
    console.log(`${row.baseline} -> ${candidate.buildId}: PASS (${record.outcome})`);
  }
} finally {
  save(path.join(artifacts, "summary.json"), summary);
  fs.rmSync(runtime, { recursive: true, force: true });
}
