import { satisfies } from "semver";
import { parseNodeReleaseVersion } from "../../node-version.mjs";
import { type CommandOptions, runCommandWithTimeout } from "../process/exec.js";

export async function checkTargetNodeEngine(
  node: string,
  engine: string | undefined,
  options: Pick<CommandOptions, "env" | "baseEnv" | "timeoutMs">,
): Promise<string | null> {
  const runtime = await runCommandWithTimeout([node, "--version"], {
    ...options,
    killProcessTree: true,
  });
  const version = runtime.stdout.trim();
  if (
    runtime.code === 0 &&
    !runtime.killed &&
    !runtime.signal &&
    (!engine ||
      (parseNodeReleaseVersion(version) && satisfies(version, engine, { includePrerelease: true })))
  ) {
    return null;
  }
  return `The new release requires Node ${engine ?? "(unavailable)"}; the service uses ${version || node}. Upgrade the service's Node and retry.`;
}
