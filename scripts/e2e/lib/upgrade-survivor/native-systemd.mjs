#!/usr/bin/env node
// Native managed-service proof with shared survivor seeds and assertions.
// Run as root on a disposable Linux Crabbox guest; never on an operator host.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import {
  assertNativeSystemRefusal,
  assertNativeUnit,
  assertNativeUpdate,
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
  baselines: selectedBaselines.length ? selectedBaselines : system ? ["2026.11.11"] : undefined,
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
    assert.equal(result.status, 0, `${name} failed; see ${cellDir}`);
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
  for (const row of plan) {
    cellDir = path.join(artifacts, row.version);
    fs.mkdirSync(cellDir);
    const user = system ? "openclaw" : `ocsurv${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const home = `/home/${user}`;
    run("user-create", "useradd", ["--create-home", "--shell", "/bin/bash", user]);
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
      const admissionObserver = path.join(runtime, "observe-admission.mjs");
      if (system) {
        // Observe the real driver's child without replacing its verdict or exit status.
        fs.writeFileSync(
          admissionObserver,
          `
          import fs from "node:fs";
          import path from "node:path";
          import childProcess from "node:child_process";
          import { syncBuiltinESMExports } from "node:module";
          const artifacts = ${JSON.stringify(cellDir)};
          function inventory() {
            const entries = [];
            function visit(file) {
              const stat = fs.lstatSync(file);
              entries.push({path: file, uid: stat.uid, mtimeMs: stat.mtimeMs,
                ctimeMs: stat.ctimeMs, size: stat.size});
              if (stat.isDirectory()) {
                for (const name of fs.readdirSync(file)) visit(path.join(file, name));
              }
            }
            if (fs.existsSync("/root/.openclaw")) visit("/root/.openclaw");
            return {at: Date.now(), pid: process.pid, entries};
          }
          fs.writeFileSync(path.join(artifacts, "observer-entry-" + process.pid + ".json"),
            JSON.stringify({argv: process.argv, ...inventory()}, null, 2));
          const original = childProcess.spawn;
          childProcess.spawn = function(command, args, options) {
            const admit = Array.isArray(args) && args.some((arg, index) =>
              arg === "update" && args[index + 1] === "admit");
            const before = admit ? inventory() : undefined;
            const child = Reflect.apply(original, this, arguments);
            if (admit) {
              const file = path.join(artifacts, "admission-" + child.pid);
              fs.writeFileSync(file + ".before.json",
                JSON.stringify({command, args, parentPid: process.pid, childPid: child.pid,
                  ...before}, null, 2));
              let stdout = "";
              let stderr = "";
              child.stdout?.on("data", chunk => { stdout += chunk; });
              child.stderr?.on("data", chunk => { stderr += chunk; });
              child.on("close", (exitCode, signal) => {
                fs.writeFileSync(file + ".stdout", stdout);
                fs.writeFileSync(file + ".stderr", stderr);
                fs.writeFileSync(file + ".after.json",
                  JSON.stringify({exitCode, signal, ...inventory()}, null, 2));
              });
            }
            return child;
          };
          syncBuiltinESMExports();
        `,
        );
      }
      // This is the installed published updater. Only it may stop/restart the
      // service between these observations; no harness start follows this call.
      const samples = path.join(cellDir, "availability.jsonl");
      const monitor = system
        ? spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
        import fs from "node:fs";
        setInterval(async () => {
          const started = Date.now();
          const ok = await fetch("http://127.0.0.1:${port}/readyz", {
            signal: AbortSignal.timeout(1000),
          }).then(r => r.ok, () => false);
          fs.appendFileSync(${JSON.stringify(samples)}, JSON.stringify({at: Date.now(), started, ok}) + "\\n");
        }, 100);
      `,
            ],
            { stdio: "ignore" },
          )
        : undefined;
      let update;
      let monitorError;
      try {
        update = (
          system
            ? (name, command, args, options) =>
                run(
                  name,
                  "sudo",
                  [
                    "-H",
                    "env",
                    `PATH=${env.PATH}`,
                    `npm_config_prefix=${prefix}`,
                    `NODE_OPTIONS=--import=${admissionObserver}`,
                    command,
                    ...args,
                  ],
                  options,
                )
            : asUser
        )(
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
        if (!system) {
          assert.equal(update.status, 0, `Published updater failed: ${record.update.reason}`);
        }
        record.afterRpc = probe("after");
        record.after = unit("after-unit");
        assertUnit(record.after);
        if (system) {
          // Older installed drivers intentionally refuse; the newer package-only
          // updater is a different contract and does not produce run.verification.
          assertNativeSystemRefusal({
            result: record.update,
            exitCode: update.status,
            before: record.before,
            after: record.after,
            rpc: record.afterRpc,
            baseline,
          });
          assert.deepEqual(
            JSON.parse(fs.readFileSync(`${packageRoot}/dist/build-info.json`, "utf8")),
            baseline,
            "Refused update replaced the published package",
          );
          record.outcome = "published-driver-refusal";
        } else {
          assertNativeUpdate({
            result: record.update,
            before: record.before,
            after: record.after,
            rpc: record.afterRpc,
            candidate,
          });
          record.outcome = "updated";
        }
        oracle("state-survived", "assert-state");
        oracle("approvals-survived", "assert-exec-approvals");
      } catch (error) {
        record.error = String(error);
        throw error;
      } finally {
        if (monitor) {
          monitor.kill();
          await once(monitor, "exit");
        }
        record.rootStateCreated = fs.existsSync("/root/.openclaw");
        if (system) {
          record.candidateNextActionPrinted = null;
          try {
            const printedOutput = `${update.stdout}\n${fs.readFileSync(path.join(cellDir, "update.stderr"), "utf8")}`;
            const nextActions = fs
              .readdirSync(cellDir)
              .filter((name) => /^admission-\d+\.stdout$/u.test(name))
              .map(
                (name) => JSON.parse(fs.readFileSync(path.join(cellDir, name), "utf8")).nextAction,
              )
              .filter((nextAction) => typeof nextAction === "string");
            record.candidateNextActions = nextActions;
            if (nextActions.length > 0) {
              record.candidateNextActionPrinted = nextActions.every(
                (nextAction) =>
                  printedOutput.includes(nextAction) ||
                  printedOutput.includes(JSON.stringify(nextAction)),
              );
            }
          } catch (error) {
            record.nextActionObservationError = String(error);
          }
          try {
            const observations = fs
              .readFileSync(samples, "utf8")
              .trim()
              .split("\n")
              .map(JSON.parse);
            let lastHealthy;
            let outageStart;
            record.downtimeMs = 0;
            record.availabilitySamples = observations.length;
            assert(observations.length > 0, "Availability monitor produced no evidence");
            for (const { at, ok } of observations) {
              if (!ok && outageStart === undefined) {
                outageStart = lastHealthy ?? at;
              }
              if (ok) {
                if (outageStart !== undefined) {
                  record.downtimeMs += at - outageStart;
                }
                outageStart = undefined;
                lastHealthy = at;
              }
            }
            if (outageStart !== undefined) {
              record.downtimeMs += Date.now() - outageStart;
              record.outageOngoing = true;
            }
          } catch (error) {
            record.monitorError = String(error);
            if (!record.error) {
              monitorError = error instanceof Error ? error : new Error(String(error));
            }
          } finally {
            save(path.join(artifacts, "summary.json"), summary);
          }
        }
      }
      if (monitorError) {
        throw monitorError;
      }
    } catch (error) {
      record.error = String(error);
      throw error;
    } finally {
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
      assert.equal(stopped.MainPID, "0", "Owned native service did not stop");
      if (linger) {
        run("disable-linger", "loginctl", ["disable-linger", user]);
      }
    }
    record.status = "passed";
    console.log(`${row.baseline} -> ${candidate.buildId}: PASS (${record.outcome})`);
  }
} finally {
  save(path.join(artifacts, "summary.json"), summary);
  fs.rmSync(runtime, { recursive: true, force: true });
}
