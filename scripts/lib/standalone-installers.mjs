import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { systemLaunchDaemonShellProbe } from "../../src/daemon/launchd-system-probe.mjs";

const SYSTEM_PROBE_INCLUDE =
  'require(require("node:path").resolve(process.argv[4], "../../src/daemon/launchd-system-probe.mjs")).systemLaunchDaemonShellProbe';

const POLICY_INCLUDE = 'source "${BASH_SOURCE[0]%${BASH_SOURCE[0]##*/}}./install-policy.sh"';

/**
 * @param {string} source
 * @param {() => string} readPolicy
 */
export function assembleStandaloneInstaller(source, readPolicy) {
  if (!source.includes(POLICY_INCLUDE)) {
    return source;
  }
  if (source.indexOf(POLICY_INCLUDE) !== source.lastIndexOf(POLICY_INCLUDE)) {
    throw new Error("Installer must include shared policy exactly once");
  }
  return source
    .replace(POLICY_INCLUDE, () => readPolicy().trimEnd())
    .replace(SYSTEM_PROBE_INCLUDE, () =>
      JSON.stringify(systemLaunchDaemonShellProbe).replaceAll("'", "\\u0027"),
    );
}

export function readStandaloneInstaller(root, name) {
  if (name !== "install.sh" && name !== "install-cli.sh") {
    throw new Error(`Unknown installer: ${name}`);
  }
  const sourceRoot = realpathSync(root);
  const readSource = (basename) => {
    const file = path.join(sourceRoot, "scripts", basename);
    if (realpathSync(file) !== file) {
      throw new Error(`Installer source cannot contain symlinks: ${file}`);
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error(`Installer source must be a regular file: ${file}`);
      }
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  };
  return assembleStandaloneInstaller(readSource(name), () => readSource("install-policy.sh"));
}

export function writeStandaloneInstallers(root, outputDir) {
  mkdirSync(outputDir, { recursive: true });
  for (const name of ["install.sh", "install-cli.sh"]) {
    writeFileSync(path.join(outputDir, name), readStandaloneInstaller(root, name), {
      mode: 0o755,
    });
  }
}
