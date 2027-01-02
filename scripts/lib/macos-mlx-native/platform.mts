import assert from "node:assert/strict";
import fs from "node:fs";

export function requireHostedCI() {
  const env = process.env;
  assert(
    process.platform === "darwin" &&
      env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_REPOSITORY === "openclaw/openclaw" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.RUNNER_ENVIRONMENT === "github-hosted",
    "platform staging requires admitted canonical manual github-hosted macOS CI",
  );
}

export function sameFile(first: fs.Stats, second: fs.Stats) {
  return first.dev === second.dev && first.ino === second.ino;
}

export function validatePlatformTemp(directory: string) {
  let canonical: string;
  let current: fs.Stats;
  try {
    const info = fs.lstatSync(directory);
    assert(info.isDirectory());
    canonical = fs.realpathSync(directory);
    current = fs.lstatSync(canonical);
    assert(current.isDirectory() && sameFile(info, current));
  } catch {
    throw new Error("platform temp directory metadata unavailable or invalid");
  }
  return admittedDirectory(canonical, current, process.geteuid?.());
}

export function admittedDirectory(
  canonical: string,
  current: Pick<fs.Stats, "uid" | "mode">,
  uid: number | undefined,
) {
  assert(
    /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/u.test(canonical),
    "platform temp is not an exact Darwin user T directory",
  );
  assert(
    uid && current.uid === uid && (current.mode & 0o7777) === 0o700,
    "platform temp ownership or mode is not admitted",
  );
  return canonical;
}
