// Workboard review-request data form: the list bounds, the one link rule, the
// open/done status family, upsert/resolve idempotency, and the store round trip through
// the physical review_requests_json column. Review requests are a card's field family of
// their own; they never move the card's own status.
import { DatabaseSync } from "node:sqlite";
import type { WorkboardMetadata, WorkboardReviewRequest } from "@openclaw/workboard-contract";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { describe, expect } from "vitest";
import { workboardSqliteBackendEntrypoint } from "./sqlite-backend-entrypoint.test-support.js";
import { MAX_CARD_METADATA_BYTES } from "./store-constants.js";
import {
  MAX_WORKBOARD_REVIEW_REQUESTS,
  normalizeWorkboardReviewRequests,
  resolveWorkboardReviewRequest,
  resolveWorkboardReviewRequests,
  upsertWorkboardReviewRequest,
} from "./store-review-requests.js";
import { createWorkboardSqliteStores } from "./test/database-config.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";
import { SCHEMA_VERSION } from "./workboard-schema.js";

const workerModuleUrl = resolveRuntimeWorkerUrl(workboardSqliteBackendEntrypoint);
const NOW = 1_700_000_000_000;

function request(overrides: Partial<WorkboardReviewRequest> = {}): WorkboardReviewRequest {
  return {
    id: "doc-1",
    documentId: "doc-1",
    label: "Privacy package",
    reason: "Check the retention clause",
    link: "/plugins/docreview?documentId=doc-1",
    status: "open",
    createdAt: NOW,
    ...overrides,
  };
}

type TestStore = ReturnType<typeof createWorkboardSqliteTestHarness>["store"];

/** Byte size of a metadata object exactly as the trim measures it. */
function metadataBytes(metadata: WorkboardMetadata | undefined): number {
  return Buffer.byteLength(JSON.stringify(metadata ?? {}), "utf8");
}

const FULL_COMMENT = "late note ".padEnd(2000, "w");

/**
 * Fills comments through the write path until the next full-size comment would push the
 * card past its metadata ceiling, and returns the filled card. The margin covers the
 * per-comment JSON overhead so the next write really crosses the ceiling.
 */
async function fillCloseToCeiling(store: TestStore, id: string): Promise<void> {
  let filled = await store.get(id);
  for (let index = 0; index < 15; index += 1) {
    if (metadataBytes(filled?.metadata) + FULL_COMMENT.length + 160 > MAX_CARD_METADATA_BYTES) {
      return;
    }
    filled = await store.addComment(id, { body: FULL_COMMENT });
  }
  throw new Error("card never reached the metadata ceiling");
}

/** Eight entries that stay inside the family's own bounds but weigh down the card. */
function sizedRequests(count = 8): WorkboardReviewRequest[] {
  return Array.from({ length: count }, (_, index) =>
    request({
      id: `r-${index}`,
      documentId: `doc-${index}`,
      label: `Package ${index} `.padEnd(200, "l"),
      reason: "r".repeat(400),
      link: "/plugins/docreview?documentId=".padEnd(512, "x"),
    }),
  );
}

