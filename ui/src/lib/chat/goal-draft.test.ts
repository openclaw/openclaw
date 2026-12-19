import { expect, it } from "vitest";
import { draftMetadata } from "../../pages/chat/composer-draft-storage.ts";
import { chatAttachmentDraftSignature } from "../../pages/chat/composer-draft.ts";
import { parseStoredDraft } from "./composer-draft-store-codec.ts";
import { isChatGoalDraftMode, restoreGoalDraft, storeGoalDraft } from "./goal-draft.ts";
import { normalizeStoredSession } from "./outbox-store-codec.ts";

it("keeps the released goal text and queued input readable even with a stale selection", () => {
  const chatMessage = "Ask @Alex";
  const edit = { action: "edit", goalId: "goal", previousDraft: chatMessage } as const;
  for (const end of [undefined, 9, 12]) {
    const chatMentions = end ? [{ profileId: "alex", start: 4, end }] : undefined;
    const goal = {
      ...edit,
      previousDraft: {
        chatMessage,
        chatMentions,
        attachmentSignature: "saved-originals",
        chatAttachments: [
          { id: "paste", mimeType: "text/plain", dataUrl: "data:text/plain;base64,YQ==" },
        ],
      },
    };
    const stored = storeGoalDraft(goal);
    for (const metadata of [
      JSON.stringify(stored),
      draftMetadata([], goal),
      chatAttachmentDraftSignature("", [], goal),
    ]) {
      expect(metadata).not.toContain("data:text/plain");
    }
    expect(stored.goalMode).toEqual(edit);
    const queue = [{ id: "one", text: "Queued message", createdAt: 1 }];
    const tab = normalizeStoredSession({ ...stored, draft: "Edit goal", queue });
    expect(tab?.queue).toMatchObject(queue);
    const durable = parseStoredDraft({
      ...stored,
      key: "draft",
      ownerKey: "owner",
      gatewayOwner: "gateway",
      recoveryScope: "scope",
      scopeKey: "chat",
      updatedAt: 1,
      writeId: "write",
      text: "Edit goal",
      revision: 1,
      attachments: [],
    });
    for (const record of [tab, durable]) {
      expect(restoreGoalDraft(record ?? undefined)).toEqual({
        ...edit,
        previousDraft: {
          chatMessage,
          chatMentions: end === 9 ? chatMentions : undefined,
          attachmentSignature: "saved-originals",
        },
      });
    }
  }
});

it("retains existing saved manual Goal modes alongside command-origin creation", () => {
  for (const mode of [
    { action: "start" },
    { action: "start", sessionId: "saved-session" },
    {
      action: "edit",
      sessionId: "saved-session",
      goalId: "saved-goal",
      previousDraft: "ordinary chat draft",
    },
    { action: "start", fromCommand: true },
  ]) {
    expect(isChatGoalDraftMode(mode)).toBe(true);
  }
  expect(isChatGoalDraftMode({ action: "start", fromCommand: "true" })).toBe(false);
  expect(
    isChatGoalDraftMode({
      action: "edit",
      goalId: "saved-goal",
      previousDraft: "draft",
      fromCommand: true,
    }),
  ).toBe(false);
});
