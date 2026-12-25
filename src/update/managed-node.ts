import fs from "node:fs/promises";
import path from "node:path";
import { formatNodeSecurityWarning } from "../../node-version.mjs";

export async function activeManagedNodePatch(
  serviceNode: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const previous = /\/node-v(\d+\.\d+\.\d+)\/bin\/node$/.exec(serviceNode)?.[1];
  const current = process.versions.node;
  if (
    !previous ||
    process.versions.bun ||
    previous.split(".")[0] !== current.split(".")[0] ||
    !formatNodeSecurityWarning(previous) ||
    formatNodeSecurityWarning(current)
  ) {
    return undefined;
  }
  const prefix = env.OPENCLAW_PREFIX || (env.HOME && path.join(env.HOME, ".openclaw"));
  if (!prefix || !path.isAbsolute(prefix)) {
    return undefined;
  }
  const tools = path.join(prefix, "tools");
  const expected = path.join(tools, "node-v" + current, "bin", "node");
  if (
    serviceNode !== path.join(tools, "node-v" + previous, "bin", "node") ||
    process.execPath !== expected
  ) {
    return undefined;
  }
  const [original, active] = await Promise.all([
    fs.realpath(serviceNode).catch(() => undefined),
    fs.realpath(path.join(tools, "node", "bin", "node")).catch(() => undefined),
  ]);
  return original === serviceNode && active === expected ? expected : undefined;
}