describe("Workboard review-request normalization", () => {
  test.each([
    ["a site-relative deep link", "/plugins/docreview?documentId=doc-1"],
    ["an https URL", "https://review.example.test/doc-1"],
    ["an http URL", "http://review.example.test/doc-1"],
  ])("accepts %s", async (_label, link) => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Links", boardId: "alpha" });
    const card = await harness.store.update(created.id, {
      metadata: { reviewRequests: [request({ link })] },
    });
    expect(card.metadata?.reviewRequests?.[0]?.link).toBe(link);
  });

  test.each([
    ["a javascript URL", "javascript:alert(1)"],
    ["a data URL", "data:text/html,<p>x</p>"],
    ["a file URL", "file:///etc/passwd"],
    ["free text", "doc-1"],
    ["a protocol-relative host", "//evil.example.test/doc-1"],
    ["a backslash escape", "/\\evil.example.test/doc-1"],
  ])("refuses %s by name, without storing the entry", async (_label, link) => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Refused", boardId: "alpha" });
    await expect(
      harness.store.update(created.id, { metadata: { reviewRequests: [request({ link })] } }),
    ).rejects.toThrow(/link must be a site-relative path or an http\(s\) URL/);
    expect((await harness.store.get(created.id))?.metadata?.reviewRequests).toBeUndefined();
  });

  test.each([
    [
      "documentId over its bound",
      () => request({ documentId: "d".repeat(161) }),
      /documentId exceeds/,
    ],
    ["label over its bound", () => request({ label: "l".repeat(201) }), /label exceeds/],
    ["reason over its bound", () => request({ reason: "r".repeat(501) }), /reason exceeds/],
    ["link over its bound", () => request({ link: `/${"l".repeat(512)}` }), /link exceeds/],
  ])("refuses a %s instead of trimming it", async (_label, build, pattern) => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Bounds", boardId: "alpha" });
    await expect(
      harness.store.update(created.id, { metadata: { reviewRequests: [build()] } }),
    ).rejects.toThrow(pattern);
  });

  test("refuses a status outside open/done", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Status", boardId: "alpha" });
    await expect(
      harness.store.update(created.id, {
        metadata: { reviewRequests: [request({ status: "pending" as never })] },
      }),
    ).rejects.toThrow(/status must be one of: open, done/);
  });

  test("caps the list at its entry count and its total bytes", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Caps", boardId: "alpha" });
    const tooMany = Array.from({ length: MAX_WORKBOARD_REVIEW_REQUESTS + 1 }, (_, index) =>
      request({ id: `r-${index}`, documentId: `doc-${index}` }),
    );
    await expect(
      harness.store.update(created.id, { metadata: { reviewRequests: tooMany } }),
    ).rejects.toThrow(/at most 20 entries/);
    // Each member is within its own bound; the list as a whole is over its byte bound.
    await expect(
      harness.store.update(created.id, { metadata: { reviewRequests: sizedRequests(20) } }),
    ).rejects.toThrow(/at most \d+ bytes of review-request data/);
  });

  test("refuses the same document or entry id twice", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Dedupe", boardId: "alpha" });
    await expect(
      harness.store.update(created.id, {
        metadata: {
          reviewRequests: [request({ id: "r-1" }), request({ id: "r-2" })],
        },
      }),
    ).rejects.toThrow(/repeated "doc-1"/);
    await expect(
      harness.store.update(created.id, {
        metadata: {
          reviewRequests: [
            request({ id: "r-1", documentId: "doc-1" }),
            request({ id: "r-1", documentId: "doc-2" }),
          ],
        },
      }),
    ).rejects.toThrow(/repeated "r-1"/);
  });

  test("drops an entry that is not a whole record instead of storing half of it", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Half", boardId: "alpha" });
    const card = await harness.store.update(created.id, {
      metadata: {
        reviewRequests: [
          request({ id: "keep", documentId: "keep" }),
          { id: "no-document" as never, label: "x", link: "/x", status: "open", createdAt: NOW },
          null,
        ],
      },
    });
    expect(card.metadata?.reviewRequests?.map(({ id }) => id)).toEqual(["keep"]);
  });
});

