/* @vitest-environment jsdom */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import {
  renderMemoryWikiPanelView,
  createMemoryWikiPanelViewProps,
  installMemoryWikiPanelViewTestTranslations,
} from "./view.test-helpers.ts";
import { renderMemoryWikiPanel } from "./view.tsx";
import { createMemoryWikiPanelViewState } from "./wiki-resources.ts";

afterEach(() => cleanupSolid());

type MemoryWikiPanelProps = Parameters<typeof renderMemoryWikiPanel>[0];

let restoreTranslations = () => {};

beforeAll(() => {
  restoreTranslations = installMemoryWikiPanelViewTestTranslations();
});

afterAll(() => {
  restoreTranslations();
});

function buildBoundedDashboardProps(tab: "insights" | "wiki"): MemoryWikiPanelProps {
  const viewState = createMemoryWikiPanelViewState();
  viewState.openReviewPanel = tab;
  const clusterSizes = [2_499, 1];
  const props: MemoryWikiPanelProps = createMemoryWikiPanelViewProps(viewState, {
    wikiImportInsights:
      tab === "insights"
        ? {
            sourceType: "chatgpt",
            totalItems: 2_501,
            totalClusters: 2,
            truncated: true,
            clusters: clusterSizes.map((itemCount, clusterIndex) => ({
              key: `topic/example-${clusterIndex}`,
              label: `Example ${clusterIndex}`,
              itemCount,
              highRiskCount: 0,
              withheldCount: 0,
              preferenceSignalCount: 0,
              items: Array.from({ length: itemCount }, (_, index) => ({
                pagePath: `sources/import-${clusterIndex}-${index}.md`,
                title: `Imported chat ${clusterIndex}-${index}`,
                riskLevel: "low" as const,
                riskReasons: [],
                labels: [],
                topicKey: `topic/example-${clusterIndex}`,
                topicLabel: `Example ${clusterIndex}`,
                digestStatus: "available" as const,
                activeBranchMessages: 1,
                userMessageCount: 1,
                assistantMessageCount: 1,
                summary: "Imported summary",
                candidateSignals: [],
                correctionSignals: [],
                preferenceSignals: [],
              })),
            })),
          }
        : null,
    wikiOverview:
      tab === "wiki"
        ? {
            totalItems: 2_501,
            totalPages: 2_501,
            pageCounts: { synthesis: 2_500, entity: 1, concept: 0, source: 0, report: 0 },
            totalClaims: 0,
            totalQuestions: 0,
            totalContradictions: 0,
            truncated: true,
            clusters: clusterSizes.map((itemCount, clusterIndex) => ({
              key: clusterIndex === 0 ? "synthesis" : "entity",
              label: clusterIndex === 0 ? "Syntheses" : "Entities",
              itemCount,
              claimCount: 0,
              questionCount: 0,
              contradictionCount: 0,
              items: Array.from({ length: itemCount }, (_, index) => ({
                pagePath: `${clusterIndex === 0 ? "syntheses" : "entities"}/page-${index}.md`,
                title: `Memory page ${index}`,
                kind: clusterIndex === 0 ? ("synthesis" as const) : ("entity" as const),
                claimCount: 0,
                questionCount: 0,
                contradictionCount: 0,
                claims: [],
                questions: [],
                contradictions: [],
              })),
            })),
          }
        : null,
  });
  return props;
}

describe("bounded Memory Wiki dashboard results", () => {
  it.each(["insights", "wiki"] as const)("discloses returned and total %s item counts", (tab) => {
    const container = document.createElement("div");
    renderMemoryWikiPanelView(buildBoundedDashboardProps(tab), container);

    expect(container.querySelector(".memory-review__panel")?.textContent).toContain(
      "Showing the newest 2,500 of 2,501 items.",
    );
  });
});
