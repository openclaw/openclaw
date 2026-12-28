import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { compileMemoryWikiVault } from "./compile.js";
import { loadMemoryWikiCompiledDashboards } from "./compiled-cache.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createVault } = createMemoryWikiTestHarness();

it("groups wiki pages by kind and surfaces claims, questions, and contradictions", async () => {
  const { config, page } = await createVault({
    config: { render: { createBacklinks: false, createDashboards: false } },
    initialize: true,
  });

  const synthesis = await page(
    "syntheses/travel-system.md",
    {
      pageType: "synthesis",
      id: "synthesis.travel.system",
      title: "Travel system",
      updatedAt: "2026-04-10T12:00:00.000Z",
      claims: [{ text: "Direct receipts." }, { text: "Recurring friction." }],
      questions: ["Standardize receipts?"],
      contradictions: ["Old guidance is stale."],
    },
    "# Travel system\n\nTravel summary.\n",
  );
  const source = await page(
    "sources/raw-chat.md",
    {
      pageType: "source",
      id: "source.raw.chat",
      title: "Raw chat source",
      sourceType: "chatgpt",
      updatedAt: "2026-04-08T08:00:00.000Z",
    },
    "Fixture page.",
  );
  const entity = await page(
    "entities/mariano.md",
    {
      pageType: "entity",
      id: "entity.mariano",
      title: "Mariano",
      updatedAt: "2026-04-09T08:00:00.000Z",
      claims: [{ text: "He prefers compact, inspectable systems." }],
    },
    "---\r\r# Mariano\rPrefers short summaries.\rMore notes.",
  );

  await fs.writeFile(entity, (await fs.readFile(entity, "utf8")).replaceAll("\n", "\r"));
  await compileMemoryWikiVault(config);
  await Promise.all([synthesis, source, entity].map((file) => fs.unlink(file)));

  const { overview: result } = await loadMemoryWikiCompiledDashboards(config);
  expect(result).toMatchObject({
    totalItems: 2,
    totalPages: 3,
    totalClaims: 3,
    totalQuestions: 1,
    totalContradictions: 1,
    clusters: [
      {
        key: "synthesis",
        label: "Syntheses",
        itemCount: 1,
        claimCount: 2,
        questionCount: 1,
        contradictionCount: 1,
        items: [
          {
            title: "Travel system",
            snippet: "Travel summary.",
            claims: ["Direct receipts.", "Recurring friction."],
            questions: ["Standardize receipts?"],
            contradictions: ["Old guidance is stale."],
          },
        ],
      },
      {
        key: "entity",
        label: "Entities",
        itemCount: 1,
        claimCount: 1,
        items: [{ snippet: "Prefers short summaries." }],
      },
    ],
  });
  expect(result.pageCounts).toEqual({
    synthesis: 1,
    entity: 1,
    concept: 0,
    source: 1,
    report: 0,
  });
});