describe("Workboard review-request resolution", () => {
  test("a metadata write without review requests keeps the stored list", () => {
    const stored = [request()];
    expect(resolveWorkboardReviewRequests({}, stored)).toEqual({
      reviewRequests: stored,
      reviewRequestsWritten: false,
    });
    // An explicit `undefined` is absent - the same reading every neighbouring field gives it.
    expect(resolveWorkboardReviewRequests({ reviewRequests: undefined }, stored)).toEqual({
      reviewRequests: stored,
      reviewRequestsWritten: false,
    });
  });

  test("null and an empty list clear the family without tripping the budget guard", () => {
    expect(resolveWorkboardReviewRequests({ reviewRequests: null }, [request()])).toEqual({
      reviewRequests: undefined,
      reviewRequestsWritten: false,
    });
    expect(resolveWorkboardReviewRequests({ reviewRequests: [] }, [request()])).toEqual({
      reviewRequests: undefined,
      reviewRequestsWritten: false,
    });
  });

  test("a byte-identical restatement is not a review-request write", () => {
    const stored = [request()];
    expect(
      resolveWorkboardReviewRequests({ reviewRequests: [request()] }, stored).reviewRequestsWritten,
    ).toBe(false);
    expect(
      resolveWorkboardReviewRequests(
        { reviewRequests: [request({ label: "Renamed package" })] },
        stored,
      ).reviewRequestsWritten,
    ).toBe(true);
  });

  test("refuses an oversized raw list before malformed rows are dropped", () => {
    // Longer than the cap, but every row would drop as malformed: the bound reads the
    // raw input, so the list is refused rather than accepted because nothing survived.
    const raw = Array.from({ length: MAX_WORKBOARD_REVIEW_REQUESTS + 1 }, () => "not-a-request");
    expect(() => normalizeWorkboardReviewRequests(raw)).toThrow(/at most 20 entries/);
  });

  test("refuses a link whose control characters hide a protocol-relative URL", () => {
    // "/\t/evil.example" starts with a single slash, but a URL parser strips the tab and
    // reads it as "//evil.example" - another origin. The rule refuses it up front.
    expect(() =>
      normalizeWorkboardReviewRequests([{ ...request(), link: "/\t/evil.example" }]),
    ).toThrow(/link must be a site-relative path or an http\(s\) URL/);
  });
});

describe("Workboard review-request upsert", () => {
  test("creates an entry keyed by its document, defaulting id, label, and the OpenReview link", () => {
    const result = upsertWorkboardReviewRequest(undefined, { documentId: "doc-9" }, NOW);
    expect(result.changed).toBe(true);
    expect(result.entry).toEqual({
      id: "doc-9",
      documentId: "doc-9",
      label: "doc-9",
      link: "/openreview?p.documentId=doc-9",
      status: "open",
      createdAt: NOW,
    });
    expect(result.entries).toEqual([result.entry]);
  });

  test("encodes new links under the Control UI base path without rewriting stored links", () => {
    const input = { documentId: "a/b & c" };
    const created = upsertWorkboardReviewRequest(undefined, input, NOW, " /team/ ");
    expect(created.entry.link).toBe("/team/openreview?p.documentId=a%2Fb%20%26%20c");
    const old = request();
    expect(
      upsertWorkboardReviewRequest(
        [old],
        { documentId: old.documentId, label: "New" },
        NOW,
        "/team",
      ).entry.link,
    ).toBe(old.link);
  });

  test("an identical repetition changes nothing", () => {
    const first = upsertWorkboardReviewRequest(undefined, { documentId: "doc-1" }, NOW);
    const repeat = upsertWorkboardReviewRequest(first.entries, { documentId: "doc-1" }, NOW + 1000);
    expect(repeat.changed).toBe(false);
    expect(repeat.entry).toEqual(first.entry);
    expect(repeat.entries).toEqual(first.entries);
  });

  test("updates label, reason, and link in place while keeping identity and status", () => {
    const stored = [request({ status: "done", completedAt: NOW + 1, updatedAt: NOW + 1 })];
    const result = upsertWorkboardReviewRequest(
      stored,
      {
        documentId: "doc-1",
        label: "Renamed",
        reason: "New reason",
        link: "/plugins/docreview?documentId=doc-1&view=diff",
      },
      NOW + 5000,
    );
    expect(result.changed).toBe(true);
    expect(result.entry).toMatchObject({
      id: "doc-1",
      status: "done",
      completedAt: NOW + 1,
      createdAt: NOW,
      label: "Renamed",
      reason: "New reason",
      link: "/plugins/docreview?documentId=doc-1&view=diff",
      updatedAt: NOW + 5000,
    });
    expect(result.entries).toHaveLength(1);
  });

  test("keeps the stored id when a later call omits the explicit one", () => {
    const first = upsertWorkboardReviewRequest(
      undefined,
      { id: "request-1", documentId: "doc-1" },
      NOW,
    );
    const updated = upsertWorkboardReviewRequest(first.entries, { documentId: "doc-1" }, NOW + 1);
    expect(updated.entry.id).toBe("request-1");
  });

  test("refuses a new entry past the list bound", () => {
    const full = Array.from({ length: MAX_WORKBOARD_REVIEW_REQUESTS }, (_, index) =>
      request({ id: `r-${index}`, documentId: `doc-${index}` }),
    );
    expect(() => upsertWorkboardReviewRequest(full, { documentId: "doc-overflow" }, NOW)).toThrow(
      /at most 20 entries/,
    );
  });

  test("refuses an explicit id that already belongs to another document", () => {
    const stored = [request({ id: "shared", documentId: "doc-a" })];
    expect(() =>
      upsertWorkboardReviewRequest(stored, { id: "shared", documentId: "doc-b" }, NOW),
    ).toThrow(/already belongs to document "doc-a"/);
  });

  test("keys a call without an id by the document, never by a matching entry id", () => {
    // "shared" is another entry id but not a stored document id: the call must not
    // retarget that row (with its old link and status). It names a new entry instead,
    // which collides on the id and is refused by name.
    const stored = [request({ id: "shared", documentId: "doc-a" })];
    expect(() => upsertWorkboardReviewRequest(stored, { documentId: "shared" }, NOW + 1)).toThrow(
      /must name each entry once/,
    );
  });
});

