import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { proveRestart } from "../../../scripts/ios-access-restart-proof.mjs";

const [mode, format, prepared] = process.argv.slice(2);
process.env.IOS_TEST_BUILD_PREPARED = prepared;
const simulator = "simulator-fixture";
const source = "a".repeat(40);
const products = path.resolve("Build Products");
const app = path.join(products, "Debug-iphonesimulator", "OpenClaw.app");
const tests = path.join(app, "PlugIns", "OpenClawTests.xctest");
const data = path.resolve("app data");
const commands = [];
const runs = [];
const bootTimeouts = [];
let receipt;
let booted = true;

const native = process.platform === "darwin";
function plutil(input, ...args) {
  return execFileSync("/usr/bin/plutil", [...args, "-o", "-", "-"], { input });
}
function write(file, value) {
  if (!native) {
    writeFileSync(file, serialize(value));
    return;
  }
  const { expiresAt, ...body } = value;
  const json = JSON.stringify(body, (_, item) =>
    typeof item === "bigint" ? JSON.rawJSON(item.toString()) : item,
  );
  let bytes = plutil(json, "-convert", "binary1");
  if (expiresAt) {
    bytes = plutil(
      bytes,
      "-insert",
      "expiresAt",
      "-date",
      expiresAt.toISOString().replace(/\.\d+Z$/u, "Z"),
    );
  }
  writeFileSync(file, bytes);
}
function read(file) {
  const bytes = readFileSync(file);
  return native ? JSON.parse(plutil(bytes, "-convert", "json")) : deserialize(bytes);
}
const files = native
  ? undefined
  : { readInfo: read, readReceipt: read, readRun: read, writeRun: write };

mkdirSync(data);
for (const [dir, id] of [
  [app, "test.openclaw.app"],
  [tests, "test.openclaw.tests"],
]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "fixture"), "unchanged executable");
  write(path.join(dir, "Info.plist"), { CFBundleExecutable: "fixture", CFBundleIdentifier: id });
}
const target = {
  BlueprintName: "OpenClawTests",
  TestHostPath: "__TESTROOT__/Debug-iphonesimulator/OpenClaw.app",
  TestBundlePath: "__TESTHOST__/PlugIns/OpenClawTests.xctest",
  UITargetAppPath: "unused",
  OnlyTestIdentifiers: ["OldSelection"],
  SkipTestIdentifiers: ["AnotherSelection"],
  TestingEnvironmentVariables: { DYLD_FRAMEWORK_PATH: "__TESTROOT__/Debug-iphonesimulator" },
};
const logic = { BlueprintName: "OpenClawLogicTests" };
const doc =
  format === "2"
    ? {
        TestConfigurations: [
          { Name: "Disabled", IsEnabled: false, TestTargets: [target] },
          { Name: "Default", IsEnabled: true, TestTargets: [logic, target] },
        ],
      }
    : { OpenClawTests: target, OpenClawLogicTests: logic };
if (format !== "0") {
  const metadata = "__xctestrun_metadata__";
  doc[metadata] = { FormatVersion: Number(format) };
}
write(path.join(products, "OpenClaw_iphonesimulator.xctestrun"), doc);

function identity(file) {
  const canonical = realpathSync.native(file);
  const { dev, ino } = statSync(canonical, { bigint: true });
  return { path: canonical, device: dev, inode: ino };
}

