// Workboard card "Review request" section: one row per entry, an "Open review" link that
// opens the stored deep link in a new tab, and nothing rendered for an empty or unsafe row.
import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { render } from "@solidjs/web";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkboardCard } from "../../lib/workboard/test/index-helpers.ts";
import type { WorkboardCard, WorkboardReviewRequest } from "../../lib/workboard/types.ts";
import { CardReviewRequests } from "./view-card-review-requests.tsx";

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
});

function request(overrides: Partial<WorkboardReviewRequest> = {}): WorkboardReviewRequest {
  return {
    id: "doc-1",
    documentId: "doc-1",
    label: "Privacy package",
    reason: "Check the retention clause",
    link: "/plugins/docreview?documentId=doc-1",
    status: "open",
    createdAt: 1,
    ...overrides,
  };
}

function mountCard(card: WorkboardCard): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  disposers.push(render(() => createComponent(CardReviewRequests, { card }), container));
  return container;
}

function mount(...requests: WorkboardReviewRequest[]): HTMLElement {
  return mountCard(createWorkboardCard({ metadata: { reviewRequests: requests } }));
}

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".workboard-review-requests__row")];
}

describe("CardReviewRequests", () => {
  it("renders one row per entry with the deep link in a new tab and a damped done row", () => {
    const container = mount(
      request(),
      request({
        id: "doc-2",
        documentId: "doc-2",
        label: "Invoice batch",
        reason: "Check totals",
        link: "https://review.example.test/doc-2",
        status: "done",
      }),
    );

    expect(container.querySelector("h3")?.textContent).toBe("Review request");
    const rendered = rows(container);
    expect(rendered).toHaveLength(2);

    const open = rendered[0]!;
    expect(open.querySelector("strong")?.textContent).toBe("Privacy package");
    expect(open.querySelector(".workboard-review-requests__reason")?.textContent).toContain(
      "Check the retention clause",
    );
    expect(open.textContent).toContain("Open");
    expect(open.classList.contains("workboard-review-requests__row--done")).toBe(false);
    const openLink = expectDefined(open.querySelector<HTMLAnchorElement>("a"), "open review link");
    expect(openLink.textContent?.trim()).toBe("Open review");
    expect(openLink.getAttribute("href")).toBe("/plugins/docreview?documentId=doc-1");
    expect(openLink.getAttribute("target")).toBe("_blank");
    expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");

    const done = rendered[1]!;
    expect(done.textContent).toContain("Invoice batch");
    expect(done.textContent).toContain("Done");
    expect(done.classList.contains("workboard-review-requests__row--done")).toBe(true);
    const external = expectDefined(done.querySelector<HTMLAnchorElement>("a"), "external link");
    expect(external.getAttribute("href")).toBe("https://review.example.test/doc-2");
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("hides the section for an empty or absent list", () => {
    expect(
      mountCard(createWorkboardCard({})).querySelector(".workboard-review-requests"),
    ).toBeNull();
    expect(
      mountCard(createWorkboardCard({ metadata: { reviewRequests: [] } })).querySelector(
        ".workboard-review-requests",
      ),
    ).toBeNull();
  });

  it.each(["javascript:alert(1)", "/\t/evil.example", "//evil.example"])(
    "keeps an unsafe stored link (%s) as data and renders no link for it",
    (link) => {
      const container = mount(request({ link }));
      const row = expectDefined(rows(container)[0], "unsafe row");
      expect(row.querySelector("strong")?.textContent).toBe("Privacy package");
      expect(row.querySelector("a")).toBeNull();
    },
  );
});
