import type { Page } from "playwright";
import { it, expect } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import {
  actionOpacity,
  actionPointerEvents,
  controlUiSessionPath,
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();

const pullRequests = {
  featureMethods: ui.sessionMethods("sessions.patch", SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD),
  methodResponses: { [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true } },
};
async function showPullRequests(
  page: Page,
  rows: ReturnType<typeof sessionRow>[],
  key: string,
  state: "open" | "merged",
  preview: boolean,
  watchedKey?: string,
) {
  await page.addInitScript((show) => {
    localStorage.setItem("openclaw:sidebar:sessions:show-preview", String(show));
  }, preview);
  const gateway = await ui.installSessionRows(page, rows, {
    ...pullRequests,
    presenceUsers: watchedKey
      ? [
          { id: "local", name: "Me", self: true },
          ...[1, 2, 3].map((n) => ({
            id: `reader${n}`,
            name: `Reader ${n}`,
            watchedSessions: [watchedKey],
          })),
        ]
      : undefined,
    sessionKey: "agent:main:main",
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  await ui.visible(
    page.locator(`[data-session-section="ungrouped"] [data-session-key="${key}"]`).first(),
  );
  await seedPullRequestSummary(page, key, state);
  return gateway;
}

async function seedPullRequestSummary(page: Page, key: string, state: "open" | "merged") {
  await evaluateControlUiContext(
    page,
    (context, summary) => {
      context.sessions.setPullRequestSummary(summary.key, {
        numbers: [1],
        state: summary.state,
      });
    },
    { key, state },
  );
}

const touchOptions = {
  ...createControlUiE2eContextOptions(),
  hasTouch: true,
};

suite.define(() => {
  it("keeps action-only text stable and active state visible with actions", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page, context }) => {
      await ui.installSessionRows(
        page,
        [
          sessionRow("agent:main:main", "Main", Date.now()),
          sessionRow(
            "agent:main:hover-actions",
            "A deliberately long action-only sidebar title",
            Date.now() - 1,
          ),
          sessionRow("agent:main:hover-active", "Hover active", Date.now() - 1, {
            hasActiveRun: true,
            status: "running",
            unread: true,
          }),
          sessionRow("agent:main:hover-queued", "Hover queued", Date.now() - 2, {
            hasActiveRun: true,
            status: "queued",
            unread: true,
          }),
        ],
        { sessionKey: "agent:main:main" },
      );

      await page.goto(`${suite.server.baseUrl}chat`);
      const actionOnlyRow = page.locator('[data-session-key="agent:main:hover-actions"]');
      await ui.visible(actionOnlyRow, 10_000);
      const actionOnlyText = actionOnlyRow.locator(".sidebar-recent-session__text");
      const actionOnlyLink = actionOnlyRow.locator(".sidebar-recent-session__link");
      const actionOnlyPin = ui.button(actionOnlyRow, "Pin session", false);
      await ui
        .pollAttribute(actionOnlyRow, "class")
        .toContain("sidebar-recent-session--single-line");
      await ui.expectRightPadding(actionOnlyLink, "2px");
      const restingTextBounds = await ui.bounds(actionOnlyText);

      await ui.forEachActionMode(page, actionOnlyRow, [actionOnlyPin], async () => {
        await ui.expectRightPadding(actionOnlyText, "52px");
        expect((await ui.bounds(actionOnlyText)).width).toBeCloseTo(restingTextBounds.width, 1);
      });

      const row = page.locator('[data-session-key="agent:main:hover-active"]');
      await ui.visible(row, 10_000);
      const accessibility = await context.newCDPSession(page);
      const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
      for (const [title, activity] of [
        ["Hover active", "Active run"],
        ["Hover queued", "Queued"],
      ] as const) {
        const linkNode = nodes.find(
          (node) => node.role?.value === "link" && node.name?.value.includes(title),
        );
        expect(linkNode).toBeDefined();
        const announced = `${linkNode?.name?.value} ${linkNode?.description?.value ?? ""}`;
        expect.soft(announced.match(new RegExp(activity, "g"))).toHaveLength(1);
        expect.soft(announced.match(/Unread/g)).toHaveLength(1);
      }
      await accessibility.detach();
      const state = row.locator(".sidebar-session-indicator .session-glyph__ring");
      const pin = ui.button(row, "Pin session", false);
      const menu = row.locator("[data-sidebar-session-archive]");
      await expect.poll(() => state.isVisible()).toBe(true);
      await expect.poll(() => actionOpacity(state)).toBe("1");
      await page.mouse.move(500, 500);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      await page.addStyleTag({ content: ".session-glyph__ring { animation: none !important; }" });
      const glyph = row.locator(".sidebar-session-indicator .session-glyph");
      const [restingNameBounds, restingGlyphBounds, restingStateBounds] = await Promise.all([
        ui.bounds(row.locator(".sidebar-recent-session__name")),
        ui.bounds(glyph),
        ui.bounds(state),
      ]);

      expect(restingStateBounds.width).toBeCloseTo(12, 1);
      expect(restingStateBounds.x + restingStateBounds.width / 2).toBeCloseTo(
        restingGlyphBounds.x + restingGlyphBounds.width / 2,
        1,
      );
      expect(restingNameBounds.x - ui.right(restingGlyphBounds)).toBeCloseTo(8, 1);

      await ui.forEachActionMode(page, row, [state, pin, menu], async () => {
        const [nameBounds, pinBounds, menuBounds] = await Promise.all([
          ui.bounds(row.locator(".sidebar-recent-session__name")),
          ui.bounds(pin),
          ui.bounds(menu),
        ]);
        expect(ui.centerY(nameBounds)).toBeCloseTo(ui.centerY(pinBounds), 1);
        expect(ui.right(pinBounds)).toBeLessThanOrEqual(menuBounds.x);
      });
    }));

  it("keeps sidebar session controls reachable on touch pointers", async () => {
    const context = await suite.browser.newContext({
      ...createControlUiE2eContextOptions(),
      hasTouch: true,
    });
    const page = await context.newPage();
    const gateway = await installMockGateway(page, {
      methodResponses: {
        "sessions.list": sessionsListResponse([
          sessionRow("agent:main:main", "Main", Date.parse("2026-07-01T16:00:00.000Z")),
          sessionRow(
            "agent:main:research",
            "Research notes",
            Date.parse("2026-07-01T15:00:00.000Z"),
          ),
        ]),
      },
      sessionKey: "agent:main:main",
    });

    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      const row = page
        .locator(".sidebar-recent-sessions__list .sidebar-recent-session")
        .filter({ hasText: "Research notes" });
      await row.waitFor({ state: "visible", timeout: 10_000 });
      const menu = row.getByRole("button", {
        name: "Open session menu: Research notes",
        exact: true,
      });
      await expect.poll(() => actionOpacity(menu)).toBe("1");
      await expect.poll(() => actionPointerEvents(menu)).toBe("auto");
      await menu.tap();
      await page.getByRole("menuitem", { name: "Pin session", exact: true }).tap();
      await menu.tap();
      await page.getByRole("menuitem", { name: "Unpin session", exact: true }).waitFor();
      await page.getByRole("menuitem", { name: "Archive session", exact: true }).tap();
      await row.waitFor({ state: "hidden" });
      await ui.closeArchiveUndoToast(page);
      await gateway.waitForRequest("sessions.patch", {
        match: { key: "agent:main:research", archived: true },
      });
    } finally {
      await context.close();
    }
  });

  it("keeps fork provenance and navigation clear of touch actions", () =>
    suite.withPage(touchOptions, async ({ page }) => {
      await ui.installSessionRows(
        page,
        [
          sessionRow("agent:main:main", "Main", Date.now()),
          sessionRow(
            "agent:main:touch-forked",
            "A deliberately long non-running touch session title that must not overlap controls",
            Date.now() - 1,
            {
              forkSource: { sessionKey: "agent:main:main", sessionId: "source-session" },
            },
          ),
        ],
        { sessionKey: "agent:main:main" },
      );

      await page.goto(`${suite.server.baseUrl}chat`);
      const row = page.locator('[data-session-key="agent:main:touch-forked"]');
      await ui.visible(row, 10_000);
      const fork = row.locator(".sidebar-recent-session__name .sidebar-session-fork-indicator");
      const pin = row.locator("[data-sidebar-session-pin]");
      const archive = row.locator("[data-sidebar-session-archive]");
      const menu = row.locator("[data-sidebar-session-menu]");
      await expect.poll(() => fork.isVisible()).toBe(true);
      expect(await pin.isVisible()).toBe(false);
      expect(await archive.isVisible()).toBe(false);
      await ui.expectCount(row.locator(".session-row-state"), 0);

      const [nameBounds, forkBounds, menuBounds] = await Promise.all([
        ui.bounds(row.locator(".sidebar-recent-session__name")),
        ui.bounds(fork),
        ui.bounds(menu),
      ]);

      expect(Math.abs(ui.centerY(forkBounds) - ui.centerY(nameBounds))).toBeLessThanOrEqual(2);
      expect(ui.centerY(nameBounds)).toBeCloseTo(ui.centerY(menuBounds), 1);
      expect(ui.right(nameBounds)).toBeLessThanOrEqual(menuBounds.x + 1);
      expect(menuBounds.width).toBeGreaterThanOrEqual(44);
      expect(menuBounds.height).toBeGreaterThanOrEqual(44);
      expect(nameBounds.width).toBeGreaterThan(0);
      await menu.tap();
      const actions = page.getByRole("menu", {
        name: "Actions for A deliberately long non-running touch session title that must not overlap controls",
        exact: true,
      });
      await ui.visible(actions);
      await ui.visible(ui.menuItem(actions, "Pin session"));
      await ui.visible(ui.menuItem(actions, "Archive session"));
      await page.keyboard.press("Escape");
      await actions.waitFor({ state: "hidden" });
      await row.locator(".sidebar-recent-session__link").tap();
      await expect
        .poll(() => new URL(page.url()).pathname)
        .toBe(controlUiSessionPath("agent:main:touch-forked"));
    }));

  it("keeps unread glyph badges visible while PR icons yield to hover actions", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page, context }) => {
      const plainKey = "agent:main:unread-plain";
      const pullRequestKey = "agent:main:unread-pr";

      await showPullRequests(
        page,
        [
          sessionRow("agent:main:main", "Main", Date.now()),
          sessionRow(plainKey, "Inbox triage", Date.now() - 1, { unread: true, icon: "📬" }),
          sessionRow(pullRequestKey, "Fix login", Date.now() - 2, {
            unread: true,
            icon: "📬",
            worktree: {
              id: "unread-pr-worktree",
              branch: "fix/unread-pr",
              repoRoot: "/tmp/openclaw",
            },
          }),
        ],
        pullRequestKey,
        "merged",
        false,
      );

      const plainRow = page.locator(`[data-session-key="${plainKey}"]`);
      const pullRequestRow = page.locator(`[data-session-key="${pullRequestKey}"]`);
      await ui.visible(plainRow, 10_000);
      await expect
        .poll(() => pullRequestRow.locator("[data-pull-request-state='merged']").isVisible())
        .toBe(true);

      const badgeInsetFromGlyphRight = async (row: typeof plainRow) => {
        const [glyphBounds, badgeBounds] = await Promise.all([
          ui.bounds(row.locator(".sidebar-session-indicator .session-glyph")),
          ui.bounds(row.locator(".sidebar-session-indicator .session-glyph__badge--unread")),
        ]);

        expect(badgeBounds).toMatchObject({ width: 8, height: 8 });
        expect(badgeBounds.y).toBeCloseTo(glyphBounds.y - 1, 1);
        return ui.right(glyphBounds) - ui.right(badgeBounds);
      };
      expect(await badgeInsetFromGlyphRight(pullRequestRow)).toBeCloseTo(-1, 1);
      expect(await badgeInsetFromGlyphRight(pullRequestRow)).toBeCloseTo(
        await badgeInsetFromGlyphRight(plainRow),
        1,
      );
      const pullRequestIcon = pullRequestRow.locator("[data-pull-request-state='merged']");
      const unreadBadge = pullRequestRow.locator(
        ".sidebar-session-indicator .session-glyph__badge--unread",
      );
      const badgeBounds = await ui.bounds(unreadBadge);
      const accessibility = await context.newCDPSession(page);
      const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
      for (const title of ["Inbox triage", "Fix login"]) {
        const linkNode = nodes.find(
          (node) => node.role?.value === "link" && node.name?.value.includes(title),
        );
        expect(linkNode).toBeDefined();
        expect(
          `${linkNode?.name?.value} ${linkNode?.description?.value ?? ""}`.match(/Unread/g),
        ).toHaveLength(1);
        expect(linkNode?.description?.value ?? "").not.toContain("Unread");
      }
      await accessibility.detach();

      await plainRow.hover();
      const plainArchive = plainRow.locator("[data-sidebar-session-archive] svg");
      await ui.visible(plainArchive);
      expect(ui.centerX(await ui.bounds(pullRequestIcon.locator(".session-css-icon")))).toBeCloseTo(
        ui.centerX(await ui.bounds(plainArchive)),
        1,
      );

      await pullRequestRow.hover();

      await pullRequestIcon.waitFor({ state: "hidden" });
      await pullRequestRow.locator(".session-row-badges").waitFor({ state: "hidden" });
      await ui.visible(unreadBadge);
      expect(await ui.bounds(unreadBadge)).toEqual(badgeBounds);
      await page.mouse.move(0, 0);
      await ui.visible(pullRequestIcon);
      await ui.visible(unreadBadge);
      await pullRequestRow.locator("[data-sidebar-session-archive]").focus();
      await pullRequestIcon.waitFor({ state: "hidden" });
      await pullRequestRow.locator(".session-row-badges").waitFor({ state: "hidden" });
      await ui.visible(unreadBadge);
      expect(await ui.bounds(unreadBadge)).toEqual(badgeBounds);
      await page.getByRole("link", { name: "New session", exact: true }).focus();
      await ui.visible(pullRequestIcon);
      await ui.visible(unreadBadge);
    }));

  it("does not widen desktop session text when hover actions appear beside trailing state", () =>
    ui.withSessionPage(suite, async (page) => {
      const receiptKey = "agent:main:receipts";
      const nestedKey = "agent:main:nested-pr";
      const nestedParentKey = "agent:main:nested-parent";
      const leafKey = "agent:main:leaf";
      const parents = Array.from({ length: 5 }, (_, i) => `agent:main:level${i}`);
      const gateway = await showPullRequests(
        page,
        [
          sessionRow("agent:main:main", "Main", Date.now()),
          sessionRow(receiptKey, "Task receipts", Date.now() - 2, {
            lastMessagePreview: "Published changes",
          }),
          ...parents.map((key, i) =>
            sessionRow(key, `Level ${i}`, Date.now() - i - 3, {
              spawnedBy: parents[i - 1],
              childSessionCount: i === parents.length - 1 ? 2 : 1,
              childSessions: parents[i + 1] ? [parents[i + 1]] : [nestedKey, nestedParentKey],
            }),
          ),
          sessionRow(nestedParentKey, "Nested parent", Date.now() - 9, {
            lastMessagePreview: "Published changes",
            spawnedBy: parents.at(-1),
            childSessionCount: 1,
            childSessions: [leafKey],
          }),
          sessionRow(leafKey, "Leaf", Date.now() - 10, { spawnedBy: nestedParentKey }),
          sessionRow(nestedKey, "Nested session title", Date.now() - 8, {
            spawnedBy: parents.at(-1),
            lastMessagePreview: "Published changes",
          }),
          sessionRow(
            "agent:main:combined-state",
            "Combined state with a deliberately long resting sidebar title",
            Date.now() - 1,
            {
              forkSource: { sessionKey: "agent:main:main", sessionId: "source-session" },
              unread: true,
              worktree: {
                id: "combined-state-worktree",
                branch: "fix/combined-state",
                repoRoot: "/tmp/openclaw",
              },
            },
          ),
        ],
        "agent:main:combined-state",
        "open",
        true,
        nestedKey,
      );

      const row = page.locator('[data-session-key="agent:main:combined-state"]');
      await ui.visible(row, 10_000);
      const state = row.locator(".sidebar-session-indicator .session-unread-dot");
      await expect
        .poll(() =>
          row.locator(".sidebar-recent-session__name .sidebar-session-fork-indicator").isVisible(),
        )
        .toBe(true);
      await ui.expectCount(row.locator('[aria-label="Forked session"]'), 1);
      await expect
        .poll(() => row.locator("[data-pull-request-state='open']").isVisible())
        .toBe(true);
      await expect.poll(() => state.isVisible()).toBe(true);
      await ui.expectCount(row.locator(".session-glyph__ring"), 0);
      const prIcon = row.locator("[data-pull-request-state='open'] .session-css-icon");
      expect(
        await prIcon.evaluate((icon) => {
          const { width, height } = icon.getBoundingClientRect();
          return { width, height };
        }),
      ).toEqual({ width: 14, height: 14 });
      const stateLayout = await row.evaluate((element) => {
        const layoutLeft = (node: HTMLElement) => {
          let left = 0;
          for (
            let current: HTMLElement | null = node;
            current;
            current = current.offsetParent as HTMLElement | null
          ) {
            left += current.offsetLeft;
          }
          return left;
        };
        return (
          [
            [".sidebar-recent-session__details-endcap", "[data-pull-request-state='open']"],
            [".sidebar-session-indicator", ".session-unread-dot"],
          ] as const
        ).map(([containerSelector, atomSelector]) => {
          const container = element.querySelector<HTMLElement>(containerSelector);
          const atom = container?.querySelector<HTMLElement>(atomSelector);
          if (!container || !atom) {
            throw new Error("Expected visible session state geometry");
          }
          return {
            containerLeft: layoutLeft(container),
            containerRight: layoutLeft(container) + container.offsetWidth,
            left: layoutLeft(atom),
            right: layoutLeft(atom) + atom.offsetWidth,
          };
        });
      });
      for (const atom of stateLayout) {
        expect(atom.left).toBeGreaterThanOrEqual(atom.containerLeft);
        expect(atom.right).toBeLessThanOrEqual(atom.containerRight);
      }
      const link = row.locator(".sidebar-recent-session__link");
      const titleRow = row.locator(".sidebar-recent-session__title-row");
      const pin = ui.button(row, "Pin session", false);
      const menu = row.locator("[data-sidebar-session-archive]");
      await ui.expectRightPadding(link, "2px");

      const [restingTextBounds, restingStateBounds, restingPinBounds, restingMenuBounds] =
        await Promise.all([
          ui.bounds(row.locator(".sidebar-recent-session__text")),
          ui.bounds(row.locator("[data-pull-request-state='open']")),
          ui.bounds(pin),
          ui.bounds(menu),
        ]);

      const actionSurfaceWidth = ui.right(restingMenuBounds) - restingPinBounds.x;
      expect(ui.right(restingTextBounds)).toBeGreaterThan(
        restingStateBounds.x - actionSurfaceWidth,
      );
      const restingNameBounds = await ui.bounds(row.locator(".sidebar-recent-session__name"));
      expect(ui.right(restingNameBounds)).toBeLessThanOrEqual(restingStateBounds.x);
      expect(ui.centerY(restingStateBounds)).toBeCloseTo(ui.centerY(await ui.bounds(row)), 1);
      await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
        sessions: {
          [receiptKey]: {
            status: "ready",
            rateLimited: false,
            pullRequests: [],
            taskPullRequestCount: 3,
          },
        },
      });
      const receipts = page.locator(`[data-session-key="${receiptKey}"]`);
      const receiptBadge = receipts.locator(".session-row-badge--pull-request");
      await ui.visible(receiptBadge);
      expect(ui.centerY(await ui.bounds(receiptBadge))).toBeCloseTo(
        ui.centerY(await ui.bounds(receipts)),
        1,
      );
      await ui.forEachActionMode(page, row, [state, pin, menu], async () => {
        await ui.expectRightPadding(titleRow, "52px");
        const [textBounds, nameBounds, pinBounds, menuBounds] = await Promise.all([
          ui.bounds(row.locator(".sidebar-recent-session__text")),
          ui.bounds(row.locator(".sidebar-recent-session__name")),
          ui.bounds(pin),
          ui.bounds(menu),
        ]);
        expect(textBounds.width).toBeCloseTo(restingTextBounds.width, 1);
        expect((await ui.bounds(titleRow)).width).toBeCloseTo(textBounds.width, 1);
        expect(ui.centerY(nameBounds)).toBeCloseTo(ui.centerY(pinBounds), 1);
        expect(ui.right(nameBounds)).toBeLessThanOrEqual(pinBounds.x + 1);
        expect(ui.right(pinBounds)).toBeLessThanOrEqual(menuBounds.x);
        const badge = await ui.bounds(row.locator("[data-pull-request-state='open']"));
        expect(badge.y).toBeGreaterThanOrEqual(menuBounds.y + menuBounds.height);
        expect(ui.centerX(badge)).toBeCloseTo(ui.centerX(menuBounds), 1);
      });

      await page.getByRole("separator", { name: "Resize sidebar" }).press("Home");
      for (const key of parents) {
        const toggle = page.locator(`[data-child-session-toggle="${key}"]`);
        if ((await toggle.getAttribute("aria-expanded")) !== "true") {
          await toggle.click();
        }
      }
      await page.mouse.move(900, 400);
      await ui.visible(page.locator(`[data-child-session-toggle="${nestedParentKey}"]`));
      await ui.visible(page.locator(`[data-session-key="${nestedKey}"] [data-viewer-count="3"]`));
      for (const key of [nestedKey, nestedParentKey]) {
        const nested = page.locator(`[data-session-key="${key}"]`);
        await ui.expectCount(nested.locator(".sidebar-recent-session__preview"), 1);
        await seedPullRequestSummary(page, key, "open");
        await ui.expectCount(nested.locator("[data-pull-request-state='open']"), 1);
        const text = await ui.bounds(nested.locator(".sidebar-recent-session__text"));
        const title = await ui.bounds(nested.locator(".sidebar-recent-session__name"));
        expect(title.width).toBeGreaterThan(0);
        expect(title.width).toBeCloseTo(text.width, 1);
      }
    }));
});