function handoff(nonce) {
  const digest = createHash("sha256").update("unchanged executable").digest("hex");
  const installation = {
    bundleID: "test.openclaw.app",
    testBundleID: "test.openclaw.tests",
    app: identity(app),
    testBundle: identity(tests),
    executable: identity(path.join(app, "fixture")),
    testExecutable: identity(path.join(tests, "fixture")),
    container: identity(data),
    executableSHA256: digest,
    testExecutableSHA256: digest,
  };
  const value = {
    phase: "verified",
    nonce,
    source,
    simulator,
    installation,
    seedPID: 2147483647,
    verifyPID: 2147483646,
    seedProcessExited: true,
    expiresAt: new Date(Date.now() + 3600_000),
  };
  if (mode === "seed-only") {
    value.phase = "seeded";
  }
  if (mode === "same-pid") {
    value.verifyPID = value.seedPID;
  }
  if (mode === "live-invalid-pid") {
    value.seedPID = 4294967296;
  }
  if (mode === "string-pid") {
    value.verifyPID = "42";
  }
  if (mode === "unconfirmed-exit") {
    value.seedProcessExited = false;
  }
  if (mode === "wrong-source") {
    value.source = "b".repeat(40);
  }
  if (mode === "wrong-nonce") {
    value.nonce = "foreign";
  }
  if (mode === "wrong-receipt-device") {
    value.simulator = "another";
  }
  if (mode === "expired-control") {
    value.expiresAt = new Date(0);
  }
  if (mode === "changed-container") {
    installation.container.inode += 1n;
  }
  receipt = path.join(data, "Library", "Application Support", "access-restart-" + nonce + ".plist");
  if (mode !== "missing-handoff") {
    mkdirSync(path.dirname(receipt), { recursive: true });
    write(receipt, value);
    if (mode === "real-pid") {
      writeFileSync(
        receipt,
        plutil(readFileSync(receipt), "-replace", "seedPID", "-float", "42.0"),
      );
    }
  }
  if (mode === "changed-binary") {
    writeFileSync(path.join(app, "fixture"), "changed");
  }
  if (mode === "changed-test-binary") {
    writeFileSync(path.join(tests, "fixture"), "changed");
  }
  if (mode === "reinstalled-same-bytes") {
    const replacement = path.join(tests, "replacement");
    writeFileSync(replacement, "unchanged executable");
    renameSync(replacement, path.join(tests, "fixture"));
  }
}

function result(args) {
  const device = { deviceId: simulator, deviceName: "iPhone" };
  const config = { configurationId: "1", configurationName: "Default" };
  if (args.includes("summary")) {
    if (mode === "wrong-summary-device") {
      device.deviceId = "foreign";
    }
    if (mode === "wrong-summary-configuration") {
      config.configurationId = "foreign";
    }
    const count = mode === "zero-tests" ? 0 : mode === "execution-count" ? 2 : 1;
    const item = {
      device,
      testPlanConfiguration: config,
      passedTests: 2,
      failedTests: 0,
      skippedTests: 0,
      expectedFailures: 0,
    };
    return {
      result: "Passed",
      totalTestCount: count,
      passedTests: count,
      failedTests: 0,
      skippedTests: mode === "skipped" ? 1 : 0,
      expectedFailures: 0,
      testFailures: [],
      devicesAndConfigurations: mode === "extra-summary-device" ? [item, item] : [item],
    };
  }
  const id = "GatewayAccessRestartTests/testAcknowledgedSignOutSurvivesProcessRestart()";
  let repetitions = [1, 2].map((n) => ({
    nodeType: "Repetition",
    nodeIdentifier: String(n),
    name: "Repetition " + n,
    result: "Passed",
  }));
  if (mode === "one-repetition") {
    repetitions.pop();
  }
  if (mode === "extra-repetition") {
    repetitions.push({ ...repetitions[0], nodeIdentifier: "3", name: "Repetition 3" });
  }
  if (mode === "duplicate-repetition") {
    repetitions[1] = repetitions[0];
  }
  if (mode === "missing-repetition-id") {
    delete repetitions[1].nodeIdentifier;
  }
  if (mode === "failed-repetition") {
    repetitions[1].result = "Failed";
  }
  if (mode === "skipped-repetition") {
    repetitions[1].result = "Skipped";
  }
  if (mode === "unknown-result-shape") {
    repetitions = [];
  }
  if (mode === "explicit-case-runs" || mode === "extra-case-run") {
    for (const rep of repetitions) {
      rep.children = [{ nodeType: "Test Case Run", name: "Execution", result: "Passed" }];
    }
    if (mode === "extra-case-run") {
      repetitions[1].children.push(repetitions[1].children[0]);
    }
  }
  if (mode === "unscoped-execution") {
    repetitions.push({ nodeType: "Test Case Run", name: "Extra", result: "Passed" });
  }
  if (mode === "wrapped-repetition") {
    repetitions = [
      {
        nodeType: "Device",
        nodeIdentifier: simulator,
        children: [
          { nodeType: "Test Plan Configuration", nodeIdentifier: "1", children: repetitions },
        ],
      },
    ];
  }
  if (mode === "nested-repetition") {
    repetitions[0].children = [{ ...repetitions[1] }];
  }
  if (args.includes("test-details")) {
    assert.deepEqual(args.slice(-2), ["--test-id", id]);
    if (mode === "wrong-device") {
      device.deviceId = "another";
    }
    if (mode === "wrong-configuration") {
      config.configurationId = "foreign";
    }
    return {
      testIdentifier: mode === "wrong-details-case" ? "WrongCase" : id,
      testResult: "Passed",
      arguments: mode === "parameterized-case" ? ["unexpected"] : [],
      devices: [device],
      testPlanConfigurations: mode === "extra-configuration" ? [config, config] : [config],
      testRuns: repetitions,
    };
  }
  if (mode === "tree-repetition-mismatch") {
    repetitions[1].nodeIdentifier = "foreign";
  }
  const method = {
    nodeType: "Test Case",
    nodeIdentifier: mode === "wrong-case" ? "WrongCase" : id,
    result: "Passed",
    children: repetitions,
  };
  const suite = {
    nodeType: "Test Suite",
    name: "GatewayAccessRestartTests",
    children: mode === "extra-case" ? [method, method] : [method],
  };
  const bundle = {
    nodeType: "Unit test bundle",
    name: mode === "wrong-bundle" ? "WrongBundle" : "OpenClawTests",
    children: [suite],
  };
  if (mode === "wrong-tree-device") {
    device.deviceId = "foreign";
  }
  if (mode === "wrong-tree-configuration") {
    config.configurationId = "foreign";
  }
  return {
    testNodes: [{ nodeType: "Test Plan", name: "OpenClaw", children: [bundle] }],
    devices: [device],
    testPlanConfigurations: [config],
  };
}

