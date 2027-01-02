import { retryAsync } from "@openclaw/retry";
import {
  ignoreOptionalImportFailure,
  isStaleChunkImportError,
} from "../../app/stale-chunk-reload.ts";
import {
  draftRecordKey,
  hasStoredComposerDrafts,
  readStoredComposerRecord,
} from "./control-ui-database.runtime.ts";

type DraftStore = typeof import("./composer-draft-store.runtime.ts");
let store: Promise<DraftStore> | undefined;
let checking: Promise<boolean> | undefined;

export function loadDurableComposerStore() {
  return (store ??= retryAsync(() => import("./composer-draft-store.runtime.ts"), {
    shouldRetry: isStaleChunkImportError,
    onRetry: ({ err }) => ignoreOptionalImportFailure(err),
  }).catch((error: unknown) => {
    store = undefined;
    ignoreOptionalImportFailure(error);
    throw error;
  }));
}

export async function loadExistingComposerStore() {
  if (!store) {
    checking ??= hasStoredComposerDrafts().finally(() => {
      checking = undefined;
    });
    if (!(await checking)) {
      return undefined;
    }
  }
  return loadDurableComposerStore().catch((error: unknown) => {
    if (isStaleChunkImportError(error)) {
      return null;
    }
    throw error;
  });
}

export const retireDurableComposerDraft: DraftStore["retireDurableComposerDraft"] = async (
  ...args
) => {
  const runtime = await loadDurableComposerStore().catch(() => undefined);
  return runtime?.retireDurableComposerDraft(...args) ?? { status: "storage-failed" };
};

export const readDurableComposerDraft: DraftStore["readDurableComposerDraft"] = async (scope) => {
  const runtime = await loadExistingComposerStore().catch(() => null);
  if (runtime === null) {
    return (await readInitialChatDraft(draftRecordKey(scope))) ?? { status: "not-found" };
  }
  return runtime?.readDurableComposerDraft(scope) ?? { status: "not-found" };
};

export const listDurableChatDraftPresence: DraftStore["listDurableChatDraftPresence"] = async (
  owner,
) =>
  (await loadExistingComposerStore())?.listDurableChatDraftPresence(owner) ?? {
    status: "ready",
    presence: new Map(),
  };

export async function readInitialChatDraft(key: string) {
  try {
    const value = await readStoredComposerRecord(key);
    if (value === undefined) {
      return undefined;
    }
    const { DRAFT_EXPIRY_MS, parseStoredDraft, storedDraftResult } =
      await import("./composer-draft-store-codec.ts");
    const record = parseStoredDraft(value);
    if (
      record &&
      draftRecordKey(record) === key &&
      record.updatedAt > Date.now() - DRAFT_EXPIRY_MS
    ) {
      return storedDraftResult(record);
    }
  } catch (error) {
    ignoreOptionalImportFailure(error);
    return { status: "storage-failed" as const };
  }
  return undefined;
}
