/* @vitest-environment jsdom */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import {
  renderWikiView,
  createWikiViewProps,
  installWikiViewTestTranslations,
} from "./view.test-helpers.ts";
import { MemoryWiki } from "./view.tsx";
import { createWikiViewState, type WikiViewState } from "./wiki.ts";

type WikiProps = Parameters<typeof MemoryWiki>[0];

let viewState = createWikiViewState();
const restoreTranslations = installWikiViewTestTranslations();

afterAll(() => restoreTranslations());
afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
});

const openReviewPanel = (panel: WikiViewState["openReviewPanel"]) =>
  (viewState.openReviewPanel = panel);

function buildProps(overrides?: Partial<WikiProps>): WikiProps {
  return createWikiViewProps(viewState, {
    wikiImportInsights: {
      sourceType: "chatgpt",
      totalItems: 2,
      totalClusters: 2,
      truncated: false,
      clusters: [
        {
          key: "topic/travel",
          label: "Travel",
          itemCount: 1,
          highRiskCount: 0,
          withheldCount: 0,
          preferenceSignalCount: 1,
          items: [
            {
              pagePath: "sources/chatgpt-2026-04-10-alpha.md",
              title: "BA flight receipts process",
              riskLevel: "low",
              riskReasons: [],
              labels: ["domain/personal", "area/travel", "topic/travel"],
              topicKey: "topic/travel",
              topicLabel: "Travel",
              digestStatus: "available",
              activeBranchMessages: 4,
              userMessageCount: 2,
              assistantMessageCount: 2,
              firstUserLine: "how do i get receipts?",
              lastUserLine: "that option does not exist",
              assistantOpener: "Use the BA request-a-receipt flow first.",
              summary: "Use the BA request-a-receipt flow first.",
              candidateSignals: ["prefers direct airline receipts"],
              correctionSignals: [],
              preferenceSignals: ["prefers direct airline receipts"],
              updatedAt: "2026-04-10T10:00:00.000Z",
            },
          ],
        },
        {
          key: "topic/health",
          label: "Health",
          itemCount: 1,
          highRiskCount: 1,
          withheldCount: 1,
          preferenceSignalCount: 0,
          items: [
            {
              pagePath: "sources/chatgpt-2026-04-10-health.md",
              title: "Migraine Medication Advice",
              riskLevel: "high",
              riskReasons: ["health"],
              labels: ["domain/personal", "area/health", "topic/health"],
              topicKey: "topic/health",
              topicLabel: "Health",
              digestStatus: "withheld",
              activeBranchMessages: 2,
              userMessageCount: 1,
              assistantMessageCount: 1,
              summary:
                "Sensitive health chat withheld from durable-memory extraction because it touches health.",
              candidateSignals: [],
              correctionSignals: [],
              preferenceSignals: [],
              updatedAt: "2026-04-11T10:00:00.000Z",
            },
          ],
        },
      ],
    },
    wikiOverview: {
      totalItems: 1,
      totalPages: 2,
      truncated: false,
      pageCounts: {
        synthesis: 1,
        entity: 0,
        concept: 0,
        source: 1,
        report: 0,
      },
      totalClaims: 2,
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
              pagePath: "syntheses/travel-system.md",
              title: "Travel system",
              kind: "synthesis",
              claimCount: 2,
              questionCount: 1,
              contradictionCount: 1,
              claims: [
                "Mariano prefers direct receipts from airlines when possible.",
                "Travel admin friction keeps showing up across chats.",
              ],
              questions: ["Should flight receipts be standardized into one process?"],
              contradictions: ["Old BA receipts guidance may now be stale."],
              snippet: "Recurring travel admin friction across imported chats.",
              updatedAt: "2026-04-10T10:00:00.000Z",
            },
          ],
        },
      ],
    },
    onCloseWikiPreview: vi.fn(),
    ...overrides,
    onViewStateChange: vi.fn((update) => {
      update(viewState);
      overrides?.onViewStateChange?.(update);
    }),
  });
}

function renderInto(props: WikiProps): HTMLDivElement {
  const container = document.createElement("div");
  renderWikiView(props, container);
  return container;
}

function expectElement(container: Element, selector: string): Element {
  const element = container.querySelector(selector);
  expect(element).toBeInstanceOf(Element);
  if (!(element instanceof Element)) {
    throw new Error(`Expected element matching ${selector}`);
  }
  return element;
}

function compactText(node: Element | null): string | undefined {
  return node?.textContent?.trim().replace(/\s+/g, " ");
}

function textItems(container: Element, selector: string): Array<string | undefined> {
  return [...container.querySelectorAll(selector)].map((node) => node.textContent?.trim());
}

