import { takeBootDraftRead } from "../../app/boot-composer.ts";
import {
  DRAFT_EXPIRY_MS,
  parseStoredDraft,
  restoreStoredDraft,
} from "./composer-draft-store-codec.ts";
import {
  draftRecordKey,
  hasStoredComposerDrafts,
  readStoredComposerRecord,
} from "./control-ui-database.runtime.ts";

type DraftStore = typeof import("./composer-draft-store.runtime.ts");
let store: Promise<DraftStore> | undefined;
let checking: Promise<boolean> | undefined;

export function loadDurableComposerStore() {
  return (store ??= import("./composer-draft-store.runtime.ts").catch((error: unknown) => {
    store = undefined;
    throw error;
  }));
}

export async function loadExistingComposerStore() {
  if (store) {
    return store;
  }
  checking ??= hasStoredComposerDrafts().finally(() => {
    checking = undefined;
  });
  return (await checking) ? loadDurableComposerStore() : undefined;
}

export const readDurableComposerDraft: DraftStore["readDurableComposerDraft"] = async (scope) =>
  (await loadExistingComposerStore())?.readDurableComposerDraft(scope) ?? { status: "not-found" };

export const listDurableChatDraftPresence: DraftStore["listDurableChatDraftPresence"] = async (
  owner,
) =>
  (await loadExistingComposerStore())?.listDurableChatDraftPresence(owner) ?? {
    status: "ready",
    presence: new Map(),
  };

export async function readInitialChatDraft(key: string) {
  try {
    const record = parseStoredDraft(
      await (takeBootDraftRead(key) ?? readStoredComposerRecord(key)),
    );
    if (
      record &&
      (record.text || record.attachments.length) &&
      draftRecordKey(record) === key &&
      record.updatedAt > Date.now() - DRAFT_EXPIRY_MS
    ) {
      return restoreStoredDraft(record);
    }
  } catch {}
  return undefined;
}
