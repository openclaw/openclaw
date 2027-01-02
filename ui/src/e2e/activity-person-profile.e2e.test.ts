import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
  type ControlUiSessionPullRequestsChanged,
} from "../../../src/gateway/control-ui-contract.js";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledGatewayUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { captureUiProof, chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Activity person profile",
  startServerBeforeBrowser: true,
});

const DAY = 86_400_000;
const NO_MATCH = "nothing matches this";
const maya = { id: "profile-maya", identity: { type: "profile" as const, id: "profile-maya" } };
const priya = { id: "profile-priya", identity: { type: "profile" as const, id: "profile-priya" } };
const names = { [maya.id]: "Maya Okafor", [priya.id]: "Priya Raman" };
const viewer = {
  id: "profile-vyctor",
  identity: { type: "profile" as const, id: "profile-vyctor" },
};
const rowAgents = {
  inventory: "lumen",
  cardsort: "scout",
  changelog: "lumen",
  labels: "scout",
  escalations: "relay",
  reconnect: "molty",
  badges: "lumen",
} as const;
const agentFaces = [
  { id: "main", name: "Main", emoji: "🦞" },
  { id: "lumen", name: "Lumen", emoji: "🎨" },
  { id: "scout", name: "Scout", emoji: "🔍" },
  { id: "relay", name: "Relay", emoji: "📌" },
  { id: "molty", name: "Molty", emoji: "🦞" },
];

function isoDay(timestamp: number) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function fixture(now: number) {
  const recap = (text: string) => ({ state: "current", text, updatedAt: now });
  const row = (
    person: typeof maya,
    name: keyof typeof rowAgents,
    label: string,
    ageMs: number,
    extra: Record<string, unknown> = {},
  ) => ({
    key: `agent:${rowAgents[name]}:${name}`,
    sessionId: `${name}-1`,
    kind: "direct",
    label,
    displayName: label,
    agentId: rowAgents[name],
    updatedAt: now - ageMs,
    createdActor: { type: "human" as const, ...person, label: names[person.id] },
    ...extra,
  });
  const sessions = [
    row(maya, "inventory", "Control UI page inventory and interaction patterns", 4 * 60_000, {
      hasActiveRun: true,
      activeRunIds: ["run-inventory"],
      category: "Design",
      worktree: { id: "wt-inventory", branch: "design/control-ui-inventory", repoRoot: "/repo" },
      execNode: "mac-studio",
      activitySummary: recap("Writing the Workboard inventory and its kit fixture."),
    }),
    row(maya, "cardsort", "Second card-sort round for the People navigation", 9 * 60_000, {
      hasActiveRun: true,
      activeRunIds: ["run-cardsort"],
      category: "Research",
      activitySummary: recap("Clustering 96 new card-sort results against last week's groups."),
    }),
    row(
      maya,
      "changelog",
      "Prepare the design systems changelog for the next release",
      40 * 60_000,
      {
        category: "Release",
        unread: true,
        participants: [{ identity: viewer.identity, label: "Vyctor" }],
        placement: {
          state: "active",
          providerId: "aws",
          profileId: "linux-standard",
          environmentId: "env-changelog",
          machine: { osLabel: "Ubuntu 24.04", class: "standard" },
        },
        activitySummary: {
          ...recap(
            "Drafted the changelog with 23 entries grouped by component and asked for a release decision.",
          ),
          state: "stale",
          canEnsure: true,
        },
      },
    ),
    row(maya, "labels", "Research journal: navigation labels", 2 * DAY, {
      activitySummary: recap("Clustered 212 card-sort results into five groups."),
    }),
    row(priya, "escalations", "Triage #support-escalations for the week", 2 * DAY, {
      execNode: "mac-mini-office",
      activitySummary: recap(
        "Sorted 31 escalations: 6 need a reply today and 4 are pairing failures.",
      ),
    }),
    row(priya, "reconnect", "Investigate inconsistent rows after reconnect", 2 * DAY + 3_600_000, {
      worktree: { id: "wt-reconnect", branch: "fix/activity-reconnect", repoRoot: "/repo" },
      activitySummary: recap("Reproduced duplicate rows after a Gateway restart."),
    }),
    row(priya, "badges", "Audit notification badges across sessions", 3 * DAY, {
      activitySummary: recap("Found 7 places where the unread badge and the spinner overlap."),
    }),
  ];
  const usageCreator = (
    person: typeof maya,
    joinedDaysAgo: number,
    seed: number,
    scale: number,
  ) => {
    const daily = [];
    const sessionActivity = [];
    for (let index = Math.min(joinedDaysAgo, 89); index >= 0; index -= 1) {
      const value = Math.sin(index * 0.7 + seed) + Math.sin(index * 0.23 + seed * 2);
      if (value < -0.6 || new Date(now - index * DAY).getDay() % 6 === 0) {
        continue;
      }
      const date = isoDay(now - index * DAY);
      const totalTokens = Math.round((value + 1.4) * scale);
      daily.push({ date, totalTokens });
      sessionActivity.push({ dates: [date], sessionCount: 1 + Math.round(value + 1) });
    }
    return {
      key: JSON.stringify(["profile", person.id]),
      actor: { type: "human", ...person, label: names[person.id] },
      totals: { totalTokens: daily.reduce((sum, day) => sum + day.totalTokens, 0) },
      sessionCount: sessionActivity.reduce((sum, day) => sum + day.sessionCount, 0),
      daily,
      sessionActivity,
    };
  };
  const usage = {
    updatedAt: now,
    startDate: isoDay(now - 89 * DAY),
    endDate: isoDay(now),
    sessions: [],
    totals: { totalTokens: 0 },
    aggregates: {
      messages: { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, errors: 0 },
      tools: { totalCalls: 0, uniqueTools: 0, tools: [] },
      byModel: [],
      byProvider: [],
      byAgent: [],
      byChannel: [],
      daily: [],
      byCreator: [usageCreator(maya, 400, 1, 1_100_000), usageCreator(priya, 27, 4, 260_000)],
    },
  };
  const profile = (person: typeof maya, role: string, createdDaysAgo: number) => ({
    id: person.id,
    displayName: names[person.id],
    avatarMime: null,
    mergedInto: null,
    createdAt: now - createdDaysAgo * DAY,
    updatedAt: now - DAY,
    emails: [],
    githubIdentity: null,
    hasAvatar: false,
    role,
    effectiveRole: role,
  });
  const pullRequest = (
    number: number,
    branch: string,
    title: string,
    state: "open" | "merged",
    additions: number,
    deletions: number,
  ) => ({
    number,
    owner: "openclaw",
    repo: "openclaw",
    branch,
    title,
    url: `https://github.com/openclaw/openclaw/pull/${number}`,
    state,
    additions,
    deletions,
  });
  const ready = { rateLimited: false, status: "ready" as const };
  const pullRequests: ControlUiSessionPullRequestsChanged = {
    sessions: {
      "agent:lumen:inventory": {
        ...ready,
        pullRequests: [],
        branch: {
          owner: "openclaw",
          repo: "openclaw",
          branch: "design/control-ui-inventory",
          additions: 540,
          deletions: 22,
          changedFiles: 14,
        },
      },
      "agent:lumen:changelog": {
        ...ready,
        pullRequests: [
          pullRequest(4807, "docs/changelog", "Design systems changelog", "open", 64, 19),
        ],
      },
      "agent:molty:reconnect": {
        ...ready,
        pullRequests: [
          pullRequest(
            4817,
            "fix/activity-reconnect",
            "Keep rows after reconnect",
            "merged",
            86,
            12,
          ),
        ],
      },
    },
  };
  const images: Record<string, ImageName[]> = {
    "agent:lumen:inventory": ["sky", "avatar"],
    "agent:lumen:badges": ["sky"],
  };
  return {
    sessions,
    usage,
    pullRequests,
    images,
    profiles: [profile(maya, "admin", 400), profile(priya, "member", 27)],
  };
}

