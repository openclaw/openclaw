// Workboard review-request tools and Gateway methods: idempotent upsert keyed by the
// document, open/done resolution or removal, and a card whose own status never moves.
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardReviewRequest } from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import type { WorkboardStore } from "./store.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

function reviewRequestTool(store: WorkboardStore, name: string) {
  return expectDefined(
    createWorkboardTools({
      store,
      context: {
        agentId: "main",
        sessionKey: "agent:main:test",
        config: { gateway: { controlUi: { basePath: "/team/" } } },
      },
    }).find((tool) => tool.name === name),
    name,
  );
}

function readPayload(result: unknown): Record<string, unknown> {
  return (result as { details?: Record<string, unknown> }).details ?? {};
}

function entryOf(result: unknown): WorkboardReviewRequest {
  return expectDefined(readPayload(result).entry as WorkboardReviewRequest | undefined, "entry");
}

describe("workboard_review_request", () => {
  it("upserts one entry per document, resolves the prefix, and never moves the card's status", async () => {
    const store = createWorkboardSqliteTestStore();
    const upsert = reviewRequestTool(store, "workboard_review_request");
    const card = await store.create({ title: "Doc review", status: "running", boardId: "alpha" });

    const created = await upsert.execute("create", {
      cardId: card.id,
      documentId: "doc-1",
      label: "Privacy package",
      reason: "Check the retention clause",
    });
    expect(readPayload(created).changed).toBe(true);
    expect(entryOf(created)).toMatchObject({
      id: "doc-1",
      documentId: "doc-1",
      label: "Privacy package",
      reason: "Check the retention clause",
      link: "/team/openreview?p.documentId=doc-1",
      status: "open",
    });
    const stored = await store.get(card.id);
    expect(stored?.status).toBe("running");
    expect(stored?.metadata?.reviewRequests).toHaveLength(1);

    // The cardId takes an id prefix; the document key makes the repetition an upsert.
    const before = await store.get(card.id);
    const repeat = await upsert.execute("repeat", {
      cardId: card.id.slice(0, -1),
      documentId: "doc-1",
      label: "Privacy package",
      reason: "Check the retention clause",
    });
    expect(readPayload(repeat).changed).toBe(false);
    const after = await store.get(card.id);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.metadata?.reviewRequests).toEqual(before?.metadata?.reviewRequests);
    // A replay is not a write: the card appends no event for it either.
    expect(after?.events).toEqual(before?.events);
  });

  it("updates label, reason, and link in place while keeping identity and status", async () => {
    const store = createWorkboardSqliteTestStore();
    const upsert = reviewRequestTool(store, "workboard_review_request");
    const resolve = reviewRequestTool(store, "workboard_review_request_resolve");
    const card = await store.create({ title: "Doc review", boardId: "alpha" });
    await upsert.execute("seed", { cardId: card.id, documentId: "doc-1" });
    await resolve.execute("done", { cardId: card.id, documentId: "doc-1", status: "done" });

    const updated = await upsert.execute("update", {
      cardId: card.id,
      documentId: "doc-1",
      label: "Renamed package",
      reason: "New reason",
      link: "https://review.example.test/doc-1",
    });
    expect(readPayload(updated).changed).toBe(true);
    expect(entryOf(updated)).toMatchObject({
      id: "doc-1",
      label: "Renamed package",
      reason: "New reason",
      link: "https://review.example.test/doc-1",
      status: "done",
    });
    const stored = await store.get(card.id);
    expect(stored?.metadata?.reviewRequests).toHaveLength(1);
    expect(stored?.status).not.toBe("done");
  });

  it("refuses an unsafe link and stores no entry", async () => {
    const store = createWorkboardSqliteTestStore();
    const upsert = reviewRequestTool(store, "workboard_review_request");
    const card = await store.create({ title: "Doc review", boardId: "alpha" });
    await expect(
      upsert.execute("bad-link", {
        cardId: card.id,
        documentId: "doc-1",
        link: "javascript:alert(1)",
      }),
    ).rejects.toThrow(/link must be a site-relative path or an http\(s\) URL/);
    expect((await store.get(card.id))?.metadata?.reviewRequests).toBeUndefined();
  });

  it("requires the claim owner or its token on a claimed card", async () => {
    const store = createWorkboardSqliteTestStore();
    const upsert = reviewRequestTool(store, "workboard_review_request");
    const card = await store.create({ title: "Claimed", boardId: "alpha" });
    const claim = await store.claim(card.id, { ownerId: "other" });

    await expect(
      upsert.execute("denied", { cardId: card.id, documentId: "doc-1" }),
    ).rejects.toThrow(/claimed by other/);
    const allowed = await upsert.execute("allowed", {
      cardId: card.id,
      documentId: "doc-1",
      token: claim.token,
    });
    expect(readPayload(allowed).changed).toBe(true);
  });
});

