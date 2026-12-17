#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { stampFixtureVersion } from "../update-first-hop-package-fixtures.mjs";
import { gatewayListenerPid } from "./gateway-listener-pid.mjs";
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
const customUnit = cliArgs[0] === "--custom-unit";
const unitName = customUnit ? "openclaw.service" : "openclaw-gateway.service";
if (system || customUnit) {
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
  "Usage: native-systemd.mjs [--system | --custom-unit] candidate.tgz artifacts [baseline versions...]",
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
const inspectorRoot = path.join(runtime, "inspector");
if (system) {
  for (const relative of [
    "e2e/lib/upgrade-survivor/native-systemd-contract.mjs",
    "e2e/lib/upgrade-survivor/observations.mjs",
    "lib/release-version.mjs",
    "lib/update-receipt.mjs",
  ]) {
    const destination = path.join(inspectorRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
    fs.copyFileSync(path.resolve(harness, "../../..", relative), destination);
    fs.chmodSync(destination, 0o644);
  }
}
const summary = {
  flow: system ? "systemd-system" : "systemd-user",
  unitName,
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
          unitName,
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
        assertNativeUnit(facts, { home, uid, unitName });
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
      asUser("baseline-doctor", cli, ["doctor", "--fix", "--non-interactive"]);
      if (system) {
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
        asUser("service-install", customUnit ? "env" : cli, [
          ...(customUnit ? [`OPENCLAW_SYSTEMD_UNIT=${unitName}`, cli] : []),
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
          receipt.instrumentation = {
            tool: "strace",
            syscalls:
              "execve,execveat,open,openat,openat2,creat,chown,fchown,fchownat,lchown,mkdir,mkdirat",
            downtimeIncludesTracingOverhead: true,
          };
          const samples = path.join(cellDir, `${step}-availability.jsonl`);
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
            receipt.state = inspectState(step);
            oracle(`${step}-state-survived`, "assert-state");
            oracle(`${step}-approvals-survived`, "assert-exec-approvals");
            receipt.status = "passed";
          } catch (error) {
            receipt.failedStep = fs.readFileSync(path.join(cellDir, "phase.txt"), "utf8").trim();
            receipt.error = String(error);
            throw error;
          } finally {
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
          }
          assert.equal(receipt.monitorError, undefined, "Availability monitor failed");
        }
        const wrapper = path.join(runtime, "gateway-wrapper.sh");
        fs.writeFileSync(
          wrapper,
          `#!/bin/bash\nexport WRAPPER_FIXTURE=1\nexec ${cli} gateway run --port ${port} --token ${token}\n`,
          { mode: 0o755 },
        );
        const dropInDirectory = "/etc/systemd/system/openclaw-gateway.service.d";
        const dropIn = path.join(dropInDirectory, "10-wrapper.conf");
        fs.mkdirSync(dropInDirectory, { recursive: true });
        fs.writeFileSync(dropIn, `[Service]\nExecStart=\nExecStart=/bin/bash ${wrapper}\n`);
        run("wrapper-reload", "systemctl", ["daemon-reload"]);
        run("wrapper-restart", "systemctl", ["restart", "openclaw-gateway.service"]);
        probe("wrapper-before");
        const beforeWrapper = unit("wrapper-before-unit");
        assertUnit(beforeWrapper);
        record.wrapperProcessTitle = fs
          .readFileSync(`/proc/${beforeWrapper.MainPID}/cmdline`, "utf8")
          .replaceAll("\0", " ")
          .trim();
        assert(record.wrapperProcessTitle.startsWith("openclaw-gateway"));
        const definitions = [beforeWrapper.FragmentPath, dropIn];
        const beforeDefinitions = definitions.map((file) => fs.readFileSync(file, "utf8"));
        const beforePackage = fs.readFileSync(`${packageRoot}/dist/build-info.json`, "utf8");
        const refusal = run(
          "wrapper-root-update",
          cli,
          ["update", "--tag", candidateFile, "--yes", "--json", "--timeout", "60"],
          { env: rootEnv, allowFailure: true, timeout: 90_000 },
        );
        record.wrapperUpdate = {
          exitCode: refusal.status,
          stdout: refusal.stdout,
          stderr: fs.readFileSync(path.join(cellDir, "wrapper-root-update.stderr"), "utf8"),
          rootStateCreated: fs.existsSync("/root/.openclaw"),
        };
        assert.notEqual(refusal.status, 0, "Unidentified wrapper was updated");
        const refusalText = record.wrapperUpdate.stdout + record.wrapperUpdate.stderr;
        for (const action of ["stop", "reset-failed", "start"]) {
          assert(
            refusalText.includes(`sudo systemctl ${action} openclaw-gateway.service`),
            `Wrapper refusal omitted ${action} recovery command: ${refusalText}`,
          );
        }
        assert(refusalText.includes("sudo npm i -g"), "Wrapper refusal omitted package install");
        assert.equal(record.wrapperUpdate.rootStateCreated, false, "Refusal created root state");
        assert.deepEqual(
          definitions.map((file) => fs.readFileSync(file, "utf8")),
          beforeDefinitions,
          "Wrapper refusal changed the unit",
        );
        assert.equal(fs.readFileSync(`${packageRoot}/dist/build-info.json`, "utf8"), beforePackage);
        assert.deepEqual(
          unit("wrapper-after-unit"),
          beforeWrapper,
          "Wrapper refusal restarted unit",
        );
        probe("wrapper-after");
        record.outcome = "manual-then-root-package-only-update";
      } else {
        const gateway = (stage, method, params = {}) =>
          JSON.parse(
            asUser(stage, cli, [
              "gateway",
              "call",
              method,
              "--url",
              `ws://127.0.0.1:${port}`,
              "--token",
              token,
              "--params",
              JSON.stringify(params),
              "--json",
            ]).stdout,
          );
        const sessionKey = "agent:main:main";
        const message = `upgrade-survivor-${randomUUID()}`;
        assert(gateway("chat-inject", "chat.inject", { sessionKey, message }).ok);
        const original = gateway("chat-before", "chat.history", { sessionKey });
        assert(original.sessionId && JSON.stringify(original.messages).includes(message));
        const beforePid = gateway("before-status", "status").pid;
        if (beforePid !== undefined) {
          gatewayListenerPid(Number(record.before.MainPID), port, beforePid);
        }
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
        if (record.update.phase !== undefined) {
          record.live = {
            beforePid,
            afterPid: gatewayListenerPid(
              Number(record.after.MainPID),
              port,
              gateway("after-status", "status").pid,
              beforePid,
            ),
            readyz: JSON.parse(fs.readFileSync(path.join(cellDir, "after-readyz.json"), "utf8")),
            health: gateway("after-health", "health", { probe: true }),
          };
        }
        assertNativeUpdate({
          result: record.update,
          before: record.before,
          after: record.after,
          rpc: record.afterRpc,
          candidate,
          live: record.live,
        });
        record.reinstall = JSON.parse(
          asUser("reinstall", cli, ["gateway", "install", "--force", "--json"]).stdout,
        );
        assert.equal(record.reinstall.ok, true);
        record.reinstallRpc = probe("after-reinstall");
        assert.equal(record.reinstallRpc.rpc.server.buildId, candidate.buildId);
        record.reinstalled = unit("after-reinstall-unit");
        assertUnit(record.reinstalled);
        assert.equal(record.reinstalled.FragmentPath, record.after.FragmentPath);
        assert.notEqual(record.reinstalled.MainPID, record.after.MainPID);
        const restored = gateway("chat-after", "chat.history", { sessionKey });
        assert.equal(restored.sessionId, original.sessionId);
        assert(JSON.stringify(restored.messages).includes(message));
        record.outcome = "updated";
        oracle("state-survived", "assert-state");
        oracle("approvals-survived", "assert-exec-approvals");
      }
    } catch (error) {
      record.error = String(error);
      throw error;
    } finally {
      asUser("recorded-run", cli, ["update", "status", "--json"], { allowFailure: true });
      (system ? run : asUser)(
        "journal",
        "journalctl",
        [`${system ? "--unit" : "--user-unit"}=${unitName}`, "--no-pager", "-n", "250"],
        { allowFailure: true },
      );
      unit("final-unit", true);
      (system ? run : asUser)(
        "stop",
        "systemctl",
        [...(system ? [] : ["--user"]), "stop", unitName],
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
      if (system) {
        fs.rmSync("/etc/systemd/system/openclaw-gateway.service.d/10-wrapper.conf", {
          force: true,
        });
        run("wrapper-cleanup-reload", "systemctl", ["daemon-reload"]);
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
