import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { getSystemErrorMessage } from "node:util";

function stamp(message) {
  const timestamp = new Date().toISOString().replace("Z", "+00:00");
  console.log(`[ios-build] ${timestamp} ${message}`);
}

function runTimed(label, command, args, diagnostic = false) {
  const start = performance.now();
  stamp(`${label} start`);
  // Diagnostics must release the build even if an unresponsive tool ignores SIGTERM.
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...(diagnostic && { timeout: 5_000, killSignal: "SIGKILL" }),
  });
  let outcome;
  if (result.error) {
    const message = getSystemErrorMessage(result.error.errno).replace(/^./u, (c) =>
      c.toUpperCase(),
    );
    if (diagnostic) {
      outcome =
        result.error.code === "ETIMEDOUT" ? "timed out after 5s" : `unavailable: ${message}`;
      outcome += "; continuing build";
    } else {
      console.log(`::error::Unable to start xcodebuild: ${message}`);
      process.exitCode = 127;
      outcome = "exit=127";
    }
  } else {
    const signal = result.signal ? constants.signals[result.signal] : 0;
    const code = result.status ?? (diagnostic ? -signal : 128 + signal);
    outcome = `exit=${code}`;
    if (!diagnostic) {
      process.exitCode = code;
    }
  }
  stamp(`${label} end elapsed=${((performance.now() - start) / 1000).toFixed(3)}s ${outcome}`);
}

runTimed("runner hardware", "sysctl", ["hw.ncpu", "hw.memsize", "hw.model"], true);
runTimed("booted simulators", "xcrun", ["simctl", "list", "devices", "booted"], true);
runTimed("xcodebuild", "xcodebuild", process.argv.slice(2));