type ImageName = "sky" | "avatar";

const imageFiles: Record<ImageName, { url: URL; mimeType: string }> = {
  sky: {
    url: new URL("../../../test/fixtures/media/roof-camera-sky.jpg", import.meta.url),
    mimeType: "image/jpeg",
  },
  avatar: {
    url: new URL("../../../src/gateway/fixtures/notification-avatar.webp", import.meta.url),
    mimeType: "image/webp",
  },
};

async function imageResponses(images: Record<string, ImageName[]>) {
  const data = {
    sky: (await readFile(imageFiles.sky.url)).toString("base64"),
    avatar: (await readFile(imageFiles.avatar.url)).toString("base64"),
  };
  const entries = Object.entries(images).map(([sessionKey, files]) => ({
    sessionKey,
    summaries: files.map((name) => ({
      name,
      artifact: {
        id: `${sessionKey}:${name}`,
        type: "image",
        title: `${name}.png`,
        mimeType: imageFiles[name].mimeType,
        sessionKey,
        download: { mode: "bytes" },
      },
    })),
  }));
  return {
    "artifacts.list": {
      cases: [
        ...entries.map(({ sessionKey, summaries }) => ({
          match: { sessionKey },
          response: { artifacts: summaries.map(({ artifact }) => artifact) },
        })),
        { response: { artifacts: [] } },
      ],
    },
    "artifacts.download": {
      cases: entries.flatMap(({ summaries }) =>
        summaries.map(({ name, artifact }) => ({
          match: { artifactId: artifact.id },
          response: { artifact, encoding: "base64", data: data[name] },
        })),
      ),
    },
  };
}

async function openProfile(page: Page, personId: string | null, themeMode: "light" | "dark") {
  const now = Date.now();
  const data = fixture(now);
  const listing = (personRows: typeof data.sessions, involvingProfileId?: string) => ({
    ...chatSessionListResponse(personRows),
    people: [maya, priya].map((person) =>
      Object.assign({}, person, {
        label: names[person.id],
        sessionCount: data.sessions.filter((row) => row.createdActor.id === person.id).length,
      }),
    ),
    peopleSessionCount: data.sessions.length,
    ...(involvingProfileId ? { involvingProfileId } : {}),
  });
  await page.addInitScript(
    ({ gatewayUrl, mode }) => {
      const key = `openclaw.control.settings.v1:${gatewayUrl}`;
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ gatewayUrl, themeMode: mode }));
      }
    },
    { gatewayUrl: controlUiBundledGatewayUrl(suite.server.baseUrl), mode: themeMode },
  );
  const gateway = await installMockGateway(page, {
    sessionKey: "agent:lumen:inventory",
    openclawIdEnabled: true,
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
      "artifacts.list",
      "artifacts.download",
    ],
    presenceUsers: [
      { ...viewer, name: "Vyctor", self: true },
      {
        ...maya,
        name: names[maya.id],
        platform: "macOS",
        deviceFamily: "Mac",
        onlineSince: now - 13 * 3_600_000,
        lastActivityAt: now - 60_000,
        timeZone: "Asia/Kolkata",
        watchedSessions: ["agent:lumen:inventory"],
      },
    ],
    methodResponses: {
      "sessions.list": {
        cases: [
          {
            match: { involvingProfileId: priya.id, search: NO_MATCH },
            response: { ...chatSessionListResponse([]), people: [], involvingProfileId: priya.id },
          },
          ...[maya, priya].map((person) => ({
            match: { involvingProfileId: person.id },
            response: listing(
              data.sessions.filter((row) => row.createdActor.id === person.id),
              person.id,
            ),
          })),
          { response: listing(data.sessions) },
        ],
      },
      "sessions.usage": data.usage,
      "users.list": { profiles: data.profiles },
      [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
      "agents.list": {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: agentFaces.map(({ id, name, emoji }) => ({ id, name, identity: { name, emoji } })),
      },
      "agent.identity.get": {
        cases: agentFaces.map(({ id, name, emoji }) => ({
          match: { agentId: id },
          response: { agentId: id, name, emoji },
        })),
      },
      "sessions.activitySummary.ensure": {
        sessions: [
          {
            key: "agent:lumen:changelog",
            agentId: "lumen",
            activitySummary: {
              state: "stale",
              canEnsure: true,
              text: "Drafted the changelog with 23 entries grouped by component and asked for a release decision.",
              updatedAt: now,
            },
          },
        ],
      },
      ...(await imageResponses(data.images)),
    },
  });
  const pathname = personId ? `/activity/${personId}` : "/activity";
  await page.goto(new URL(pathname.slice(1), suite.server.baseUrl).href);
  await waitForControlUiRoute(page, { pathname, routeId: "activity" });
  await page.locator(`[data-activity-session]`).first().waitFor();
  await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, data.pullRequests);
  return gateway;
}

async function settleRows(page: Page, withImages = true) {
  const activity = page.locator("openclaw-activity-page");
  await activity.locator(".activity-feed__pr").first().waitFor();
  if (withImages) {
    await activity.locator(".activity-feed__thumb img").first().waitFor();
  }
  await expect
    .poll(() =>
      activity
        .locator(".activity-feed__thumb img")
        .evaluateAll((images) =>
          images.every((image) => (image as HTMLImageElement).complete && image.clientWidth > 0),
        ),
    )
    .toBe(true);
}

async function triggerGeometry(trigger: ReturnType<Page["locator"]>) {
  return trigger.evaluate((button) => {
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    let text: DOMRect | undefined;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (node.textContent?.trim() && rect.width > 0) {
        text = rect;
      }
    }
    const icon = button.querySelector("svg")!.getBoundingClientRect();
    return {
      offset: icon.top + icon.height / 2 - (text!.top + text!.height / 2),
      gap: icon.left - text!.right - Number.parseFloat(getComputedStyle(button).columnGap),
    };
  });
}

