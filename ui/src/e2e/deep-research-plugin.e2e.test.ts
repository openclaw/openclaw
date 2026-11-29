import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect as pw, type Locator, type Page } from "playwright/test";
import { expect, it } from "vitest";
import { openChatPanels } from "../test-helpers/chat-layout-menu.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
} from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Deep research native bundle" });

// The side panel is the plugin's only Control UI entry point; sessions carry no research chrome.
async function openResearchPanel(page: Page, beforeSelect?: (launcher: Locator) => Promise<void>) {
  await pw(page.getByRole("button", { name: /deep research/i })).toHaveCount(0);
  await openChatPanels(page, "desktop");
  const launcher = page.locator(".side-panel-launcher");
  const option = launcher.getByRole("button", { name: "Deep research" });
  await pw(option).toBeVisible();
  await beforeSelect?.(launcher);
  await option.click();
}
const sessionKey = "agent:main:dashboard:research-ui";
const method = (action: string) => `deep-research.view.v1.${action}`;
const timestamp = Date.parse("2026-01-01T12:00:00Z");
const id = "a".repeat(64);
const question = "How do urban trees reduce summer heat?";
const running = {
  version: 1,
  jobId: id,
  question,
  title: question,
  state: "running",
  phase: "gathering",
  summary: "Gathering evidence (round 1)",
  revision: "running",
  createdAt: timestamp,
  updatedAt: timestamp,
  cancelRequested: false,
  actions: ["cancel"],
  counts: { sources: 1, searches: 2, fetches: 1, modelCalls: 1 },
  sources: [
    {
      id: "S1",
      title: "Urban canopy study",
      url: "https://example.org/canopy",
      provenance: "retrieved-text",
      retrievalStatus: "retained",
      retrievedAt: "2026-01-01T12:00:00Z",
      excerpt: "Trees reduce heat through shade and evapotranspiration.",
    },
  ],
  findings: [],
  gaps: [],
  limitations: [],
  citations: [],
};
// Static transport fixture; producer UTF-8 ranges are qualified by plugin-owned tests.
const report = `# ${question}\n\nTrees cool streets through shade and evapotranspiration. [S1]`;
const startByte = new TextEncoder().encode(report.slice(0, report.indexOf("[S1]"))).byteLength;
const reportDocument = {
  report,
  citations: [{ sourceId: "S1", startByte, endByte: startByte + 4 }],
};
const partial = {
  ...running,
  state: "partial",
  phase: "partial",
  summary: "Report ready",
  revision: "partial",
  actions: [],
  report: reportDocument.report,
  citations: reportDocument.citations,
  findings: [
    {
      statement: "Trees cool streets through shade and evapotranspiration.",
      support: "model-supported",
      evidence: [{ sourceId: "S1", quote: running.sources[0]!.excerpt! }],
    },
  ],
  gaps: ["Cooling varies by climate and canopy coverage."],
  limitations: ["Model support is fallible and does not establish truth."],
};
type FixtureJob = typeof running | typeof partial;
const list = (job?: FixtureJob) => ({
  version: 1,
  sessionId: "ui-generation",
  incarnation: "ui-incarnation",
  jobs: job ? [job] : [],
});
const read = (job: FixtureJob) => ({
  version: 1,
  sessionId: "ui-generation",
  incarnation: "ui-incarnation",
  job,
});

