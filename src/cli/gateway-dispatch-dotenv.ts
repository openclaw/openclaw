import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadGlobalRuntimeDotEnvFiles } from "../infra/dotenv-global.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";

export async function loadGatewayDispatchCliDotEnv() {
  const cwd = tryProcessCwd();
  if (cwd && fs.existsSync(path.join(cwd, ".env"))) {
    const { loadCliDotEnv } = await import("./dotenv.js");
    loadCliDotEnv();
    return;
  }

  loadGlobalRuntimeDotEnvFiles({
    stateEnvPath: path.join(resolveStateDir(process.env), ".env"),
  });
}
