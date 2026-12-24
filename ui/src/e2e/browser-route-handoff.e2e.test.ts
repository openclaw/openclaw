import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { expectRequestCountStable } from "./chat-flow.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI browser route handoff E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const requestPath = (request: { params?: unknown }) => asNullableRecord(request.params)?.path;
const browserCase = (path: string, response: unknown, address: Record<string, unknown> = {}) => ({
  match: { ...address, path },
  response,
});
type BrowserTab = { targetId: string; title: string; url: string; tabId?: string };
const makeTab = (targetId: string, title: string, url: string) => ({ targetId, title, url });
const browserResponses = (...cases: ReturnType<typeof browserCase>[]) => ({
  "browser.request": { cases },
});
function browserCases(
  tab: BrowserTab,
  screenshot: Record<string, unknown>,
  address: { target?: string; node?: string; query?: { profile: string } } = {},
  tabs: BrowserTab[] = [tab],
) {
  const result = { cssWidth: 100, cssHeight: 100, title: tab.title, url: tab.url };
  const withOperatorInput = (operatorInput: boolean) =>
    address.query ? { ...address, query: { operatorInput, ...address.query } } : address;
  return [
    browserCase("/tabs", { running: true, tabs }, address),
    browserCase("/screenshot", screenshot, { ...withOperatorInput(false), method: "POST" }),
    browserCase("/act", { result }, withOperatorInput(false)),
    browserCase(
      "/operator/input",
      { sent: 1, navigated: false, blockedByDialog: false },
      withOperatorInput(true),
    ),
  ];
}
const png = createSolidPngBuffer(1, 1, { r: 255, g: 255, b: 255 });
const routeMedia = (page: Page) =>
  page.route("**/__openclaw__/assistant-media**", (route) =>
    route.fulfill({
      contentType: "image/png",
      body: png,
    }),
  );

