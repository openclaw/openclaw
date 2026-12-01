// Only inference is synthetic; the upload, preview, reload, and download use a real Gateway.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { setAvatar } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const filename = "Release notes - עברית العربية.md";
const headingText = "סיכום גרסה Release 42";
const hebrew = "הגרסה כוללת 123 תיקונים עבור OpenClaw, והבדיקות עברו.";
const arabic = "تم التحقق من الإصدار 42 (Build 123).";
const english = "English checks passed: Build 123.";
const lines = [headingText, hebrew, arabic, english];
const original = Buffer.from(
  [
    "# " + headingText,
    "",
    hebrew,
    "",
    arabic,
    "",
    english,
    "",
    "- פריט ראשון",
    "- פריט שני",
    "",
    "> הבדיקות עברו.",
    "",
    "| סטטוס | גרסה |",
    "| --- | --- |",
    "| תקין | 42 |",
    "",
  ].join("\r\n"),
  "utf8",
);
const prompt = "Please acknowledge the attached release notes.";
const reply = "Release notes received.";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let owner: OpenClawTestInstance | undefined;
const suite = createControlUiE2eSuite({
  name: "Markdown attachment direction with a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    let sequence = 0;
    const provider = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          let body = "";
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            body += chunk;
          });
          request.on("end", () => {
            if (request.method !== "POST" || request.url !== "/v1/responses") {
              response.writeHead(404).end();
              return;
            }
            writeOpenAiResponsesText(response, {
              text: body.includes(prompt) ? reply : "Release notes QA",
              messageId: "markdown-message-" + ++sequence,
              responseId: "markdown-response-" + sequence,
            });
          });
        }),
    });
    const close = () =>
      runQaGatewayFixture(
        async () => {
          await owner?.cleanup();
        },
        async () => {
          provider.listener.closeAllConnections();
          await provider.releaseListener();
        },
        provider.claim.release,
      );
    try {
      owner = await createOpenClawTestInstance({
        name: "markdown-attachment-rtl",
        entrypoint: ["dist/index.js"],
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        config: {
          gateway: { controlUi: { enabled: true, root: path.resolve("dist/control-ui") } },
          cron: { enabled: false },
          agents: {
            defaults: { model: "rtl-fixture/echo", modelPolicy: { allow: ["rtl-fixture/*"] } },
            entries: { main: { identity: { name: "Release notes QA" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "rtl-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-unused-key",
                baseUrl: "http://127.0.0.1:" + provider.claim.port + "/v1",
                request: { allowPrivateNetwork: true },
                models: [{ id: "echo", name: "Echo" }],
              },
            },
          },
          plugins: { allow: ["openai"] },
        },
      });
      const profile = ensureGatewayOwnerProfile("Markdown QA", { env: owner.env });
      const avatar = await readFile("ui/public/apple-touch-icon.png");
      expect(setAvatar(profile.id, avatar, "image/png", { env: owner.env }).ok).toBe(true);
      await owner.startGateway();
      return { baseUrl: "http://127.0.0.1:" + owner.port + "/", close };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, close);
    }
  },
});

async function linePositions(surface: Locator, expectedLines: string[]) {
  return surface.evaluate((element, probes) => {
    const boundary = element.getBoundingClientRect();
    const range = document.createRange();
    const x = (node: Text, offset: number) => {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      return (rect.left + rect.right) / 2 - boundary.left;
    };
    return {
      width: boundary.width,
      rows: probes.map((line) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          if (!(node instanceof Text)) {
            continue;
          }
          const offset = node.data.indexOf(line);
          if (offset < 0) {
            continue;
          }
          const text = node;
          return {
            first: x(text, offset),
            second: x(text, offset + 1),
            last: x(text, offset + line.length - 1),
            tokens: ["Release", "OpenClaw", "Build", "42", "123"].flatMap((token) => {
              const start = line.indexOf(token);
              return start < 0
                ? []
                : [
                    {
                      token,
                      first: x(text, offset + start),
                      last: x(text, offset + start + token.length - 1),
                    },
                  ];
            }),
          };
        }
        throw new Error("Missing rendered text: " + line);
      }),
    };
  }, expectedLines);
}

