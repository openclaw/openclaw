import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { resolveStateDir } from "../config/state-dir.js";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
} from "../infra/fs-safe-filesystem-worker.js";
import { DEFAULT_POSIX_TMP_ROOT } from "../infra/tmp-openclaw-dir.js";

export async function prepareAgentExecScratch(
  workspaceDir: string,
  options?: { allowMissingWorkspace?: boolean },
) {
  const reply = await runFsSafeFilesystemTask({
    type: "exec-scratch",
    workspaceDir,
    stateDir: resolveStateDir(),
    preferredDir: process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR ?? DEFAULT_POSIX_TMP_ROOT,
    nativeMode: getFsSafeNativeConfig().mode,
    allowMissingWorkspace: options?.allowMissingWorkspace,
  });
  assertFsSafeFilesystemSuccess(reply);
  const { directory } = reply;
  return { TMPDIR: directory, TMP: directory, TEMP: directory };
}
