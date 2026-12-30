import path from "node:path";
import type { ElementHandle, Page } from "playwright";
import { expect, it } from "vitest";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  pauseVirtualClock,
  waitForControlUiRoute,
  type MockGatewayControls,
  type MockGatewayRequest,
} from "../test-helpers/control-ui-e2e.ts";
import { expectCount, expectText, setVisibility } from "./activity-assertions.test-support.ts";
import {
  captureUiProof,
  chatSessionListResponse,
  installMockGateway,
  requireRecord,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity session refresh lifecycle" });
const historyRow = (key: string, label: string) => ({
  key,
  kind: "direct",
  label,
  updatedAt: Date.now(),
});
const historyList = (key: string, label: string) =>
  chatSessionListResponse([historyRow(key, label)]);
async function openHistory(page: Page, key: string, label: string) {
  const gateway = await installMockGateway(page, {
    sessionKey: key,
    methodResponses: { "sessions.list": historyList(key, label) },
  });
  await page.goto(`${suite.server.baseUrl}activity`);
  await waitForControlUiRoute(page, { routeId: "activity", search: "" });
  const row = page.locator(`[data-activity-session="${key}"]`);
  await expectText(row).toContain(label);
  return { gateway, row };
}

function titleSearchControls(page: Page) {
  const field = page.locator(".activity-feed__search input");
  const expectBookmark = async (search: string, value: string, pathname = "/openclaw/activity") => {
    await waitForControlUiRoute(page, {
      routeId: "activity",
      pathname,
      search,
    });
    await expect.poll(() => field.inputValue()).toBe(value);
  };
  const expectIds = async (keys: string[]) => {
    const visible = page.locator("[data-activity-session]");
    await expect
      .poll(() =>
        visible.evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-activity-session")),
        ),
      )
      .toEqual(keys);
  };
  return { expectBookmark, expectIds, field };
}

async function openTitleSearch(page: Page) {
  const rows = [
    historyRow("agent:main:spaced-title", "A B"),
    historyRow("agent:main:interior-title", "string"),
  ];
  const gateway = await installMockGateway(
    page,
    { basePath: "/openclaw" },
    {
      requestHandlers: {
        "sessions.list": (params) => {
          const { search = "" } = requireRecord(params);
          return chatSessionListResponse(
            rows.filter((row) => typeof search === "string" && row.label.includes(search)),
          );
        },
      },
    },
  );
  await page.goto(`${suite.server.baseUrl}openclaw/activity`);
  return { ...titleSearchControls(page), gateway };
}

