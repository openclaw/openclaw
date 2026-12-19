import { readChatWorkContext } from "../../../../src/chat/work-context.js";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type { StoredAttachment } from "../../lib/chat/attachment-storage.ts";
import type { ChatAttachment, DurableComposerDraftAttachment } from "../../lib/chat/chat-types.ts";
import type { DurableComposerDraft } from "../../lib/chat/composer-draft-store.runtime.ts";
import { readChatSelectionAnnotation } from "../../lib/chat/selection-annotation.ts";
import { generateAttachmentId } from "./attachment-payload-store.ts";
import type { DurableChatComposerSnapshot } from "./durable-composer-persistence.ts";

async function hydrateDurableComposerAttachment({
  blob,
  selectionAnnotation,
  ...metadata
}: StoredAttachment): Promise<ChatAttachment | undefined> {
  if (metadata.workContext !== undefined && !readChatWorkContext(metadata.workContext)) {
    return undefined;
  }
  const annotation = readChatSelectionAnnotation(selectionAnnotation);
  const payload = "type" in blob ? blob : new Blob([blob], { type: metadata.mimeType });
  const source =
    payload.type === metadata.mimeType
      ? payload
      : payload.slice(0, payload.size, metadata.mimeType);
  return {
    ...metadata,
    id: generateAttachmentId(),
    ...(annotation ? { selectionAnnotation: annotation } : {}),
    dataUrl: await readBlobAsDataUrl(source),
  };
}

export async function hydrateDurableComposerAttachments(
  stored: readonly DurableComposerDraftAttachment[],
): Promise<ChatAttachment[]> {
  const restored = await Promise.all(stored.map(hydrateDurableComposerAttachment));
  return restored.filter((attachment) => attachment !== undefined);
}

export async function hydrateDurableComposerSelection({
  draft,
  local,
  newerTab,
  sameAttachments,
  activeSelection,
  originalSelection,
}: {
  draft: DurableComposerDraft;
  local:
    | Pick<DurableChatComposerSnapshot, "storedAttachments" | "storedGoalPreviousAttachments">
    | undefined;
  newerTab: boolean;
  sameAttachments: boolean;
  activeSelection: string[] | undefined;
  originalSelection: string[] | undefined;
}): Promise<{ attachments: ChatAttachment[]; originals: ChatAttachment[] }> {
  const available = new Map<string | StoredAttachment, StoredAttachment>();
  const register = (
    active: readonly StoredAttachment[],
    originals?: readonly (number | StoredAttachment)[] | null,
  ) => {
    const add = (entry: StoredAttachment) => {
      const key = entry.draftId ?? entry;
      available.set(key, entry);
      return key;
    };
    const keys = active.map(add);
    return {
      active: keys,
      originals:
        originals?.flatMap((entry) => {
          const original = typeof entry === "number" ? active[entry] : entry;
          return original ? add(original) : [];
        }) ?? [],
    };
  };
  const stored = register(draft.attachments, draft.goalPreviousAttachments);
  const captured = register(local?.storedAttachments ?? [], local?.storedGoalPreviousAttachments);
  const active =
    activeSelection ?? (newerTab && !sameAttachments ? captured.active : stored.active);
  const previous =
    originalSelection ??
    (!newerTab
      ? stored.originals
      : sameAttachments && draft.goalMode?.action !== "edit"
        ? active
        : []);
  const hydrated = new Map(
    await Promise.all(
      [...new Set([...active, ...previous])]
        .filter((key) => available.has(key))
        .map(
          async (key) =>
            [key, await hydrateDurableComposerAttachment(available.get(key)!)] as const,
        ),
    ),
  );
  const restore = (selection: Array<string | StoredAttachment>) =>
    selection.flatMap((key) => {
      const restored = hydrated.get(key);
      return restored ? [restored] : [];
    });
  return { attachments: restore(active), originals: restore(previous) };
}