describe("memory wiki view", () => {
  beforeEach(() => {
    viewState = createWikiViewState();
  });

  it("lists every imported topic with its rows and what needs a look", () => {
    openReviewPanel("insights");
    const container = renderInto(buildProps());
    expect(textItems(container, ".dreams-review__cluster-heading")).toEqual([
      "Travel · 1 conversation · 1 signal",
      "Health · 1 conversation · 1 sensitive",
    ]);
    const items = container.querySelectorAll("[data-import-page]");
    expect(items[0]?.querySelector(".settings-row__title")?.textContent).toBe(
      "BA flight receipts process",
    );
    expect(compactText(items[0]?.querySelector(".settings-status") ?? null)).toBe("low risk");
    expect(items[0]?.querySelector(".settings-row__desc")?.textContent).toBe(
      "Use the BA request-a-receipt flow first.",
    );
    expect(compactText(items[1]?.querySelector(".settings-status") ?? null)).toBe("needs review");
    expect(container.textContent).toContain("1 digest was withheld pending review.");
    expect(container.textContent).not.toContain("Potentially useful signals");
  });

  it("expands an imported chat into its signals and page action", () => {
    openReviewPanel("insights");
    viewState.expandedInsightCards = { "sources/chatgpt-2026-04-10-alpha.md": true };
    const onOpenWikiPage = vi.fn(async () => {});
    const container = renderInto(buildProps({ onOpenWikiPage }));
    const detail = expectElement(container, ".dreams-review__wiki-detail");
    expect(detail.textContent).toContain("Potentially useful signals");
    expect(detail.textContent).toContain("prefers direct airline receipts");
    expect(detail.textContent).toContain("Import details");
    detail.querySelector<HTMLButtonElement>(".btn")?.click();
    expect(onOpenWikiPage).toHaveBeenCalledWith("sources/chatgpt-2026-04-10-alpha.md");
  });

  it("shows a truncation hint when the wiki preview only contains the first chunk", async () => {
    openReviewPanel("insights");
    viewState.expandedInsightCards = { "sources/chatgpt-2026-04-10-alpha.md": true };
    const container = document.createElement("div");
    const previewPage = {
      title: "BA flight receipts process",
      path: "sources/chatgpt-2026-04-10-alpha.md",
      content: "# ChatGPT Export: BA flight receipts process",
      totalLines: 6001,
      truncated: true,
    };
    const onOpenWikiPage = vi.fn(async () => {});
    const rerender = () => renderWikiView(props, container);
    const props: WikiProps = buildProps({
      onOpenWikiPage,
      onViewStateChange: rerender,
    });
    rerender();

    const openSourceButton = container.querySelector<HTMLButtonElement>(
      ".dreams-review__wiki-detail .btn",
    );
    expect(openSourceButton).toBeInstanceOf(HTMLButtonElement);
    if (!(openSourceButton instanceof HTMLButtonElement)) {
      throw new Error("Expected imported source button");
    }
    openSourceButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(onOpenWikiPage).toHaveBeenCalledWith("sources/chatgpt-2026-04-10-alpha.md");
    const request = { page: previewPage, source: { read: previewPage } };
    props.wikiPreview = {
      request,
      page: previewPage,
      readKey: request.source,
      readPage: () => previewPage,
    };
    rerender();
    expect(compactText(container.querySelector(".dreams-diary__preview-hint"))).toBe(
      "Showing the first chunk of this page (6001 total lines).",
    );
    expect(container.querySelector("openclaw-modal-dialog")).not.toBeNull();
    expect(container.querySelector(".dreams-diary__preview-backdrop")).toBeNull();

    const closePreviewButton = container.querySelector<HTMLButtonElement>(
      ".dreams-diary__preview-footer .btn",
    );
    expect(closePreviewButton).toBeInstanceOf(HTMLButtonElement);
    expect(container.querySelector(".dreams-diary__preview-header button")).toBeNull();
    expect(
      closePreviewButton?.closest("openclaw-modal-actions")?.parentElement?.lastElementChild,
    ).toBe(closePreviewButton?.closest("openclaw-modal-actions"));
    closePreviewButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(props.onCloseWikiPreview).toHaveBeenCalledOnce();
  });

  it("renders the wiki overview as one vault line and section rows", () => {
    openReviewPanel("wiki");
    const container = renderInto(buildProps());
    expect(compactText(container.querySelector(".dreams-review__bounded"))).toBe(
      "2 pages · 2 claim rows · 1 open question · 1 contradiction",
    );
    expect(compactText(container.querySelector(".dreams-review__cluster-heading"))).toBe(
      "Syntheses: 1 page · 2 claim rows · 1 open question on 1 page · 1 contradiction",
    );
    const item = expectElement(container, "[data-wiki-page='syntheses/travel-system.md']");
    expect(item.querySelector(".settings-row__title")?.textContent).toBe("Travel system");
    expect(item.querySelector(".settings-row__desc")?.textContent).toBe(
      "Recurring travel admin friction across imported chats.",
    );
  });

  it("offers native Knowledge navigation even without curated Wiki cards", () => {
    openReviewPanel("wiki");
    const onOpenKnowledge = vi.fn();
    const props = buildProps({ onOpenKnowledge });
    const populated = {
      ...props.wikiOverview!,
      totalItems: 0,
      totalPages: 318,
      clusters: [],
      pageCounts: { synthesis: 0, entity: 0, concept: 0, source: 308, report: 10 },
      totalClaims: 0,
      totalQuestions: 0,
      totalContradictions: 0,
    };
    const container = renderInto({
      ...props,
      wikiOverview: populated,
      readOverview: () => populated,
    });
    expect(container.textContent).toContain("318 pages");
    expect(container.textContent).toContain("No overview cards yet");
    expect(container.textContent).not.toContain("No compiled wiki pages yet");
    const form = container.querySelector<HTMLFormElement>('form[role="search"]')!;
    const input = form.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = "Quartzmeadow";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onOpenKnowledge).toHaveBeenCalledWith("Quartzmeadow");
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === "Browse Knowledge")!
      .click();
    expect(onOpenKnowledge).toHaveBeenLastCalledWith();
  });

  it("keeps non-report wiki overview rows on details", () => {
    openReviewPanel("wiki");
    const container = document.createElement("div");
    const rerender = () => renderWikiView(props, container);
    const props: WikiProps = buildProps({ onViewStateChange: rerender });
    rerender();

    expectElement(container, "[data-wiki-page='syntheses/travel-system.md'] button").dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );

    expect(textItems(container, ".dreams-review__wiki-list > strong")).toContain("Page details");
    expect(textItems(container, ".dreams-review__wiki-list > strong")).toContain("Claims");
  });

  it("opens report wiki overview rows on primary click", async () => {
    openReviewPanel("wiki");
    const previewPage = {
      title: "Weekly stock report",
      path: "reports/weekly-stock.md",
      content: "# Weekly stock report\n\nSummary content.",
      totalLines: 2,
      truncated: false,
    };
    const onOpenWikiPage = vi.fn(async () => {});
    const container = document.createElement("div");
    const rerender = () => renderWikiView(props, container);
    const props: WikiProps = buildProps({
      onOpenWikiPage,
      onViewStateChange: rerender,
      wikiOverview: {
        totalItems: 1,
        totalPages: 1,
        truncated: false,
        pageCounts: {
          synthesis: 0,
          entity: 0,
          concept: 0,
          source: 1,
          report: 0,
        },
        totalClaims: 0,
        totalQuestions: 0,
        totalContradictions: 0,
        clusters: [
          {
            key: "report",
            label: "Reports",
            itemCount: 1,
            claimCount: 0,
            questionCount: 0,
            contradictionCount: 0,
            items: [
              {
                pagePath: "reports/weekly-stock.md",
                title: "Weekly stock report",
                kind: "report",
                claimCount: 0,
                questionCount: 0,
                contradictionCount: 0,
                claims: [],
                questions: [],
                contradictions: [],
                snippet: "Weekly stock summary.",
                updatedAt: "2026-04-12T10:00:00.000Z",
              },
            ],
          },
        ],
      },
    });
    rerender();

    expectElement(container, "[data-wiki-page='reports/weekly-stock.md'] button").dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(onOpenWikiPage).toHaveBeenCalledWith("reports/weekly-stock.md");
    const request = { page: previewPage, source: { read: previewPage } };
    props.wikiPreview = {
      request,
      page: previewPage,
      readKey: request.source,
      readPage: () => previewPage,
    };
    rerender();
    expect(textItems(container, ".dreams-review__wiki-list > strong")).not.toContain(
      "Page details",
    );
    expect(compactText(container.querySelector(".dreams-diary__preview-title"))).toBe(
      "Weekly stock report",
    );
    expect(compactText(container.querySelector(".dreams-diary__preview-body"))).toBe(
      "# Weekly stock report Summary content.",
    );

    const closePreviewButton = container.querySelector<HTMLButtonElement>(
      ".dreams-diary__preview-footer .btn",
    );
    expect(closePreviewButton).toBeInstanceOf(HTMLButtonElement);
    expect(container.querySelector(".dreams-diary__preview-header button")).toBeNull();
    expect(
      closePreviewButton?.closest("openclaw-modal-actions")?.parentElement?.lastElementChild,
    ).toBe(closePreviewButton?.closest("openclaw-modal-actions"));
    closePreviewButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(props.onCloseWikiPreview).toHaveBeenCalledOnce();
  });

  it("shows one memory-wiki enablement row when the plugin is disabled", () => {
    const onOpenConfig = vi.fn();
    const container = renderInto(
      buildProps({
        memoryWikiEnabled: false,
        onOpenConfig,
      }),
    );
    const row = [...container.querySelectorAll(".settings-row")].find((node) =>
      node.textContent?.includes("Memory wiki is not enabled"),
    );
    expect(compactText(row?.querySelector(".settings-row__desc") ?? null)).toBe(
      "Imported insights and the memory wiki come from the bundled memory-wiki plugin. Enable plugins.entries.memory-wiki.enabled = true, then refresh.",
    );
    expect(container.querySelector("[aria-controls='dreams-review-wiki']")).toBeNull();
    row?.querySelector<HTMLButtonElement>(".btn")?.click();
    expect(onOpenConfig).toHaveBeenCalledTimes(1);
  });
});