describe("Workboard review-request resolve", () => {
  test("marks an entry done with its completion time, and an identical repeat is a no-op", () => {
    const first = resolveWorkboardReviewRequest(
      [request()],
      { documentId: "doc-1", status: "done" },
      NOW + 1,
    );
    expect(first.entry).toMatchObject({ status: "done", completedAt: NOW + 1, updatedAt: NOW + 1 });
    const repeat = resolveWorkboardReviewRequest(
      first.entries,
      { documentId: "doc-1", status: "done" },
      NOW + 2,
    );
    expect(repeat.changed).toBe(false);
    expect(repeat.entry).toEqual(first.entry);
  });

  test("re-opens an entry and clears its completion time", () => {
    const done = [request({ status: "done", completedAt: NOW + 1 })];
    const reopened = resolveWorkboardReviewRequest(done, { id: "doc-1", status: "open" }, NOW + 2);
    expect(reopened.entry).toMatchObject({ status: "open" });
    expect(reopened.entry?.completedAt).toBeUndefined();
  });

  test("removes an entry", () => {
    const result = resolveWorkboardReviewRequest(
      [request({ id: "a" }), request({ id: "b", documentId: "doc-b" })],
      { id: "a", remove: true },
      NOW,
    );
    expect(result.removed).toBe(true);
    expect(result.entries.map(({ id }) => id)).toEqual(["b"]);
  });

  test.each([
    ["neither id nor documentId", {}, /needs id or documentId/],
    ["no action", { documentId: "doc-1" }, /Pass status or remove: true/],
    ["an unknown status", { documentId: "doc-1", status: "pending" }, /status must be one of/],
    ["a non-boolean remove", { documentId: "doc-1", remove: "yes" }, /remove must be a boolean/],
    ["an unknown entry", { documentId: "doc-gone", status: "done" }, /review request not found/],
  ])("refuses %s", (_label, input, pattern) => {
    expect(() => resolveWorkboardReviewRequest([request()], input, NOW)).toThrow(pattern);
  });
});

