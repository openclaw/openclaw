import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "vitest";

export function requireSwiftCacheToolchain(context: TestContext, node = "node") {
  const executable = execFileSync(node, ["-p", "process.execPath"], { encoding: "utf8" }).trim();
  const header = path.resolve(realpathSync(executable), "../../include/node/node_api.h");
  const missing = [];
  if (spawnSync("cc", ["--version"], { stdio: "ignore" }).status !== 0) {
    missing.push("cc on PATH");
  }
  if (!existsSync(header)) {
    missing.push("headers for the selected Node");
  }
  if (!missing.length) {
    return;
  }
  const reason = `Native Swift cache tests require ${missing.join(" and ")}`;
  // The hosted tooling lane owns these assertions even when a contributor lacks a compiler.
  if (process.env.GITHUB_ACTIONS === "true") {
    throw new Error(reason);
  }
  context.skip(reason);
}
