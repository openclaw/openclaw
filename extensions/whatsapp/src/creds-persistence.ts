import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { resolveTimeoutMs, resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { assertWebCredsPathRegularFileOrMissing, resolveWebCredsPath } from "./creds-files.js";

const CREDS_FILE_MODE = 0o600;
const CREDS_SAVE_FLUSH_TIMEOUT_MS = 15_000;

const credsSaveQueues = new Map<string, Promise<void>>();

export type CredsQueueWaitResult = "drained" | "timed_out";

async function stringifyCreds(creds: unknown): Promise<string> {
  const { BufferJSON } = await import("./session.runtime.js");
  return JSON.stringify(creds, BufferJSON.replacer);
}

export async function writeWebCredsRawAtomically(params: {
  filePath: string;
  content: string;
  tempPrefix: string;
}): Promise<void> {
  await assertWebCredsPathRegularFileOrMissing(params.filePath);
  await replaceFileAtomic({
    filePath: params.filePath,
    content: params.content,
    dirMode: 0o700,
    mode: CREDS_FILE_MODE,
    tempPrefix: params.tempPrefix,
    syncTempFile: true,
    syncParentDir: true,
    beforeRename: async ({ filePath }) => {
      await assertWebCredsPathRegularFileOrMissing(filePath);
    },
  });
}

export async function writeCredsJsonAtomically(authDir: string, creds: unknown): Promise<void> {
  await writeWebCredsRawAtomically({
    filePath: resolveWebCredsPath(authDir),
    content: await stringifyCreds(creds),
    tempPrefix: ".creds",
  });
}

export function enqueueCredsSave(
  authDir: string,
  saveCreds: () => Promise<void> | void,
  onError: (error: unknown) => void,
): void {
  void enqueueKeyedTask({
    tails: credsSaveQueues,
    key: authDir,
    task: async () => {
      try {
        await saveCreds();
      } catch (error) {
        onError(error);
      }
    },
  });
}

export function waitForCredsSaveQueue(authDir?: string): Promise<void> {
  if (authDir) {
    return credsSaveQueues.get(authDir) ?? Promise.resolve();
  }
  return Promise.all(credsSaveQueues.values()).then(() => {});
}

export async function waitForCredsSaveQueueWithTimeout(
  authDir: string,
  timeoutMs?: number,
  cfg?: OpenClawConfig,
): Promise<CredsQueueWaitResult> {
  const boundedTimeoutMs = resolveTimerTimeoutMs(
    timeoutMs,
    resolveTimeoutMs("plugin.whatsapp.creds-flush", CREDS_SAVE_FLUSH_TIMEOUT_MS, cfg),
    0,
  );
  return await raceWithTimeout(
    waitForCredsSaveQueue(authDir).then(() => "drained" as const),
    boundedTimeoutMs,
    () => "timed_out" as const,
  );
}
