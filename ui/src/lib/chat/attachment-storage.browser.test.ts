import { assert, expect, it, onTestFinished, vi } from "vitest";
import { server } from "vitest/browser";
import {
  registerChatAttachmentPayload,
  releaseChatAttachmentPayload,
} from "../../pages/chat/attachment-payload-store.ts";
import { captureDurableChatAttachments } from "../../pages/chat/durable-composer-persistence.ts";
import {
  readDurableComposerDraft,
  writeDurableComposerDraft,
} from "./composer-draft-store.runtime.ts";
import { openControlUiDatabase, requestResult } from "./control-ui-database.runtime.ts";
import { readOutboxPayload } from "./outbox-payload-read.runtime.ts";
import { writeOutboxPayload } from "./outbox-payload-store.runtime.ts";

it.each(server.browser === "webkit" ? ["temporary", "ios"] : ["persistent", "temporary", "ios"])(
  "preserves draft and queued bytes with temporary WebKit storage: %s",
  async (host) => {
    const temporary = host !== "persistent";
    if (host === "ios") {
      vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "ios", formFactor: "phone" });
      vi.stubGlobal("__OPENCLAW_NATIVE_WEB_CHROME__", true);
    } else if (temporary) {
      vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", true);
    }
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const scope = {
      gatewayOwner: crypto.randomUUID(),
      recoveryScope: "account",
      scopeKey: "chat:v3:test",
    };
    const owner = { ...scope, tabId: "tab", queueId: "queue" };
    const bytes = new Uint8Array([0, 255, 128, 1]);
    const mimeType = "image/png";
    const attachment = registerChatAttachmentPayload({
      attachment: {
        id: crypto.randomUUID(),
        mimeType,
        fileName: "test.png",
        sizeBytes: bytes.length,
      },
      file: new File([bytes], "test.png", { type: mimeType }),
      dataUrl: "data:image/png;base64,AP+AAQ==",
    });
    const attachments = captureDurableChatAttachments([attachment]);
    releaseChatAttachmentPayload(attachment.id);
    assert(attachments);
    const queued = await writeOutboxPayload(owner, attachments);
    assert(queued.status === "ready");
    const saved = await writeDurableComposerDraft(
      scope,
      { text: "caption", revision: 1, attachments },
      { expectedRevision: 0, writeId: "write" },
    );
    expect(saved.status).toBe("persisted");
    const db = await openControlUiDatabase();
    for (const name of ["outboxPayloads", "composerDrafts"]) {
      const records: unknown[] = await requestResult(
        db.transaction(name).objectStore(name).getAll(),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          ...(name === "outboxPayloads"
            ? { key: queued.value.key }
            : { gatewayOwner: scope.gatewayOwner }),
          attachments: [
            expect.objectContaining({ blob: expect.any(temporary ? ArrayBuffer : Blob) }),
          ],
        }),
      );
    }
    const payload = await readOutboxPayload(owner, queued.value);
    const draft = await readDurableComposerDraft(scope);
    assert(payload.status === "ready" && draft.status === "found");
    const copyOwner = { ...owner, queueId: "copy" };
    const copy = await writeOutboxPayload(copyOwner, payload.value);
    assert(copy.status === "ready");
    const copiedRecord = await requestResult(
      db.transaction("outboxPayloads").objectStore("outboxPayloads").get(copy.value.key),
    );
    expect(copiedRecord).toMatchObject({
      attachments: [{ blob: expect.any(temporary ? ArrayBuffer : Blob) }],
    });
    const copiedPayload = await readOutboxPayload(copyOwner, copy.value);
    assert(copiedPayload.status === "ready");
    for (const [file] of [payload.value, draft.draft.attachments, copiedPayload.value]) {
      expect(file).toMatchObject({ fileName: "test.png", mimeType, sizeBytes: bytes.length });
      expect(file!.blob.type).toBe(mimeType);
      expect(new Uint8Array(await file!.blob.arrayBuffer())).toEqual(bytes);
    }
  },
);

it("commits successive revisions without starting Blob reads at teardown", async () => {
  const scope = {
    gatewayOwner: crypto.randomUUID(),
    recoveryScope: "account",
    scopeKey: "chat:v3:order",
  };

  vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const save = (revision: number, text: string) => {
    const file = new File([text], "draft.txt", { type: "text/plain" });
    file.arrayBuffer = () => {
      throw new Error("Draft flush must not read file bytes");
    };
    const attachment = registerChatAttachmentPayload({
      attachment: { id: crypto.randomUUID(), mimeType: file.type },
      file,
      dataUrl: `data:text/plain;base64,${btoa(text)}`,
    });
    const attachments = captureDurableChatAttachments([attachment]);
    releaseChatAttachmentPayload(attachment.id);
    assert(attachments);
    return writeDurableComposerDraft(
      scope,
      { revision, text: "caption", attachments },
      { expectedRevision: revision - 1, writeId: String(revision) },
    );
  };
  const first = save(1, "first");
  const second = save(2, "remaining");
  expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([
    "persisted",
    "persisted",
  ]);
  const restored = await readDurableComposerDraft(scope);
  assert(restored.status === "found");
  expect(await restored.draft.attachments[0]!.blob.text()).toBe("remaining");
});
