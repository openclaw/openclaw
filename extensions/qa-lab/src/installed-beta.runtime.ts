import path from "node:path";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";

export async function runInstalledBeta(opts: { version?: string; outputDir?: string }) {
  const args = ["python3", path.join(process.cwd(), "test/e2e/qa-lab/runtime/installed-beta.py")];
  if (opts.version) {
    args.push("--version", opts.version);
  }
  if (opts.outputDir) {
    args.push("--output-dir", opts.outputDir);
  }
  const result = await runCommandWithTimeout(args, {
    cwd: process.cwd(),
    timeoutMs: 35 * 60_000,
    killProcessTree: true,
    maxOutputBytes: 1024 * 1024,
    outputCapture: "tail",
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.code !== 0 || result.termination !== "exit") {
    throw new Error(
      "Installed beta QA did not pass: " + result.termination + ", exit " + result.code,
    );
  }
}
