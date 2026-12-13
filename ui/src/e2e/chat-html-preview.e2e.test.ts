// Uses the real isolated sandbox listener with deterministic Gateway file data.
import { writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildSandboxHostPath } from "../../../src/agents/sandbox-host.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createSandboxHostHttpServer } from "../../../src/gateway/mcp-app-sandbox-http.js";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { selectFileAction } from "./chat-file-actions.test-support.ts";
import { fulfillWithControlUiCsp } from "./control-ui-csp.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "HTML file tab sandbox",
  startServerBeforeBrowser: true,
});
const scripts = {
  "blocking.js":
    'document.documentElement.dataset.blockingSawApp = String(Boolean(document.querySelector("#app")));',
  "setup.js": 'window.previewState = "ready";',
  "render.js":
    'var previewApp = document.querySelector("#app"); function previewSuffix() { return this === window ? " in order" : " strict"; } previewApp.textContent = window.previewState + " " + String(Boolean(document.querySelector("#app")));',
  "after.js": "previewApp.textContent += (0, window.previewSuffix)();",
};
const deferredScripts =
  '<script src="blocking.js"></script><script type="module" src="setup.js"></script><script defer src="render.js"></script><script defer src="after.js"></script>';
const source = `<!doctype html>
<html><head><style>body{font:16px system-ui;padding:20px}h1{color:rgb(12, 34, 56)}</style>${deferredScripts}</head>
<body><div id="app">waiting</div><h1>Local HTML page</h1><button id="count">Count</button><output id="value">0</output>
<input aria-label="Local note"><script>
let count=0;document.querySelector('#count').onclick=()=>document.querySelector('#value').textContent=String(++count);
</script><nav><a href="#discrepancies">Jump to discrepancies</a>
<a href=" \t\n#discrepancies">Whitespace section</a>
<a href="#雪">Unicode section</a><a href="#%E9%9B%AA">Encoded section</a>
<a href="#legacy">Named anchor</a><a href="#">Back to top</a></nav>
<section style="margin-top:1800px;padding-bottom:1200px"><h2 id="discrepancies">Discrepancies</h2>
<h2 id="雪">Snow</h2><a name="legacy">Legacy section</a></section></body></html>`;
const editedSource = source.replace("Local HTML page", "Unsaved HTML draft");
// Self-contained reports with embedded data exceed the generic text-preview budget.
const attachmentSource = `${source.replace(deferredScripts, "")}<!--${"x".repeat(1_700_000)}-->`;

function fileResponse(content: string) {
  return {
    root: "/workspace",
    sessionKey: "agent:main:main",
    file: {
      name: "page.html",
      path: "page.html",
      workspacePath: "page.html",
      content,
      contentEncoding: "utf8",
      hash: "a".repeat(64),
      kind: "read",
      missing: false,
      previewKind: "text",
      mimeType: "text/html",
      size: Buffer.byteLength(content),
    },
  };
}

function withSandbox(
  test: Parameters<typeof suite.runScenario>[0],
  run: (port: number) => Promise<void>,
) {
  let sandbox: Server | undefined;
  return suite.runScenario(test, {
    run: async () => {
      sandbox = createSandboxHostHttpServer();
      await run(Number(new URL(await listenLoopback(sandbox)).port));
    },
    close: async () => {
      if (sandbox) {
        await closeHttpServer(sandbox);
      }
    },
  });
}

