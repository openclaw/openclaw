/* @vitest-environment jsdom */
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as toast from "../../lib/toast.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentBlob,
  getChatAttachmentDataUrl,
} from "../chat/attachment-payload-store.ts";
import * as handoff from "../chat/initial-turn-handoff.ts";
import { NewSessionAttachmentDraft } from "./attachment-draft.ts";
import {
  createDraftFixture,
  registerTextPayload,
  resetSubmissionMocks,
} from "./draft-submission-flow.test-support.ts";
import { retainRejectedInitialTurn } from "./rejected-initial-turn.ts";

afterEach(resetSubmissionMocks);

it.each([false, true])(
  "does not hand off an unverified first turn (automatic retry: %s)",
  (retry) => {
    const storage = createStorageMock();
    vi.stubGlobal("sessionStorage", storage);
    const { context } = createDraftFixture();
    const attachment = registerTextPayload("unverified-initial-file");
    const dataUrl = getChatAttachmentDataUrl(attachment);
    const draft = new NewSessionAttachmentDraft(
      () => {},
      () => {},
    );
    draft.replace([attachment]);
    onTestFinished(() => draft.reset());
    const prepare = vi.spyOn(handoff, "prepareInitialTurnHandoff");
    const show = vi.spyOn(toast, "showToast").mockReturnValue(true);
    const originalGet = storage.getItem.bind(storage);
    const originalSet = storage.setItem.bind(storage);
    let committedKey: string | undefined;
    vi.spyOn(storage, "getItem").mockImplementation((key) => {
      if (key === committedKey) {
        throw new Error("Storage readback unavailable");
      }
      return originalGet(key);
    });
    vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      originalSet(key, value);
      if (
        key.startsWith("openclaw.control.chatComposer.v4:") &&
        value.includes("Unverified first turn")
      ) {
        committedKey = key;
      }
    });

    const handedOff = retainRejectedInitialTurn({
      context,
      agentId: "main",
      sessionKey: "agent:main:unverified-first-turn",
      sessionId: "unverified-first-physical",
      message: "Unverified first turn",
      attachments: draft.attachments,
      error: "Initial turn was rejected",
      retryAfter: retry ? Promise.resolve(true) : undefined,
    });
    expect(handedOff).toBe(false);
    draft.clearAfterSubmit(!handedOff);
    expect(committedKey).toBeDefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith({
      severity: "error",
      message:
        "Couldn’t confirm whether this message was saved. Reload and review saved messages before trying again.",
    });
    expect(originalGet(committedKey!)).toContain("Unverified first turn");
    expect(originalGet(committedKey!)).toContain(dataUrl);
    expect(getChatAttachmentDataUrl(attachment)).toBeNull();
    expect(getChatAttachmentBlob(attachment)).toBeNull();
  },
);