async function expectToolbarTriggersAligned(page: Page, triggers: string[]) {
  for (const selector of triggers) {
    const geometry = await triggerGeometry(page.locator(selector).first());
    expect(Math.abs(geometry.offset), `${selector} icon center`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(geometry.gap), `${selector} gap`).toBeLessThanOrEqual(0.5);
  }
}

async function settleUsage(page: Page) {
  await page.locator(".activity-profile__curve-line").waitFor();
  await page.mouse.move(2, 2);
}

async function capture(page: Page, name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(page, page.locator("main.content"), [], {
    animations: "disabled",
  });
  await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.png);
}

suite.define(() => {
  it("returns from a profile to the filtered Activity list without reloading", () =>
    suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 540 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "dark");
        const feed = page.locator(".activity-feed__main");
        const search = page.locator(".activity-feed__toolbar .sessions-search__input");
        await page.locator(".activity-feed__period-trigger").click();
        await page.locator('[data-value="15d"]').click();
        await search.fill("design");
        const list = {
          pathname: "/activity",
          routeId: "activity",
          search: "?time=15d&q=design",
        } as const;
        await waitForControlUiRoute(page, list);
        await feed.evaluate((element) => {
          element.scrollTop = 110;
        });
        const offset = () => feed.evaluate((element) => element.scrollTop);
        await expect.poll(offset).toBe(110);
        const origin = await page.evaluate(() => performance.timeOrigin);
        const people = page.locator(".activity-feed__people-trigger");
        await people.click();
        await page.locator(`[data-activity-person="${maya.id}"]`).click();
        const back = page.locator(".activity-profile__crumb a");
        await back.waitFor();
        expect.soft(await offset()).toBe(0);
        expect.soft(await back.getAttribute("href")).toBe(list.pathname + list.search);
        const recent = { includePeople: true, search: "design" };
        await gateway.deferNext("sessions.list", recent);
        await back.press("Enter");
        await people.waitFor();
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
        await waitForControlUiRoute(page, list);
        await gateway.waitForRequest("sessions.list", { match: recent });
        await feed.locator(".activity-feed__day + .activity-feed__loading").waitFor();
        expect(await offset()).toBe(110);
        await gateway.resolveDeferred(
          "sessions.list",
          chatSessionListResponse(fixture(Date.now()).sessions),
        );
        await feed.locator('[data-activity-session="agent:scout:labels"]').waitFor();
        await expect.poll(offset).toBe(110);
        expect(await search.inputValue()).toBe("design");
        expect(await people.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.goBack();
        await back.waitFor();
        const running = { activeOnly: true, search: "design" };
        const after = await gateway.deferNext("sessions.list", running);
        await page.goForward();
        await waitForControlUiRoute(page, list);
        await gateway.waitForRequest("sessions.list", { after, match: running });
        await feed.locator('[data-activity-session="agent:scout:labels"]').waitFor();
        await expect.poll(offset).toBe(110);
        const extra = {
          key: "agent:main:older-design",
          label: "Older design project",
          kind: "direct" as const,
          updatedAt: Date.now() - 20 * DAY,
          hasActiveRun: true,
        };
        await gateway.resolveDeferred("sessions.list", chatSessionListResponse([extra]));
        await expect
          .poll(() => feed.locator(`[data-activity-session="${extra.key}"]`).count())
          .toBe(1);
      },
    ));

  it("returns from a profile without losing scroll when Recent alone is too short", () =>
    suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 540 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        const feed = page.locator(".activity-feed__main");
        const offset = () => feed.evaluate((element) => element.scrollTop);
        await feed.evaluate((element) => {
          element.scrollTop = 160;
        });
        await expect.poll(offset).toBe(160);
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${maya.id}"]`).click();
        const back = page.locator(".activity-profile__crumb a");
        await back.waitFor();
        const recent = { source: "activity", includePeople: true };
        const running = { source: "activity", activeOnly: true };
        const after = await gateway.deferNext("sessions.list", recent);
        await gateway.deferNext("sessions.list", running);
        await back.click();
        await gateway.waitForRequest("sessions.list", { after, match: recent });
        const rows = fixture(Date.now()).sessions;
        await gateway.resolveDeferred("sessions.list", chatSessionListResponse(rows.slice(-1)), {
          match: recent,
        });
        await feed.locator("[data-activity-session]").first().waitFor();
        expect.soft(await offset()).toBe(160);
        const active = rows
          .slice(0, -1)
          .map((row) => Object.assign({}, row, { hasActiveRun: true }));
        await gateway.resolveDeferred("sessions.list", chatSessionListResponse(active), {
          match: running,
        });
        await expect.poll(() => feed.locator("[data-activity-session]").count()).toBe(rows.length);
        expect(await offset()).toBe(160);
      },
    ));

  it("returns from a profile to the outer Activity scroller in landscape", () =>
    suite.withPage({ locale: "en-US", viewport: { width: 844, height: 390 } }, async ({ page }) => {
      await openProfile(page, null, "dark");
      const scroller = page.locator("main.content");
      const offset = () => scroller.evaluate((element) => element.scrollTop);
      await scroller.evaluate((element) => {
        element.scrollTop = 32;
      });
      await page.locator(".activity-feed__people-trigger").click();
      await expect.poll(offset).toBe(32);
      await page.locator(`[data-activity-person="${maya.id}"]`).click();
      const back = page.locator(".activity-profile__crumb a");
      await back.waitFor();
      expect.soft(await offset()).toBe(0);
      await back.click();
      await page.locator(".activity-feed__people-trigger").waitFor();
      await expect.poll(offset).toBe(32);
    }));

  it.each([null, maya.id])("scrolls from the bottom edge with person filter %s", (personId) =>
    suite.withPage(
      { locale: "en-US", viewport: { width: 1200, height: 600 } },
      async ({ page }) => {
        await openProfile(page, personId, "dark");
        const feed = page.locator(".activity-feed__main");
        const { width, height } = page.viewportSize()!;
        await page.mouse.move(width / 2, height - 1);
        await page.mouse.wheel(0, 160);
        await expect.poll(() => feed.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      },
    ),
  );

  it("shows Activity as a title, the search row and Running and Recent groups", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "dark");
        const activity = page.locator("openclaw-activity-page");
        expect(await activity.locator(".page-title").textContent()).toBe("Activity");
        expect(await activity.locator(".page-subtitle").isVisible()).toBe(false);
        expect(await activity.locator(".activity-feed__people-trigger").textContent()).toBe(
          "All sessions",
        );
        expect(await activity.locator(".activity-feed__period-full").textContent()).toBe(
          "Last 7 days",
        );
        expect(await activity.locator(".activity-feed__day > h3").allTextContents()).toEqual([
          "Running",
          "Recent",
        ]);
        const running = activity.locator('[data-activity-session="agent:lumen:inventory"]');
        expect(await running.locator(".session-row__spinner").count()).toBe(1);
        expect(await running.locator(".session-row__time").count()).toBe(0);
        const recent = activity.locator('[data-activity-session="agent:lumen:changelog"]');
        expect(await recent.locator(".session-row__time").count()).toBe(0);
        expect(
          await activity
            .locator('[data-activity-session="agent:scout:labels"] .session-row__time')
            .textContent(),
        ).toBe("2d");
        expect(await activity.locator('[role="tablist"], [role="tab"]').count()).toBe(0);
        await expectToolbarTriggersAligned(page, [
          ".activity-feed__people-trigger",
          ".activity-feed__period-trigger",
        ]);
        const titleBottom = (await activity.locator(".page-title").boundingBox())!;
        const searchTop = (await activity.locator(".activity-feed__search").boundingBox())!;
        expect(Math.round(searchTop.y - (titleBottom.y + titleBottom.height))).toBe(24);
        const searchStyle = (input: ReturnType<Page["locator"]>) =>
          input.evaluate((element) => {
            const style = getComputedStyle(element);
            const icon = element.parentElement!.querySelector(".sessions-search__icon")!;
            return [
              style.height,
              style.backgroundColor,
              style.borderTopColor,
              style.borderRadius,
              style.paddingInlineStart,
              style.fontSize,
              getComputedStyle(icon).width,
              element.getBoundingClientRect().width,
            ];
          });
        const activitySearch = await searchStyle(
          activity.locator(".activity-feed__search .sessions-search__input"),
        );

        await settleRows(page);
        const runningMeta = running.locator(".activity-feed__session-meta");
        expect(await runningMeta.locator(".activity-feed__branch").textContent()).toContain(
          "design/control-ui-inventory",
        );
        expect(await runningMeta.locator(".activity-feed__diff").textContent()).toMatch(/540.*22/);
        expect(await runningMeta.textContent()).toContain("mac-studio");
        expect(await runningMeta.locator(".activity-feed__files").textContent()).toBe("14 files");
        expect(
          await runningMeta.locator(".activity-feed__branch").evaluate((el) => {
            const style = getComputedStyle(el);
            return [style.borderTopWidth, style.backgroundColor, style.paddingLeft];
          }),
        ).toEqual(["0px", "rgba(0, 0, 0, 0)", "0px"]);
        const lead = running.locator(".activity-feed__lead");
        const creator = (await lead.locator(".session-owner-chip").boundingBox())!;
        const agent = (await lead.locator(".session-row__agent").boundingBox())!;
        expect(creator).toMatchObject({ width: 32, height: 32 });
        expect(agent).toMatchObject({ width: 15, height: 15 });
        expect(agent.x + agent.width - (creator.x + creator.width)).toBe(3);
        expect(agent.y + agent.height - (creator.y + creator.height)).toBe(3);
        expect(await recent.locator(".session-row__unread").count()).toBe(1);
        const note = activity.locator(
          '[data-activity-recap="agent:lumen:changelog"] .activity-feed__note',
        );
        expect(await note.textContent()).toBe("New activity since this recapRetry recap");
        const recentMeta = recent.locator(".activity-feed__session-meta");
        expect(await recentMeta.locator(".activity-feed__pr").textContent()).toContain(
          "openclaw#4807",
        );
        expect(await recentMeta.textContent()).toContain("aws · linux-standard");
        expect(await recentMeta.textContent()).toContain("Ubuntu 24.04 · standard");
        const runningRow = activity.locator(".activity-feed__session-row", {
          has: page.locator('[data-activity-session="agent:lumen:inventory"]'),
        });
        await expect.poll(() => runningRow.locator(".activity-feed__thumb img").count()).toBe(2);
        const listed = await gateway.getRequests("artifacts.list");
        expect(listed.at(-1)?.params).toMatchObject({
          messageRole: "assistant",
          type: "image",
          limit: 3,
        });
        expect(
          (await gateway.getRequests("artifacts.download")).every(
            ({ params }) => (params as { previewWidth?: number }).previewWidth === 480,
          ),
        ).toBe(true);

        const bare = activity.locator('[data-activity-session="agent:scout:labels"]');
        expect(await bare.locator(".activity-feed__session-meta").isVisible()).toBe(false);
        const gap = async (key: string, above: string) => {
          const row = activity.locator(".activity-feed__session-row", {
            has: page.locator(`[data-activity-session="${key}"]`),
          });
          const top = (await row.locator(above).boundingBox())!;
          const recap = (await row.locator(".activity-feed__recap-text").boundingBox())!;
          return Math.round(recap.y - (top.y + top.height));
        };
        expect(await gap("agent:scout:labels", ".activity-feed__session-title")).toBe(
          await gap("agent:lumen:changelog", ".activity-feed__session-meta"),
        );
        const list = await gateway.getRequests("sessions.list", { includePeople: true });
        expect(list.at(-1)?.params).toMatchObject({ activeMinutes: 10_080 });
        expect(list.at(-1)?.params).not.toHaveProperty("activityPulseBoundaries");
        await activity.locator(".activity-feed__period-trigger").click();
        await page.locator('[data-value="30d"]').click();
        await waitForControlUiRoute(page, {
          pathname: "/activity",
          routeId: "activity",
          search: "?time=30d",
        });
        await page.goto(`${suite.server.baseUrl}sessions`);
        expect(
          await searchStyle(page.locator(".sessions-controls .sessions-search__input")),
        ).toEqual(activitySearch);
        await page.goBack();
        await activity.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await waitForControlUiRoute(page, {
          pathname: `/activity/${priya.id}`,
          routeId: "activity",
        });
        expect(new URL(page.url()).search).toBe("");
      },
    ));

  for (const themeMode of ["light", "dark"] as const) {
    for (const [layout, viewport] of [
      ["desktop", { width: 1280, height: 900 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      it(`captures Activity on ${layout} in ${themeMode} mode`, () =>
        suite.withPage({ locale: "en-US", serviceWorkers: "block", viewport }, async ({ page }) => {
          await openProfile(page, null, themeMode);
          await settleRows(page, layout === "desktop");
          await page.locator(".session-row__unread").waitFor();
          await expectToolbarTriggersAligned(page, [
            ".activity-feed__people-trigger",
            ".activity-feed__period-trigger",
          ]);
          await page.mouse.move(2, 2);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          await capture(page, `activity-${layout}-${themeMode}`);
          if (layout === "desktop" && themeMode === "dark") {
            await page.locator('[data-activity-recap="agent:lumen:changelog"]').hover();
            await capture(page, "activity-desktop-dark-row-hover");
          }
        }));
    }
  }

  it("shows the person's header, usage curve, period and Running and Recent groups", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, maya.id, "dark");
        const profile = page.locator(".activity-profile");
        await expect
          .poll(() => profile.locator(".activity-profile__name").textContent())
          .toContain("Maya Okafor");
        expect(await profile.locator(".activity-profile__role").getAttribute("data-role")).toBe(
          "admin",
        );
        expect(await profile.locator(".activity-profile__manage").getAttribute("href")).toBe(
          `/access?member=${maya.id}`,
        );
        expect(await profile.locator(".activity-profile__presence-state").textContent()).toBe(
          "Online for 13h",
        );
        expect(
          await profile.locator(".activity-profile__presence-state + * + span").textContent(),
        ).toMatch(/ local$/);
        expect(await page.locator(".hub-page-header").count()).toBe(0);
        await settleUsage(page);
        const usage = await gateway.getRequests("sessions.usage");
        expect(usage.at(-1)?.params).toMatchObject({
          projection: "activity",
          creatorKey: JSON.stringify(["profile", maya.id]),
          agentScope: "all",
        });
        const summary = profile.locator(".activity-profile__usage-summary");
        await expect
          .poll(() => summary.textContent())
          .toMatch(/tokens and \d+ sessions in the last 30 days/);
        expect(await profile.locator(".activity-feed__day > h3").allTextContents()).toEqual([
          "Running",
          "Recent",
        ]);
        expect(await profile.locator(".activity-feed__session-viewing").count()).toBe(1);

        const plot = profile.locator(".activity-profile__plot");
        const box = (await plot.boundingBox())!;
        expect(Math.round(box.height)).toBe(40);
        await page.mouse.move(box.x + box.width * 0.62, box.y + box.height / 2);
        await expect
          .poll(() => profile.locator(".activity-profile__tip").textContent())
          .toMatch(/day, \w+ \d+/);
        await capture(page, `${maya.id}-desktop-dark-hover`);

        await profile.locator(".activity-feed__period-trigger").click();
        await page.locator('[data-value="7d"]').click();
        await waitForControlUiRoute(page, {
          pathname: `/activity/${maya.id}`,
          routeId: "activity",
        });
        await expect.poll(() => summary.textContent()).toMatch(/in the last 7 days$/);
        await expect.poll(() => new URL(page.url()).searchParams.get("time")).toBe("7d");
        expect(await profile.locator(".activity-profile__axis span").allTextContents()).toContain(
          "Today",
        );

        // Collapsing is the viewer's preference and applies to every profile they open.
        const toggle = profile.locator(".activity-profile__usage-toggle");
        const before = (await summary.boundingBox())!;
        await toggle.click();
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await plot.count()).toBe(0);
        const after = (await summary.boundingBox())!;
        expect([after.x, after.y]).toEqual([before.x, before.y]);
        await page.mouse.move(2, 2);
        await capture(page, `${maya.id}-desktop-dark-collapsed`);
        await page.locator(".activity-profile__crumb a").click();
        await waitForControlUiRoute(page, { pathname: "/activity", routeId: "activity" });
        await page.goto(`${suite.server.baseUrl}activity/${priya.id}`);
        await page.locator('[data-activity-identity="profile-priya"]').waitFor();
        expect(
          await page.locator(".activity-profile__usage-toggle").getAttribute("aria-expanded"),
        ).toBe("false");
        await page.locator(".activity-profile__usage-toggle").click();
        await page.locator(".activity-profile__curve-line").waitFor();
        await expect
          .poll(() => page.locator(".activity-profile__joined").textContent())
          .toMatch(/^\w+ \d+ \(joined\)$/);
        await expect
          .poll(() => page.locator(".activity-profile__usage-summary").textContent())
          .toMatch(/in the last 30 days$/);
        await page.locator(".activity-profile__usage-toggle").click();
        await expect
          .poll(() => page.locator(".activity-profile__usage-summary").textContent())
          .toMatch(/ since \w+ \d+$/);

        // Rows hover like the Sessions list and open the session from anywhere in the row.
        await page.goto(`${suite.server.baseUrl}activity/${maya.id}`);
        const row = page.locator(".activity-feed__session-row").first();
        const recap = row.locator(".activity-feed__recap");
        await recap.hover();
        await expect
          .poll(() =>
            row.evaluate((element) => getComputedStyle(element, "::before").backgroundColor),
          )
          .not.toBe("rgba(0, 0, 0, 0)");
        expect(
          await row.evaluate(
            (element) =>
              getComputedStyle(element).cursor ===
              getComputedStyle(element).getPropertyValue("--cursor-action").trim(),
          ),
        ).toBe(true);
        await capture(page, `${maya.id}-desktop-dark-row-hover`);
        await recap.click();
        await expect.poll(() => new URL(page.url()).pathname).not.toContain("/activity");
      },
    ));

  for (const themeMode of ["light", "dark"] as const) {
    for (const [layout, viewport] of [
      ["desktop", { width: 1280, height: 900 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      for (const person of [maya, priya]) {
        it(`captures ${person.id} on ${layout} in ${themeMode} mode`, () =>
          suite.withPage(
            { locale: "en-US", serviceWorkers: "block", viewport },
            async ({ page }) => {
              await openProfile(page, person.id, themeMode);
              await settleRows(page, layout === "desktop");
              if (person === maya) {
                await page.locator(".session-row__unread").waitFor();
              }
              await settleUsage(page);
              await expectToolbarTriggersAligned(page, [".activity-feed__period-trigger"]);
              const profile = page.locator(".activity-profile");
              const offsets = await profile.evaluate((container) => {
                const center = container.getBoundingClientRect().left + container.clientWidth / 2;
                return Array.from(
                  container.querySelectorAll(
                    ".activity-profile__crumb, .activity-profile__header, .activity-profile__usage, .activity-profile__toolbar, .activity-feed__day",
                  ),
                  (section) => {
                    const { left, width } = section.getBoundingClientRect();
                    return Math.abs(left + width / 2 - center);
                  },
                );
              });
              expect(Math.max(...offsets)).toBeLessThanOrEqual(0.5);
              if (layout === "phone") {
                expect(
                  Math.round((await page.locator(".activity-profile__plot").boundingBox())!.height),
                ).toBe(32);
              }
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              ).toBe(true);
              await capture(page, `${person.id}-${layout}-${themeMode}`);
              if (person === maya) {
                await page.locator(".activity-profile__usage-toggle").click();
                await page.mouse.move(2, 2);
                await capture(page, `${person.id}-${layout}-${themeMode}-collapsed`);
              }
            },
          ));
      }
    }
  }

  it("names the offline profile in search when a direct link has no matching chats", () =>
    suite.withPage({ locale: "en-US", viewport: { width: 400, height: 900 } }, async ({ page }) => {
      await openProfile(page, priya.id, "light");
      await page.goto(
        `${suite.server.baseUrl}activity/${priya.id}?type=automations&q=${encodeURIComponent(NO_MATCH)}`,
      );
      const profile = page.locator(".activity-profile");
      await profile.locator(".activity-feed__empty").waitFor();
      await expect
        .poll(() => profile.locator(".activity-profile__label").textContent())
        .toBe(names[priya.id]);
      await expect
        .poll(() => profile.getByRole("searchbox").getAttribute("aria-label"))
        .toContain(names[priya.id]);
      await capture(page, "offline-no-chats");
    }));

  it("keeps the profile, its search and usage while a search matches nothing", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, priya.id, "light");
        await settleUsage(page);
        const usageReads = (await gateway.getRequests("sessions.usage")).length;
        const search = page.locator(".activity-profile .sessions-search__input");
        await search.click();
        await search.pressSequentially(NO_MATCH);
        await page.getByRole("status").filter({ hasText: "No sessions" }).waitFor();
        expect(await search.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await search.inputValue()).toBe(NO_MATCH);
        expect(await page.locator(`[data-activity-identity="${priya.id}"]`).count()).toBe(1);
        expect(await page.locator(".activity-profile__curve-line").count()).toBe(1);
        expect(await page.locator(".activity-feed__not-found").count()).toBe(0);
        expect((await gateway.getRequests("sessions.usage")).length).toBe(usageReads);
        await search.fill("");
        await page.locator("[data-activity-session]").first().waitFor();
      },
    ));

  it("recovers a partial report with one creator-filtered overview", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        await gateway.deferNext("sessions.usage");
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await gateway.waitForRequest("sessions.usage");
        const { usage } = fixture(Date.now());
        await gateway.resolveDeferred("sessions.usage", {
          ...usage,
          partial: { reason: "time-budget", message: "Incomplete usage" },
          aggregates: { ...usage.aggregates, byCreator: [] },
        });
        const summary = page.locator(".activity-profile__usage-summary");
        await expect.poll(() => summary.textContent()).toMatch(/[1-9][\d.,]*[KMB]? tokens/i);
        const reads = await gateway.getRequests("sessions.usage");
        expect(reads).toHaveLength(2);
        expect(reads[0]?.params).toMatchObject({ projection: "activity" });
        expect(reads.at(-1)?.params).toMatchObject({
          projection: "overview",
          creatorKey: JSON.stringify(["profile", priya.id]),
        });
        await page.locator(".activity-profile__curve-line").waitFor();
      },
    ));

  it("starts the profile color at the bottom edge of the macOS title bar", () =>
    suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await installNativeWebChrome(page);
        await openProfile(page, maya.id, "light");
        const top = async (selector: string) => (await page.locator(selector).boundingBox())!.y;
        await expect.poll(() => top(".activity-profile__wash")).toBe(40);
        expect(await top(".activity-profile__crumb a")).toBeGreaterThanOrEqual(40);
      },
    ));

  it("aligns Activity search and session groups with the person profile", () =>
    suite.withPage(
      { locale: "en-US", viewport: { width: 1500, height: 900 } },
      async ({ page }) => {
        await openProfile(page, null, "dark");
        const edges = (selector: string) =>
          page
            .locator(selector)
            .first()
            .evaluate((element) => {
              const { left, right } = element.getBoundingClientRect();
              return [left, right];
            });
        const toolbar = await edges(".activity-feed__toolbar");
        const group = await edges(".activity-feed__day");
        expect((await edges(".hub-page-header .page-title"))[0]).toBe(toolbar[0]);
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await settleUsage(page);
        const profile = await edges(".activity-profile__usage");
        expect(profile[1]! - profile[0]!).toBe(840);
        expect(toolbar).toEqual(profile);
        expect(group).toEqual(profile);
        const plot = page.locator(".activity-profile__plot");
        const box = (await plot.boundingBox())!;
        const joined = page.locator(".activity-profile__joined");
        expect((await joined.boundingBox())!.x).toBe(profile[0]);
        const line = plot.locator(".activity-profile__curve-line");
        const firstX = await line.evaluate((element) => {
          if (!(element instanceof SVGPathElement)) {
            throw new Error("Expected a usage curve");
          }
          return element.getPointAtLength(0).matrixTransform(element.getScreenCTM()!).x;
        });
        expect(firstX).toBe(profile[0]);
        expect(await plot.locator("svg").evaluate((svg) => getComputedStyle(svg).maskImage)).toBe(
          "none",
        );
        await page.mouse.move(box.x + 1, box.y + box.height / 2);
        const date = new Date(Date.now() - 27 * DAY);
        const fullDate = (day: Date) =>
          day.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
        const tip = plot.locator(".activity-profile__tip b");
        await expect.poll(() => tip.textContent()).toBe(fullDate(date));
        await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2);
        await expect.poll(() => tip.textContent()).toBe(fullDate(new Date()));
      },
    ));

  it("keeps a person's search in place and shows sessions before usage arrives", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 400, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        const match = { involvingProfileId: priya.id, includePeople: true };
        await gateway.deferNext("sessions.list", match);
        await gateway.deferNext("sessions.usage");
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await gateway.waitForRequest("sessions.list", { match });
        const profile = page.locator(".activity-profile");
        await profile.locator(".activity-profile__toolbar + .activity-feed__loading").waitFor();
        const search = profile.getByRole("searchbox");
        const searchTop = () => search.evaluate((input) => input.getBoundingClientRect().top);
        const initial = await searchTop();
        const data = fixture(Date.now());
        await gateway.resolveDeferred("sessions.list", {
          ...chatSessionListResponse(
            data.sessions.filter((row) => row.createdActor.id === priya.id),
          ),
          involvingProfileId: priya.id,
        });
        await gateway.waitForRequest("sessions.usage");
        await profile.locator("[data-activity-session]").first().waitFor();
        expect(await profile.locator(".activity-profile__curve").count()).toBe(0);
        const placeholder = profile.locator(".activity-profile__plot svg[aria-hidden=true]");
        expect(await placeholder.isVisible()).toBe(true);
        expect(await searchTop()).toBe(initial);
        await gateway.resolveDeferred("sessions.usage", data.usage);
        await settleUsage(page);
        expect(await searchTop()).toBe(initial);
        const plot = (await profile.locator(".activity-profile__plot").boundingBox())!;
        const dates = await profile
          .locator(".activity-profile__axis span:visible")
          .evaluateAll((labels) =>
            labels
              .map((label) => {
                const { left, right, top, bottom } = label.getBoundingClientRect();
                return { left, right, top, bottom, text: label.textContent };
              })
              .toSorted((a, b) => a.left - b.left),
          );
        expect(dates[0]?.text).toMatch(/^\w+ \d+ \(joined\)$/);
        expect(dates.at(-1)?.text).toBe("Today");
        expect(dates[0]!.left).toBeGreaterThanOrEqual(plot.x);
        expect(dates.at(-1)!.right).toBeLessThanOrEqual(plot.x + plot.width);
        expect(dates[0]!.top).toBeGreaterThan(plot.y + plot.height);
        for (const [i, date] of dates.entries()) {
          expect(date.bottom).toBe(dates[0]!.bottom);
          if (i > 0) {
            expect(date.left - dates[i - 1]!.right).toBeGreaterThanOrEqual(6);
          }
        }
      },
    ));

  it.each([
    { code: "UNAVAILABLE", message: "busy" },
    { code: "FORBIDDEN", message: "not permitted" },
    {
      code: "INVALID_REQUEST",
      message: "invalid sessions.usage params: at /projection: must be equal to constant",
    },
    {
      code: "INVALID_REQUEST",
      message: "invalid sessions.usage params: at /startDate: invalid date",
    },
  ])("requires a manual retry after $message without leaving the profile", (error) =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        await gateway.deferNext("sessions.usage");
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await gateway.waitForRequest("sessions.usage");
        await gateway.rejectDeferred("sessions.usage", error);
        const failed = page.locator(".activity-profile__usage-failed");
        await failed.waitFor();
        expect(await failed.textContent()).toContain("Usage unavailable");
        expect(await page.locator(".activity-profile__plot svg").count()).toBe(0);
        const reads = (await gateway.getRequests("sessions.usage")).length;
        expect(reads).toBe(1);
        await failed.getByRole("button", { name: "Retry" }).click();
        await gateway.waitForRequest("sessions.usage", { after: reads });
        await page.locator(".activity-profile__curve-line").waitFor();
        expect(await page.locator("[data-activity-session]").count()).toBeGreaterThan(0);
      },
    ),
  );

  it("shows partial usage immediately, updates past three ticks, and stops when stalled", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const { usage } = fixture(Date.now());
        const reply = (id: string, tokens: number, sessions: number, pendingFiles: number) => ({
          ...usage,
          aggregates: {
            ...usage.aggregates,
            byCreator: usage.aggregates.byCreator!.map((row) =>
              row.actor?.identity?.id === id
                ? Object.assign({}, row, {
                    daily: [{ date: usage.endDate, totalTokens: tokens }],
                    sessionActivity: [{ dates: [usage.endDate], sessionCount: sessions }],
                  })
                : row,
            ),
          },
          cacheStatus: {
            status: pendingFiles > 0 ? "refreshing" : "fresh",
            cachedFiles: 10 - pendingFiles,
            pendingFiles,
            staleFiles: 0,
          },
        });
        const gateway = await openProfile(page, null, "light");
        await page.clock.install();
        await gateway.setMethodResponse("sessions.usage", reply(priya.id, 484_500, 4, 4));
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await page.locator(".activity-profile__curve-line").waitFor();
        const summary = page.locator(".activity-profile__usage-summary");
        const status = page.locator(".activity-profile__usage-status");
        await expect.poll(() => summary.textContent()).toContain("484.5k tokens");
        await expect.poll(() => status.textContent()).toContain("Updating…");
        expect(await gateway.getRequests("sessions.usage")).toHaveLength(1);
        for (let step = 1; step <= 4; step += 1) {
          await gateway.setMethodResponse(
            "sessions.usage",
            reply(priya.id, 484_500 + step * 7_500, 4 + step, 4 - step),
          );
          await page.clock.runFor(5_000);
          await gateway.waitForRequest("sessions.usage", { after: step });
        }
        await expect.poll(() => summary.textContent()).toContain("514.5k tokens");
        await expect.poll(() => status.count()).toBe(0);
        await page.locator(".activity-profile__crumb a").click();
        await gateway.setMethodResponse("sessions.usage", reply(maya.id, 120_000, 3, 1));
        const beforeStalled = (await gateway.getRequests("sessions.usage")).length;
        await page.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${maya.id}"]`).click();
        await expect.poll(() => summary.textContent()).toContain("120k tokens");
        await status.waitFor();
        const whileUpdating = await summary.boundingBox();
        for (let tick = 1; tick <= 2; tick += 1) {
          await page.clock.runFor(5_000);
          await gateway.waitForRequest("sessions.usage", { after: beforeStalled + tick });
        }
        await expect.poll(() => status.count()).toBe(0);
        expect(await summary.boundingBox()).toEqual(whileUpdating);
        const stopped = (await gateway.getRequests("sessions.usage")).length;
        await page.clock.runFor(10_000);
        expect(await gateway.getRequests("sessions.usage")).toHaveLength(stopped);
      },
    ));

  async function resetWithPendingThumbnails(
    page: Page,
    gateway: Awaited<ReturnType<typeof openProfile>>,
    key: string,
  ) {
    const match = { sessionKey: key };
    const after = (await gateway.getRequests("artifacts.list", match)).length;
    await gateway.deferNext("artifacts.list", match);
    await gateway.deferNext("artifacts.download", { artifactId: `${key}:sky` });
    const sessions = fixture(Date.now()).sessions.map((entry) =>
      entry.key === key ? Object.assign({}, entry, { sessionId: "inventory-2" }) : entry,
    );
    await gateway.setMethodResponse("sessions.list", chatSessionListResponse(sessions));
    await gateway.emitGatewayEvent("sessions.changed", {
      agentId: "lumen",
      reason: "reset",
      sessionKey: key,
    });
    await gateway.waitForRequest("artifacts.list", { match, after });
    const rows = page.locator(".activity-feed__session-row");
    const row = rows.filter({ has: page.locator(`[data-activity-session="${key}"]`) });
    const nextIndex = await rows.evaluateAll(
      (nodes, sessionKey) =>
        nodes.findIndex((node) => node.querySelector(`[data-activity-session="${sessionKey}"]`)) +
        1,
      key,
    );
    return { rows, row, next: rows.nth(nextIndex) };
  }

  it("keeps rows below still once a visible row's images are listed", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        await settleRows(page);
        const key = "agent:lumen:inventory";
        const initial = page.locator(`[data-activity-session="${key}"]`);
        await expect
          .poll(() =>
            page
              .locator(".activity-feed__session-row", { has: initial })
              .locator(".activity-feed__thumb img")
              .count(),
          )
          .toBe(2);
        const { rows, row, next } = await resetWithPendingThumbnails(page, gateway, key);
        await expect.poll(() => row.locator(".activity-feed__thumb").count()).toBe(0);
        const beforeList = (await next.boundingBox())?.y;
        await gateway.resolveDeferred("artifacts.list");
        await expect.poll(() => row.locator(".activity-feed__thumb").count()).toBe(2);
        await expect.poll(() => row.locator(".activity-feed__thumb img").count()).toBe(1);
        const afterList = (await next.boundingBox())?.y;
        await captureUiProof(suite, page, "thumbnails", "pending.png");
        await gateway.resolveDeferred("artifacts.download");
        await expect.poll(() => row.locator(".activity-feed__thumb img").count()).toBe(2);
        const afterDownload = (await next.boundingBox())?.y;
        await captureUiProof(suite, page, "thumbnails", "loaded.png");
        console.info(
          `[activity-thumbnail-geometry] ${JSON.stringify({ beforeList, afterList, afterDownload })}`,
        );
        expect(afterDownload).toBe(afterList);
        const heights = await rows
          .filter({ hasNot: page.locator(".activity-feed__thumb") })
          .locator(".activity-feed__images")
          .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
        expect(heights.length).toBeGreaterThan(0);
        expect(heights.every((height) => height === 0)).toBe(true);
      },
    ));

  it("keeps the row below still from listing through a failed only thumbnail", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        await settleRows(page);
        const key = "agent:lumen:inventory";
        await gateway.setMethodResponse("artifacts.list", {
          artifacts: [
            {
              id: `${key}:sky`,
              type: "image",
              title: "sky.png",
              mimeType: imageFiles.sky.mimeType,
              sessionKey: key,
              download: { mode: "bytes" },
            },
          ],
        });
        const { row, next } = await resetWithPendingThumbnails(page, gateway, key);
        await expect.poll(() => row.locator(".activity-feed__thumb").count()).toBe(0);
        const beforeList = (await next.boundingBox())?.y;
        await gateway.resolveDeferred("artifacts.list");
        const strip = row.locator(".activity-feed__thumbs");
        await expect.poll(() => strip.getAttribute("aria-busy")).toBe("true");
        const afterList = (await next.boundingBox())?.y;
        await gateway.rejectDeferred("artifacts.download", {
          code: "UNAVAILABLE",
          message: "Thumbnail unavailable",
        });
        await expect.poll(() => strip.getAttribute("aria-busy")).toBe("false");
        const afterFailure = (await next.boundingBox())?.y;
        await captureUiProof(suite, page, "thumbnails", "failed.png");
        console.info(
          `[activity-thumbnail-failure-geometry] ${JSON.stringify({ beforeList, afterList, afterFailure })}`,
        );
        expect(afterFailure).toBe(afterList);
        expect(await row.locator(".activity-feed__thumb").count()).toBe(1);
        expect(await row.locator(".activity-feed__thumb[data-failed] svg").count()).toBe(1);
        expect(await row.locator(".activity-feed__thumb img").count()).toBe(0);
      },
    ));

  it("reads managed images as the bounded thumbnail rendition with the granted ticket", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const key = "agent:lumen:badges";
        const managedId = "artifact_managed_image_badge";
        const fullUrl = `/api/chat/media/outgoing/${encodeURIComponent(key)}/badge-attachment/full?mediaTicket=ticket-1`;
        const media: string[] = [];
        const sky = await readFile(imageFiles.sky.url);
        await page.route("**/api/chat/media/outgoing/**", async (route) => {
          const url = new URL(route.request().url());
          media.push(url.pathname + url.search);
          await route.fulfill({ status: 200, contentType: "image/jpeg", body: sky });
        });
        const gateway = await openProfile(page, null, "light");
        await settleRows(page);
        const artifact = {
          id: managedId,
          type: "image",
          title: "badge.jpg",
          mimeType: "image/jpeg",
          sessionKey: key,
          download: { mode: "url" },
        };
        await gateway.setMethodResponse("artifacts.list", { artifacts: [artifact] });
        await gateway.setMethodResponse("artifacts.download", { artifact, url: fullUrl });
        const sessions = fixture(Date.now()).sessions.map((entry) =>
          entry.key === key ? Object.assign({}, entry, { sessionId: "badges-2" }) : entry,
        );
        await gateway.setMethodResponse("sessions.list", chatSessionListResponse(sessions));
        await gateway.emitGatewayEvent("sessions.changed", {
          agentId: "lumen",
          reason: "reset",
          sessionKey: key,
        });
        const row = page.locator(".activity-feed__session-row", {
          has: page.locator(`[data-activity-session="${key}"]`),
        });
        const image = row.locator(".activity-feed__thumb img");
        await expect.poll(() => media.length).toBeGreaterThan(0);
        await expect
          .poll(() =>
            image.evaluateAll((images) =>
              images.map((node) => (node as HTMLImageElement).naturalWidth > 0),
            ),
          )
          .toEqual([true]);
        const downloads = await gateway.getRequests("artifacts.download", {
          artifactId: managedId,
        });
        expect(downloads.length).toBe(1);
        console.info(`[activity-managed-rendition] ${JSON.stringify(media)}`);
        expect(media).toEqual([
          `/api/chat/media/outgoing/${encodeURIComponent(key)}/badge-attachment/thumbnail?mediaTicket=ticket-1&v=5&width=480`,
        ]);
      },
    ));

  it("reads a row's thumbnails before it scrolls into view", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 420 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        const badges = page.locator(".activity-feed__session-row", {
          has: page.locator('[data-activity-session$=":badges"]'),
        });
        const sessionKey = await badges
          .locator("[data-activity-session]")
          .getAttribute("data-activity-session");
        const reads = async () =>
          (await gateway.getRequests("artifacts.list", { sessionKey: sessionKey ?? "" })).length;
        expect(await reads()).toBe(0);
        const scroller = page.locator(".activity-feed__main");
        await scroller.evaluate((element, key) => {
          const row = element.querySelector(`[data-activity-session="${key}"]`)!;
          const bottom = element.getBoundingClientRect().bottom;
          element.scrollTop += row.getBoundingClientRect().top - (bottom + 120);
        }, sessionKey);
        await expect.poll(reads).toBe(1);
        await expect.poll(() => badges.locator(".activity-feed__thumb img").count()).toBe(1);
        const viewportBottom = await scroller.evaluate(
          (element) => element.getBoundingClientRect().bottom,
        );
        expect((await badges.boundingBox())!.y).toBeGreaterThanOrEqual(viewportBottom);
      },
    ));

  it("reads a retained row's thumbnails after a reconnect when it was first seen offline", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 420 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        const badges = page.locator(".activity-feed__session-row", {
          has: page.locator('[data-activity-session$=":badges"]'),
        });
        const sessionKey = await badges
          .locator("[data-activity-session]")
          .getAttribute("data-activity-session");
        const reads = async () =>
          (await gateway.getRequests("artifacts.list", { sessionKey: sessionKey ?? "" })).length;
        expect(await reads()).toBe(0);
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        await badges.scrollIntoViewIfNeeded();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, 300);
            }),
        );
        expect(await reads()).toBe(0);
        const mounted = await badges.locator(".activity-feed__images").elementHandle();
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expect.poll(reads).toBe(1);
        await expect.poll(() => badges.locator(".activity-feed__thumb img").count()).toBe(1);
        expect(await mounted?.evaluate((node) => node.isConnected)).toBe(true);
      },
    ));

  it("replaces a row's thumbnails when its session is reset under the same key", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "light");
        await settleRows(page);
        const key = "agent:lumen:inventory";
        const row = page.locator(".activity-feed__session-row", {
          has: page.locator(`[data-activity-session="${key}"]`),
        });
        await expect.poll(() => row.locator(".activity-feed__thumb img").count()).toBe(2);
        const reads = (await gateway.getRequests("artifacts.list", { sessionKey: key })).length;
        await gateway.setMethodResponse("artifacts.list", { artifacts: [] });
        const now = Date.now();
        const sessions = fixture(now).sessions.map((entry) =>
          entry.key === key
            ? Object.assign({}, entry, { sessionId: "inventory-2", updatedAt: now })
            : entry,
        );
        await gateway.setMethodResponse("sessions.list", chatSessionListResponse(sessions));
        await gateway.emitGatewayEvent("sessions.changed", {
          agentId: "lumen",
          reason: "reset",
          sessionKey: key,
        });
        await expect
          .poll(
            async () => (await gateway.getRequests("artifacts.list", { sessionKey: key })).length,
          )
          .toBeGreaterThan(reads);
        await expect.poll(() => row.locator(".activity-feed__thumb").count()).toBe(0);
      },
    ));
});