suite.define(() => {
  it("opens a remote dropdown at the tapped point and applies the tapped option", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const tab = makeTab("survey", "Field survey", "https://survey.invalid/");
        const options = ["April", "May"].map((label, index) => ({
          label,
          index,
          selected: index === 0,
        }));
        const click = { kind: "clickCoords", x: 25, y: 25 };
        const choice = { kind: "selectOption", menuId: "month", index: 1 };
        await routeMedia(page);
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "browser.request"],
          methodResponses: browserResponses(
            browserCase(
              "/operator/input",
              { sent: 1, selectMenu: { id: "month", options } },
              { body: { targetId: tab.targetId, inputs: [click] } },
            ),
            ...browserCases(tab, { ...tab, path: "/fixture/survey.png" }),
          ),
        });
        await page.goto(`${suite.server.baseUrl}chat/main`);
        await openChatSidePanelType(page, "Browser");
        const preview = page.locator(".bp-input:visible");
        const rect = (await preview.boundingBox())!;
        await preview.tap({ position: { x: rect.width / 4, y: rect.height / 4 } });
        await page.getByRole("option", { name: "May" }).tap();
        await gateway.waitForRequest("browser.request", {
          match: { path: "/operator/input", body: { targetId: tab.targetId, inputs: [choice] } },
        });
        expect(await page.getByRole("listbox").count()).toBe(0);
      },
    );
  });

  it("cancels a phone address edit before closing the Browser panel", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const tab = makeTab("existing", "Field guide", "https://design.invalid/review");
        await routeMedia(page);
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "browser.request"],
          historyMessages: [{ role: "assistant", content: "Browser panel ready." }],
          methodResponses: browserResponses(
            ...browserCases(tab, {
              targetId: tab.targetId,
              path: "/fixture/field-guide.png",
              url: tab.url,
            }),
            browserCase("/screencast", {
              __mockError: { code: "UNAVAILABLE", message: "Still only" },
            }),
          ),
        });
        await page.goto(`${suite.server.baseUrl}chat/main`);
        await page.getByText("Browser panel ready.").first().waitFor();
        await openChatSidePanelType(page, "Browser");
        const panel = page.locator("openclaw-browser-panel:visible");
        await panel.locator(".bp-shot").waitFor();
        const address = panel.getByRole("textbox", { name: "Page address" });
        await expect.poll(() => address.inputValue()).toBe(tab.url);
        for (const draft of ["studio/docs", "", "mailto:operator@example.invalid"]) {
          await address.fill(draft);
          if (draft.startsWith("mailto:")) {
            await address.press("Enter");
            await panel.getByRole("alert").waitFor();
          }
          await address.press("Escape");
          expect(await panel.isVisible()).toBe(true);
          await expect.poll(() => address.inputValue()).toBe(tab.url);
          expect(await address.evaluate((field) => field.matches(":focus"))).toBe(true);
          expect(await panel.getByRole("alert").count()).toBe(0);
          await expect
            .poll(() =>
              address.evaluate((field: HTMLInputElement) => [
                field.selectionStart,
                field.selectionEnd,
              ]),
            )
            .toEqual([0, tab.url.length]);
        }
        expect((await gateway.getRequests("browser.request")).map(requestPath)).not.toContain(
          "/navigate",
        );
        await address.press("Escape");
        await panel.waitFor({ state: "hidden" });
      },
    );
  });

  it("embeds only the requested existing browser tab and retains its identity across resize", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 180, width: 400 } },
      async ({ page }) => {
        await routeMedia(page);
        const tab = makeTab("existing", "Selected page", "https://selected.example/");
        const gateway = await installMockGateway(page, {
          featureMethods: ["browser.request"],
          operatorScopes: ["operator.admin"],
          methodResponses: browserResponses(
            ...browserCases(
              tab,
              { targetId: tab.targetId, path: "/proof/selected.png", url: tab.url },
              {},
              [makeTab("unrelated", "Other session", "https://other.example/"), tab],
            ),
            browserCase("/screencast", {
              __mockError: { code: "UNAVAILABLE", message: "Screencast unavailable" },
            }),
          ),
        });
        await page.goto(
          `${suite.server.baseUrl}focus/browser?sessionKey=agent%3Amain%3Awork&target=node&node=worker-a&profile=work&targetId=existing`,
        );
        const panel = page.locator("openclaw-browser-panel");
        await panel.locator('.bp-shot[alt="Selected page"]').waitFor();
        expect(await page.locator("openclaw-app-shell, openclaw-desktop-panel").count()).toBe(0);
        expect(await panel.getByRole("button", { name: "New tab", exact: true }).count()).toBe(0);
        await page.setViewportSize({ width: 400, height: 400 });
        await panel.locator(".bp-input").click({ position: { x: 20, y: 20 } });
        await panel.locator(".bp-input").press("Enter");
        await gateway.waitForRequest("browser.request", {
          match: {
            path: "/operator/input",
            body: { targetId: "existing", inputs: [{ kind: "press", key: "Enter" }] },
          },
        });
        const requests = await gateway.getRequests("browser.request");
        for (const request of requests) {
          expect(request.params).toMatchObject({
            target: "node",
            node: "worker-a",
            query: { profile: "work" },
          });
          const envelope = asNullableRecord(request.params);
          expect(["/start", "/tabs/open", "/tabs/focus"]).not.toContain(envelope?.path);
          const targetId = asNullableRecord(envelope?.body)?.targetId;
          if (targetId !== undefined) {
            expect(targetId).toBe("existing");
          }
        }
      },
    );
  });

  it("keeps a wrapped error disclosure clear of the text and inline when it fits", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 320, height: 740 } },
      async ({ page }) => {
        await routeMedia(page);
        const tab = makeTab("existing", "Selected page", "https://selected.example/");
        await installMockGateway(page, {
          featureMethods: ["browser.request"],
          operatorScopes: ["operator.admin"],
          methodResponses: browserResponses(
            ...browserCases(tab, {
              targetId: tab.targetId,
              path: "/proof/selected.png",
              url: tab.url,
            }),
            browserCase("/screencast", {
              __mockError: { code: "UNAVAILABLE", message: "No stream" },
            }),
            browserCase("/navigate", {
              __mockError: { code: "UNAVAILABLE", message: "Reload failed" },
            }),
          ),
        });
        await page.goto(
          `${suite.server.baseUrl}focus/browser?sessionKey=agent%3Amain%3Awork&target=host&profile=work&targetId=existing`,
        );
        const panel = page.locator("openclaw-browser-panel");
        await panel.locator(".bp-shot").waitFor();
        await panel.getByRole("button", { name: "Reload" }).click();
        const alert = panel.getByRole("alert");
        await alert.locator("summary").waitFor();
        await page.evaluate(() => document.fonts.ready);
        const geometry = () =>
          alert.evaluate((note) => {
            const text = document.createRange();
            text.selectNodeContents(note.firstElementChild!);
            const ink = text.getBoundingClientRect();
            const toggle = note.querySelector("summary")!.getBoundingClientRect();
            return { verticalGap: toggle.top - ink.bottom, horizontalGap: toggle.left - ink.right };
          });
        expect((await geometry()).verticalGap).toBeGreaterThanOrEqual(6);
        await page.setViewportSize({ width: 480, height: 740 });
        const inline = await geometry();
        expect(inline.verticalGap).toBeLessThan(0);
        expect(inline.horizontalGap).toBeGreaterThan(0);
      },
    );
  });

  it("keeps a long alternative address on one line and opens its full destination on a phone", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      async ({ page }) => {
        const tab = makeTab("existing", "Design review", "https://design.invalid/");
        await routeMedia(page);
        const gateway = await installMockGateway(page, {
          featureMethods: ["browser.request"],
          operatorScopes: ["operator.admin"],
          methodResponses: browserResponses(
            browserCase("/navigate", { targetId: tab.targetId }),
            ...browserCases(tab, {
              targetId: tab.targetId,
              path: "/fixture/design.png",
              url: tab.url,
            }),
            browserCase("/screencast", {
              __mockError: { code: "UNAVAILABLE", message: "Still only" },
            }),
          ),
        });
        await page.goto(
          `${suite.server.baseUrl}focus/browser?sessionKey=agent%3Amain%3Awork&target=host&profile=work&targetId=existing`,
        );
        const panel = page.locator("openclaw-browser-panel");
        await panel.locator('.bp-shot[alt="Design review"]').waitFor();
        const draft = "studio/assets/56f03e68c20240a98eeff51dfa791bc9";
        const address = panel.getByRole("textbox", { name: "Page address" });
        await address.fill("studio");
        const short = panel.getByRole("button", { name: "Go to https://studio/", exact: true });
        const height = await short.evaluate((button) => button.getBoundingClientRect().height);
        await address.fill(draft);
        const url = "https://" + draft;
        const option = panel.getByRole("button", { name: "Go to " + url, exact: true });
        expect(await option.evaluate((button) => button.getBoundingClientRect().height)).toBe(
          height,
        );
        expect(await option.getAttribute("title")).toBe(url);
        await option.tap();
        await expect
          .poll(async () =>
            (await gateway.getRequests("browser.request")).map((request) => request.params),
          )
          .toContainEqual(
            expect.objectContaining({ path: "/navigate", body: { targetId: tab.targetId, url } }),
          );
      },
    );
  });

  it("shows browser access unavailability without opening another surface", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: ["browser.request"],
          operatorScopes: ["operator.read", "operator.sessions.write"],
          deferredMethods: ["connect"],
          awaitInitialRoster: false,
        });
        await page.goto(
          `${suite.server.baseUrl}focus/browser?sessionKey=agent%3Amain%3Awork&target=host&profile=work&targetId=existing`,
        );
        await page.locator("openclaw-browser-document .connect-splash").waitFor();
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await page
          .getByText(
            "Browser control is unavailable for this connection. Reconnect with browser access.",
          )
          .waitFor();
        await page.keyboard.press("Tab");
        const back = page.getByRole("button", { name: "Back", exact: true });
        const ringFits = await back.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const style = getComputedStyle(button);
          const ring =
            Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
          return (
            button.matches(":focus-visible") &&
            ring > 0 &&
            rect.left >= ring &&
            rect.right + ring <= innerWidth
          );
        });
        expect(ringFits).toBe(true);
        expect(await gateway.getRequests("browser.request")).toEqual([]);
        expect(await page.locator("openclaw-app-shell, openclaw-desktop-panel").count()).toBe(0);
      },
    );
  });

  it.each([true, false])(
    "keeps non-browser metadata inert (history: %s) with browser access enabled",
    async (includeHistory) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1280 } },
        async ({ page }) => {
          await routeMedia(page);
          const details = {
            browserTab: {
              targetId: "forged-tab",
              target: "node",
              node: "forged-node",
              profile: "forged-profile",
              title: "Forged browser",
              url: "https://forged.example/",
            },
          };
          const defaultTab = {
            ...makeTab("default-tab", "Configured default", "https://default.example/"),
            tabId: "t1",
          };
          const gateway = await installMockGateway(page, {
            featureMethods: [...defaultControlUiFeatureMethods, "browser.request"],
            operatorScopes: ["operator.admin", "operator.read", "operator.write"],
            historyMessages: includeHistory
              ? [
                  { role: "user", content: "Read the tool output", timestamp: 1_000 },
                  ...["read", undefined].map((toolName, index) => ({
                    role: "toolResult",
                    toolName,
                    toolCallId: `standalone-${index}`,
                    timestamp: 2_000 + index,
                    content: `Standalone ordinary output ${index}`,
                    details,
                  })),
                  {
                    role: "assistant",
                    timestamp: 3_000,
                    content: [
                      { type: "toolcall", id: "nested-call", name: "read", arguments: {} },
                      {
                        type: "tool_result",
                        id: "nested-call",
                        name: "browser",
                        text: "Nested ordinary output",
                        details,
                      },
                    ],
                  },
                  {
                    role: "toolResult",
                    toolName: "read",
                    timestamp: 4_000,
                    content: [
                      { type: "tool_result", name: "browser", text: "Envelope output", details },
                    ],
                  },
                  { role: "assistant", content: "History is ready.", timestamp: 5_000 },
                ]
              : [{ role: "assistant", content: "History is ready.", timestamp: 5_000 }],
            methodResponses: browserResponses(
              ...browserCases(
                defaultTab,
                { path: "/proof/default.png", targetId: "default-tab" },
                {},
                [defaultTab],
              ),
              browserCase("/screencast", {
                __mockError: {
                  code: "UNAVAILABLE",
                  message: "Browser screencast requires Playwright in this gateway build.",
                  details: { code: "SCREENCAST_UNSUPPORTED", reason: "playwright" },
                },
              }),
            ),
          });
          const browserRequests = () => gateway.getRequests("browser.request");
          await page.goto(`${suite.server.baseUrl}chat`);
          await page.getByText("History is ready.", { exact: true }).waitFor();
          await expectRequestCountStable(gateway, "browser.request", 0);
          expect(await page.locator("openclaw-browser-tab-card").count()).toBe(0);
          for (const selector of [".chat-activity-group__summary", ".chat-tool-msg-summary"]) {
            for (const summary of await page.locator(selector).all()) {
              if ((await summary.getAttribute("aria-expanded")) !== "true") {
                await summary.click();
              }
            }
          }
          if (includeHistory) {
            for (const output of [
              "Standalone ordinary output 0",
              "Standalone ordinary output 1",
              "Nested ordinary output",
              "Envelope output",
            ]) {
              await page.getByText(output, { exact: true }).waitFor();
            }
          }

          await page.locator(".agent-chat__input textarea").fill("Continue reading");
          await page.getByRole("button", { name: "Send message" }).click();
          const send = await gateway.waitForRequest("chat.send");
          const runId = asNullableRecord(send.params)?.idempotencyKey;
          expect.assert(typeof runId === "string");
          await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
          let seq = 0;
          const emitResult = async (
            toolCallId: string,
            name: string | undefined,
            text: string,
            resultDetails: Record<string, unknown> = details,
            resultName = name,
          ) => {
            for (const data of [
              { phase: "start", toolCallId, name, args: {} },
              {
                phase: "result",
                toolCallId,
                name: resultName,
                result: {
                  content: [{ type: "text", text }],
                  details: resultDetails,
                },
              },
            ]) {
              await gateway.emitGatewayEvent("agent", {
                runId,
                seq: ++seq,
                stream: "tool",
                ts: Date.now(),
                sessionKey: "main",
                data,
              });
            }
          };
          for (const [index, name] of ["read", undefined].entries()) {
            await emitResult(`live-${index}`, name, `Live ordinary output ${index}`);
          }
          const liveTurn = page.locator(`.chat-group[data-chat-row-key*="${runId}"]`);
          const tools = liveTurn.locator(".chat-bubble").filter({
            has: page.locator(".chat-tool-msg-summary"),
          });
          const expectToolOutput = async (index: number, label: string, text: string) => {
            const deadline = performance.now() + 15_000;
            const remainingTimeout = () => {
              const remaining = deadline - performance.now();
              if (remaining <= 0) {
                throw new Error(`Timed out waiting for live tool output: ${text}`);
              }
              return { timeout: remaining };
            };
            const tool = tools.nth(index);
            const activity = liveTurn.locator(".chat-activity-group__summary");
            await activity.waitFor(remainingTimeout());
            if ((await activity.getAttribute("aria-expanded", remainingTimeout())) !== "true") {
              await activity.click(remainingTimeout());
            }
            const summary = tool.locator(".chat-tool-msg-summary");
            await summary.getByText(label, { exact: true }).waitFor(remainingTimeout());
            if ((await summary.getAttribute("aria-expanded", remainingTimeout())) !== "true") {
              await summary.click(remainingTimeout());
            }
            const output = tool.getByText(text, { exact: true });
            await output.waitFor(remainingTimeout());
            await output.scrollIntoViewIfNeeded(remainingTimeout());
            remainingTimeout();
          };
          await expectToolOutput(0, "Read", "Live ordinary output 0");
          await expectToolOutput(1, "Tool", "Live ordinary output 1");
          expect(await tools.count()).toBe(2);
          await expectRequestCountStable(gateway, "browser.request", 0);
          expect(await page.locator("openclaw-browser-tab-card").count()).toBe(0);

          await openChatSidePanelType(page, "Browser");
          const panel = page.locator("section.bp");
          await panel.locator('.bp-shot[alt="Configured default"]').waitFor();
          await emitResult(
            "live-after-open",
            "read",
            "Live output after opening Browser",
            details,
            "browser",
          );
          await expectToolOutput(2, "Read", "Live output after opening Browser");
          expect(await tools.count()).toBe(3);
          expect(await page.locator("openclaw-browser-tab-card").count()).toBe(0);
          expect(await panel.locator('.bp-shot[alt="Configured default"]').isVisible()).toBe(true);
          const requests = await browserRequests();
          expect(requests.some((request) => requestPath(request) === "/screenshot")).toBe(true);
          for (const request of requests) {
            expect(request.params).not.toHaveProperty("target");
            expect(request.params).not.toHaveProperty("node");
            expect(request.params).not.toHaveProperty("query.profile");
            expect(requestPath(request)).not.toBe("/tabs/focus");
          }

          await emitResult("browser-control", "browser", "Browser control output", {
            browserTab: {
              target: "host",
              profile: "managed",
              targetId: "default-tab",
              url: "https://default.example/",
            },
          });
          expect(await page.locator("openclaw-browser-tab-card").count()).toBe(0);
          await expect.poll(() => panel.locator(".bp-profile").textContent()).toBe("managed");
          await expect
            .poll(async () =>
              (await browserRequests()).some((request) => {
                const params = asNullableRecord(request.params);
                return (
                  params?.path === "/screenshot" &&
                  params.target === "host" &&
                  asNullableRecord(params.query)?.profile === "managed"
                );
              }),
            )
            .toBe(true);
          expect(
            (await browserRequests()).filter((request) => requestPath(request) === "/tabs/focus"),
          ).toHaveLength(0);
        },
      );
    },
  );

  it.each(["host", "node"])(
    "preserves the latest successful %s route when opening the browser panel",
    async (latestRoute) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1280 } },
        async ({ page }) => {
          await routeMedia(page);
          const hostTab = {
            ...makeTab("t1", "Managed tab", "https://managed.example/"),
            target: "host" as const,
            profile: "managed",
          };
          const nodeTab = {
            ...makeTab("t1", "Node tab", "https://work.example/"),
            target: "node" as const,
            node: "node-a",
            profile: "work",
          };
          const result = (
            browserTab: typeof hostTab | typeof nodeTab,
            id: string,
            timestamp: number,
            isError = false,
          ) => ({
            role: "toolResult",
            toolName: "browser",
            toolCallId: id,
            timestamp,
            content: isError ? "Failed" : "Opened",
            isError,
            details: { browserTab },
          });
          const routes = latestRoute === "node" ? [hostTab, nodeTab] : [nodeTab, hostTab];
          const selected = routes[1]!;
          const sessionKey = "agent:main:main";
          const loginStatus = {
            method: "GET",
            path: "/login",
            query: { card: true },
            tabScope: { sessionKey },
          };
          const gateway = await installMockGateway(page, {
            sessionKey,
            featureMethods: ["chat.metadata", "chat.startup", "browser.request"],
            historyMessages: [
              { role: "user", content: "Open the pages", timestamp: 1_000 },
              result(routes[0]!, "first-open", 2_000),
              result(selected, "latest-open", 3_000),
              result(hostTab, "failed-host-open", 4_000, true),
              { role: "assistant", content: "The pages are ready.", timestamp: 5_000 },
            ],
            methodResponses: browserResponses(
              browserCase("/login", { login: null }, loginStatus),
              ...routes.flatMap((tab) => {
                const address = {
                  target: tab.target,
                  ...("node" in tab ? { node: tab.node } : {}),
                  query: { profile: tab.profile },
                };
                return browserCases(
                  tab,
                  { path: `/proof/${tab.profile}.png`, targetId: "t1", url: tab.url },
                  address,
                  [Object.assign({}, tab, { tabId: "t1" })],
                ).concat(browserCase("/tabs/focus", { ok: true }, address));
              }),
              browserCase("/tabs", {
                running: true,
                tabs: [
                  {
                    ...makeTab("default", "Default Chrome", "https://default.example/"),
                    tabId: "t1",
                  },
                ],
              }),
            ),
          });
          const browserRequests = () => gateway.getRequests("browser.request");
          const focusRequests = async (offset = 0) =>
            (await browserRequests())
              .slice(offset)
              .filter((request) => requestPath(request) === "/tabs/focus");
          await page.goto(`${suite.server.baseUrl}chat`);
          await page.getByText("The pages are ready.", { exact: true }).waitFor();
          expect(await page.locator("openclaw-browser-tab-card").count()).toBe(0);
          expect(await page.locator("section.bp").count()).toBe(0);
          await gateway.waitForRequest("browser.request", { match: loginStatus });
          expect((await browserRequests()).map((request) => request.params)).toEqual([loginStatus]);
          const panel = page.locator("section.bp");
          await openChatSidePanelType(page, "Browser");
          await panel.locator('.bp-shot[alt="' + selected.title + '"]').waitFor();
          expect(await panel.locator(".bp-profile").textContent()).toBe(selected.profile);
          expect(await focusRequests()).toEqual([]);
          const requests = await browserRequests();
          expect(requests[0]?.params).toEqual(loginStatus);
          for (const request of requests.slice(1)) {
            expect(request.params).toMatchObject({
              target: selected.target,
              query: { profile: selected.profile },
              ...("node" in selected ? { node: selected.node } : {}),
            });
          }
          expect(await gateway.getRequests("config.set")).toEqual([]);
          expect(await gateway.getRequests("config.patch")).toEqual([]);
        },
      );
    },
  );
});