suite.define(() => {
  it("keeps mixed-direction Markdown source readable and downloads the exact original after reload", async () => {
    const instance = owner;
    if (!instance) {
      throw new Error("Gateway fixture is not running");
    }
    const file = path.join(suite.artifactDir, filename);
    await writeFile(file, original);
    await suite.withPage(
      { locale: "en-US", colorScheme: "dark", viewport: { width: 1440, height: 1000 } },
      async ({ page }) => {
        await page.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v2",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        await pairControlUiPage(page, async (argv) => {
          const result = await instance.cli(argv);
          expect(result.code, result.stderr).toBe(0);
          return result.stdout;
        });
        await page.goto(new URL("chat/main", suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(page);
        const appBundle = await page
          .locator('script[type="module"][src]')
          .first()
          .getAttribute("src");
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.locator('.agent-chat__attach-menu-option[data-value="file"]').click(),
        ]);
        await chooser.setFiles(file);
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await page.getByText(reply, { exact: true }).waitFor();

        const open = page.getByRole("button", {
          name: "Open " + filename + " in the side panel",
          exact: true,
        });
        const panel = page.locator("openclaw-chat-detail-panel:visible");
        const article = panel.locator(".sidebar-attachment-preview__markdown");
        const heading = article.getByRole("heading", { name: headingText, exact: true });
        const renderedContent = [
          heading,
          ...lines.slice(1).map((line) => article.getByText(line, { exact: true })),
        ];
        const capture = async (name: string, content: Locator[]) => {
          const frame = await takeControlUiScreenshotFrame(page, panel, content, {
            animations: "disabled",
            elements: [panel],
          });
          await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
          await writeFile(
            path.join(suite.artifactDir, name + "-panel.png"),
            frame.elements[0]!.png,
          );
        };
        await open.click();
        await heading.waitFor();
        await capture("01-rendered", renderedContent);
        await page.reload();
        await waitForControlUiGatewayReady(page);
        if (!(await heading.isVisible())) {
          await open.click();
        }
        await heading.waitFor();
        await capture("02-reloaded-rendered", renderedContent);
        const rendered = await linePositions(article, lines);
        const structure = await article.evaluate((el) => {
          const quote = el.querySelector("blockquote");
          const list = el.querySelector("ul");
          return {
            border: quote && [
              getComputedStyle(quote).borderLeftWidth,
              getComputedStyle(quote).borderRightWidth,
            ],
            padding: list && [
              Number.parseFloat(getComputedStyle(list).paddingLeft),
              Number.parseFloat(getComputedStyle(list).paddingRight),
            ],
            tableHeaders: Array.from(
              el.querySelectorAll("thead th"),
              (cell) => cell.getBoundingClientRect().x,
            ),
          };
        });

        const originalLink = panel.getByRole("link", { name: "Download " + filename, exact: true });
        const href = await originalLink.getAttribute("href");
        expect(href).toBeTruthy();
        const mediaUrl = new URL(href!, page.url());
        expect(mediaUrl.origin).toBe(new URL(page.url()).origin);
        expect(mediaUrl.pathname).toMatch(/media/);
        const [download] = await Promise.all([page.waitForEvent("download"), originalLink.click()]);
        const bytes = await readControlUiE2eDownload(download);
        const served = await page.request.get(mediaUrl.href);
        expect(served.ok()).toBe(true);
        const mime = served.headers()["content-type"];
        expect(mime).toMatch(/^text\/(?:markdown|plain)(?:;|$)/);
        expect(await served.body()).toEqual(original);
        expect(download.suggestedFilename()).toBe(filename);
        expect(bytes).toEqual(original);
        await writeFile(path.join(suite.artifactDir, "downloaded-original.md"), bytes);

        await panel.getByRole("button", { name: "View raw text", exact: true }).click();
        const rawView = panel.locator(".sidebar-attachment-preview__text:visible");
        await rawView.waitFor();
        await capture("03-raw-text", [rawView]);
        const raw = await linePositions(rawView, lines);
        await writeFile(
          path.join(suite.artifactDir, "observed.json"),
          JSON.stringify(
            {
              appBundle,
              chromium: suite.browser.version(),
              filename: download.suggestedFilename(),
              bytes: bytes.length,
              uploadedSha256: sha256(original),
              downloadedSha256: sha256(bytes),
              mime,
              status: served.status(),
              rendered,
              structure,
              raw,
            },
            null,
            2,
          ),
        );
        expect(structure.border).toEqual(["0px", "3px"]);
        expect(structure.padding?.[0]).toBe(0);
        expect(structure.padding?.[1]).toBeGreaterThan(0);
        expect(structure.tableHeaders[0]).toBeGreaterThan(structure.tableHeaders[1]!);
        for (const row of rendered.rows.slice(0, 3)) {
          expect(row.first).toBeGreaterThan(row.second);
        }
        const renderedEnglish = rendered.rows[3]!;
        expect(renderedEnglish.last, "English period in the rendered document").toBeGreaterThan(
          renderedEnglish.first,
        );
        for (const row of [...rendered.rows, ...raw.rows]) {
          for (const { token, first, last } of row.tokens) {
            expect(first, token).toBeLessThan(last);
          }
        }
        for (const row of raw.rows.slice(0, 3)) {
          expect(row.first).toBeGreaterThan(raw.width / 2);
        }
        for (const row of raw.rows.slice(1, 3)) {
          expect(row.last).toBeLessThan(row.first);
        }
        const englishRow = raw.rows[3]!;
        expect(englishRow.first).toBeLessThan(raw.width / 2);
        expect(englishRow.first).toBeLessThan(englishRow.last);
      },
    );
  }, 75_000);
});
