#!/usr/bin/env node
import { execFile, fork, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
  constants,
  copyFileSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { checkConfig, envKey, savedConfig, startFixture } from "./remote-connection-fixture.mjs";

const run = promisify(execFile);
const headingSource = join(import.meta.dirname, "remote-connection-heading.c");
const driverFiles = [
  import.meta.filename,
  ...["remote-connection-fixture.mjs", "remote-connection-fixture.html"].map((name) =>
    join(import.meta.dirname, name),
  ),
  headingSource,
];

class SmokeFailure extends Error {}
class UsageError extends SmokeFailure {}

function check(ok, message) {
  if (!ok) throw new SmokeFailure(message);
}

function diagnostic(error) {
  return error instanceof SmokeFailure ? error.message : "Reconnect harness infrastructure error";
}

function driverDigest() {
  const hash = createHash("sha256");
  for (const file of driverFiles)
    hash.update(createHash("sha256").update(readFileSync(file)).digest());
  return hash.digest("hex");
}

async function binaryDigest(file, signal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

async function buildObserver() {
  const observer = join(process.cwd(), "heading");
  try {
    const { stdout } = await run(
      "/usr/bin/pkg-config",
      ["--cflags", "--libs", "atspi-2", "gobject-2.0"],
      { timeout: 10000 },
    );
    await run(
      "/usr/bin/cc",
      [
        "-std=c17",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        headingSource,
        "-o",
        observer,
        ...stdout.trim().split(/\s+/u),
      ],
      { timeout: 20000 },
    );
  } catch {
    throw new SmokeFailure("Install the system compiler, pkg-config and libatspi2.0-dev.");
  }
  try {
    await run(observer, [], { timeout: 10000 });
  } catch {
    throw new SmokeFailure("AT-SPI needs an empty private accessibility session");
  }
  return observer;
}

function active(child) {
  return child.exitCode === null && child.signalCode === null;
}

async function waitForHeading(app, launch, observer, deadline) {
  while (performance.now() < deadline) {
    check(active(app), "Native app exited before fixture proof was visible");
    const { result, page } = launch;
    const unavailable = "FAIL: fixture verification unavailable (page " + page + ")";
    const { stdout } = await run(observer, [String(app.pid), result?.heading ?? "", unavailable], {
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
      killSignal: "SIGKILL",
    });
    const state = stdout.trim();
    check(state !== "overflow", "Native accessibility tree exceeded 500 nodes");
    if (state === "failed" && page === launch.page) {
      await launch.waitForConnection(
        page,
        Math.max(0, Math.min(deadline - performance.now(), 15000)),
      );
      check(page !== launch.page, "Dashboard verification request failed");
    }
    if (state === "verified" && active(app) && launch.current(result)) return result;
    await delay(100);
  }
  throw new SmokeFailure("Timed out waiting for the current dashboard to verify");
}

async function capture(path) {
  const started = performance.now();
  for (;;) {
    await run("/usr/bin/import", ["-window", "root", path], { timeout: 10000 });
    const { stdout } = await run("/usr/bin/identify", ["-format", "%k", path], { timeout: 10000 });
    // WebKit exposes the new heading through AT-SPI before it paints the page.
    const elapsed = performance.now() - started;
    if (elapsed >= 1000 && Number(stdout) > 2) return;
    check(elapsed < 5000, "Native fixture window remained blank during capture");
    await delay(100);
  }
}

async function stopApp(child) {
  if (!child.pid || !active(child)) return;
  const exited = once(child, "exit");
  child.kill();
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(force);
  }
}

async function launchPhase(
  { binary, source, configPath, original, values, credential, label, phase, artifacts, stem },
  fixture,
  observer,
  report,
) {
  const env = { ...process.env };
  const value = randomBytes(32).toString("base64url");
  values.push(value);
  if (source === "file") writeFileSync(".openclaw/reconnect-secret", value + "\n", { mode: 0o600 });
  else env[envKey] = value;
  const launch = fixture.start({ source, credential, label, configPath, original, phase, values });
  const app = spawn(binary, [], { env, stdio: "ignore" });
  const image = resolve("reconnect.png");
  let captured, latest, failure;
  try {
    await once(app, "spawn");
    const deadline = performance.now() + 30000;
    while (!captured) {
      const result = await waitForHeading(app, launch, observer, deadline);
      await capture(image);
      if (result === (await waitForHeading(app, launch, observer, deadline))) captured = result;
    }
  } catch (error) {
    failure =
      error instanceof SmokeFailure ? error : new SmokeFailure("Native screenshot capture failed");
  } finally {
    try {
      await stopApp(app);
    } finally {
      fixture.reset();
      latest = launch.result;
      // A second connection can fail while the passing page is still visible.
      if (launch.firstFailure && (!latest || latest.passed)) {
        latest = launch.firstFailure;
        captured = null;
      }
      if (captured && captured.page !== launch.page) captured = null;
      if (captured) {
        // Keep screenshot metadata separate from the fixture's first-failure record.
        captured = captured === latest ? { ...captured } : { ...captured, after_capture: latest };
        report.phases.push(captured);
      } else if (latest && !latest.passed) report.phases.push(latest);
    }
  }
  try {
    if (failure) throw failure;
    if (!captured)
      throw new SmokeFailure(
        latest && !latest.page
          ? latest.code
          : "Dashboard changed after capture. Run the check again.",
      );
    const screenshot = [stem, phase, captured.passed ? "passed" : "failed"].join("-") + ".png";
    try {
      copyFileSync(image, join(artifacts, screenshot));
    } catch {
      throw new SmokeFailure("Cannot save the screenshot. Check the artifact directory.");
    }
    captured.screenshot = screenshot;
    const final = checkConfig(launch);
    check(final, "Cannot read saved config after native shutdown");
    captured.config_after_shutdown = final;
    check(
      Object.values(final).every(Boolean),
      "Saved config failed verification after native shutdown",
    );
    check(latest.passed, latest.code);
  } catch (error) {
    if (latest && !latest.passed && latest.code !== diagnostic(error)) {
      report.secondary_failure = diagnostic(error);
      throw new SmokeFailure(latest.code);
    }
    throw error;
  }
}

function reportStem({ label, source, credential }) {
  return [label, source, credential].join("-");
}

async function drive(options) {
  const { binary, source, credential, label, artifacts } = options;
  const stem = reportStem(options);
  const report = { passed: false, phases: [] };
  let fixture;
  try {
    const observer = await buildObserver();
    fixture = await startFixture();
    const configPath = resolve(".openclaw/openclaw.json");
    mkdirSync(".openclaw", { mode: 0o700 });
    const original = savedConfig(source, credential, fixture.url);
    writeFileSync(configPath, JSON.stringify(original), { mode: 0o600, flag: "wx" });
    const values = [];
    // Reuse the saved file and endpoint. Only the provider value changes.
    for (const phase of ["initial", "rotated"]) {
      await launchPhase(
        { binary, source, configPath, original, values, credential, label, phase, artifacts, stem },
        fixture,
        observer,
        report,
      );
    }
    report.passed = true;
  } catch (error) {
    report.failure = diagnostic(error);
  } finally {
    await fixture?.close();
  }
  return report;
}

function publishReport(artifacts, report) {
  try {
    // A short write must not truncate an earlier result or follow a link at the destination.
    const stage = mkdtempSync(join(artifacts, ".reconnect-"));
    try {
      const file = join(stage, "report.json");
      writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
      renameSync(file, join(artifacts, reportStem(report) + ".json"));
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch {
    const message = "Cannot save the reconnect report. Check the artifact directory.";
    report.passed = false;
    if (report.failure) {
      report.report_error = message;
      console.error(message);
    } else report.failure = message;
  }
  console.log(JSON.stringify(report));
  check(report.passed, report.failure);
  console.log("PASS: native saved reconnect retains SecretRef and follows rotation");
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function prerequisite(ok, message) {
  if (!ok) throw new UsageError(message);
}

function options() {
  const usage =
    "Usage: node remote-connection-smoke.mjs BINARY --artifacts-dir DIR [--source file|env] [--credential token|password] [--label before|after]";
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        source: { type: "string", default: "file" },
        credential: { type: "string", default: "token" },
        label: { type: "string", default: "after" },
        "artifacts-dir": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    throw new UsageError(usage);
  }
  const { source, credential, label, help, "artifacts-dir": directory } = args.values;
  if (help) {
    console.log(usage);
    return;
  }
  if (
    args.positionals.length !== 1 ||
    !directory ||
    !["file", "env"].includes(source) ||
    !["token", "password"].includes(credential) ||
    !["before", "after"].includes(label)
  )
    throw new UsageError(usage);
  prerequisite(
    process.platform === "linux" && process.geteuid() !== 0,
    "Run as a non-root user on Linux with WebKit sandboxing enabled",
  );
  prerequisite(
    process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS,
    "Run inside xvfb-run and a private dbus-run-session",
  );
  prerequisite(executable(args.positionals[0]), "The native app binary must be executable");
  prerequisite(
    !executable("/usr/bin/openclaw") && !executable("/bin/openclaw"),
    "The minimal system PATH must not contain an OpenClaw CLI",
  );
  prerequisite(
    executable("/usr/bin/import") && executable("/usr/bin/identify"),
    "Screenshot capture requires ImageMagick's import and identify",
  );
  const binary = realpathSync(args.positionals[0]);
  mkdirSync(directory, { recursive: true });
  return { binary, artifacts: realpathSync(directory), source, credential, label };
}

function environment(root) {
  // Only the private bus and display cross into the worker. Operator config,
  // credentials and sandbox overrides must not influence either launch.
  const env = {
    HOME: root,
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GDK_BACKEND: "x11",
    XDG_SESSION_TYPE: "x11",
    GTK_MODULES: "atk-bridge",
    NO_AT_BRIDGE: "0",
  };
  // xvfb-run can derive a relative cookie path from TMPDIR. The worker changes cwd.
  if (process.env.XAUTHORITY) env.XAUTHORITY = resolve(process.env.XAUTHORITY);
  for (const key of ["DISPLAY", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const [key, relative] of Object.entries({
    XDG_CONFIG_HOME: ".config",
    XDG_CACHE_HOME: ".cache",
    XDG_DATA_HOME: ".local/share",
    XDG_STATE_HOME: ".local/state",
    XDG_RUNTIME_DIR: "runtime",
    TMPDIR: "tmp",
  })) {
    const path = join(root, relative);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    env[key] = path;
  }
  return env;
}

async function supervise({ binary, artifacts, source, credential, label }) {
  const report = {
    label,
    source,
    credential,
    binary_sha256: null,
    harness_sha256: driverDigest(),
    boundary: "native-connect-and-dashboard",
    real_gateway_websocket: false,
    passed: false,
    phases: [],
  };
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "openclaw-reconnect-"));
  const digest = new AbortController();
  let worker, reason, force;
  function signalGroup(signal) {
    if (worker?.pid) {
      try {
        process.kill(-worker.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
  function stop(signal) {
    if (reason) return;
    reason = signal
      ? "Native reconnect smoke interrupted by " + signal
      : "Native reconnect driver exceeded 150 seconds";
    digest.abort();
    signalGroup("SIGTERM");
    force = setTimeout(() => signalGroup("SIGKILL"), 5000);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const timer = setTimeout(stop, 150000);
  try {
    report.binary_sha256 = await binaryDigest(binary, digest.signal);
    // A stuck accessibility call cannot block the outer deadline. The new
    // process group also owns the desktop and any surviving children.
    worker = fork(
      import.meta.filename,
      [
        "--driver",
        binary,
        "--artifacts-dir",
        artifacts,
        "--source",
        source,
        "--credential",
        credential,
        "--label",
        label,
      ],
      {
        cwd,
        detached: true,
        env: environment(cwd),
        execArgv: [],
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    // Only the supervisor can distinguish a completed run from a worker
    // interrupted just before exit. Publish one terminal result after cleanup.
    worker.once("message", (outcome) => Object.assign(report, outcome));
    const [code, signal] = await once(worker, "close");
    check(!reason, reason);
    check(code === 0, "Native reconnect driver exited with " + (signal ?? code));
    check(report.passed || report.failure, "Native reconnect driver returned no result");
  } catch (error) {
    report.passed = false;
    report.failure = reason ?? diagnostic(error);
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      signalGroup("SIGKILL");
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }
  publishReport(artifacts, report);
}

try {
  const driver = process.channel && process.argv[2] === "--driver";
  if (driver) process.argv.splice(2, 1);
  const selected = options();
  if (selected) {
    if (driver) {
      check(
        process.env.HOME === process.cwd() && process.env.XDG_RUNTIME_DIR === resolve("runtime"),
        "Missing private display session",
      );
      try {
        process.send(await drive(selected));
      } finally {
        process.disconnect();
      }
    } else await supervise(selected);
  }
} catch (error) {
  console.error("FAIL: " + diagnostic(error));
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
