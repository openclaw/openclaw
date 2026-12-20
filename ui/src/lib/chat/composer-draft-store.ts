import { hasStoredComposerDrafts } from "./control-ui-database.runtime.ts";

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
