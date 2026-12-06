import { prepareStartupClientCredentials } from "../commands/startup-client-credentials.js";
import { resolveStateDir } from "../config/state-dir.js";
import { restoreCodexRuntimeFileModes } from "../state/restore-private-state-store-modes.js";

export async function ensureNodeHostStateReady(): Promise<void> {
  restoreCodexRuntimeFileModes(resolveStateDir());
  await prepareStartupClientCredentials();
}
