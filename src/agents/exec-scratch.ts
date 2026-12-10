import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { resolveStateDir } from "../config/state-dir.js";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
} from "../infra/fs-safe-filesystem-worker.js";
import { DEFAULT_POSIX_TMP_ROOT } from "../infra/tmp-openclaw-dir.js";

/** Prefer workspace-owned scratch; read-only workspaces use the private temp owner. */
export async function prepareAgentExecScratch(workspaceDir: string) {
  const reply = await runFsSafeFilesystemTask({
    type: "exec-scratch",
    workspaceDir,
    stateDir: resolveStateDir(),
    preferredDir: process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR ?? DEFAULT_POSIX_TMP_ROOT,
    nativeMode: getFsSafeNativeConfig().mode,
  });
  assertFsSafeFilesystemSuccess(reply);
  const { directory } = reply;
  return { TMPDIR: directory, TMP: directory, TEMP: directory };
}
