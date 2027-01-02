import type {
  SessionProjectionEntry,
  SessionProjectionEvent,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
import {
  addInlineOutboxFailureRuns,
  readStoredOutboxStore,
  storageTargetForComposer,
  writeStoredOutboxStore,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";

export function settleInlineChatFailures(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
  entries: readonly SessionProjectionEntry[],
  event: SessionProjectionEvent,
  decision: Map<string, boolean>,
): void {
  if (event.type === "messagePersisted" && !isRealUserInput(event.message)) {
    return;
  }
  const boundary = entries.findLastIndex(
    ({ pending, message }) => !pending && isRealUserInput(message),
  );
  const settled = new Set<string>();
  for (let index = 0; index < boundary; index++) {
    const runId = asNullableRecord(
      asNullableRecord(entries[index]!.message)?.openclawRunError,
    )?.runId;
    if (typeof runId === "string" && decision.get(runId)) {
      settled.add(runId);
    }
  }
  const storage = getSafeSessionStorage();
  if (!storage || !settled.size) {
    return;
  }
  const target = storageTargetForComposer(state);
  const store = readStoredOutboxStore(storage, target);
  addInlineOutboxFailureRuns(store, storedChatOutboxScopeKey(scope), settled);
  writeStoredOutboxStore(storage, target, store);
  for (const runId of settled) {
    decision.delete(runId);
  }
}
