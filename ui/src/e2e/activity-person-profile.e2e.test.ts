import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledGatewayUrl,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Activity person profile",
  startServerBeforeBrowser: true,
});

const DAY = 86_400_000;
const maya = { id: "profile-maya", identity: { type: "profile" as const, id: "profile-maya" } };
const priya = { id: "profile-priya", identity: { type: "profile" as const, id: "profile-priya" } };
const names = { [maya.id]: "Maya Okafor", [priya.id]: "Priya Raman" };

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
    name: string,
    label: string,
    ageMs: number,
    extra: Record<string, unknown> = {},
  ) => ({
    key: `agent:main:${name}`,
    kind: "direct",
    label,
    displayName: label,
    agentId: "main",
    updatedAt: now - ageMs,
    createdActor: { type: "human" as const, ...person, label: names[person.id] },
    ...extra,
  });
  const sessions = [
    row(maya, "inventory", "Control UI page inventory and interaction patterns", 4 * 60_000, {
      hasActiveRun: true,
      activeRunIds: ["run-inventory"],
      activitySummary: recap("Writing the Workboard inventory and its kit fixture."),
    }),
    row(
      maya,
      "changelog",
      "Prepare the design systems changelog for the next release",
      40 * 60_000,
      {
        activitySummary: recap(
          "Drafted the changelog with 23 entries grouped by component and asked for a release decision.",
        ),
      },
    ),
    row(maya, "labels", "Research journal: navigation labels", 2 * DAY, {
      activitySummary: recap("Clustered 212 card-sort results into five groups."),
    }),
    row(priya, "escalations", "Triage #support-escalations for the week", 2 * DAY, {
      activitySummary: recap(
        "Sorted 31 escalations: 6 need a reply today and 4 are pairing failures.",
      ),
    }),
    row(priya, "reconnect", "Investigate inconsistent rows after reconnect", 2 * DAY + 3_600_000, {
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
      byCreator: [usageCreator(maya, 400, 1, 1_100_000), usageCreator(priya, 19, 4, 260_000)],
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
  return {
    sessions,
    usage,
    profiles: [profile(maya, "admin", 400), profile(priya, "member", 19)],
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
    sessionKey: "agent:main:inventory",
    openclawIdEnabled: true,
    presenceUsers: [
      {
        ...maya,
        name: names[maya.id],
        platform: "macOS",
        deviceFamily: "Mac",
        watchedSessions: ["agent:main:inventory"],
      },
    ],
    methodResponses: {
      "sessions.list": {
        cases: [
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
    },
  });
  const pathname = personId ? `/activity/${personId}` : "/activity";
  await page.goto(new URL(pathname.slice(1), suite.server.baseUrl).href);
  await waitForControlUiRoute(page, { pathname, routeId: "activity" });
  await page.locator(`[data-activity-session]`).first().waitFor();
  return gateway;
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
  it("shows Activity as a title, the search row and Running and Recent groups", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await openProfile(page, null, "dark");
        const activity = page.locator("openclaw-activity-page");
        expect(await activity.locator(".page-title").textContent()).toBe("Activity");
        expect(await activity.locator(".page-subtitle").isVisible()).toBe(false);
        expect(await activity.locator(".activity-pulse").count()).toBe(0);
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
        const running = activity.locator('[data-activity-session="agent:main:inventory"]');
        expect(await running.locator(".session-row__spinner").count()).toBe(1);
        expect(await running.locator(".session-row__time").count()).toBe(0);
        const recent = activity.locator('[data-activity-session="agent:main:changelog"]');
        expect(await recent.locator(".session-row__time").textContent()).toBe("40m");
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
        await activity.locator(".activity-feed__people-trigger").click();
        await page.locator(`[data-activity-person="${priya.id}"]`).click();
        await waitForControlUiRoute(page, {
          pathname: `/activity/${priya.id}`,
          routeId: "activity",
        });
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
          await page.mouse.move(2, 2);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          await capture(page, `activity-${layout}-${themeMode}`);
          if (layout === "desktop" && themeMode === "dark") {
            await page.locator('[data-activity-recap="agent:main:changelog"]').hover();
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
          "Online",
        );
        expect(await page.locator(".hub-page-header").count()).toBe(0);
        await settleUsage(page);
        const usage = await gateway.getRequests("sessions.usage");
        expect(usage.at(-1)?.params).toMatchObject({
          projection: "overview",
          limit: 1,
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
          .toMatch(/^Joined \w+ \d+$/);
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
        expect(await row.evaluate((element) => getComputedStyle(element).cursor)).toBe("pointer");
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
              await settleUsage(page);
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
});