suite.define(() => {
  it("keeps an unavailable retained report selected until the user chooses another job", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 840 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const seasonal = {
          ...partial,
          jobId: "b".repeat(64),
          title: "Seasonal canopy report",
          state: "completed",
        };
        const both = { ...list(), jobs: [seasonal, running] };
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins: [
            {
              pluginId: "deep-research",
              rootDir: resolve("extensions/deep-research"),
              source: "./browser/index.tsx",
            },
          ],
          featureMethods: [...defaultControlUiFeatureMethods, ...["list", "read"].map(method)],
          methodResponses: { [method("list")]: both, [method("read")]: read(running) },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await openResearchPanel(page);
        const pane = page.locator(".deep-research-pane");
        const chooser = pane.getByLabel("Retained research");
        const cancel = pane.getByRole("button", { name: "Cancel research" });
        await pw(cancel).toBeEnabled();
        const reads = await gateway.getRequests(method("read"));
        expect(reads.at(-1)?.params).toMatchObject({ jobId: running.jobId });
        const sessionUrl = page.url();
        await gateway.setMethodResponse(method("list"), list(running));
        await chooser.selectOption(seasonal.jobId);
        await pw(chooser.getByRole("option", { name: /Seasonal canopy report/ })).toHaveCount(0);
        await pw(pane.getByRole("button", { name: "Refresh" })).toBeEnabled();
        const unavailable = pane.getByText("This research is no longer available.", {
          exact: false,
        });
        await pw(unavailable).toBeVisible();
        await pw(chooser.locator("option:checked")).toHaveText("Selected research unavailable");
        await pw(cancel).toHaveCount(0);
        expect(await gateway.getRequests(method("read"))).toEqual(reads);
        await gateway.setMethodResponse(method("list"), both);
        await gateway.setMethodResponse(method("read"), read(seasonal));
        await pane.getByRole("button", { name: "Refresh" }).click();
        await pw(pane.getByRole("heading", { name: seasonal.title })).toBeVisible();
        await pw(chooser).toHaveValue(seasonal.jobId);
        await pw(cancel).toHaveCount(0);
        expect((await gateway.getRequests(method("read"))).at(-1)?.params).toMatchObject({
          jobId: seasonal.jobId,
        });
        const refreshed = { ...seasonal, summary: "Seasonal report updated" };
        await gateway.setMethodResponse(method("read"), read(refreshed));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(pane.getByText(refreshed.summary)).toBeVisible();
        await pw(chooser).toHaveValue(seasonal.jobId);
        await gateway.setMethodResponse(method("list"), list(running));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(unavailable).toBeVisible();
        await gateway.setMethodResponse(method("read"), read(running));
        await chooser.selectOption(running.jobId);
        await pw(pane.getByRole("heading", { name: running.title })).toBeVisible();
        await pw(cancel).toBeEnabled();
        expect((await gateway.getRequests(method("read"))).at(-1)?.params).toMatchObject({
          jobId: running.jobId,
        });
        // A replacement conversation has no explicit choice, even at the same URL.
        const replaced = {
          ...list(seasonal),
          incarnation: "other-incarnation",
          sessionId: "other-session",
        };
        await gateway.setMethodResponse(method("list"), replaced);
        await gateway.setMethodResponse(method("read"), {
          ...read(seasonal),
          incarnation: replaced.incarnation,
          sessionId: replaced.sessionId,
        });
        await gateway.emitGatewayEvent("sessions.changed", {});
        await pw(pane.getByRole("heading", { name: seasonal.title })).toBeVisible();
        await pw(chooser).toHaveValue(seasonal.jobId);
        expect(page.url()).toBe(sessionUrl);
      },
    );
  });

  it("keeps citation return beside its source and within its report", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const first = {
          ...partial,
          sources: Array.from({ length: 8 }, (_, index) => ({
            ...running.sources[0]!,
            id: `S${index + 1}`,
            title: `Canopy study ${index + 1}`,
          })),
        };
        const intro = "Café ☕. First finding ";
        const beforePassage = `${intro}[S8].\n\nSecond finding: `;
        const passage = "Urban shade\ncontinues here";
        first.report = `${beforePassage}${passage}.`;
        first.citations = [
          {
            sourceId: "S8",
            startByte: Buffer.byteLength(intro),
            endByte: Buffer.byteLength(intro) + 4,
          },
          {
            sourceId: "S8",
            startByte: Buffer.byteLength(beforePassage),
            endByte: Buffer.byteLength(beforePassage + passage),
          },
        ];
        const second = { ...first, jobId: "b".repeat(64), title: "A different question" };
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins: [
            {
              pluginId: "deep-research",
              rootDir: resolve("extensions/deep-research"),
              source: "./browser/index.tsx",
            },
          ],
          featureMethods: [...defaultControlUiFeatureMethods, ...["list", "read"].map(method)],
          methodResponses: {
            [method("list")]: { ...list(), jobs: [first, second] },
            [method("read")]: read(first),
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await openChatPanels(page, "mobile");
        await page
          .locator(".chat-mobile-host:not([hidden])")
          .getByRole("button", { name: "Deep research", exact: true })
          .tap();
        const pane = page.locator(".deep-research-pane");
        const reportTab = pane.getByRole("button", { name: "Report", exact: true });
        const sourcesTab = pane.getByRole("button", { name: "Sources (8)", exact: true });
        const references = pane.getByRole("button", { name: "Source S8", exact: true });
        const cited = references.filter({ hasText: "Urban shade" });
        const continuation = references.filter({ hasText: "continues here" });
        const source = pane.locator("details").last().locator("summary");
        const back = pane.getByRole("button", { name: "Back to citation" });
        await reportTab.tap();
        await cited.tap();
        await pw(source).toBeFocused();
        expect(
          await back.evaluate((button) => {
            const r = button.getBoundingClientRect();
            return button.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
        await source.press("Shift+Tab");
        await pw(back).toBeFocused();
        const refreshed = { ...first, revision: "refreshed", summary: "Report refreshed" };
        await gateway.setMethodResponse(method("read"), read(refreshed));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(pane.getByText(refreshed.summary, { exact: true })).toBeVisible();
        await back.press("Enter");
        await pw(cited).toBeFocused();
        await continuation.tap();
        await pw(source).toBeFocused();
        await back.press("Enter");
        await pw(continuation).toBeFocused();
        await sourcesTab.tap();
        await pw(back).toHaveCount(0);
        await reportTab.tap();
        await cited.tap();
        await gateway.setMethodResponse(method("read"), read(second));
        await pane.getByLabel("Retained research").selectOption(second.jobId);
        await pw(pane.locator("details")).toHaveCount(8);
        await pw(back).toHaveCount(0);
        await reportTab.tap();
        await cited.tap();
        const revised = {
          ...second,
          revision: "revised",
          report: "An updated report without this citation.",
          citations: [],
        };
        await gateway.setMethodResponse(method("read"), read(revised));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        const reportReturn = pane.getByRole("button", { name: "Back to report", exact: true });
        await pw(reportReturn).toBeVisible();
        await pw(back).toHaveCount(0);
        const withoutSource = { ...revised, sources: revised.sources.slice(0, -1) };
        await gateway.setMethodResponse(method("read"), read(withoutSource));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(pane.getByRole("button", { name: "Sources (7)", exact: true })).toBeVisible();
        await reportReturn.tap();
        await pw(pane.getByRole("region", { name: "Research report" })).toBeFocused();
      },
    );
  });

  it("restores uncertain starts only for the same account after a native remount", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const questionA = "Private question belonging to A";
      const questionB = "Independent question belonging to B";
      const gateway = await installNativePluginMockGateway(page, {
        nativePlugins: [
          {
            pluginId: "deep-research",
            rootDir: resolve("extensions/deep-research"),
            source: "./browser/index.tsx",
          },
        ],
        communityInvite: false,
        assistantAgentId: "main",
        defaultAgentId: "main",
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          ...["list", "read", "start", "cancel", "resume"].map(method),
        ],
        methodResponses: {
          [method("list")]: list(),
          [method("start")]: {
            __mockError: { code: "UNAVAILABLE", message: "Synthetic lost start reply" },
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await openResearchPanel(page);
      const pane = page.locator(".deep-research-pane");
      const input = pane.getByLabel("Research question");
      await input.fill(questionA);
      await pane.getByRole("button", { name: "Start research", exact: true }).click();
      const original = await gateway.waitForRequest(method("start"));
      expect(original.params).toMatchObject({ request: { question: questionA } });
      await pw(pane.getByRole("button", { name: "Retry pending start" })).toBeVisible();
      await gateway.setOnline(false);
      await pw(pane).toHaveCount(0);
      await gateway.setOnline(true);
      await pw(input).toHaveValue(questionA);
      await pw(pane.getByRole("button", { name: "Retry pending start" })).toBeEnabled();
      expect(await gateway.getRequests(method("start"))).toHaveLength(1);
      const after = await gateway.deferNext(method("start"));
      await pane.getByRole("button", { name: "Retry pending start" }).click();
      const retry = await gateway.waitForRequest(method("start"), { after });
      expect(retry.params).toEqual(original.params);
      const hello = await evaluateControlUiContext(page, (app) => app.gateway.snapshot.hello);
      expect(hello).toBeTruthy();
      await gateway.setMethodResponse("connect", {
        ...hello,
        auth: { ...hello?.auth, recoveryScope: "research-account-b" },
        server: { ...hello?.server, connId: "research-account-b-connection" },
      });
      const retired = await evaluateControlUiContext(
        page,
        (app, privateQuestion) => {
          const storage = app.plugins
            .registrations("panels")
            .find((entry) => entry.key === "deep-research/research")?.host.recoveryStorage;
          app.gateway.connect({ token: "synthetic-research-account-b" });
          let handleRetired = false;
          try {
            storage?.assertCurrent();
          } catch {
            handleRetired = true;
          }
          const retained = Array.from({ length: sessionStorage.length }, (_, index) =>
            sessionStorage.getItem(sessionStorage.key(index)!),
          ).some((value) => value?.includes(privateQuestion));
          return { handleRetired, retained };
        },
        questionA,
      );
      expect(retired).toEqual({ handleRetired: true, retained: false });
      await pw(input).toHaveValue("");
      expect(await gateway.getRequests(method("start"))).toHaveLength(2);
      const afterB = await gateway.deferNext(method("start"));
      await input.fill(questionB);
      await pane.getByRole("button", { name: "Start research", exact: true }).click();
      const startB = await gateway.waitForRequest(method("start"), { after: afterB });
      expect(startB.params).toMatchObject({ request: { question: questionB } });
      expect(startB.params).not.toEqual(original.params);
      const beforeLateReply = await page.evaluate(() =>
        Object.entries(sessionStorage).filter(([key]) =>
          key.startsWith("openclaw.control.pluginRecovery.v1:"),
        ),
      );
      await gateway.resolveDeferred(
        method("start"),
        read({ ...running, jobId: "late-a-result", question: questionA }),
        { match: { request: { question: questionA } } },
      );
      await evaluateControlUiContext(
        page,
        (app, request) => app.gateway.snapshot.client!.request(request.method, request.params),
        {
          method: method("list"),
          params: { sessionKey, agentId: "main" },
        },
      );
      await pw(input).toHaveValue(questionB);
      await pw(pane.getByText("late-a-result", { exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(() =>
          Object.entries(sessionStorage).filter(([key]) =>
            key.startsWith("openclaw.control.pluginRecovery.v1:"),
          ),
        ),
      ).toEqual(beforeLateReply);
      expect(await gateway.getRequests(method("start"))).toHaveLength(3);
    });
  }, 90_000);

  it("opens native pane, safely navigates citations, handles cancellation/offline/reconnect and clears denied data", async () => {
    await suite.withPage(
      {
        viewport: { width: 1440, height: 1000 },
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (error) => {
          errors.push(error.stack ?? error.message);
          writeFileSync(
            resolve(suite.artifactDir, "page-errors.json"),
            JSON.stringify(errors, null, 2),
          );
        });
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins: [
            {
              pluginId: "deep-research",
              rootDir: resolve("extensions/deep-research"),
              source: "./browser/index.tsx",
            },
          ],
          communityInvite: false,
          assistantAgentId: "main",
          defaultAgentId: "main",
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            ...["list", "read", "start", "cancel", "resume"].map(method),
          ],
          methodResponses: {
            [method("list")]: list(),
            [method("read")]: read(running),
            [method("start")]: {
              __mockError: { code: "UNAVAILABLE", message: "Synthetic lost start reply" },
            },
            [method("cancel")]: read({ ...running, cancelRequested: true, actions: [] }),
          },
        });
        const capture = async (
          name: string,
          surface = page.locator("openclaw-app"),
          content = [surface],
        ) => {
          try {
            const frame = await takeControlUiScreenshotFrame(page, surface, content, {
              animations: "disabled",
              scrollTo: content[0],
            });
            writeFileSync(resolve(suite.artifactDir, `${name}.png`), frame.png);
          } catch (error) {
            await page.screenshot({ path: resolve(suite.artifactDir, `${name}-failure.png`) });
            writeFileSync(
              resolve(suite.artifactDir, `${name}-failure.json`),
              JSON.stringify(
                await Promise.all(
                  [surface, ...content].map((target) =>
                    target.evaluate((element) => {
                      const owners = [];
                      for (
                        let owner: Element | null = element;
                        owner;
                        owner = owner.parentElement
                      ) {
                        owners.push({
                          tag: owner.tagName,
                          className: owner.className,
                          bounds: owner.getBoundingClientRect().toJSON(),
                          scrollTop: owner.scrollTop,
                          scrollHeight: owner.scrollHeight,
                          overflow: getComputedStyle(owner).overflow,
                        });
                      }
                      return owners;
                    }),
                  ),
                ),
                null,
                2,
              ),
            );
            throw error;
          }
        };
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await pw(page.getByText("No messages yet")).toBeVisible();
        await capture("desktop-before");
        await openResearchPanel(page, (launcher) => capture("desktop-launcher", launcher));
        const pane = page.locator(".deep-research-pane");
        const retained = pane.locator(".deep-research-counts div", { hasText: "Sources retained" });
        await pw(pane).toBeVisible();
        try {
          await pw(
            pane.getByText("Start a question to build an evidence-backed report."),
          ).toBeVisible();
        } catch (error) {
          writeFileSync(
            resolve(suite.artifactDir, "native-mount.json"),
            JSON.stringify(
              await page.evaluate(() =>
                [...document.querySelectorAll("openclaw-plugin-view")].map((host) => ({
                  kind: Reflect.get(host, "kind"),
                  key: Reflect.get(host, "contributionKey"),
                  props: Reflect.get(host, "props"),
                  presented: Reflect.get(host, "presented"),
                  html: host.outerHTML,
                  parent: host.parentElement?.outerHTML.slice(0, 12000),
                })),
              ),
              null,
              2,
            ),
          );
          await capture("desktop-mount-failure");
          throw error;
        }
        await capture("desktop-empty", pane, [
          pane.getByRole("heading", { name: "Deep research" }),
        ]);
        // Exercise real native host/GatewayBrowserClient error framing, not a hand-built Error.
        await gateway.setMethodResponse(method("start"), {
          __mockError: {
            code: "INVALID_REQUEST",
            message: "Research rejected before acceptance",
            details: { code: "RESEARCH_START_REJECTED" },
          },
        });
        await pane.getByLabel("Research question").fill("A definitively rejected question");
        await pane.getByRole("button", { name: "Start research", exact: true }).click();
        await pw(pane.getByText("Research rejected before acceptance")).toBeVisible();
        await pw(pane.getByLabel("Research question")).toBeEnabled();
        await pw(pane.getByRole("button", { name: "Start research", exact: true })).toBeEnabled();
        await gateway.setMethodResponse(method("start"), {
          __mockError: { code: "UNAVAILABLE", message: "Synthetic lost start reply" },
        });
        await pane.getByLabel("Research question").fill(question);
        await pane.getByRole("button", { name: "Start research", exact: true }).click();
        await pw(
          pane.getByText(
            "Start outcome uncertain. Retry the same question with the retained request key.",
          ),
        ).toBeVisible();
        await pw(
          pane.getByRole("button", { name: "Retry pending start", exact: true }),
        ).toBeEnabled();
        await gateway.setMethodResponse(method("list"), list(running));
        await gateway.setMethodResponse(method("start"), read(running));
        await pane.getByRole("button", { name: "Retry pending start", exact: true }).click();
        await gateway.waitForRequest(method("start"), {
          match: { sessionKey, agentId: "main", request: { question } },
        });
        await pw(pane.getByText("Gathering evidence (round 1)")).toBeVisible();
        expect((await gateway.getRequests(method("start"))).length).toBe(3);
        const starts = await gateway.getRequests(method("start"));
        const startKeys = starts.map(({ params }) => {
          if (!params || typeof params !== "object" || !("idempotencyKey" in params)) {
            throw new Error("Native start request must carry its idempotency key");
          }
          expect(params).toMatchObject({
            incarnation: "ui-incarnation",
            idempotencyKey: expect.any(String),
          });
          return params.idempotencyKey;
        });
        expect(startKeys[1]).toBe(startKeys[2]);
        expect(startKeys[0]).not.toBe(startKeys[1]);
        // The Gateway announces job changes; the pane refreshes from them.
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(retained.locator("dd")).toHaveText("1");
        const progressed = { ...running, counts: { ...running.counts, sources: 2 } };
        await gateway.setMethodResponse(method("list"), list(progressed));
        await gateway.setMethodResponse(method("read"), read(progressed));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(retained.locator("dd")).toHaveText("2");
        await capture("desktop-running", pane, [pane.getByText("Gathering evidence (round 1)")]);
        await pane.getByRole("button", { name: "Cancel research", exact: true }).click();
        await gateway.waitForRequest(method("cancel"), {
          match: { jobId: id, sessionKey, agentId: "main" },
        });
        await gateway.setMethodResponse(
          method("read"),
          read({ ...running, cancelRequested: true, actions: [] }),
        );
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(
          pane.getByText("Cancellation requested · awaiting terminal observation"),
        ).toBeVisible();
        await gateway.setMethodResponse(method("read"), read(partial));
        await gateway.setMethodResponse(method("list"), list(partial));
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pane.getByRole("button", { name: "Report", exact: true }).click();
        const cite = pane.getByRole("button", { name: "Source S1", exact: true });
        await pw(cite).toBeVisible();
        await pw(pane.getByRole("heading", { name: question, exact: true })).toBeVisible();
        await capture("desktop-after", page.locator("openclaw-app"), [pane]);
        await capture("desktop-report", pane, [cite]);
        await cite.click();
        await pw(pane.getByRole("region", { name: "Research sources" })).toBeVisible();
        await pw(pane.locator("details[open] summary")).toBeFocused();
        await pw(pane.getByText("Model-supported (fallible)", { exact: true })).toBeVisible();
        await pw(pane.getByRole("link", { name: "Open source in new tab ↗" })).toHaveAttribute(
          "rel",
          "noopener noreferrer",
        );
        await capture("desktop-source", pane, [pane.locator("details[open] summary")]);
        await pane.getByRole("button", { name: "Back to citation" }).click();
        await pw(cite).toBeFocused();
        // Actual host responsive panel geometry, same built plugin bytes.
        await page.setViewportSize({ width: 390, height: 844 });
        // Mobile starts with its conversation open, independently of the saved desktop panels.
        await pw(pane).toBeHidden();
        // Mobile Panels restores the research tab opened on desktop.
        await openChatPanels(page, "mobile");
        await pw(pane).toBeVisible();
        await pane.getByRole("button", { name: "Report", exact: true }).click();
        await capture("phone-portrait-report", pane, [cite]);
        await page.setViewportSize({ width: 844, height: 390 });
        await pane.getByRole("button", { name: "Sources (1)", exact: true }).click();
        await capture("phone-landscape-source", pane, [pane.locator("details[open] summary")]);
        expect(await pane.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        await page.setViewportSize({ width: 1440, height: 1000 });
        await gateway.setOnline(false);
        // The native host retires plugin authority on disconnect, including the pane body.
        const unavailable = page.getByText(
          "The plugin that owns this tab is not active on the connected gateway, or it did not provide a panel.",
          { exact: true },
        );
        await pw(unavailable).toBeVisible();
        await pw(pane).toHaveCount(0);
        await capture("desktop-offline", page.locator("openclaw-app"), [unavailable]);
        await gateway.setOnline(true);
        await pw(pane).toBeVisible();
        await pw(pane.getByText("Report ready", { exact: true })).toBeVisible();
        await pw(unavailable).toBeHidden();
        expect((await gateway.getRequests(method("start"))).length).toBe(3);
        await gateway.setMethodResponse(
          method("list"),
          list({ ...running, state: "indeterminate", phase: "indeterminate", actions: [] }),
        );
        await gateway.setMethodResponse(
          method("read"),
          read({
            ...running,
            state: "indeterminate",
            phase: "indeterminate",
            summary: "Submission outcome unknown; not resubmitted.",
            actions: [],
          }),
        );
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pane.getByRole("button", { name: "Progress", exact: true }).click();
        await pw(
          pane.getByText(
            "An operation may have been submitted without a receipt. It will not be blindly restarted.",
          ),
        ).toBeVisible();
        await capture("desktop-indeterminate", pane, [
          pane.getByText("Submission outcome unknown; not resubmitted."),
        ]);
        await gateway.setMethodResponse(method("list"), {
          __mockError: { code: "FORBIDDEN", message: "Session access denied" },
        });
        await gateway.emitGatewayEvent("plugin.deep-research.changed", {});
        await pw(pane.getByText(question, { exact: true })).toHaveCount(0);
        await capture("desktop-denied", pane, [pane.getByRole("alert")]);
        expect(errors).toEqual([]);
        writeFileSync(
          resolve(suite.artifactDir, "assets.json"),
          JSON.stringify(
            await page.evaluate(() =>
              performance
                .getEntriesByType("resource")
                .map((entry) => entry.name)
                .filter((url) => url.includes("/plugins/control-ui/")),
            ),
            null,
            2,
          ),
        );
        writeFileSync(
          resolve(suite.artifactDir, "requests.json"),
          JSON.stringify(await gateway.getRequests(), null, 2),
        );
      },
    );
  }, 120_000);
});
