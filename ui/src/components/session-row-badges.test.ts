/* @vitest-environment jsdom */

import { createComponent, createSignal, flush } from "solid-js";
import { beforeEach, expect, it } from "vitest";
import { i18n } from "../i18n/index.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import type { SessionRowBadgesParams } from "./session-row-badge-presentation.ts";
import { SessionRowBadges } from "./solid/session-presentation.tsx";
import "./tooltip.ts";

const renderBadges = (params: SessionRowBadgesParams) =>
  mountSolid(() => createComponent(SessionRowBadges, params)).container;
const badge = (container: HTMLElement, kind: string) =>
  container.querySelector<HTMLElement>(`.session-row-badge--${kind}`);

beforeEach(() => i18n.setLocale("en"));

function renderBadge(params: SessionRowBadgesParams, kind: string, text: string) {
  const indicator = badge(renderBadges(params), kind);
  expect(indicator?.getAttribute("aria-label")).toBe(text);
  expect(indicator?.getAttribute("title")).toBe(text);
  expect(indicator?.querySelector(".session-css-icon")).not.toBeNull();
  return indicator;
}

const pr = (
  state: NonNullable<SessionRowBadgesParams["pullRequest"]>["state"],
  ...numbers: number[]
) => ({ pullRequest: { state, numbers } });
it.each<[string, SessionRowBadgesParams, string]>([
  ["incognito", { incognito: true }, "Incognito session"],
  ["approval", { hasApproval: true }, "Approval needed"],
  ["pull-request", pr("open", 111532), "#111532 · Open"],
  ["pull-request", pr("draft", 107302), "#107302 · Draft"],
  ["pull-request", pr("merged", 111751, 111772), "2 pull requests · #111751, #111772 · Merged"],
])("renders the %s indicator: %s", (kind, params, label) => {
  const indicator = renderBadge(params, kind, label);
  if (params.pullRequest) {
    expect(indicator?.dataset.pullRequestState).toBe(params.pullRequest.state);
  }
});

it("uses a pencil for an unsent composer draft", () => {
  const indicator = renderBadge({ hasComposerDraft: true }, "draft", "Unsent draft");
  const mask = indicator?.querySelector<HTMLElement>(".session-css-icon")?.style.maskImage ?? "";
  expect(decodeURIComponent(mask)).toContain('d="m15 5 4 4"');
});

it("renders outbox attention and stays quiet when empty", () => {
  const indicator = renderBadge(
    { outboxAttentionCount: 3 },
    "attention",
    "3 messages need attention",
  );
  expect(indicator?.textContent).toContain("3");
  const approval = badge(renderBadges({ hasApproval: true }), "approval");
  expect(
    indicator
      ?.querySelector(".session-css-icon")
      ?.isEqualNode(approval?.querySelector(".session-css-icon") ?? null),
  ).toBe(true);

  expect(
    badge(renderBadges({ outboxAttentionCount: 1 }), "attention")?.getAttribute("aria-label"),
  ).toBe("1 message needs attention");

  expect(renderBadges({ outboxAttentionCount: 0 }).querySelector(".session-row-badges")).toBeNull();
});

it("prioritizes PR and approval over healthy placement", () => {
  const container = renderBadges({
    ...pr("open", 111532),
    hasApproval: true,
    placementState: "active",
  });

  expect(container.querySelectorAll(".session-row-badge")).toHaveLength(2);
  expect(badge(container, "pull-request")).not.toBeNull();
  expect(badge(container, "approval")).not.toBeNull();
  expect(badge(container, "cloud")).toBeNull();
});

it.each([
  ["active", 3, "Placement: active · 3 workspace conflicts"],
  ["active", 1, "Placement: active · 1 workspace conflict"],
  ["reclaimed", 2, "Placement: reclaimed · 2 workspace conflicts"],
  [undefined, 1, "1 workspace conflict in a nested session"],
  [undefined, 2, "Cloud worker children: 2 workspace conflicts"],
] as const)(
  "keeps conflict attention for %s placement (count: %s)",
  (placementState, count, label) => {
    const indicator = renderBadge(
      { placementState, workspaceConflictCount: count },
      "cloud",
      label,
    );
    expect(indicator?.dataset.placementState).toBe(placementState);
    expect(indicator?.dataset.workspaceConflicts).toBe(String(count));
    expect(
      indicator?.closest(".session-row-badges")?.querySelectorAll(".session-row-badge"),
    ).toHaveLength(1);
  },
);

it("retains PR artwork when a receipt confirms the displayed count", () => {
  const [count, setCount] = createSignal<number | undefined>(undefined);
  const { container } = mountSolid(() =>
    createComponent(SessionRowBadges, {
      pullRequest: { numbers: [17], state: "open" },
      get pullRequestCount() {
        return count();
      },
    }),
  );
  flush();
  const original = badge(container, "pull-request");
  expect(original).not.toBeNull();
  setCount(1);
  flush();
  expect(badge(container, "pull-request")).toBe(original);
  setCount(2);
  flush();
  expect(badge(container, "pull-request")?.textContent).toBe("");
  expect(badge(container, "pull-request")?.getAttribute("aria-label")).toBe(
    "2 pull requests · #17 · Open",
  );
});

it("keeps the two most urgent badges in reading order and caps counts", () => {
  const container = renderBadges({
    incognito: true,
    ...pr("open", 1, 2),
    outboxAttentionCount: 140,
    hasComposerDraft: true,
  });
  expect(
    [...container.querySelectorAll(".session-row-badge")].map((element) => element.className),
  ).toEqual([
    "session-row-badge session-row-badge--attention",
    "session-row-badge session-row-badge--draft",
  ]);
  expect(badge(container, "attention")?.textContent).toBe("99+");
  expect(badge(container, "attention")?.getAttribute("aria-label")).toBe(
    "140 messages need attention",
  );
});

it("shows cloud placement in every worker state", () => {
  expect(badge(renderBadges({ placementState: "active" }), "cloud")).not.toBeNull();
  expect(badge(renderBadges({ placementState: "provisioning" }), "cloud")).not.toBeNull();
  expect(badge(renderBadges({ placementState: "failed" }), "cloud")).not.toBeNull();
  expect(badge(renderBadges({ placementState: "local" }), "cloud")).toBeNull();
});

it("keeps the pull request over a healthy placement at the badge limit", () => {
  const container = renderBadges({
    ...pr("open", 1, 2),
    placementState: "active",
    hasComposerDraft: true,
  });
  expect(badge(container, "pull-request")).not.toBeNull();
  expect(badge(container, "draft")).not.toBeNull();
  expect(badge(container, "cloud")).toBeNull();
  expect(
    badge(renderBadges({ ...pr("open", 1, 2), placementState: "active" }), "cloud"),
  ).not.toBeNull();
  expect(
    badge(
      renderBadges({ ...pr("open", 1, 2), placementState: "failed", hasComposerDraft: true }),
      "pull-request",
    ),
  ).toBeNull();
});
