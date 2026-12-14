import path from "node:path";
import { replaceFileAtomicSync } from "@openclaw/fs-safe/atomic";
import { createConfigIO } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { stateRootDirectoryMode } from "../infra/private-dir-mode.js";
import { writePrivateTextFileAtomicSync } from "../infra/private-file-store.js";

const silentConfigIoLogger = {
  error: () => {},
  warn: () => {},
} as const;

export function createSecretsConfigIO(params: {
  env: NodeJS.ProcessEnv;
}): ReturnType<typeof createConfigIO> {
  return createConfigIO({
    env: params.env,
    logger: silentConfigIoLogger,
  });
}

export function writeTextFileAtomic(
  pathname: string,
  value: string,
  mode = 0o600,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const stateDir = resolveStateDir(env);
  if (mode !== 0o600) {
    replaceFileAtomicSync({
      allowDrvfsRenameRecovery: true,
      filePath: pathname,
      content: value,
      mode,
      dirMode: stateRootDirectoryMode(path.dirname(pathname), stateDir),
      tempPrefix: ".openclaw-secrets",
    });
    return;
  }
  writePrivateTextFileAtomicSync(pathname, value, stateDir);
}
