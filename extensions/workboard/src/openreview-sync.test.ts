import { expect, vi } from "vitest";
// Workboard → OpenReview automatic linking. The strong case drives the real Gateway
// method (`workboard.cards.attachments.add`): a brand-new attachment is ingested through
// the docreview Gateway methods and lands as a review request with its deep link, with no
// hand work in the test. The rest pins the idempotency (a repeat run never duplicates the
// entry) and the named skipped/error states, plus the operator switch.
import type { OpenClawPluginApi } from "../api.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import {
  resolveWorkboardOpenReviewEnabled,
  syncWorkboardAttachmentReview,
  type OpenReviewGateway,
} from "./openreview-sync.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

const INGEST_LINK = "/openreview?p.documentId=doc-1";

function ingestPayload(): Record<string, unknown> {
  return { document: { id: "doc-1" }, revision: { id: "rev-1" }, link: INGEST_LINK };
}

/** A fake docreview gateway: canned success by default, or a thrown refusal. */
function fakeGateway(outcome: () => Promise<unknown> = async () => ingestPayload()) {
  const method = { last: undefined as string | undefined, calls: 0 };
  const request = async (name: string): Promise<unknown> => {
    method.last = name;
    method.calls += 1;
    return await outcome();
  };
  return { gateway: { request } as OpenReviewGateway, method };
}

function uploadClient() {
  return { internal: { syntheticClient: true } } as never;
}

/** Registers the gateway methods over a fake api and returns the attachment-add caller. */
function registerAdd(api: OpenClawPluginApi, store: unknown) {
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>();
  const withMethods = Object.assign(api, {
    registerGatewayMethod: (
      name: string,
      handler: Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1],
    ) => {
      methods.set(name, handler);
    },
  });
  registerWorkboardGatewayMethods({ api: withMethods, store: store as never });
  const handler = methods.get("workboard.cards.attachments.add");
  if (!handler) {
    throw new Error("workboard.cards.attachments.add did not register");
  }
  return async (params: Record<string, unknown>) => {
    const respond = vi.fn();
    await handler({ params, respond, client: uploadClient() } as never);
    return respond;
  };
}

test("links a new card attachment to OpenReview and records the review request", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const { gateway, method } = fakeGateway();
  const api = {
    runtime: { gateway, config: { current: () => ({}) } },
    config: { gateway: { controlUi: { basePath: "/ui" } } },
    runtimeSource: "test",
  } as OpenClawPluginApi;
  const add = registerAdd(api, store);

  const card = await store.create({ title: "Card with a document" });
  const respond = await add({
    id: card.id,
    fileName: "brief.txt",
    contentBase64: Buffer.from("the brief").toString("base64"),
  });
  expect((respond.mock.calls[0] as unknown[])[2]).toBeUndefined();
  expect((respond.mock.calls[0] as unknown[])[0]).toBe(true);
  expect(method.last).toBe("docreview.document.ingestBytes");

  const card2 = (await store.get(card.id))!;
  const attachment = card2.metadata?.attachments?.[0];
  expect(attachment?.review?.state).toBe("ingested");
  expect(attachment?.review?.link).toBe(INGEST_LINK);
  expect(card2.metadata?.reviewRequests).toHaveLength(1);
  expect(card2.metadata?.reviewRequests?.[0]?.link).toBe(INGEST_LINK);
  expect(card2.metadata?.reviewRequests?.[0]?.documentId).toBe("doc-1");
  // Attaching never moved the card's own status.
  expect(card2.status).toBe(card.status);
});

test("a second attachment with the same bytes never duplicates the review request", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const { gateway } = fakeGateway();
  const api = {
    runtime: { gateway, config: { current: () => ({}) } },
    config: { gateway: { controlUi: { basePath: "/ui" } } },
  } as OpenClawPluginApi;
  const add = registerAdd(api, store);
  const card = await store.create({ title: "Repeat content" });
  const bytes = Buffer.from("same bytes").toString("base64");

  await add({ id: card.id, fileName: "same.txt", contentBase64: bytes });
  await add({ id: card.id, fileName: "same.txt", contentBase64: bytes });

  const card2 = (await store.get(card.id))!;
  expect(card2.metadata?.reviewRequests).toHaveLength(1);
});