describe("workboard_review_request_resolve", () => {
  async function seeded() {
    const store = createWorkboardSqliteTestStore();
    const upsert = reviewRequestTool(store, "workboard_review_request");
    const resolve = reviewRequestTool(store, "workboard_review_request_resolve");
    const card = await store.create({ title: "Doc review", status: "running", boardId: "alpha" });
    await upsert.execute("seed", {
      cardId: card.id,
      documentId: "doc-1",
      label: "Privacy package",
    });
    return { store, card, resolve };
  }

  it("marks an entry done, and an identical repeat settles nothing", async () => {
    const { store, card, resolve } = await seeded();
    const done = await resolve.execute("done", {
      cardId: card.id,
      documentId: "doc-1",
      status: "done",
    });
    expect(readPayload(done).changed).toBe(true);
    expect(entryOf(done)).toMatchObject({ status: "done", completedAt: expect.any(Number) });
    const settled = await store.get(card.id);
    expect(settled?.status).toBe("running");
    expect(settled?.metadata?.reviewRequests?.[0]?.status).toBe("done");

    const before = await store.get(card.id);
    const repeat = await resolve.execute("repeat", {
      cardId: card.id,
      documentId: "doc-1",
      status: "done",
    });
    expect(readPayload(repeat).changed).toBe(false);
    expect((await store.get(card.id))?.updatedAt).toBe(before?.updatedAt);
  });

  it("re-opens an entry and clears its completion time", async () => {
    const { store, card, resolve } = await seeded();
    await resolve.execute("done", { cardId: card.id, documentId: "doc-1", status: "done" });
    const reopened = await resolve.execute("open", {
      cardId: card.id,
      documentId: "doc-1",
      status: "open",
    });
    expect(readPayload(reopened).changed).toBe(true);
    expect(entryOf(reopened).status).toBe("open");
    expect(entryOf(reopened).completedAt).toBeUndefined();
    expect((await store.get(card.id))?.status).toBe("running");
  });

  it("removes an entry without touching the card's status", async () => {
    const { store, card, resolve } = await seeded();
    const removed = await resolve.execute("remove", {
      cardId: card.id,
      documentId: "doc-1",
      remove: true,
    });
    expect(readPayload(removed).changed).toBe(true);
    expect(readPayload(removed).entry).toBeUndefined();
    const stored = await store.get(card.id);
    expect(stored?.status).toBe("running");
    expect(stored?.metadata?.reviewRequests).toBeUndefined();
  });

  it("refuses an unknown entry, a resolve without an action, and an unknown status", async () => {
    const { card, resolve } = await seeded();
    await expect(
      resolve.execute("missing", { cardId: card.id, documentId: "doc-gone", status: "done" }),
    ).rejects.toThrow(/review request not found/);
    await expect(
      resolve.execute("no-action", { cardId: card.id, documentId: "doc-1" }),
    ).rejects.toThrow(/Pass status or remove: true/);
    await expect(
      resolve.execute("bad-status", { cardId: card.id, documentId: "doc-1", status: "pending" }),
    ).rejects.toThrow(/status must be one of: open, done/);
  });
});

describe("workboard.reviewRequests Gateway methods", () => {
  function gatewayFor(store: WorkboardStore) {
    const { api, methods, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({
      api: { ...api, config: { gateway: { controlUi: { basePath: "app" } } } },
      store,
    });
    const call = async (name: string, params: Record<string, unknown>) => {
      const respond = await invoke(name, params);
      const [ok, data, error] = respond.mock.calls[0] ?? [];
      return { ok, data, error };
    };
    return { methods, call };
  }

  it("registers both methods in write scope", () => {
    const store = createWorkboardSqliteTestStore();
    const { methods } = gatewayFor(store);
    for (const name of ["workboard.reviewRequests.upsert", "workboard.reviewRequests.resolve"]) {
      expect(methods.get(name)?.opts).toEqual({ scope: "operator.write" });
    }
  });

  it("upserts idempotently and resolves through the Gateway surface", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await store.create({ title: "Doc review", status: "running", boardId: "alpha" });
    const { call } = gatewayFor(store);

    const first = await call("workboard.reviewRequests.upsert", {
      cardId: card.id,
      documentId: "doc-1",
      label: "Privacy package",
    });
    expect(first.ok).toBe(true);
    expect(first.data).toMatchObject({
      changed: true,
      card: { id: card.id },
      entry: {
        documentId: "doc-1",
        label: "Privacy package",
        link: "/app/openreview?p.documentId=doc-1",
        status: "open",
      },
    });

    const before = await store.get(card.id);
    const repeat = await call("workboard.reviewRequests.upsert", {
      cardId: card.id,
      documentId: "doc-1",
      label: "Privacy package",
    });
    expect(repeat.data).toMatchObject({ changed: false });
    expect((await store.get(card.id))?.updatedAt).toBe(before?.updatedAt);

    const resolved = await call("workboard.reviewRequests.resolve", {
      cardId: card.id,
      documentId: "doc-1",
      status: "done",
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.data).toMatchObject({ changed: true, entry: { status: "done" } });
    expect((await store.get(card.id))?.status).toBe("running");
  });

  it("reports a missing cardId as a workboard error", async () => {
    const store = createWorkboardSqliteTestStore();
    const { call } = gatewayFor(store);
    const { ok, error } = await call("workboard.reviewRequests.upsert", { documentId: "doc-1" });
    expect(ok).toBe(false);
    expect(error).toMatchObject({ code: "workboard_error", message: "cardId is required." });
  });
});
