/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { click, createPage, DIARY, diary, STATUS } from "./memory-panel.test-support.ts";
import { installDreamingViewTestTranslations } from "./view.test-helpers.ts";

const restoreTranslations = installDreamingViewTestTranslations();
afterAll(() => restoreTranslations());
afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const WIKI_HELLO = gatewayHelloForMethods(["wiki.overview", "wiki.importInsights", "config.patch"]);

function overviewPayload(title = "Architecture synthesis") {
  return {
    totalItems: 1,
    totalPages: 10,
    pageCounts: { synthesis: 0, entity: 0, concept: 1, source: 0, report: 9 },
    totalClaims: 0,
    totalQuestions: 0,
    totalContradictions: 0,
    truncated: false,
    clusters: [
      {
        key: "concept",
        label: "Concepts",
        itemCount: 1,
        claimCount: 0,
        questionCount: 0,
        contradictionCount: 0,
        items: [
          {
            pagePath: "concepts/architecture-notes.md",
            title,
            kind: "concept",
            claimCount: 0,
            questionCount: 0,
            contradictionCount: 0,
            claims: [],
            questions: [],
            contradictions: [],
            snippet: "Compiled reference notes.",
          },
        ],
      },
    ],
  };
}

function emptyInsights() {
  return {
    sourceType: "chatgpt",
    totalItems: 0,
    totalClusters: 0,
    clusters: [],
    truncated: false,
  };
}

it.each(["wiki", "insights", "diary"] as const)(
  "recovers %s via its inline Retry button without reloading sibling resources",
  async (panel) => {
    let fail = true;
    const page = await createPage(
      {
        [DIARY]: () => {
          if (panel === "diary" && fail) {
            throw new Error("Diary read failed");
          }
          return diary(panel === "wiki" ? "Nightly diary" : "Recovered diary entry");
        },
        "wiki.importInsights": () => {
          if (panel === "insights" && fail) {
            throw new GatewayRequestError({
              code: "INVALID_REQUEST",
              message:
                'Memory Wiki dashboards need a compiled snapshot. Run "openclaw wiki compile", then reload.',
              details: { state: "compile-required" },
            });
          }
          return emptyInsights();
        },
        "wiki.overview": () => {
          if (panel === "wiki" && fail) {
            throw new GatewayRequestError({
              code: "UNAVAILABLE",
              message: "Memory Wiki dashboards are rebuilding. Retry shortly.",
              details: { state: "rebuilding" },
              retryable: true,
              retryAfterMs: 500,
            });
          }
          return overviewPayload();
        },
      },
      "main",
      WIKI_HELLO,
    );
    page.context.setConfig({ plugins: { entries: { "memory-wiki": { enabled: true } } } });
    if (panel !== "diary") {
      page.dreaming.onViewStateChange((draft) => {
        draft.openReviewPanel = panel;
      });
      flush();
    }
    const scope = panel === "diary" ? ".dreams-diary" : `#dreams-review-${panel}`;
    const error = `${scope} .dreams-diary__error`;
    const button = `${error}-state button`;
    if (panel === "wiki") {
      await page.waitText(error, "Memory Wiki dashboards are rebuilding. Retry shortly.");
    }
    await page.waitText(button, "Retry");
    const siblings = panel === "wiki" ? [STATUS, DIARY, "wiki.importInsights"] : ["wiki.overview"];
    const siblingCalls = () =>
      siblings.map((method) => page.request.mock.calls.filter(([name]) => name === method).length);
    const before = siblingCalls();
    fail = false;
    click(page.container, button);
    await waitForSolid(() => {
      expect(page.query(error)).toBeNull();
      if (panel === "wiki") {
        expect(page.container.textContent).toContain("Architecture synthesis");
      }
    });
    expect(siblingCalls()).toEqual(before);
  },
);