test("a settled attachment is not ingested again on a repeat sync (fast path)", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const { gateway, method } = fakeGateway();
  const card = await store.create({ title: "Fast path" });
  const added = await store.addAttachment(card.id, {
    fileName: "sse.txt",
    contentBase64: Buffer.from("sse").toString("base64"),
  });
  const attachment = added.metadata?.attachments?.[0];
  if (!attachment) {
    throw new Error("attachment missing");
  }
  const first = await syncWorkboardAttachmentReview({
    store,
    gateway,
    card: added,
    cardId: card.id,
    attachment,
  });
  expect(first.review.state).toBe("ingested");
  expect(method.calls).toBe(1);

  const cardAfter = (await store.get(card.id))!;
  const settled = cardAfter.metadata?.attachments?.[0];
  if (!settled) {
    throw new Error("attachment missing after sync");
  }
  const second = await syncWorkboardAttachmentReview({
    store,
    gateway,
    card: cardAfter,
    cardId: card.id,
    attachment: settled,
  });
  expect(second.request).toBe("unchanged");
  expect(method.calls).toBe(1);
  const final = (await store.get(card.id))!;
  expect(final.metadata?.reviewRequests).toHaveLength(1);
});

test("an unsupported format is recorded as a named skipped state, not an error", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const refusal = Object.assign(new Error("format not reviewable"), {
    details: { docReviewCode: "unsupported-format" },
  });
  const { gateway } = fakeGateway(async () => {
    throw refusal;
  });
  const card = await store.create({ title: "Unsupported" });
  const added = await store.addAttachment(card.id, {
    fileName: "blob.bin",
    contentBase64: Buffer.from("binary").toString("base64"),
  });
  const attachment = added.metadata?.attachments?.[0];
  if (!attachment) {
    throw new Error("attachment missing");
  }
  const result = await syncWorkboardAttachmentReview({
    store,
    gateway,
    card: added,
    cardId: card.id,
    attachment,
  });
  expect(result.review.state).toBe("skipped");
  expect(result.review.detail).toContain("format not reviewable");
  const cardAfter = (await store.get(card.id))!;
  expect(cardAfter.metadata?.attachments?.[0]?.review?.state).toBe("skipped");
  expect(cardAfter.metadata?.reviewRequests ?? []).toHaveLength(0);
});

test("a generic ingest failure is recorded as a named error state", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const { gateway } = fakeGateway(async () => {
    throw new Error("gateway exploded");
  });
  const card = await store.create({ title: "Boom" });
  const added = await store.addAttachment(card.id, {
    fileName: "boom.txt",
    contentBase64: Buffer.from("boom").toString("base64"),
  });
  const attachment = added.metadata?.attachments?.[0];
  if (!attachment) {
    throw new Error("attachment missing");
  }
  const result = await syncWorkboardAttachmentReview({
    store,
    gateway,
    card: added,
    cardId: card.id,
    attachment,
  });
  expect(result.review.state).toBe("error");
  const cardAfter = (await store.get(card.id))!;
  expect(cardAfter.metadata?.attachments?.[0]?.review?.state).toBe("error");
  expect(cardAfter.metadata?.reviewRequests ?? []).toHaveLength(0);
});

test("the per-file review state survives the store round trip and replays quietly", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const card = await store.create({ title: "review round trip" });
  const added = await store.addAttachment(card.id, {
    fileName: "d.txt",
    contentBase64: Buffer.from("d").toString("base64"),
  });
  const att = added.metadata?.attachments?.[0];
  if (!att) {
    throw new Error("attachment missing");
  }
  const review = { state: "ingested", documentId: "probe", link: "/probe" } as const;
  const first = await store.setAttachmentReview(card.id, att.id, review);
  expect(first.changed).toBe(true);
  const stored = (await store.get(card.id))?.metadata?.attachments?.[0];
  expect(stored?.review).toEqual(review);
  // The identical replay is a no-op: no write, no updatedAt bump.
  const replay = await store.setAttachmentReview(card.id, att.id, review);
  expect(replay.changed).toBe(false);
});

test("the operator switch defaults to on and only an explicit false turns it off", () => {
  expect(resolveWorkboardOpenReviewEnabled(undefined)).toBe(true);
  expect(resolveWorkboardOpenReviewEnabled({})).toBe(true);
  expect(resolveWorkboardOpenReviewEnabled({ openReview: true })).toBe(true);
  expect(resolveWorkboardOpenReviewEnabled({ openReview: { enabled: true } })).toBe(true);
  expect(resolveWorkboardOpenReviewEnabled({ openReview: false })).toBe(false);
  expect(resolveWorkboardOpenReviewEnabled({ openReview: { enabled: false } })).toBe(false);
  // A typo keeps the default so a mistyped value cannot silently disable the linking.
  expect(resolveWorkboardOpenReviewEnabled({ openReview: "off" })).toBe(true);
});
