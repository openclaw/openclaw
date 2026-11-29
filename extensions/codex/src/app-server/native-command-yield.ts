import { protectCodexAppServerLiveThread } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject } from "./protocol.js";
import { retainSharedCodexAppServerClientIfCurrent } from "./shared-client.js";

/** Subscribe before the inventory read so an exit during admission cannot disappear. */
export async function observeCodexCommandExit(params: {
  client: CodexAppServerClient;
  threadId: string;
  turnId: string;
  handle: string;
  commands: () => ReadonlyMap<string, string | null>;
  ownsItem: (itemId: string) => boolean;
  source: { assertCurrent: () => void; release: () => void; signal?: AbortSignal };
  signal: AbortSignal;
  timeoutMs: number;
}) {
  const { client, threadId, turnId, handle, source } = params;
  // Only a command observed on this turn can be matched against the native thread inventory.
  let candidates: Map<string, string | null>;
  try {
    source.assertCurrent();
    candidates = new Map(
      [...params.commands()].filter(
        ([id, process]) => (process === handle || process === null) && params.ownsItem(id),
      ),
    );
  } catch (error) {
    source.release();
    throw error;
  }
  if (!/^\d{1,10}$/.test(handle) || !candidates.size) {
    source.release();
    return undefined;
  }
  const completion = Promise.withResolvers<number>();
  // Revocation or exit can arrive before the tool takes ownership of the promise.
  void completion.promise.catch(() => {});
  let released = false;
  let confirmedItem: string | undefined;
  const earlyExits = new Map<string, number>();
  const releaseClient = retainSharedCodexAppServerClientIfCurrent(client);
  const releaseThread = protectCodexAppServerLiveThread(client, threadId);
  const unsubscribe = client.addNotificationHandler(({ method, params: event }) => {
    if (!isJsonObject(event) || event.threadId !== threadId) {
      return;
    }
    if (method === "thread/closed" || method === "thread/archived" || method === "thread/deleted") {
      release();
      return;
    }
    const item = event.item;
    if (
      method !== "item/completed" ||
      event.turnId !== turnId ||
      !isJsonObject(item) ||
      item.type !== "commandExecution" ||
      (item.status !== "completed" && item.status !== "failed") ||
      item.processId !== handle ||
      typeof item.id !== "string" ||
      !candidates.has(item.id) ||
      typeof item.exitCode !== "number" ||
      !Number.isInteger(item.exitCode)
    ) {
      return;
    }
    if (confirmedItem === item.id) {
      completion.resolve(item.exitCode);
    } else if (!confirmedItem) {
      earlyExits.set(item.id, item.exitCode);
    }
  });
  const unsubscribeClose = client.addCloseHandler(() => release());
  function release() {
    if (released) {
      return;
    }
    released = true;
    unsubscribe();
    unsubscribeClose();
    source.signal?.removeEventListener("abort", release);
    releaseThread();
    releaseClient?.();
    source.release();
    completion.reject(new Error("The original command watcher closed."));
  }
  let claimed = false;
  try {
    source.signal?.addEventListener("abort", release, { once: true });
    source.assertCurrent();
    params.signal.throwIfAborted();
    const inventory = await client
      .request(
        "thread/backgroundTerminals/list",
        { threadId },
        {
          timeoutMs: params.timeoutMs,
          signal: source.signal ? AbortSignal.any([source.signal, params.signal]) : params.signal,
        },
      )
      .catch(() => undefined);
    params.signal.throwIfAborted();
    source.assertCurrent();
    const terminal = inventory?.data.find(
      ({ itemId, processId }) => processId === handle && candidates.has(itemId),
    );
    if (released || !terminal) {
      return undefined;
    }
    confirmedItem = terminal.itemId;
    const exited = earlyExits.get(confirmedItem);
    if (exited !== undefined) {
      completion.resolve(exited);
    } else if (!params.ownsItem(confirmedItem)) {
      return undefined;
    }
    earlyExits.clear();
    claimed = true;
    return { exit: completion.promise, release };
  } finally {
    if (!claimed) {
      release();
    }
  }
}
