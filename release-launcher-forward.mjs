// Runs this install's release launcher instead of this tree, once an update has converted the
// install to releases. The update leaves `.openclaw-launcher` (Git: `.git/openclaw-launcher`)
// beside this tree, naming the launcher. Service definitions, PATH shims and scripts written
// before the conversion keep naming this tree and reach the current release through it.
// A tree inside the releases directory never forwards (it is what the launcher starts).
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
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

function trustedLauncher(launcher) {
  if (!launcher || process.geteuid?.() !== 0) {
    return launcher;
  }
  try {
    const canonical = realpathSync(launcher);
    if (
      rootControlsLauncherPath(launcher) &&
      (canonical === launcher || rootControlsLauncherPath(canonical))
    ) {
      return canonical;
    }
  } catch {}
  return null;
}

function readLauncher(root) {
  for (const marker of [
    path.join(root, ".openclaw-launcher"),
    path.join(root, ".git", "openclaw-launcher"),
  ]) {
    try {
      const launcher = readFileSync(marker, "utf8").trim();
      if (launcher && existsSync(launcher)) {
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
export async function forwardToReleaseLauncher(rootUrl, beforeProfileLaunch) {
  if (process.env[FORWARDED_ENV] === "1") {
    return false;
  }
  const root = fileURLToPath(rootUrl);
  const marker = readLauncher(root);
  let launcher;
  if (
    beforeProfileLaunch &&
    process.platform === "linux" &&
    path.basename(path.dirname(root)) === "node_modules" &&
    (process.env.OPENCLAW_PROFILE?.trim() ||
      process.argv.some(
        (arg) =>
          arg === "pair" || arg === "--dev" || arg === "--profile" || arg.startsWith("--profile="),
      ))
  ) {
    const candidate = await import(new URL("dist/cli/profile-launcher.js", rootUrl).href)
      .then(({ resolveProfileLauncher }) => resolveProfileLauncher(root, marker))
      .catch(() => null);
    launcher = trustedLauncher(candidate);
    if (launcher && (await beforeProfileLaunch())) {
      return true;
    }
  }
  launcher ??= trustedLauncher(marker);
  if (!launcher && marker) {
    console.error(
      `OpenClaw: Not forwarding to release launcher ${marker}: root requires root-owned files and parent directories that are not group/other writable. Continuing with this installed package. Run as the service account with its existing state selectors, or have the deployment owner fix launcher ownership and permissions.`,
    );
  }
  if (!launcher || root.startsWith(path.join(path.dirname(launcher), "releases") + path.sep)) {
    return false;
  }
  process.env[FORWARDED_ENV] = "1";
  const invoked = process.argv[1];
  // The launcher reads process.argv; argv[1] names it so its own classification applies.
  process.argv[1] = launcher;
  try {
    await import(pathToFileURL(launcher).href);
  } catch (error) {
    if (!isUnreadableWindowsReleaseLink(error, launcher)) {
      throw error;
    }
    process.argv[1] = invoked;
    const selected = path.resolve(
      path.dirname(launcher),
      readlinkSync(path.join(path.dirname(launcher), "openclaw")),
    );
    if (path.relative(root, selected) !== "") {
      console.error(
        `OpenClaw: Windows couldn’t open the link to the updated version, so this command runs the installed package in ${root}. To use the updated version, open PowerShell directly on the Windows PC.`,
      );
    }
    return false;
  }
  return true;
}
