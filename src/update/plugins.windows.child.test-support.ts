import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { Command } from "commander";
import { buildCliRespawnPlan, runCliRespawnPlan } from "../entry.respawn.js";

const plan = buildCliRespawnPlan();
if (plan) {
  await runCliRespawnPlan(plan);
} else {
  const exec = new URL("../process/exec.ts", import.meta.url).href;
  const worker = [
    "process.stdin.destroy();",
    "const { writeFileSync } = require('node:fs');",
    "writeFileSync('installer.pid', String(process.ppid));",
    "writeFileSync('worker.pid', String(process.pid));",
    "setTimeout(() => {}, 90_000);",
  ].join("\n");
  const installer = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' });`;
  const convergence = `import { runCommandWithTimeout } from ${JSON.stringify(exec)};
    export async function runPostCorePluginConvergence() {
      await runCommandWithTimeout([process.execPath, "-e", ${JSON.stringify(installer)}], { killProcessTree: true, timeoutMs: 90000 });
      throw new Error("fixture worker stopped");
    }`;
  registerHooks({
    resolve(specifier, context, next) {
      return specifier.endsWith("/post-core-plugin-convergence.js")
        ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(convergence)}` }
        : next(specifier, context);
    },
  });
  const { registerUpdateCli } = await import("../cli/update-cli.js");
  const program = new Command();
  registerUpdateCli(program);
  try {
    await program.parseAsync(process.argv);
  } finally {
    writeFileSync("unwound", "stopped");
  }
}
