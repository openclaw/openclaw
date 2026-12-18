import { expect, vi } from "vitest";
import type { OpenReviewGateway } from "./openreview-sync.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

test("forwards the calling session and resolved card for review requests and attachments", async () => {
  const { store } = createWorkboardSqliteTestHarness();
  const card = await store.create({ title: "Draft", agentId: "assignee" });
  const context = { agentId: "editor", sessionKey: "agent:editor:main" };
  const request = vi.fn(async () => ({
    document: { id: "doc_attachment" },
    revision: { id: "rev_1" },
    link: "/openreview?p.documentId=doc_attachment",
  }));
  const tools = createWorkboardTools({
    store,
    context,
    openReviewGateway: { request } as OpenReviewGateway,
  });
  const origin = { ...context, cardId: card.id };
  await tools
    .find((tool) => tool.name === "workboard_review_request")!
    .execute("request", {
      cardId: card.id,
      label: "Draft",
      documentId: "doc_draft",
      agentId: "other",
    });
  expect(request).toHaveBeenCalledWith(
    "docreview.ingest.card",
    { documentId: "doc_draft", origin },
    { scopes: ["operator.write"] },
  );
  await tools
    .find((tool) => tool.name === "workboard_attachment_add")!
    .execute("attach", {
      id: card.id,
      fileName: "draft.md",
      contentBase64: "YWJj",
      agentId: "other",
    });
  expect(request).toHaveBeenCalledWith(
    "docreview.document.ingestBytes",
    expect.objectContaining({ origin }),
    { scopes: ["operator.write"] },
  );
});