function command(args, { env, timeout, killSignal } = {}) {
  commands.push(args);
  if (args[0] === "git") {
    return source;
  }
  if (args.includes("-showBuildSettings")) {
    return JSON.stringify([
      {
        target: "OpenClaw",
        buildSettings: {
          BUILD_DIR: products,
          TARGET_BUILD_DIR: path.dirname(app),
          FULL_PRODUCT_NAME: path.basename(app),
        },
      },
    ]);
  }
  if (args.includes("test-without-building")) {
    mkdirSync(args[args.indexOf("-resultBundlePath") + 1]);
    booted = mode === "already-booted";
    const config = read(args[args.indexOf("-xctestrun") + 1]);
    const environment = Object.fromEntries(
      Object.entries(env).filter(([key]) => key.startsWith("TEST_RUNNER_OPENCLAW_ACCESS_RESTART_")),
    );
    runs.push({ config, environment });
    handoff(environment.TEST_RUNNER_OPENCLAW_ACCESS_RESTART_NONCE);
    if (mode === "xcodebuild-failed") {
      throw new Error("xcodebuild failed with exit status 65");
    }
  }
  if (args.includes("xcresulttool")) {
    return JSON.stringify(result(args));
  }
  if (args.includes("bootstatus")) {
    assert.deepEqual(args, ["xcrun", "simctl", "bootstatus", simulator, "-b"]);
    assert.equal(killSignal, "SIGKILL");
    bootTimeouts.push(timeout / 1000);
    if (mode === "boot-failed") {
      throw new Error("simulator boot failed");
    }
    booted = true;
  }
  if (args.includes("get_app_container")) {
    assert(booted, "Unable to lookup in current state: Shutdown");
    return args.at(-1) === "app" ? app : data;
  }
  return undefined;
}

let error = null;
const execute = () =>
  proveRestart(simulator, { command, files, alive: () => mode === "live-seed" });
try {
  execute();
  if (mode === "rerun") {
    execute();
  }
} catch (cause) {
  error = cause.message;
}
console.log(
  JSON.stringify({
    error,
    commands,
    runs,
    bootTimeouts,
    receiptRetained: Boolean(receipt && existsSync(receipt)),
  }),
);
