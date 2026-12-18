import { assert, expect, it } from "vitest";
import {
  readDurableComposerDraft,
  writeDurableComposerDraft,
} from "./composer-draft-store.runtime.ts";
import { openControlUiDatabase, requestResult } from "./control-ui-database.runtime.ts";
import { readOutboxPayload, writeOutboxPayload } from "./outbox-payload-store.runtime.ts";

it("round-trips draft and queued files without storing Blobs in temporary WebKit databases", async () => {
  const scope = {
    gatewayOwner: crypto.randomUUID(),
    recoveryScope: "account",
    scopeKey: "chat:v3:test",
  };
  const owner = { ...scope, tabId: "tab", queueId: "queue" };
  const bytes = new Uint8Array([0, 255, 128, 1]);
  const mimeType = "image/png";
  const attachments = [
    {
      blob: new Blob([bytes], { type: mimeType }),
      mimeType,
      fileName: "test.png",
      sizeBytes: bytes.length,
    },
  ];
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
    const records: unknown[] = await requestResult(db.transaction(name).objectStore(name).getAll());
    expect(records).toContainEqual(
      expect.objectContaining({
        ...(name === "outboxPayloads"
          ? { key: queued.value.key }
          : { gatewayOwner: scope.gatewayOwner }),
        attachments: [expect.objectContaining({ blob: expect.any(ArrayBuffer) })],
      }),
    );
  }
  const payload = await readOutboxPayload(owner, queued.value);
  const draft = await readDurableComposerDraft(scope);
  assert(payload.status === "ready" && draft.status === "found");
  for (const [file] of [payload.value, draft.draft.attachments]) {
    expect(file).toMatchObject({ fileName: "test.png", mimeType, sizeBytes: bytes.length });
    expect(file!.blob.type).toBe(mimeType);
    expect(new Uint8Array(await file!.blob.arrayBuffer())).toEqual(bytes);
  }
});

it("keeps successive draft revisions in order while an earlier file is being read", async () => {
  const scope = {
    gatewayOwner: crypto.randomUUID(),
    recoveryScope: "account",
    scopeKey: "chat:v3:order",
  };
  const pending = Promise.withResolvers<ArrayBuffer>();
  const slow = new Blob(["first"]);
  slow.arrayBuffer = () => pending.promise;
  const save = (revision: number, blob: Blob) =>
    writeDurableComposerDraft(
      scope,
      { revision, text: "caption", attachments: [{ blob, mimeType: "text/plain" }] },
      { expectedRevision: revision - 1, writeId: String(revision) },
    );
  const first = save(1, slow);
  const second = save(2, new Blob(["remaining"]));
  await readDurableComposerDraft({ ...scope, scopeKey: "chat:v3:other" });
  pending.resolve(new TextEncoder().encode("first").buffer);
  expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([
    "persisted",
    "persisted",
  ]);
  const restored = await readDurableComposerDraft(scope);
  assert(restored.status === "found");
  expect(await restored.draft.attachments[0]!.blob.text()).toBe("remaining");
});
