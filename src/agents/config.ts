import { join } from "node:path";
import { readCurrentConfigForResolution } from "../config/io.runtime.js";
import { resolveInstallAgentDir } from "./install-agent-dir.js";

function getAgentDirResolution() {
  return resolveInstallAgentDir((env) => readCurrentConfigForResolution({ env }));
}

export function getAgentDir(): string {
  return getAgentDirResolution().directory.dir;
}

export function getBinDir(): string | undefined {
  const directory = getAgentDirResolution().optionalDirectory;
  return directory ? join(directory.dir, "bin") : undefined;
}