describe("Workboard review-request persistence", () => {
  test("round-trips review requests across a store close and reopen, through the physical column", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Review request", boardId: "alpha" });
    const stored = await harness.store.update(created.id, {
      metadata: {
        reviewRequests: [
          request({ id: "r-1", documentId: "doc-1" }),
          request({
            id: "r-2",
            documentId: "doc-2",
            label: "Invoice batch",
            reason: "Check totals",
            link: "https://review.example.test/doc-2",
            status: "done",
            completedAt: NOW + 5,
          }),
        ],
      },
    });
    expect(stored.metadata?.reviewRequests).toMatchObject([
      { id: "r-1", status: "open" },
      { id: "r-2", status: "done", link: "https://review.example.test/doc-2" },
    ]);
    await harness.store.close();

    const raw = new DatabaseSync(harness.dbPath, { readOnly: true });
    try {
      const row = raw
        .prepare("SELECT review_requests_json FROM workboard_cards WHERE id = ?")
        .get(created.id) as { review_requests_json?: unknown } | undefined;
      expect(JSON.parse(String(row?.review_requests_json))).toMatchObject([
        { id: "r-1", documentId: "doc-1" },
        { id: "r-2", documentId: "doc-2" },
      ]);
    } finally {
      raw.close();
    }

    const reopened = createWorkboardSqliteStores({ dbPath: harness.dbPath, workerModuleUrl });
    try {
      const card = await reopened.cards.lookup(created.id);
      expect(card?.card.metadata?.reviewRequests).toHaveLength(2);
      expect(card?.card.metadata?.reviewRequests?.[1]?.completedAt).toBe(NOW + 5);
    } finally {
      await reopened.close();
    }
  });

  test("reads a legacy row without review_requests_json as absent, adds the column on open", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const legacy = await harness.store.create({ title: "Legacy", boardId: "alpha" });
    await harness.store.close();

    const downgrade = new DatabaseSync(harness.dbPath);
    try {
      downgrade.exec("ALTER TABLE workboard_cards DROP COLUMN review_requests_json");
      downgrade.exec(
        `DELETE FROM workboard_schema_migrations WHERE id = 'schema-${SCHEMA_VERSION}'`,
      );
    } finally {
      downgrade.close();
    }

    const reopened = createWorkboardSqliteStores({ dbPath: harness.dbPath, workerModuleUrl });
    try {
      const card = await reopened.cards.lookup(legacy.id);
      expect(card?.card.title).toBe("Legacy");
      expect(card?.card.metadata?.reviewRequests).toBeUndefined();
    } finally {
      await reopened.close();
    }

    const verified = new DatabaseSync(harness.dbPath, { readOnly: true });
    try {
      expect(
        verified
          .prepare("SELECT name FROM pragma_table_info('workboard_cards') WHERE name = ?")
          .get("review_requests_json"),
      ).toEqual({ name: "review_requests_json" });
    } finally {
      verified.close();
    }
  });

  test("a review-request list that crowds out other data is refused, not paid for with a comment", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Crowded", boardId: "alpha" });
    await fillCloseToCeiling(harness.store, created.id);
    await harness.store.addProof(created.id, { status: "passed", label: "must survive" });
    const before = await harness.store.get(created.id);
    const beforeCount = before?.metadata?.comments?.length ?? 0;
    expect(metadataBytes(before?.metadata)).toBeLessThanOrEqual(MAX_CARD_METADATA_BYTES);
    expect(metadataBytes(before?.metadata) + FULL_COMMENT.length).toBeGreaterThan(
      MAX_CARD_METADATA_BYTES,
    );

    await expect(
      harness.store.update(created.id, { metadata: { reviewRequests: sizedRequests() } }),
    ).rejects.toThrow(/review requests do not fit the card metadata budget/);

    const after = await harness.store.get(created.id);
    expect(after?.metadata?.reviewRequests).toBeUndefined();
    expect(after?.metadata?.comments?.length).toBe(beforeCount);
    expect(after?.metadata?.proof?.map(({ label }) => label)).toEqual(["must survive"]);
  });

  test("a stored review-request list does not refuse or displace an unrelated comment", async () => {
    const harness = createWorkboardSqliteTestHarness();
    const created = await harness.store.create({ title: "Unrelated", boardId: "alpha" });
    const stored = await harness.store.update(created.id, {
      metadata: {
        reviewRequests: [
          request({ id: "r-1", documentId: "doc-1" }),
          request({ id: "r-2", documentId: "doc-2" }),
        ],
      },
    });
    expect(stored.metadata?.reviewRequests).toHaveLength(2);
    await fillCloseToCeiling(harness.store, created.id);

    // This write carries no review requests. It goes through the ordinary trim instead of
    // the family-named guard, and the stored list is never a trim candidate.
    const after = await harness.store.addComment(created.id, { body: FULL_COMMENT });
    expect(after.metadata?.reviewRequests?.map(({ id }) => id)).toEqual(["r-1", "r-2"]);
    expect(after.metadata?.comments?.at(-1)?.body).toBe(FULL_COMMENT);
    expect(metadataBytes(after.metadata)).toBeLessThanOrEqual(MAX_CARD_METADATA_BYTES);
  });
});
