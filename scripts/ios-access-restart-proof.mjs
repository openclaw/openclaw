#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const restartTest = "GatewayAccessRestartTests/testAcknowledgedSignOutSurvivesProcessRestart";

function requireProof(valid, message) {
  if (!valid) {
    throw new Error(message);
  }
}

function run([program, ...args], { capture = false, input, ...options } = {}) {
  const result = spawnSync(program, args, {
    ...options,
    input,
    stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : "inherit", "inherit"],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  requireProof(
    result.status === 0,
    `${program} failed with ${result.signal ?? "exit status " + result.status}`,
  );
  return result.stdout;
}

function plist(input, ...action) {
  return run(["/usr/bin/plutil", ...action, "-o", "-", "-"], { capture: true, input });
}

function readReceipt(file) {
  // PropertyListEncoder writes a binary Date, which cannot be converted to JSON.
  // Derive both views from one snapshot and keep the original until proof passes.
  const input = readFileSync(file);
  const expiresAt = new Date(
    plist(input, "-extract", "expiresAt", "raw", "-expect", "date").toString().trim(),
  );
  // plutil serializes a plist real like 42.0 as 42 in JSON. The Swift
  // receipt requires both process IDs to be integers in the original file.
  for (const key of ["seedPID", "verifyPID"]) {
    plist(input, "-extract", key, "raw", "-expect", "integer");
  }
  const payload = plist(input, "-remove", "expiresAt");
  const receipt = JSON.parse(plist(payload, "-convert", "json"), (key, value, context) => {
    // The Swift producer records UInt64 file IDs. Read their decimal spelling
    // before JS can round two neighboring inodes to the same number.
    if (key === "device" || key === "inode") {
      requireProof(
        typeof value === "number" && /^\d+$/u.test(context.source),
        "Invalid file identity",
      );
      return BigInt(context.source);
    }
    return value;
  });
  return { ...receipt, expiresAt };
}

const apple = {
  readReceipt,
  readInfo(file) {
    const data = readFileSync(file);
    const get = (key) => plist(data, "-extract", key, "raw", "-expect", "string", "-n").toString();
    return {
      CFBundleExecutable: get("CFBundleExecutable"),
      CFBundleIdentifier: get("CFBundleIdentifier"),
    };
  },
  readRun: (file) => JSON.parse(plist(readFileSync(file), "-convert", "json")),
  writeRun: (file, value) => writeFileSync(file, plist(JSON.stringify(value), "-convert", "xml1")),
};

function processExists(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function bundle(dir, files) {
  const { CFBundleExecutable: name, CFBundleIdentifier: id } = files.readInfo(
    path.join(dir, "Info.plist"),
  );
  requireProof(
    name && name === path.basename(name) && name !== "." && name !== "..",
    "Unexpected bundle executable path",
  );
  const executable = path.join(dir, name);
  return {
    id,
    executable,
    digest: createHash("sha256").update(readFileSync(executable)).digest("hex"),
  };
}

function identity(file) {
  const resolved = realpathSync.native(file);
  const { dev: device, ino: inode } = statSync(resolved, { bigint: true });
  return { path: resolved, device, inode };
}

function isDictionary(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selectRun(products, files) {
  const candidates = [];
  for (const name of readdirSync(products)) {
    if (!name.startsWith("OpenClaw_") || !name.endsWith(".xctestrun")) continue;
    const doc = files.readRun(path.join(products, name));
    const version = doc.__xctestrun_metadata__?.FormatVersion ?? 1;
    requireProof(version === 1 || version === 2, "Unsupported generated test run format");
    if (version === 1) {
      if (isDictionary(doc.OpenClawTests)) {
        const selected = Object.fromEntries(
          Object.entries(doc).filter(([key]) => key === "OpenClawTests" || key.startsWith("__")),
        );
        candidates.push([selected, doc.OpenClawTests]);
      }
      continue;
    }
    for (const config of doc.TestConfigurations ?? []) {
      if (config.IsEnabled !== undefined && !config.IsEnabled) continue;
      for (const target of config.TestTargets ?? []) {
        if (target.BlueprintName === "OpenClawTests") {
          candidates.push([
            { ...doc, TestConfigurations: [{ ...config, TestTargets: [target] }] },
            target,
          ]);
        }
      }
    }
  }
  requireProof(candidates.length === 1, "Expected one generated OpenClawTests run configuration");
  const [[selected, target]] = candidates;
  requireProof(isDictionary(target.TestingEnvironmentVariables), "Missing test host environment");
  delete target.OnlyTestIdentifiers;
  delete target.SkipTestIdentifiers;
  return selected;
}

function repetitions(nodes) {
  requireProof(
    Array.isArray(nodes) &&
      nodes.length === 2 &&
      nodes.every(
        (node) =>
          node.nodeType === "Repetition" &&
          node.result === "Passed" &&
          (!node.children || (Array.isArray(node.children) && node.children.length === 0)) &&
          typeof node.nodeIdentifier === "string" &&
          node.nodeIdentifier &&
          node.name,
      ),
    "Expected two passing leaf restart repetitions",
  );
  const ids = new Set(nodes.map((node) => node.nodeIdentifier));
  requireProof(ids.size === 2 && nodes[0].name !== nodes[1].name, "Duplicate restart repetition");
  return ids;
}

function verifyResults(command, result, simulator) {
  const get = (kind, ...args) =>
    JSON.parse(
      command(["xcrun", "xcresulttool", "get", "test-results", kind, "--path", result, ...args], {
        capture: true,
      }),
    );
  const summary = get("summary");
  requireProof(
    summary.result === "Passed" &&
      Number.isInteger(summary.totalTestCount) &&
      summary.totalTestCount > 0 &&
      summary.passedTests === summary.totalTestCount &&
      summary.failedTests === 0 &&
      summary.skippedTests === 0 &&
      summary.expectedFailures === 0 &&
      Array.isArray(summary.testFailures) &&
      summary.testFailures.length === 0,
    "Restart repetitions must pass with no failures or skips",
  );
  const tree = get("tests");
  const bundles = [];
  const tests = [];
  function visit(nodes, owner) {
    for (const node of nodes) {
      if (node.nodeType === "Unit test bundle") bundles.push(node);
      if (node.nodeType === "Test Case") tests.push({ node, owner });
      visit(node.children ?? [], node.nodeType === "Unit test bundle" ? node : owner);
    }
  }
  visit(tree.testNodes ?? []);
  requireProof(
    bundles.length === 1 && bundles[0].name === "OpenClawTests",
    "Wrong restart test bundle",
  );
  requireProof(
    tests.length === 1 && tests[0].owner === bundles[0],
    "Missing or duplicate restart test case",
  );
  const test = tests[0].node;
  const identifier = restartTest + "()";
  requireProof(
    test.nodeIdentifier === identifier && test.result === "Passed",
    "Wrong restart test executed",
  );
  const details = get("test-details", "--test-id", identifier);
  requireProof(
    details.testIdentifier === identifier &&
      details.testResult === "Passed" &&
      (details.arguments == null ||
        (Array.isArray(details.arguments) && details.arguments.length === 0)),
    "Wrong restart test details",
  );

  const devices = summary.devicesAndConfigurations;
  requireProof(
    devices?.length === 1 && devices[0].device?.deviceId === simulator,
    "Unexpected restart device or configuration",
  );
  const id = devices[0].testPlanConfiguration?.configurationId;
  requireProof(typeof id === "string" && id, "Missing restart configuration");
  for (const record of [tree, details]) {
    requireProof(
      record.devices?.length === 1 && record.devices[0].deviceId === simulator,
      "Wrong restart device",
    );
    requireProof(
      record.testPlanConfigurations?.length === 1 &&
        record.testPlanConfigurations[0].configurationId === id,
      "Wrong restart configuration",
    );
  }
  // Xcode can summarize a repeated method as one test. Both detail records
  // must independently attest the same two executions, regardless of order.
  requireProof(
    isDeepStrictEqual(repetitions(details.testRuns), repetitions(test.children)),
    "Restart repetition identities differ between result records",
  );
}

export function proveRestart(
  simulator,
  { command = run, files = apple, alive = processExists } = {},
) {
  const source = command(["git", "rev-parse", "HEAD"], { capture: true }).toString().trim();
  requireProof(/^[0-9a-f]{40}$/u.test(source), "Missing source identity");
  const nonce = randomUUID();
  const destination = "platform=iOS Simulator,id=" + simulator;
  const build = [
    "xcodebuild",
    "-project",
    "apps/ios/OpenClaw.xcodeproj",
    "-scheme",
    "OpenClaw",
    "-configuration",
    "Debug",
    "-destination",
    destination,
  ];
  if (process.env.IOS_TEST_BUILD_PREPARED !== "true") {
    command([...build, "-parallel-testing-enabled", "NO", "build-for-testing"]);
  }
  const settings = JSON.parse(
    command([...build, "-showBuildSettings", "-json"], { capture: true }),
  );
  const hosts = settings.filter((row) => row.target === "OpenClaw");
  requireProof(hosts.length === 1, "Expected one OpenClaw build target");
  const {
    BUILD_DIR: products,
    TARGET_BUILD_DIR: dir,
    FULL_PRODUCT_NAME: product,
  } = hosts[0].buildSettings;
  requireProof(
    path.isAbsolute(products) && path.isAbsolute(dir),
    "Build products must be absolute",
  );
  const built = bundle(path.join(dir, product), files);
  const runFile = path.join(products, "OpenClawAccessRestart.xctestrun");
  files.writeRun(runFile, selectRun(products, files));
  const results = path.join("apps", "ios", "build", "LifecycleTestResults");
  mkdirSync(results, { recursive: true });
  const result = path.join(results, `AccessRestart-${nonce}.xcresult`);

  // One invocation owns both launches. The second process must observe what
  // the first persisted without reinstalling or resetting the container.
  command(
    [
      "xcodebuild",
      "-xctestrun",
      runFile,
      "-destination",
      destination,
      "-parallel-testing-enabled",
      "NO",
      "-test-iterations",
      "2",
      "-test-repetition-relaunch-enabled",
      "YES",
      "-only-testing:OpenClawTests/" + restartTest,
      "-resultBundlePath",
      result,
      "test-without-building",
    ],
    {
      env: {
        ...process.env,
        TEST_RUNNER_OPENCLAW_ACCESS_RESTART_NONCE: nonce,
        TEST_RUNNER_OPENCLAW_ACCESS_RESTART_SOURCE: source,
        TEST_RUNNER_OPENCLAW_ACCESS_RESTART_DEVICE: simulator,
      },
    },
  );
  verifyResults(command, result, simulator);
  // spawnSync waits for exit after its signal. A stuck simulator must not
  // hold the rest of the lifecycle checks open beyond the boot deadline.
  command(["xcrun", "simctl", "bootstatus", simulator, "-b"], {
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  const container = (kind) =>
    realpathSync.native(
      command(["xcrun", "simctl", "get_app_container", simulator, built.id, kind], {
        capture: true,
      })
        .toString()
        .trim(),
    );
  const app = container("app");
  const data = container("data");
  const installed = bundle(app, files);
  requireProof(
    installed.id === built.id && installed.digest === built.digest,
    "Installed app differs from the build",
  );
  const tests = path.join(app, "PlugIns", "OpenClawTests.xctest");
  const hosted = bundle(tests, files);
  const file = path.join(data, "Library", "Application Support", `access-restart-${nonce}.plist`);
  const receipt = files.readReceipt(file);
  requireProof(
    receipt.phase === "verified" && receipt.seedProcessExited === true,
    "Missing completed restart handoff",
  );
  requireProof(
    receipt.nonce === nonce && receipt.source === source && receipt.simulator === simulator,
    "Restart handoff identity mismatch",
  );
  requireProof(
    isDeepStrictEqual(receipt.installation, {
      bundleID: installed.id,
      testBundleID: hosted.id,
      app: identity(app),
      testBundle: identity(tests),
      executable: identity(installed.executable),
      testExecutable: identity(hosted.executable),
      container: identity(data),
      executableSHA256: installed.digest,
      testExecutableSHA256: hosted.digest,
    }),
    "Installed artifacts or storage changed across restart",
  );
  const { seedPID, verifyPID, expiresAt } = receipt;
  requireProof(
    [seedPID, verifyPID].every((pid) => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff) &&
      seedPID !== verifyPID,
    "Missing distinct restart process identities",
  );
  requireProof(!alive(seedPID), "Seed app process did not exit");
  requireProof(
    expiresAt instanceof Date && expiresAt.getTime() > Date.now(),
    "Retained control session expired",
  );
  unlinkSync(file);
  return `ACCESS_RESTART passed source=${source} seed_pid=${seedPID} verify_pid=${verifyPID} app_sha256=${built.digest} test_sha256=${hosted.digest}`;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  try {
    requireProof(process.argv.length === 3 && process.argv[2], "Expected simulator UDID");
    console.log(proveRestart(process.argv[2]));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("[ios-access-restart] FAILED (exit 1)");
    process.exitCode = 1;
  }
}
