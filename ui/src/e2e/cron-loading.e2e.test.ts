import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSHandle, Page } from "playwright";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import type { CronJob } from "../api/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { cronJob, cronList } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Cron loading mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}.`,
});

const emptyList = cronList([], "cron-loading-empty");

const contextOptions = createControlUiE2eContextOptions();
const emptyRuns = { entries: [], total: 0, offset: 0, limit: 50, hasMore: false };

function installCronGateway(page: Page, responses: Record<string, unknown> = {}) {
  return installMockGateway(page, {
    methodResponses: {
      "cron.list": emptyList,
      "cron.runs": emptyRuns,
      "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
      ...responses,
    },
  });
}

function runsPage(
  entries: unknown[],
  total = entries.length,
  offset = 0,
  nextOffset: number | null = null,
) {
  return { entries, total, offset, hasMore: nextOffset !== null, nextOffset };
}

function run(ts: number, jobId: string, summary: string) {
  return { ts, jobId, action: "finished", status: "ok", summary };
}

suite.define(() => {
  it("reopens the same automation link after a failed read and page reload", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const job = cronJob("garden-inventory", "Weekly garden inventory");
      const match = { id: job.id };
      const gateway = await installCronGateway(page, {
        "cron.get": {
          __mockError: { code: "UNAVAILABLE", message: "Online store is unavailable" },
        },
      });
      const url = `${suite.server.baseUrl}cron?job=${job.id}`;
      await page.goto(url);
      await gateway.waitForRequest("cron.get", { match });
      const error = page.locator("openclaw-cron-page .callout.danger");
      const message = (await error.textContent())?.trim();
      expect(page.url()).toBe(url);
      await gateway.setMethodResponse("cron.get", job);
      await page.reload();
      await gateway.waitForRequest("cron.get", { match });
      await expect.poll(() => page.locator(".cron-detail-title").textContent()).toBe(job.name);
      expect(page.url()).toBe(url);
      expect(await error.count()).toBe(0);
      expect(message).toBe("Couldn’t open this automation. Reload this page to try again.");
    });
  });

  it.each([
    ...(["saved", "conflict", "error"] as const).flatMap((outcome) => [
      { navigation: "same editor", goBack: false, drawerOpen: false, outcome },
      {
        navigation: "browser Back to another automation",
        goBack: true,
        drawerOpen: false,
        outcome,
      },
    ]),
    { navigation: "opening the drawer", goBack: false, drawerOpen: true, outcome: "saved" },
  ])("settles a held automation save after $navigation ($outcome)", async (scenario) => {
    const { goBack, drawerOpen, outcome } = scenario;
    const options = drawerOpen
      ? { ...contextOptions, viewport: { width: 412, height: 860 } }
      : contextOptions;
    await suite.withPage(options, async ({ page }) => {
      const job = (id: string, name: string) =>
        cronJob(id, name, {
          configRevision: `revision-${id}`,
          schedule: { kind: "cron", expr: "0 9 * * *" },
          payload: { kind: "systemEvent", text: "Synthetic garden inventory reminder" },
        });
      const a = job("garden-a", "Garden A");
      const b = job("garden-b", "Garden B");
      const saved = { ...a, name: "Garden A saved", configRevision: "revision-a-saved" };
      const exactJobs = (first: CronJob) => ({
        cases: [
          { match: { id: a.id }, response: first },
          { match: { id: b.id }, response: b },
        ],
      });
      const list = (jobs: CronJob[]) =>
        cronListResponseFixture({
          ...emptyList,
          jobs,
          total: jobs.length,
          snapshotRevision: "garden-inventory",
        });
      const gateway = await installCronGateway(page, {
        "cron.list": list([a, b]),
        "cron.get": exactJobs(a),
        "cron.status": { enabled: true, jobs: 2, nextWakeAtMs: null },
        "cron.runs": { entries: [], total: 0, offset: 0, hasMore: false },
      });
      const bUrl = `${suite.server.baseUrl}automations?job=${b.id}`;
      const aUrl = `${suite.server.baseUrl}automations?job=${a.id}`;
      const bEditorUrl = `${bUrl}&tab=settings`;
      const aEditorUrl = `${aUrl}&tab=settings`;
      await page.goto(bUrl);
      const openEditor = () => page.locator('[data-test-id="cron-edit"]').click();
      await openEditor();
      const name = page.locator("#cron-name");
      const editor = page.locator("fieldset.cron-editor");
      await expect.poll(() => name.inputValue()).toBe(b.name);
      expect(page.url()).toBe(bEditorUrl);
      const instance = await page.locator("openclaw-cron-page").elementHandle();
      if (!instance) {
        throw new Error("The automation page did not mount");
      }
      let navigationObservation:
        | JSHandle<{
            attempts: NavigateEvent[];
            commits: number;
            popstates: number;
            overflow: boolean;
            before: {
              length: number;
              entries: Array<{ key: string; index: number; url: string | null }>;
            };
            stop: () => void;
          }>
        | undefined;
      const observe = async () => ({
        url: page.url(),
        name: await name.inputValue(),
        title: (await page.locator(".cron-detail-title").textContent())?.trim(),
        busy: await editor.getAttribute("aria-busy"),
        samePage: await instance.evaluate(
          (element) =>
            element.isConnected && element === document.querySelector("openclaw-cron-page"),
        ),
      });
      try {
        await page.evaluate((url) => {
          history.pushState(null, "", url);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, aUrl);
        const historyTarget = drawerOpen
          ? await page.evaluate(() => {
              const entry = window.navigation?.currentEntry;
              if (!entry) {
                throw new Error("Automation history requires the Navigation API");
              }
              return {
                key: entry.key,
                index: entry.index,
                url: location.href,
                state: history.state,
              };
            })
          : null;
        await openEditor();
        await expect.poll(() => name.inputValue()).toBe(a.name);
        expect((await observe()).samePage).toBe(true);
        await name.fill(saved.name);
        await gateway.deferNext("cron.update");
        await page.locator('[data-test-id="cron-submit"]').click();
        const request = await gateway.waitForRequest("cron.update");
        expect(request.params).toMatchObject({
          id: a.id,
          expectedConfigRevision: a.configRevision,
          patch: { name: saved.name },
        });
        await expect.poll(() => editor.getAttribute("aria-busy")).toBe("true");
        expect(page.url()).toBe(aEditorUrl);
        if (drawerOpen) {
          await navigationDrawerToggle(page).click();
          await expect
            .poll(() => navigationDrawerToggle(page).getAttribute("aria-expanded"))
            .toBe("true");
          navigationObservation = await page.evaluateHandle(() => {
            const navigation = window.navigation;
            if (!navigation) {
              throw new Error("Automation history requires the Navigation API");
            }
            const result = {
              attempts: [] as NavigateEvent[],
              commits: 0,
              popstates: 0,
              overflow: false,
              before: {
                length: history.length,
                entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
              },
            };
            const attempt = (event: NavigateEvent) => {
              if (result.attempts.length < 4) {
                result.attempts.push(event);
              } else {
                result.overflow = true;
              }
            };
            const commit = () => result.commits++;
            const popstate = () => result.popstates++;
            navigation.addEventListener("navigate", attempt);
            navigation.addEventListener("currententrychange", commit);
            window.addEventListener("popstate", popstate);
            return Object.assign(result, {
              stop: () => {
                navigation.removeEventListener("navigate", attempt);
                navigation.removeEventListener("currententrychange", commit);
                window.removeEventListener("popstate", popstate);
              },
            });
          });
        }
        if (goBack) {
          await page.goBack();
          await page.waitForURL(aUrl);
          await page.locator('[data-test-id="cron-edit"]').waitFor();
          await page.goBack();
          await page.waitForURL(bEditorUrl);
          await expect.poll(() => name.inputValue()).toBe(b.name);
        }
        expect(await observe()).toMatchObject({ samePage: true, busy: "true" });
        await gateway.setMethodResponse("cron.list", list([saved, b]));
        await gateway.setMethodResponse("cron.get", exactJobs(saved));
        if (outcome === "saved") {
          await gateway.resolveDeferred("cron.update", saved);
        } else {
          await gateway.rejectDeferred("cron.update", {
            code: "UNAVAILABLE",
            message: "Garden A save failed.",
            ...(outcome === "conflict" ? { details: { code: "CRON_JOB_CHANGED" } } : {}),
          });
        }
        if (!goBack && outcome === "saved") {
          await page.locator('[data-test-id="cron-edit"]').waitFor();
          expect(await editor.count()).toBe(0);
          await expect
            .poll(async () => (await page.locator(".cron-detail-title").textContent())?.trim())
            .toBe(saved.name);
          expect(page.url()).toBe(aUrl);
          if (navigationObservation) {
            const observed = await navigationObservation.evaluate((result) => {
              const navigation = window.navigation!;
              const entry = navigation.currentEntry!;
              return {
                before: result.before,
                attempts: result.attempts.map((event) => ({
                  kind: event.navigationType,
                  userInitiated: event.userInitiated,
                  cancelable: event.cancelable,
                  prevented: event.defaultPrevented,
                  sameDocument: event.destination.sameDocument,
                  key: event.destination.key,
                  index: event.destination.index,
                  url: event.destination.url,
                })),
                current: {
                  key: entry.key,
                  index: entry.index,
                  url: location.href,
                  state: history.state,
                },
                length: history.length,
                entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
                commits: result.commits,
                popstates: result.popstates,
                overflow: result.overflow,
              };
            });
            expect(observed.current).toEqual(historyTarget);
            expect(observed.attempts).toEqual([
              {
                kind: "traverse",
                userInitiated: false,
                cancelable: true,
                prevented: false,
                sameDocument: true,
                key: historyTarget!.key,
                index: historyTarget!.index,
                url: historyTarget!.url,
              },
            ]);
            expect(observed.length).toBe(observed.before.length);
            expect(observed.entries).toEqual(observed.before.entries);
            expect({
              commits: observed.commits,
              popstates: observed.popstates,
              overflow: observed.overflow,
            }).toEqual({ commits: 1, popstates: 1, overflow: false });
            await expect
              .poll(() => navigationDrawerToggle(page).getAttribute("aria-expanded"))
              .toBe("false");
          }
        } else {
          await expect.poll(() => editor.getAttribute("aria-busy")).toBe("false");
          const settled = await observe();
          expect(settled).toMatchObject({
            url: goBack ? bEditorUrl : aEditorUrl,
            name: goBack ? b.name : saved.name,
            title: "Edit automation",
            samePage: true,
          });
        }
        expect(await page.locator(".callout.danger").count()).toBe(0);
        const notices = await page.locator('.callout[role="status"]').allTextContents();
        if (!goBack && outcome === "conflict") {
          expect(notices.join(" ")).toContain("Your edits are still here");
        } else {
          expect(notices).toEqual([]);
        }
        const toasts = page
          .locator(".app-toast--error")
          .filter({ hasText: "Garden A save failed." });
        const expectsToast = !goBack && outcome === "error";
        if (expectsToast) {
          await toasts.waitFor({ state: "visible" });
        }
        expect(await toasts.count()).toBe(expectsToast ? 1 : 0);
        expect(await gateway.getRequests("cron.update")).toHaveLength(1);
      } finally {
        await runQaGatewayFixture(
          async () => {
            await navigationObservation?.evaluate(({ stop }) => stop());
          },
          () => navigationObservation?.dispose(),
          () => instance.dispose(),
        );
      }
    });
  });

  it.each([false, true])("recovers a stale save (latest read fails: %s)", async (readFails) => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const initial = cronJob("garden-inventory", "Weekly garden inventory", {
        configRevision: "revision-initial",
        description: "Check shared stock before the Monday delivery.",
        schedule: { kind: "cron", expr: "0 9 * * 1", tz: "America/Chicago" },
        payload: { kind: "systemEvent", text: "Remind the garden team to check shared stock." },
      });
      const latest = {
        ...initial,
        configRevision: "revision-current",
        name: "Monday garden inventory",
        description: "Check shared stock and log deliveries before noon.",
      };
      const draft = "Monday inventory and seed order";
      const updates: unknown[] = [];
      let readsUnavailable = false;
      const gateway = await installMockGateway(
        page,
        {
          methodResponses: {
            "cron.list": cronList([initial], "garden-inventory"),
            "cron.runs": emptyRuns,
            "cron.status": { enabled: true, jobs: 1, nextWakeAtMs: null },
          },
        },
        {
          requestHandlers: {
            "cron.get": () => {
              if (readsUnavailable) {
                return { __mockError: { code: "UNAVAILABLE", message: "Read unavailable" } };
              }
              return updates.length === 0 ? initial : latest;
            },
            "cron.update": (params) => {
              updates.push(params);
              if (isRecord(params) && params.expectedConfigRevision === latest.configRevision) {
                return { ...latest, configRevision: "revision-saved", name: draft };
              }
              readsUnavailable = readFails && updates.length === 1;
              return {
                __mockError: {
                  code: "INVALID_REQUEST",
                  message: "The loaded definition changed",
                  details: { code: "CRON_JOB_CHANGED" },
                },
              };
            },
          },
        },
      );
      const url = `${suite.server.baseUrl}cron?job=${initial.id}`;
      const editorUrl = `${suite.server.baseUrl}automations?job=${initial.id}&tab=settings`;
      await page.goto(url);
      const edit = page.getByRole("button", { name: "Edit", exact: true });
      const name = page.locator("#cron-name");
      const save = page.locator('[data-test-id="cron-submit"]');
      const error = page.locator(".callout.danger");
      const notice = page.locator('.callout[role="status"]');
      await edit.click();
      await expect.poll(() => name.inputValue()).toBe(initial.name);
      const match = { id: initial.id };
      const earlierReads = (await gateway.getRequests("cron.get", match)).length;
      await name.fill(draft);
      await save.click();
      await (readFails ? error : notice).waitFor();
      await gateway.waitForRequest("cron.get", { match, after: earlierReads });
      expect(updates).toEqual([
        expect.objectContaining({
          id: initial.id,
          expectedConfigRevision: initial.configRevision,
          patch: expect.objectContaining({ name: draft }),
        }),
      ]);
      if (readFails) {
        expect((await error.textContent())?.trim()).toBe(
          "This automation changed, but the latest version couldn’t load. Your edits are still here. Try again.",
        );
        expect(await name.inputValue()).toBe(draft);
        readsUnavailable = false;
        await save.click();
      }
      await notice.waitFor();
      expect((await notice.textContent())?.trim()).toBe(
        "The owner or an administrator changed this automation while you were editing. Your edits are still here. Saving again keeps the other changes, except where they clash with yours.",
      );
      expect(await name.inputValue()).toBe(draft);
      expect(page.url()).toBe(editorUrl);
      await save.click();
      await edit.waitFor();
      expect(await error.count()).toBe(0);
      expect(await notice.count()).toBe(0);
      expect(updates).toHaveLength(readFails ? 3 : 2);
      expect(updates.at(-1)).toMatchObject({
        id: initial.id,
        expectedConfigRevision: latest.configRevision,
        patch: { name: draft, description: latest.description },
      });
    });
  });

  it("keeps a settled empty history visible during the next event refresh", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(page);
      await page.goto(`${suite.server.baseUrl}cron?activity`);
      const history = page.locator(".cron-runs");
      const empty = history.getByText("No activity yet.", { exact: true });
      await empty.waitFor();
      const after = await gateway.deferNext("cron.runs");
      await gateway.emitGatewayEvent("cron", { jobId: "museum-inventory", action: "finished" });
      await gateway.waitForRequest("cron.runs", { after });
      await expect.poll(() => history.getAttribute("aria-busy")).toBe("true");
      expect(await empty.isVisible()).toBe(true);
      await gateway.resolveDeferred(
        "cron.runs",
        runsPage([run(1, "museum-inventory", "Counted the exhibits.")]),
      );
      await history.getByText("Counted the exhibits.", { exact: true }).waitFor();
      expect(await empty.count()).toBe(0);
    });
  });

  it("keeps filtered history on page zero while replacement results are pending", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const museumRun = (ts: number, summary: string) => ({
        ...run(ts, "museum-inventory", summary),
        jobName: "Museum inventory",
      });
      const oldRun = museumRun(1, "Previous unfiltered inventory");
      const firstRun = museumRun(2, "Lunar inventory first page");
      const secondRun = museumRun(3, "Lunar inventory second page");
      const firstPage = runsPage([firstRun], 2, 0, 1);
      const gateway = await installCronGateway(page, {
        "cron.runs": runsPage([oldRun], 51, 0, 50),
      });
      await page.goto(`${suite.server.baseUrl}cron?activity`);
      await page.getByText(oldRun.summary, { exact: true }).waitFor();
      await gateway.deferNext("cron.runs");
      await gateway.setMethodResponse("cron.runs", runsPage([secondRun], 2, 50, null));
      await page.getByRole("searchbox", { name: "Search runs" }).fill("Lunar");
      await expect
        .poll(
          async () =>
            (await gateway.getRequests("cron.runs", { query: "Lunar", offset: 0 })).length,
        )
        .toBe(1);
      const loadMore = page.getByRole("button", { name: "Load more activity", exact: true });
      if ((await loadMore.isVisible()) && (await loadMore.isEnabled())) {
        await loadMore.click();
      }
      await gateway.resolveDeferred("cron.runs", firstPage);
      const filteredRequests = await gateway.getRequests("cron.runs", { query: "Lunar" });
      expect(filteredRequests.map(({ params }) => isRecord(params) && params.offset)).toEqual([0]);
      await page.getByText(firstRun.summary, { exact: true }).waitFor();
      expect(await page.getByText(oldRun.summary, { exact: true }).count()).toBe(0);
      await gateway.setMethodResponse("cron.runs", runsPage([secondRun], 2, 1, null));
      await loadMore.click();
      await page.getByText(secondRun.summary, { exact: true }).waitFor();
      expect(await page.getByText(firstRun.summary, { exact: true }).count()).toBe(1);
      expect(
        (await gateway.getRequests("cron.runs", { query: "Lunar" })).map(
          ({ params }) => isRecord(params) && params.offset,
        ),
      ).toEqual([0, 1]);
    });
  });
});
