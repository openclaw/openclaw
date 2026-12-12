import { execFileSync } from "node:child_process";
// Runs this install's release launcher instead of this tree, once an update has converted the
// install to releases. The update leaves `.openclaw-launcher` (Git: `.git/openclaw-launcher`)
// beside this tree, naming the launcher. Service definitions, PATH shims and scripts written
// before the conversion keep naming this tree and reach the current release through it.
// A tree inside the releases directory never forwards (it is what the launcher starts).
// Reinstalling the package replaces the tree and drops the marker, so it runs itself again.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORWARDED_ENV = "OPENCLAW_RELEASE_LAUNCHER_FORWARDED";

function rootControlsLauncherPath(launcher) {
  if (!path.isAbsolute(launcher) || path.normalize(launcher) !== launcher) {
    return false;
  }
  let current = launcher;
  for (;;) {
    const stat = lstatSync(current);
    if (stat.uid !== 0 || (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0)) {
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
  }
}

function readLauncher(root) {
  for (const marker of [
    path.join(root, ".openclaw-launcher"),
    path.join(root, ".git", "openclaw-launcher"),
  ]) {
    try {
      const launcher = readFileSync(marker, "utf8").trim();
      if (launcher && existsSync(launcher)) {
        if (process.geteuid?.() === 0) {
          const canonical = realpathSync(launcher);
          if (
            !rootControlsLauncherPath(launcher) ||
            (canonical !== launcher && !rootControlsLauncherPath(canonical))
          ) {
            console.error(
              `OpenClaw: Not forwarding to release launcher ${launcher}: root requires root-owned files and parent directories that are not group/other writable. Continuing with this installed package. Run as the service account with its existing state selectors, or have the deployment owner fix launcher ownership and permissions.`,
            );
            return null;
          }
          return canonical;
        }
        return launcher;
      }
    } catch {}
  }
  return null;
}

/** Imports the launcher and returns true when this tree should not run itself. */
export async function forwardToReleaseLauncher(rootUrl) {
  if (process.env[FORWARDED_ENV] === "1") {
    return false;
  }
  const root = fileURLToPath(rootUrl);
  const launcher = readLauncher(root);
  if (!launcher || root.startsWith(path.join(path.dirname(launcher), "releases") + path.sep)) {
    return false;
  }
  if (
    existsSync(path.join(root, ".git")) &&
    process.argv.slice(2).some((arg) => arg === "--sha" || arg.startsWith("--sha="))
  ) {
    let pending = false;
    try {
      pending =
        JSON.parse(readFileSync(path.join(path.dirname(launcher), "releases", ".trial"), "utf8"))
          ?.phase === "pending";
    } catch {}
    if (pending && (await import("./cli-root-options.mjs")).isUpdateCommandArgv(process.argv)) {
      try {
        const selected = path.join(path.dirname(launcher), "openclaw");
        const common = (checkout) =>
          realpathSync(
            execFileSync(
              "git",
              ["-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"],
              { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 },
            ).trim(),
          );
        if (existsSync(path.join(selected, ".git")) && common(root) === common(selected)) {
          return false;
        }
      } catch {}
    }
  }
  process.env[FORWARDED_ENV] = "1";
  // The launcher reads process.argv; argv[1] names it so its own classification applies.
  process.argv[1] = launcher;
  await import(pathToFileURL(launcher).href);
  return true;
}
