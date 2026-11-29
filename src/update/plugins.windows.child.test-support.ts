import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { buildCliRespawnPlan, runCliRespawnPlan } from "../entry.respawn.js";

const plan = buildCliRespawnPlan();
if (plan) {
  await runCliRespawnPlan(plan);
} else {
  const exec = new URL("../process/exec.ts", import.meta.url).href;
  const convergence = `import { runCommandWithTimeout } from ${JSON.stringify(exec)};
    export async function runPostCorePluginConvergence() {
      await runCommandWithTimeout([process.execPath, "-e", "require('node:fs').writeFileSync('worker.pid', String(process.pid)); setInterval(() => {}, 60000);"], { killProcessTree: true, timeoutMs: 90000 });
      throw new Error("fixture worker stopped");
    }`;
  registerHooks({
    resolve(specifier, context, next) {
      return specifier.endsWith("/post-core-plugin-convergence.js")
        ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(convergence)}` }
        : next(specifier, context);
    },
  });
  const { maintainPlugins } = await import("./plugins.js");
  try {
    await maintainPlugins({ channel: "stable", timeoutMs: 90_000, acceptCapabilities: false });
  } finally {
    writeFileSync("unwound", "stopped");
  }
}
