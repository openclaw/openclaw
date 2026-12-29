import fs from "node:fs";
import path from "node:path";
import { resolveSystemdUserUnitDir } from "../../node-runtime-env.mjs";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveNodeSystemdServiceName } from "../daemon/constants.js";
import { resolveDaemonHomeDir } from "../daemon/paths.js";
import { isContainerEnvironment } from "./container-environment.js";
import { resolveNpmGlobalPrefixLayoutFromGlobalRoot } from "./update-npm-prefix.js";

export function resolveSwitchedNodeUpdateSteps(params: {
  statePath: string;
  packageRoot: string | null;
  version: string;
}): string | undefined {
  const { statePath, packageRoot, version } = params;
  try {
    const runtime = path.join(path.dirname(path.dirname(statePath)), "node-runtime") + path.sep;
    const npm = packageRoot
      ? resolveNpmGlobalPrefixLayoutFromGlobalRoot(path.dirname(packageRoot))
      : null;
    if (!npm || packageRoot?.startsWith(runtime) || isContainerEnvironment()) {
      return undefined;
    }
    const unit = path.join(
      resolveSystemdUserUnitDir(resolveDaemonHomeDir(process.env), process.env.XDG_CONFIG_HOME),
      `${resolveNodeSystemdServiceName(process.env.OPENCLAW_PROFILE)}.service`,
    );
    const starts = fs
      .readFileSync(unit, "utf8")
      .split("\n")
      .some(
        (line) =>
          line.startsWith("ExecStart=") && line.includes(` ${path.join(runtime, "service")}/`),
      );
    if (!starts) {
      return undefined;
    }
    fs.accessSync(npm.globalRoot, fs.constants.W_OK);
    return `npm install -g openclaw@${version} --allow-scripts=openclaw\n${formatCliCommand("openclaw node install --force")}`;
  } catch {
    return undefined;
  }
}
