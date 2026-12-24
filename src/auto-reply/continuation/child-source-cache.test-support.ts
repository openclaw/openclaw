import { spawnSync } from "node:child_process";

/**
 * Fill tsx's cache for test children that end with process.exit: exiting drops
 * the pending cache writes, so those children never fill it themselves.
 */
export function warmChildSourceCache(modules: readonly string[]): void {
  const program = modules
    .map((file) => `await import(process.cwd() + ${JSON.stringify(`/${file}`)});`)
    .join("\n");
  spawnSync("node", ["--import", "tsx", "-e", program], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "ignore",
    timeout: 120_000,
  });
}
