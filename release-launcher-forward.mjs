// Runs this install's release launcher instead of this tree, once an update has converted the
// install to releases. The update leaves `.openclaw-launcher` (Git: `.git/openclaw-launcher`)
// beside this tree, naming the launcher. Service definitions, PATH shims and scripts written
// before the conversion keep naming this tree and reach the current release through it.
// Profiles can share this tree: a named profile has its own marker, `.openclaw-launcher.<name>`,
// and follows the shared one only while that names the launcher in its own state directory.
// A tree inside the releases directory never forwards (it is what the launcher starts).
// Reinstalling the package replaces the tree and drops the markers, so it runs itself again.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORWARDED_ENV = "OPENCLAW_RELEASE_LAUNCHER_FORWARDED";
const PROFILE_MODULE = "release-launcher-profile.generated.mjs";

function namesLauncher(marker, launcher) {
  try {
    return realpathSync(readFileSync(marker, "utf8").trim()) === realpathSync(launcher());
  } catch {
    return false;
  }
}

/** The package and Git marker of a profile. A tree without the profile module has one for all. */
export function releaseLauncherMarkers(root, profile) {
  const shared = [
    path.join(root, ".openclaw-launcher"),
    path.join(root, ".git", "openclaw-launcher"),
  ];
  if (!profile || !existsSync(path.join(root, PROFILE_MODULE))) {
    return shared;
  }
  // An older release that updates the profile only writes the shared marker.
  return shared.map((marker) => {
    const own = `${marker}.${profile.name}`;
    return !existsSync(own) && namesLauncher(marker, profile.launcher) ? marker : own;
  });
}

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

/** Whether this command updates from this package. An older release would write the shared marker for it. */
function updatesFromThisPackage(root) {
  const args = process.argv.slice(2);
  const folder = /(?:^|\0)--tag[=\0]file:([^\0]+)/.exec(args.join("\0"))?.[1];
  return Boolean(
    folder &&
    args.includes("update") &&
    !existsSync(path.join(root, ".git")) &&
    existsSync(folder) &&
    realpathSync.native(folder) === realpathSync.native(root),
  );
}

async function readLauncher(root) {
  let profile = null;
  if (existsSync(path.join(root, PROFILE_MODULE))) {
    const { LAUNCHER_PROFILE_URL } = await import("./release-launcher-profile.generated.mjs");
    profile = (await import(LAUNCHER_PROFILE_URL)).run();
    if (profile && updatesFromThisPackage(root)) {
      return null;
    }
  }
  for (const marker of releaseLauncherMarkers(root, profile)) {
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

function isUnreadableWindowsReleaseLink(error, launcher) {
  if (process.platform !== "win32" || error?.code !== "ERR_MODULE_NOT_FOUND") {
    return false;
  }
  const slot = path.join(path.dirname(launcher), "openclaw");
  const entry = path.join(slot, "dist", "entry.js");
  if (error.url !== pathToFileURL(entry).href + "?release-launcher") {
    return false;
  }
  try {
    if (!lstatSync(slot).isSymbolicLink()) {
      return false;
    }
    lstatSync(entry);
  } catch (cause) {
    return cause?.code === "UNKNOWN" && cause.errno === -4094 && cause.path === entry;
  }
  return false;
}

/** Imports the launcher and returns true when this tree should not run itself. */
export async function forwardToReleaseLauncher(rootUrl) {
  if (process.env[FORWARDED_ENV] === "1") {
    return false;
  }
  const root = fileURLToPath(rootUrl);
  const launcher = await readLauncher(root);
  if (!launcher || root.startsWith(path.join(path.dirname(launcher), "releases") + path.sep)) {
    return false;
  }
  process.env[FORWARDED_ENV] = "1";
  // The launcher reads process.argv; argv[1] names it so its own classification applies.
  process.argv[1] = launcher;
  try {
    await import(pathToFileURL(launcher).href);
  } catch (error) {
    if (!isUnreadableWindowsReleaseLink(error, launcher)) {
      throw error;
    }
    console.error(
      "OpenClaw couldn’t start because Windows couldn’t open the link to the installed version. If you’re connected over SSH, open PowerShell directly on the Windows PC and try the command there.",
    );
    process.exitCode = 1;
  }
  return true;
}