suite.define(() => {
  it("keeps Activity search reachable on a zoomed phone", async () => {
    await suite.withPage(
      { viewport: { width: 160, height: 320 }, hasTouch: true, locale: "en-US" },
      async ({ page }) => {
        await openHistory(page, "agent:main:north", "North");
        const { field } = titleSearchControls(page);
        await field.tap({ timeout: 3000 });
        await expect
          .poll(() => field.evaluate((input) => input === document.activeElement))
          .toBe(true);
        await page.keyboard.type("North");
        await expect.poll(() => field.inputValue()).toBe("North");
      },
    );
  });

  it("offers a Running retry when only the running read fails and recovers the old run", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", locale: "en-US" },
      async ({ page }) => {
        const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60_000;
        const migration = {
          ...historyRow("agent:main:week-long-migration", "Week-long migration"),
          lastActivityAt: eightDaysAgo,
          updatedAt: eightDaysAgo,
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["migration-run"],
        };
        const state = { runningFails: true, running: [migration] };
        const gateway = await installMockGateway(
          page,
          {},
          {
            requestHandlers: {
              "sessions.list": (params) =>
                requireRecord(params).activeOnly !== true
                  ? chatSessionListResponse([])
                  : state.runningFails
                    ? { __mockError: { code: "UNAVAILABLE", message: "Request timed out" } }
                    : chatSessionListResponse(state.running),
            },
          },
        );
        const runningReads = async () =>
          (await gateway.getRequests("sessions.list", { activeOnly: true })).length;
        await page.goto(`${suite.server.baseUrl}activity`);
        await waitForControlUiRoute(page, { routeId: "activity", search: "" });
        const note = page.locator("[data-activity-running-unavailable]");
        const retry = note.getByRole("button", { name: "Retry running sessions" });
        const historyReads = async () =>
          (await gateway.getRequests("sessions.list", { includePeople: true })).length;
        await expectText(note.getByRole("alert")).toBe("Running sessions unavailable");
        expect(await page.locator(".activity-feed__empty").count()).toBe(0);
        expect(await page.locator(".activity-feed__feedback [role='alert']").count()).toBe(0);
        await captureUiProof(suite, page, "running-unavailable", "failed.png");

        const history = await historyReads();
        let before = await runningReads();
        await retry.click();
        await expect.poll(runningReads).toBe(before + 1);
        await expect.poll(() => retry.isEnabled()).toBe(true);
        await expectText(note.getByRole("alert")).toBe("Running sessions unavailable");
        expect(await historyReads()).toBe(history);

        state.runningFails = false;
        before = await runningReads();
        await retry.click();
        await expect.poll(runningReads).toBe(before + 1);
        const row = page.locator(`[data-activity-session="${migration.key}"]`);
        await expectCount(row).toBe(1);
        expect(
          await row.locator(".session-row__state").getByRole("img", { name: "Running" }).count(),
        ).toBe(1);
        await expectCount(note).toBe(0);
        expect(await historyReads()).toBe(history);
        await captureUiProof(suite, page, "running-unavailable", "recovered.png");

        state.runningFails = true;
        await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
        await expect.poll(historyReads, { timeout: 15_000 }).toBeGreaterThan(history);
        await expectText(note.getByRole("alert")).toBe("Running sessions unavailable");
        expect(await row.count()).toBe(1);
        await captureUiProof(suite, page, "running-unavailable", "known-run-kept.png");
        const afterRefresh = await historyReads();
        before = await runningReads();
        await retry.click();
        await expect.poll(runningReads).toBe(before + 1);
        await expect.poll(() => retry.isEnabled()).toBe(true);
        await expectCount(note.getByRole("alert")).toBe(1);
        expect(await row.count()).toBe(1);

        state.runningFails = false;
        state.running = [];
        before = await runningReads();
        await retry.click();
        await expect.poll(runningReads).toBe(before + 1);
        await expectCount(row).toBe(0);
        await expectCount(note).toBe(0);
        await expectText(page.locator(".activity-feed__empty")).toBe(
          "No sessions in the last 7 days. Choose a longer period to see older sessions.",
        );
        expect(await historyReads()).toBe(afterRefresh);
      },
    );
  });

  it("shows Running while Recent is pending or failed and keeps a known run through reconnect", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", locale: "en-US" },
      async ({ page }) => {
        const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60_000;
        const migration = {
          ...historyRow("agent:main:week-long-migration", "Week-long migration"),
          lastActivityAt: eightDaysAgo,
          updatedAt: eightDaysAgo,
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["migration-run"],
        };
        const notes = {
          ...historyRow("agent:main:release-notes", "Release notes"),
          status: "done",
        };
        const gate = () => {
          let open!: (value: unknown) => void;
          const promise = new Promise<unknown>((resolve) => {
            open = resolve;
          });
          return { promise, open };
        };
        const state = {
          history: gate(),
          running: null as ReturnType<typeof gate> | null,
          active: [
            migration,
            ...Array.from({ length: 15 }, (_, index) => ({
              ...migration,
              key: `agent:main:running-${index}`,
              label: `Running session ${index + 1}`,
            })),
          ],
        };
        const gateway = await installMockGateway(
          page,
          {},
          {
            requestHandlers: {
              "sessions.list": async (params) =>
                requireRecord(params).activeOnly === true
                  ? state.running
                    ? await state.running.promise
                    : chatSessionListResponse(state.active)
                  : requireRecord(params).includePeople === true
                    ? await state.history.promise
                    : chatSessionListResponse([]),
            },
          },
        );
        await page.goto(`${suite.server.baseUrl}activity`);
        await waitForControlUiRoute(page, { routeId: "activity", search: "" });
        const groups = page.locator(".activity-feed__day");
        const row = page.locator(`[data-activity-session="${migration.key}"]`);
        await expectCount(row).toBe(1);
        await expectText(groups.first().locator("h3")).toBe("Running");
        expect(await page.locator(".activity-feed__loading[aria-busy='true']").count()).toBe(1);
        expect(await page.locator(".activity-feed__empty").count()).toBe(0);
        await captureUiProof(suite, page, "running-first", "recent-pending.png");

        state.history.open({ __mockError: { code: "UNAVAILABLE", message: "Request timed out" } });
        const feedback = page.locator(".activity-feed__toolbar .activity-feed__feedback");
        await expectCount(feedback.getByRole("alert")).toBe(1);
        await expectCount(page.locator(".activity-feed__loading")).toBe(0);
        expect(await row.count()).toBe(1);
        expect(await page.locator(".activity-feed__empty").count()).toBe(0);
        await captureUiProof(suite, page, "running-first", "recent-failed.png");

        state.history = gate();
        state.history.open(chatSessionListResponse([notes]));
        await page
          .locator(`[data-activity-session="${state.active.at(-1)!.key}"]`)
          .scrollIntoViewIfNeeded();
        await expect
          .poll(() => page.locator(".activity-feed__main").evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
        await feedback.getByRole("button", { name: "Retry" }).click();
        await expectCount(page.locator(`[data-activity-session="${notes.key}"]`)).toBe(1);
        expect(await row.count()).toBe(1);
        await page.screenshot({ path: path.join(suite.artifactDir, "recent-retry-after.png") });

        const historyReads = async () =>
          (await gateway.getRequests("sessions.list", { includePeople: true })).length;
        const beforeReconnect = await historyReads();
        state.running = gate();
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expect.poll(historyReads).toBeGreaterThan(beforeReconnect);
        await expectCount(page.locator(`[data-activity-session="${notes.key}"]`)).toBe(1);
        expect(await row.count()).toBe(1);
        await captureUiProof(suite, page, "running-first", "reconnect-running-pending.png");
        state.running.open(chatSessionListResponse([]));
        await expectCount(row).toBe(0);
      },
    );
  });

  it("shows running and queued work from the Gateway on entry and reconnect without events", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", locale: "en-US" },
      async ({ page }) => {
        const now = Date.now();
        const migration = {
          ...historyRow("agent:main:week-long-migration", "Week-long migration"),
          lastActivityAt: now - 8 * 24 * 60 * 60_000,
          updatedAt: now - 8 * 24 * 60 * 60_000,
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["migration-run"],
        };
        const queued = {
          ...historyRow("agent:main:waiting-import", "Waiting import"),
          lastActivityAt: now - 60_000,
          status: "queued",
          hasActiveRun: true,
          activeRunIds: ["import-run"],
        };
        const notes = {
          ...historyRow("agent:main:release-notes", "Release notes"),
          status: "done",
        };
        const state = { active: [migration, queued], history: [queued, notes] };
        const gateway = await installMockGateway(
          page,
          {},
          {
            requestHandlers: {
              "sessions.list": (params) =>
                chatSessionListResponse(
                  requireRecord(params).activeOnly === true ? state.active : state.history,
                ),
            },
          },
        );
        const runningReads = async () =>
          (await gateway.getRequests("sessions.list", { activeOnly: true })).length;
        await page.goto(`${suite.server.baseUrl}activity`);
        await waitForControlUiRoute(page, { routeId: "activity", search: "" });
        const groups = page.locator(".activity-feed__day");
        const row = (key: string) => page.locator(`[data-activity-session="${key}"]`);
        const slot = (key: string) => row(key).locator(".session-row__state");
        await expectText(groups.first().locator("h3")).toBe("Running");
        await expectCount(groups.first().locator("[data-activity-session]")).toBe(2);
        expect(await slot(migration.key).getByRole("img", { name: "Running" }).count()).toBe(1);
        await expectText(slot(queued.key)).toBe("Queued");
        expect(await slot(queued.key).getByRole("img", { name: "Running" }).count()).toBe(0);
        expect(await row(notes.key).count()).toBe(1);
        expect(await runningReads()).toBe(1);
        expect(await page.locator(".activity-feed__footer").count()).toBe(0);
        await captureUiProof(suite, page, "running-queued", "entry.png");

        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        const started = { ...queued, status: "running" };
        state.active = [started];
        state.history = [started, notes];
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expect.poll(runningReads).toBe(2);
        await expectCount(row(migration.key)).toBe(0);
        await expect
          .poll(() => slot(queued.key).getByRole("img", { name: "Running" }).count())
          .toBe(1);
        expect(await slot(queued.key).textContent()).not.toContain("Queued");
        await expectCount(groups.first().locator("[data-activity-session]")).toBe(1);
        await captureUiProof(suite, page, "running-queued", "reconnect.png");
      },
    );
  });

  it("updates History from certified row events without refetching the list", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const key = "agent:main:activity-row-delta";
      const session = {
        key,
        agentId: "main",
        sessionId: "activity-row-delta",
        kind: "direct" as const,
        label: "Initial current work",
        updatedAt: 100,
        snapshotAt: 100,
        hasActiveRun: true,
        activeRunIds: ["active-run"],
        status: "running",
      };
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        methodResponses: { "sessions.list": chatSessionListResponse([session]) },
      });
      await page.goto(`${suite.server.baseUrl}activity`);
      const row = page.locator(`[data-activity-session="${key}"]`);
      await expectText(row).toContain("Initial current work");
      await page.clock.install();
      await pauseVirtualClock(page);
      const match = { includePeople: true };
      const initial = (await gateway.getRequests("sessions.list", match)).length;
      await gateway.emitGatewayEvent("sessions.changed", {
        agentId: "main",
        reason: "patch",
        ancestorSessions: [],
        session: { ...session, label: "Updated by row event", updatedAt: 200, snapshotAt: 200 },
      });
      await expectText(row).toContain("Updated by row event");
      await page.clock.runFor(59_999);
      expect((await gateway.getRequests("sessions.list", match)).length).toBe(initial);
    });
  });

  it("loads only the requested initial person-filtered Activity route", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const key = "agent:main:activity-initial-route";
      const response = {
        ...historyList(key, "Requested Activity"),
        involvingProfileId: "profile-ada",
        people: [
          { identity: { type: "profile", id: "profile-ada" }, label: "Ada", sessionCount: 1 },
        ],
      };
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        methodResponses: { "sessions.list": response },
      });
      await page.goto(`${suite.server.baseUrl}activity/profile-ada?q=alpha`);
      await waitForControlUiRoute(page, { routeId: "activity", search: "?q=alpha" });
      await expectText(page.locator(`[data-activity-session="${key}"]`)).toContain(
        "Requested Activity",
      );
      const requests = await gateway.getRequests("sessions.list", { includePeople: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        params: { search: "alpha", involvingProfileId: "profile-ada" },
      });
      await captureUiProof(suite, page, "initial-route", "person.png");
    });
  });

  it("preserves a typed session title separator across Activity history", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const key = "agent:main:spaced-title";
      const title = "A B";
      const { expectBookmark, expectIds, field, gateway } = await openTitleSearch(page);
      await field.pressSequentially("A");
      await expectBookmark("?q=A", "A");
      const feed = { includePeople: true };
      const firstRead = await gateway.waitForRequest("sessions.list", {
        match: { ...feed, search: "A", activeMinutes: 10080 },
      });
      const throughFirstRead = (await gateway.getRequests("sessions.list", feed)).length;
      await expectIds([key]);

      await field.press("Space");
      await expectBookmark("?q=A+", "A ");
      expect(await field.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(2);
      const atSeparator = await gateway.getRequests("sessions.list", feed);
      for (const read of atSeparator.slice(throughFirstRead)) {
        expect(read.params).toEqual(firstRead.params);
      }
      await expectIds([key]);
      await page.goBack();
      await expectBookmark("?q=A", "A");
      await page.goForward();
      await expectBookmark("?q=A+", "A ");
      expect(await gateway.getRequests("sessions.list", feed)).toEqual(atSeparator);
      await expectIds([key]);

      const month = {
        click: async () => {
          await page.locator(".activity-feed__period-trigger").click();
          await page.getByRole("menuitemradio", { name: "Last 30 days" }).click();
        },
      };
      await month.click();
      await expectBookmark("?time=30d&q=A+", "A ");
      await gateway.waitForRequest("sessions.list", {
        match: { ...feed, search: "A", activeMinutes: 43200 },
      });
      await month.click();
      await page.goBack();
      await expectBookmark("?q=A+", "A ");
      await page.goForward();
      await expectBookmark("?time=30d&q=A+", "A ");
      await field.focus();
      const caret = await field.evaluate((input: HTMLInputElement) => {
        input.setSelectionRange(input.value.length, input.value.length);
        return [document.activeElement === input, input.selectionStart, input.selectionEnd];
      });
      expect(caret).toEqual([true, 2, 2]);
      await page.keyboard.type("B");
      await expectBookmark("?time=30d&q=A+B", title);
      await expectIds([key]);

      await page.reload();
      await expectBookmark("?time=30d&q=A+B", title);
      await gateway.waitForRequest("sessions.list", {
        match: { ...feed, search: title, activeMinutes: 43200 },
      });
      await expectIds([key]);

      await field.fill("AB");
      await expectBookmark("?time=30d&q=AB", "AB");
      await expectIds([]);
      await field.press("ArrowLeft");
      await field.press("Space");
      await expectBookmark("?time=30d&q=A+B", title);
      expect(await field.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(2);
      await field.fill("");
      await expectBookmark("?time=30d", "");
      await page.keyboard.insertText(title);
      await expectBookmark("?time=30d&q=A+B", title);
      await expectIds([key]);
    });
  });

  // A profile leaves through its back link; only choosing a person changes People with a draft.
  it.each(["select"] as const)("keeps the editable title when People changes via %s", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block", locale: "en-US" },
      async ({ page }) => {
        const activityPath = "/openclaw/activity";
        const person = "profile-ada";
        const initialPath = activityPath;
        const nextPath = `${activityPath}/${person}`;
        const mine = historyRow("agent:main:ada-title", "A B");
        const other = {
          ...historyRow("agent:main:other-title", "A B elsewhere"),
          updatedAt: mine.updatedAt - 1_000,
        };
        const gateway = await installMockGateway(
          page,
          { basePath: "/openclaw" },
          {
            requestHandlers: {
              "sessions.list": (params) => {
                const { search = "", involvingProfileId } = requireRecord(params);
                const scoped = involvingProfileId === person ? [mine] : [mine, other];
                return {
                  ...chatSessionListResponse(
                    scoped.filter(
                      (row) => typeof search === "string" && row.label.includes(search),
                    ),
                  ),
                  ...(involvingProfileId === person ? { involvingProfileId: person } : {}),
                  people: [
                    { identity: { type: "profile", id: person }, label: "Ada", sessionCount: 1 },
                  ],
                };
              },
            },
          },
        );
        const { expectBookmark, expectIds, field } = titleSearchControls(page);
        await page.goto(new URL(initialPath + "?time=30d", suite.server.baseUrl).href);
        await expectBookmark("?time=30d", "", initialPath);
        await field.pressSequentially("A");
        await expectBookmark("?time=30d&q=A", "A", initialPath);
        await field.press("Space");
        await expectBookmark("?time=30d&q=A+", "A ", initialPath);

        const feed = { includePeople: true, activeMinutes: 43200 };
        await expectIds([mine.key, other.key]);
        const before = (await gateway.getRequests("sessions.list", feed)).length;
        await page.getByRole("button", { name: "Filter sessions by person", exact: true }).click();
        await page.locator(`[data-activity-person="${person}"]`).click();
        await waitForControlUiRoute(page, { routeId: "activity", pathname: nextPath });
        const ids = [mine.key];
        await expectIds(ids);
        const switched = await gateway.waitForRequest("sessions.list", {
          after: before,
          match: feed,
        });
        const scoped = requireRecord(switched.params);
        expect(scoped.involvingProfileId).toBe(person);
        expect(scoped.search).toBe("A");
        const bookmark = new URL(page.url()).search;
        const draft = await field.inputValue();

        await field.focus();
        const caret = await field.evaluate((input: HTMLInputElement) => {
          input.setSelectionRange(input.value.length, input.value.length);
          return [document.activeElement === input, input.selectionStart, input.selectionEnd];
        });
        await page.keyboard.type("B");
        const typed = draft + "B";
        // The last 30 days are a profile's default period, so its bookmark omits them.
        const search = "?" + new URLSearchParams({ q: typed }).toString();
        await expectBookmark(search, typed, nextPath);
        const match = { ...feed, search: typed };
        const warm = await gateway.waitForRequest("sessions.list", { match });
        const deliveredIds = typed === "A B" ? ids : [];
        await expectIds(deliveredIds);
        await page.reload();
        await expectBookmark(search, typed, nextPath);
        const cold = await gateway.waitForRequest("sessions.list", { match });
        await expectIds(deliveredIds);
        const expectedRequest = ["A B", person];
        expect({
          bookmark,
          draft,
          caret,
          typed,
          requests: [warm, cold].map((read) => {
            const params = requireRecord(read.params);
            return [params.search, params.involvingProfileId];
          }),
        }).toEqual({
          bookmark: "?q=A+",
          draft: "A ",
          caret: [true, 2, 2],
          typed: "A B",
          requests: [expectedRequest, expectedRequest],
        });
        await expectIds(ids);
      },
    );
  });

  it("keeps the insertion point between consecutive interior title edits", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const { expectBookmark, expectIds, field, gateway } = await openTitleSearch(page);
      const expectedIds = ["agent:main:interior-title"];
      await field.fill("sing");
      await expectBookmark("?q=sing", "sing");
      const feed = { includePeople: true };
      await gateway.waitForRequest("sessions.list", { match: { ...feed, search: "sing" } });
      await expectIds([]);
      const beforeEdits = (await gateway.getRequests("sessions.list", feed)).length;
      await field.focus();
      const original = await field.elementHandle();
      const expectCaret = async (position: number) => {
        expect(
          await field.evaluate(
            (input: HTMLInputElement, initial) => [
              input === initial,
              input === document.activeElement,
              input.selectionStart,
              input.selectionEnd,
            ],
            original,
          ),
        ).toEqual([true, true, position, position]);
      };
      try {
        await field.evaluate((input: HTMLInputElement) => input.setSelectionRange(1, 1));
        await expectCaret(1);
        await page.keyboard.type("t");
        await expectBookmark("?q=sting", "sting");
        await expectCaret(2);
        await page.keyboard.type("r");
        await expectBookmark("?q=string", "string");
        await expectCaret(3);
      } finally {
        await original?.dispose();
      }
      await gateway.waitForRequest("sessions.list", { match: { ...feed, search: "string" } });
      const editReads = (await gateway.getRequests("sessions.list", feed)).slice(beforeEdits);
      expect(new Set(editReads.map((read) => requireRecord(read.params).search))).toEqual(
        new Set(["sting", "string"]),
      );
      await expectIds(expectedIds);
      await page.reload();
      await expectBookmark("?q=string", "string");
      await expectIds(expectedIds);
      await field.fill("");
      await expectBookmark("", "");
      await page.keyboard.insertText("string");
      await expectBookmark("?q=string", "string");
      await expectIds(expectedIds);
    });
  });

  it("preserves three pending Activity query intents and excludes superseded replies", async () => {
    const key = "agent:main:activity-query-aba";
    const response = (label: string) => historyList(key, label);
    let gateway: MockGatewayControls | undefined;
    let originalInput: ElementHandle | null = null;
    const submitted: MockGatewayRequest[] = [];
    let settled = 0;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway: controls } = await openHistory(page, key, "Initial history");
        gateway = controls;
        const match = { includePeople: true };
        const initialRequests = (await controls.getRequests("sessions.list", match)).length;
        const search = page.locator('.activity-feed__search input[type="search"]');
        originalInput = await search.elementHandle();
        for (const query of ["alpha", "beta", "alpha"]) {
          const queryMatch = { ...match, search: query };
          const after = (await controls.getRequests("sessions.list", queryMatch)).length;
          await controls.deferNext("sessions.list", queryMatch);
          await search.fill(query);
          submitted.push(
            await controls.waitForRequest("sessions.list", { after, match: queryMatch }),
          );
          await waitForControlUiRoute(page, { routeId: "activity", search: `?q=${query}` });
          expect(
            await search.evaluate((input, original) => input === original, originalInput),
          ).toBe(true);
          expect(await search.evaluate((input) => document.activeElement === input)).toBe(true);
          expect(await search.inputValue()).toBe(query);
        }
        expect(new Set(submitted.map((request) => request.id)).size).toBe(3);
        await expectCount(page.locator("[data-activity-session]")).toBe(0);
        for (const label of ["Old alpha reply", "Retired beta reply"]) {
          await controls.resolveDeferred("sessions.list", response(label));
          settled += 1;
          await expectCount(page.locator('.activity-feed__loading[aria-busy="true"]')).toBe(1);
          expect(await page.locator("[data-activity-session]").count()).toBe(0);
        }
        await controls.resolveDeferred("sessions.list", response("Current alpha reply"));
        settled += 1;
        await expectText(page.locator(`[data-activity-session="${key}"]`)).toContain(
          "Current alpha reply",
        );
        expect(await page.locator('.activity-feed__loading[aria-busy="true"]').count()).toBe(0);
        expect((await controls.getRequests("sessions.list", match)).slice(initialRequests)).toEqual(
          submitted,
        );
      },
      async () => {
        if (gateway) {
          while (settled < submitted.length) {
            await gateway.resolveDeferred("sessions.list", response("Cleanup reply"));
            settled += 1;
          }
        }
        await originalInput?.dispose();
      },
    );
  });

  it("holds hidden Activity invalidations and catches up once before coalescing visible bursts", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
        recordVideo:
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? { dir: suite.artifactDir, size: { width: 1280, height: 900 } }
            : undefined,
      },
      async ({ page }) => {
        const key = "agent:main:activity-refresh";
        const response = (label: string) => historyList(key, label);
        const { gateway, row } = await openHistory(page, key, "Initial activity");
        await page.screenshot({ path: path.join(suite.artifactDir, "01-initial.png") });
        const activityRequests = async () =>
          (await gateway.getRequests("sessions.list", { includePeople: true })).length;
        await page.clock.install();
        await pauseVirtualClock(page);
        const initialRequests = await activityRequests();
        await setVisibility(page, "hidden");
        await gateway.setSessionsListResponse(response("Caught up activity"));
        const burst = async (interval: number) => {
          for (let index = 0; index < 10; index += 1) {
            await gateway.emitGatewayEvent("sessions.changed", {
              sessionKey: key,
              reason: "update",
            });
            await page.clock.runFor(interval);
          }
        };
        await burst(50);
        expect(await activityRequests()).toBe(initialRequests);
        expect(await row.textContent()).toContain("Initial activity");

        await setVisibility(page, "visible", true);
        await page.clock.runFor(1);
        await expectText(row).toContain("Caught up activity");
        expect(await activityRequests()).toBe(initialRequests + 1);
        await page.screenshot({ path: path.join(suite.artifactDir, "02-caught-up.png") });

        await gateway.setSessionsListResponse(response("Latest activity"));
        await burst(10);
        expect(await activityRequests()).toBe(initialRequests + 1);
        await page.clock.runFor(4_899);
        expect(await activityRequests()).toBe(initialRequests + 1);
        expect(await row.textContent()).toContain("Caught up activity");
        await page.clock.runFor(2);
        await expectText(row).toContain("Latest activity");
        expect(await activityRequests()).toBe(initialRequests + 2);
        await page.screenshot({ path: path.join(suite.artifactDir, "03-visible-burst.png") });
        await page.clock.resume();
      },
    );
  });
});