suite.define(() => {
  it("delivers HiDPI coordinate clicks inside the HTML preview after navigation", async (test) => {
    await withSandbox(test, async (sandboxPort) => {
      const html =
        '<details><summary style="padding:8px;width:160px">Batch notes</summary><p>Six boxes of winter pears.</p></details>';
      await suite.withPage(
        {
          viewport: { width: 1280, height: 720 },
          serviceWorkers: "block",
          permissions: ["local-network-access"],
        },
        async ({ page, context }) => {
          await page.route(`${suite.server.baseUrl}packing-slip.html`, (route) =>
            route.fulfill({ contentType: "text/html", body: html }),
          );
          await page.goto(`${suite.server.baseUrl}packing-slip.html`);
          const emulation = await context.newCDPSession(page);
          await emulation.send("Emulation.setDeviceMetricsOverride", {
            width: 1280,
            height: 720,
            deviceScaleFactor: 2,
            mobile: false,
            screenWidth: 1280,
            screenHeight: 720,
          });
          await page.mouse.click(96, 24);
          expect(
            await page.locator("details").evaluate((element) => element.hasAttribute("open")),
          ).toBe(true);
          const gateway = await installMockGateway(page, {
            workspace: "/workspace",
            historyMessages: [
              {
                role: "assistant",
                timestamp: Date.now(),
                content: [{ type: "text", text: "Open [page](page.html)." }],
              },
            ],
            methodResponses: {
              "sessions.files.get": fileResponse(html),
              "canvas.document.preview": {
                html,
                sandboxUrl: buildSandboxHostPath({ blockDescendantFrames: true }),
                sandboxPort,
                sandboxOrigin: `http://127.0.0.1:${sandboxPort}`,
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          await gateway.waitForRequest("sessions.messages.subscribe");
          await page.locator('a.markdown-file-link[data-file-path="page.html"]').click();
          const outer = page.locator(
            "openclaw-chat-detail-panel:visible .chat-html-preview__frame",
          );
          const document = outer.contentFrame().frameLocator("iframe");
          const summary = document.locator("summary");
          await summary.waitFor();
          await page
            .locator("openclaw-chat-detail-panel:visible openclaw-chat-html-preview [role=status]")
            .waitFor({ state: "hidden" });
          await page.locator(".sidebar-region").evaluate(async (region) => {
            await Promise.all(
              region
                .getAnimations({ subtree: true })
                .filter(
                  (animation) =>
                    animation.playState === "running" &&
                    Number.isFinite(animation.effect?.getComputedTiming().endTime),
                )
                .map((animation) => animation.finished),
            );
          });
          await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(2);
          const bounds = await outer.boundingBox();
          expect(bounds).not.toBeNull();
          const point = await summary.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          });
          expect(
            await document.locator("details").evaluate((element) => element.hasAttribute("open")),
          ).toBe(false);
          const x = bounds!.x + point.x;
          const y = bounds!.y + point.y;
          const pointer = await summary.evaluateHandle((element) => {
            const receipt = { reached: false };
            element.addEventListener("pointermove", (event) => {
              receipt.reached ||= event.isTrusted && event.target === element;
            });
            return receipt;
          });
          await expect
            .poll(async () => {
              await page.mouse.move(x, y);
              return pointer.evaluate((receipt) => receipt.reached);
            })
            .toBe(true);
          await page.mouse.click(x, y);
          await expect
            .poll(() =>
              document.locator("details").evaluate((element) => element.hasAttribute("open")),
            )
            .toBe(true);
          await emulation.detach();
        },
      );
    });
  });

  for (const mode of ["scripts", "strict"] as const) {
    it(`renders HTML with ${mode} and retains Source in the same file tab`, async (test) => {
      await withSandbox(test, async (sandboxPort) => {
        const sandboxUrl = buildSandboxHostPath({ blockDescendantFrames: true });
        await suite.withPage(
          {
            viewport: { width: 1440, height: 1000 },
            serviceWorkers: "block",
            permissions: ["local-network-access"],
          },
          async ({ page }) => {
            const mediaUrl =
              "/__openclaw__/assistant-media?source=attachment.htm&mediaTicket=html-preview";
            await page.route("**/__openclaw__/assistant-media?**", (route) =>
              route.fulfill({
                contentType: "text/html; charset=utf-8",
                body: attachmentSource,
                headers: { "Content-Disposition": 'attachment; filename="attachment.htm"' },
              }),
            );
            const view = (html: string) => ({
              html,
              sandboxUrl,
              sandboxPort,
              sandboxOrigin: `http://127.0.0.1:${sandboxPort}`,
            });
            const gateway = await installMockGateway(page, {
              workspace: "/workspace",
              featureMethods: [
                ...defaultControlUiFeatureMethods,
                "sessions.files.assets",
                "sessions.files.set",
                "canvas.document.preview",
              ],
              historyMessages: [
                {
                  role: "assistant",
                  timestamp: Date.now(),
                  content: [
                    { type: "text", text: "Open [page](page.html)." },
                    {
                      type: "attachment",
                      attachment: {
                        kind: "document",
                        label: "attachment.htm",
                        mimeType: "text/html",
                        url: mediaUrl,
                      },
                    },
                  ],
                },
              ],
              methodResponses: {
                "sessions.files.get": fileResponse(source),
                "sessions.files.assets": {
                  assets: Object.entries(scripts).map(([ref, code]) => ({
                    ref,
                    mimeType: "text/javascript",
                    content: Buffer.from(code).toString("base64"),
                  })),
                },
                "canvas.document.preview": {
                  cases: [
                    { match: { html: source }, response: view(source) },
                    { match: { html: editedSource }, response: view(editedSource) },
                    { match: { html: attachmentSource }, response: view(attachmentSource) },
                  ],
                },
              },
            });
            // Exercise the production app CSP, not a srcdoc demo that accidentally
            // permits scripts only because a dev server omitted the app policy.
            await page.route(`${suite.server.baseUrl}chat`, (route) =>
              fulfillWithControlUiCsp(route, "Content-Security-Policy"),
            );
            if (mode === "strict") {
              await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, async (route) => {
                await route.fulfill({
                  json: { ...createControlUiMockBootstrapConfig(), embedSandbox: "strict" },
                });
              });
            }
            await page.goto(`${suite.server.baseUrl}chat`);
            await gateway.waitForRequest("sessions.messages.subscribe");
            const panel = page.locator("openclaw-chat-detail-panel:visible");
            const outer = panel.locator(".chat-html-preview__frame");
            const frameTop = () =>
              outer.evaluate(
                (frame) =>
                  frame.getBoundingClientRect().top -
                  frame.closest(".chat-html-preview")!.getBoundingClientRect().top,
              );
            let loadingTop: number | undefined;
            await page.route(
              `http://127.0.0.1:${sandboxPort}${sandboxUrl}`,
              async (route) => {
                loadingTop = await frameTop();
                await route.continue();
              },
              { times: 1 },
            );
            await page
              .locator('a.markdown-file-link[data-file-path="page.html"]')
              .filter({ hasText: /^page$/ })
              .click();
            await outer.waitFor();
            const document = outer.contentFrame().frameLocator("iframe");
            await document.getByRole("heading", { name: "Local HTML page" }).waitFor();
            await panel
              .locator("openclaw-chat-html-preview [role=status]")
              .waitFor({ state: "hidden" });
            expect(await frameTop()).toBe(loadingTop);
            expect(await outer.contentFrame().locator("iframe").getAttribute("sandbox")).toBe(
              mode === "strict" ? "" : "allow-scripts allow-forms",
            );
            expect(
              await document.locator("h1").evaluate((heading) => getComputedStyle(heading).color),
            ).toBe("rgb(12, 34, 56)");
            await document.getByRole("button", { name: "Count", exact: true }).click();
            expect(await document.locator("output").textContent()).toBe(
              mode === "strict" ? "0" : "1",
            );
            expect(await panel.locator(".cm-editor").count()).toBe(0);
            const tab = page
              .locator(".side-panel__header .tabstrip-tab")
              .filter({ hasText: "page.html" });
            expect(await tab.count()).toBe(1);
            const originalFrame = await outer.elementHandle();
            if (mode === "scripts") {
              expect(await gateway.getRequests("sessions.files.assets")).toMatchObject([
                { params: { path: "/workspace/page.html", refs: Object.keys(scripts) } },
              ]);
              expect(await document.locator("html").getAttribute("data-blocking-saw-app")).toBe(
                "false",
              );
              expect(await document.locator("#app").textContent()).toBe("ready true in order");
              const isolation = await document.locator("body").evaluate(() => {
                let topDenied = false;
                try {
                  void window.top?.document;
                } catch {
                  topDenied = true;
                }
                return { topDenied, api: typeof Reflect.get(window, "openclaw") };
              });
              expect(isolation).toEqual({ topDenied: true, api: "undefined" });
            }
            await document.getByRole("textbox", { name: "Local note" }).fill("Retain this page");
            const heading = document.getByRole("heading", { name: "Local HTML page" });
            const originalHeading = await heading.elementHandle();
            const originalOuterUrl = await outer.getAttribute("src");
            for (const [name, selector] of [
              ["Jump to discrepancies", "#discrepancies"],
              ["Whitespace section", "#discrepancies"],
              ["Unicode section", "#雪"],
              ["Encoded section", "#雪"],
              ["Named anchor", '[name="legacy"]'],
            ]) {
              await document.getByRole("link", { name, exact: true }).click();
              await expect
                .poll(() =>
                  document.locator(selector!).evaluate((target) => {
                    const bounds = target.getBoundingClientRect();
                    return (
                      window.scrollY > 0 && bounds.top >= -1 && bounds.top < window.innerHeight
                    );
                  }),
                )
                .toBe(true);
              // Navigation must retain the document after the target has actually scrolled.
              expect(await originalHeading!.evaluate((element) => element.isConnected)).toBe(true);
              expect(
                await heading.evaluate(
                  (element, original) => element === original,
                  originalHeading,
                ),
              ).toBe(true);
              expect(await document.getByRole("textbox", { name: "Local note" }).inputValue()).toBe(
                "Retain this page",
              );
            }
            await document.getByRole("link", { name: "Back to top", exact: true }).click();
            await expect.poll(() => heading.evaluate(() => window.scrollY)).toBe(0);
            expect(
              await heading.evaluate((element, original) => element === original, originalHeading),
            ).toBe(true);
            expect(await outer.getAttribute("src")).toBe(originalOuterUrl);
            expect(await gateway.getRequests("canvas.document.preview")).toHaveLength(1);
            await selectFileAction(panel, "Source");
            await panel.locator(".cm-editor").waitFor();
            const editor = await panel.locator(".cm-editor").elementHandle();
            await selectFileAction(panel, "Preview");
            expect(await originalFrame!.evaluate((frame) => frame.isConnected)).toBe(true);
            expect(await document.getByRole("textbox", { name: "Local note" }).inputValue()).toBe(
              "Retain this page",
            );
            await page
              .getByRole("button", { name: "Open attachment.htm in the side panel", exact: true })
              .click();
            await outer.waitFor();
            const attachmentDocument = outer.contentFrame().frameLocator("iframe");
            await attachmentDocument.getByRole("heading", { name: "Local HTML page" }).waitFor();
            await panel
              .locator("openclaw-chat-html-preview [role=status]")
              .waitFor({ state: "hidden" });
            const header = await page.locator(".side-panel__header:visible").boundingBox();
            const paneWidth = {
              x: expect.closeTo(header!.x, 0),
              width: expect.closeTo(header!.width, 0),
            };
            for (const part of [
              panel.locator(".sidebar-file-view__path-bar"),
              panel.locator(".sidebar-file-toolbar"),
              outer,
            ]) {
              expect(await part.boundingBox()).toMatchObject(paneWidth);
            }
            for (const height of [1000, 480]) {
              await page.setViewportSize({ width: 1440, height });
              await expect
                .poll(async () => {
                  const frame = await outer.boundingBox();
                  const available = await panel.locator(".sidebar-content").evaluate((element) => {
                    const bounds = element.getBoundingClientRect();
                    return (
                      bounds.bottom - Number.parseFloat(getComputedStyle(element).paddingBottom)
                    );
                  });
                  return Math.abs(frame!.y + frame!.height - available);
                })
                .toBeLessThanOrEqual(1);
              const frame = await outer.boundingBox();
              const viewport = await attachmentDocument.locator("body").evaluate(() => ({
                width: window.innerWidth,
                height: window.innerHeight,
              }));
              expect(viewport.width).toBeCloseTo(frame!.width, 0);
              expect(viewport.height).toBeCloseTo(frame!.height, 0);
            }
            await page.setViewportSize({ width: 1440, height: 1000 });
            const attachmentFrame = await outer.elementHandle();
            await selectFileAction(panel, "Source");
            const sourceBlock = panel.locator("pre:visible");
            expect(await sourceBlock.textContent()).toBe(attachmentSource);
            const toolbar = await panel.locator(".sidebar-file-toolbar").boundingBox();
            expect(await sourceBlock.boundingBox()).toMatchObject({
              ...paneWidth,
              y: expect.closeTo(toolbar!.y + toolbar!.height, 0),
            });
            expect(await panel.locator("a[download]").getAttribute("href")).toBe(mediaUrl);
            await tab.click();
            expect(await originalFrame!.evaluate((frame) => frame.isConnected)).toBe(true);
            expect(await attachmentFrame!.evaluate((frame) => frame.isConnected)).toBe(true);
            expect(await document.getByRole("textbox", { name: "Local note" }).inputValue()).toBe(
              "Retain this page",
            );
            await selectFileAction(panel, "Edit file");
            await panel.locator('.cm-content[contenteditable="true"]').fill(editedSource);
            await selectFileAction(panel, "Preview");
            await document.getByRole("heading", { name: "Unsaved HTML draft" }).waitFor();
            expect(await gateway.getRequests("sessions.files.set")).toEqual([]);
            await selectFileAction(panel, "Source");
            expect(await editor!.evaluate((element) => element.isConnected)).toBe(true);
            expect(await panel.locator(".cm-content").textContent()).toContain(
              "Unsaved HTML draft",
            );
            expect(await panel.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(
              true,
            );
            expect(await tab.count()).toBe(1);
            expect(await gateway.getRequests("canvas.document.view")).toEqual([]);
            expect(await gateway.getRequests("wake")).toEqual([]);
            expect(await gateway.getRequests("chat.send")).toEqual([]);
          },
        );
      });
    });

    it(`retains in-page navigation outside the resource CSP subset with ${mode}`, async (test) => {
      const policy = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'";
      const report = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}">
<style>body{font:16px system-ui;padding:20px}section{margin-top:1800px;padding-bottom:1200px}</style>
</head><body><h1>Review notes</h1><a href="#details">Read details</a>
<input aria-label="Local note"><script>document.documentElement.dataset.ran="yes"</script>
<section><h2 id="details">Details</h2><p>The selected report stays open.</p></section></body></html>`;
      const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR ? suite.artifactDir : undefined;
      const viewport = { width: 1440, height: 1000 };
      await withSandbox(test, async (sandboxPort) => {
        await suite.withPage(
          {
            viewport,
            permissions: ["local-network-access"],
            ...(artifactDir ? { recordVideo: { dir: artifactDir, size: viewport } } : {}),
          },
          async ({ page }) => {
            const gateway = await installMockGateway(page, {
              workspace: "/workspace",
              featureMethods: [
                ...defaultControlUiFeatureMethods,
                "canvas.document.preview",
                "sessions.files.preview",
              ],
              historyMessages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Open [report](page.html)." }],
                },
              ],
              methodResponses: {
                "sessions.files.get": fileResponse(report),
                "canvas.document.preview": {
                  html: report,
                  sandboxUrl: buildSandboxHostPath({ blockDescendantFrames: true }),
                  sandboxPort,
                  sandboxOrigin: `http://127.0.0.1:${sandboxPort}`,
                },
                "sessions.files.preview": { status: "unsupported", html: report, omitted: 0 },
              },
            });
            await page.route(`${suite.server.baseUrl}chat`, (route) =>
              fulfillWithControlUiCsp(route, "Content-Security-Policy"),
            );
            await page.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, (route) =>
              route.fulfill({
                json: { ...createControlUiMockBootstrapConfig(), embedSandbox: mode },
              }),
            );
            await page.goto(`${suite.server.baseUrl}chat`);
            await gateway.waitForRequest("sessions.messages.subscribe");
            await page.locator('a.markdown-file-link[data-file-path="page.html"]').click();
            const panel = page.locator("openclaw-chat-detail-panel:visible");
            const outer = panel.locator(".chat-html-preview__frame");
            const document = outer.contentFrame().frameLocator("iframe");
            const heading = document.getByRole("heading", { name: "Review notes", exact: true });
            await heading.waitFor();
            await panel
              .getByRole("status")
              .filter({ hasText: "Switch to Source to see the HTML." })
              .waitFor();
            expect(
              await document
                .locator('meta[http-equiv="Content-Security-Policy"]')
                .getAttribute("content"),
            ).toBe(policy);
            expect(await document.locator("html").getAttribute("data-ran")).toBeNull();
            expect(await outer.contentFrame().locator("iframe").getAttribute("sandbox")).toBe(
              mode === "strict" ? "" : "allow-scripts allow-forms",
            );
            expect(
              await heading.evaluate(() => {
                try {
                  void localStorage.length;
                  return false;
                } catch {
                  return true;
                }
              }),
            ).toBe(true);
            await document.getByRole("textbox", { name: "Local note" }).fill("Retain this report");
            const originalHeading = await heading.elementHandle();
            const capture = async (name: string) => {
              if (artifactDir) {
                const frame = await takeControlUiScreenshotFrame(page, panel, [outer], {
                  animations: "disabled",
                });
                await writeFile(join(artifactDir, `${mode}-${name}.png`), frame.png);
              }
            };
            await capture("before-click");
            await document.getByRole("link", { name: "Read details", exact: true }).click();
            await expect
              .poll(() =>
                document.locator("#details").evaluate((target) => {
                  const bounds = target.getBoundingClientRect();
                  return window.scrollY > 0 && bounds.top >= -1 && bounds.top < window.innerHeight;
                }),
              )
              .toBe(true);
            expect(
              await heading.evaluate((element, original) => element === original, originalHeading),
            ).toBe(true);
            expect(await document.getByRole("textbox", { name: "Local note" }).inputValue()).toBe(
              "Retain this report",
            );
            await capture("after-click");
            expect(await gateway.getRequests("canvas.document.preview")).toHaveLength(1);
            expect(await gateway.getRequests("sessions.files.assets")).toEqual([]);
          },
          async ({ page, context }) => {
            const video = page.video();
            await suite.closeBrowserContext(context);
            if (artifactDir) {
              await video?.saveAs(join(artifactDir, `${mode}-fragment.webm`));
            }
          },
        );
      });
    });
  }
});
