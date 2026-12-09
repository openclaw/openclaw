import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { appendTranscriptMessages } from "../../../src/config/sessions/session-accessor.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const key = "agent:main:session-title-phrase-check";
const target = "agent:main:design-notes";
const stage = process.env.OPENCLAW_CHAT_FIND_PROOF_STAGE ?? "before";
const repaired = stage === "after";
let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
const suite = createControlUiE2eSuite({
  name: "Session-title phrase Find through a real Gateway",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) { client = await connectChatGateway(instance, signal); },
    async close() { await client?.stopAndWait(); },
  },
  async startServer() {
    instance = await createChatGatewayInstance({
      name: "session-title-phrase-proof", provider: "history-fixture",
      identity: "Release assistant", model: "unused",
      baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic-unused-key",
      models: [{ id: "unused", name: "Unused fixture model" }],
      entrypoint: ["dist/index.js"],
      config: { update: { checkOnStart: false }, browser: { enabled: false } },
    });
    try {
      ensureGatewayOwnerProfile("Synthetic viewer", { env: instance.env });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: () => instance.cleanup() };
    } catch (error) {
      return runQaGatewayFixture(async () => { throw error; }, () => instance.cleanup());
    }
  },
});

suite.define(() => {
  it("checks phrases crossing a session title beside a plain-text control", async () => {
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key, agentId: "main", label: "Session title phrase check",
    });
    await client.request("sessions.create", {
      key: target, agentId: "main", label: "Design notes",
    });
    const messages = [
      ["linked-prompt", "user", "Show the linked session example."],
      ["linked-reply", "assistant", "**Linked session reference**\n\nFor the release, see agent:main:design-notes. This is ready."],
      ["plain-prompt", "user", "Show the plain-text control."],
      ["plain-reply", "assistant", "**Plain-text control**\n\nFor the release, see Design notes. This is ready."],
    ];
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env: instance.env },
      { messages: messages.map(([eventId, role, value], index) => ({
        eventId,
        message: { role, content: [{ type: "text", text: value }],
          timestamp: Date.now() + index * 1000 },
      })) },
    );
    const context = await suite.newBrowserContext({
      viewport: { width: 1280, height: 900 }, colorScheme: "light",
      reducedMotion: "reduce", serviceWorkers: "block",
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await pairFixture(page, instance);
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
    await waitForControlUiGatewayReady(page);
    await assertServedUi(page, suite.server.baseUrl);
    const { pane, composer } = chatControls(page);
    const linked = pane.locator('[data-entry-id="linked-reply"]');
    const plain = pane.locator('[data-entry-id="plain-reply"]');
    const titleLink = linked.locator("a.markdown-session-link--titled");
    await plain.waitFor();
    await titleLink.getByText("Design notes", { exact: true }).waitFor();
    const states: unknown[] = [];
    const record = async (stage: string) => {
      const state = { stage, linkedVisible: await linked.isVisible(), plainVisible: await plain.isVisible(),
        linkedText: await linked.count() ? await linked.innerText() : null,
        plainText: await plain.count() ? await plain.innerText() : null };
      states.push(state);
      const frame = await takeControlUiScreenshotFrame(page, pane, [composer], {
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, stage + "-clean.png"), frame.png);
    };
    expect(await linked.isVisible()).toBe(true);
    expect(await plain.isVisible()).toBe(true);
    await record("unfiltered");
    await composer.press("ControlOrMeta+f");
    const search = pane.getByRole("textbox", { name: "Search loaded messages" });
    await search.waitFor();
    await search.fill("Design notes");
    await expect.poll(() => linked.isVisible()).toBe(true);
    await expect.poll(() => plain.isVisible()).toBe(true);
    await record("title-only");
    await search.fill("see Design notes");
    await expect.poll(() => linked.isVisible()).toBe(repaired);
    await expect.poll(() => plain.isVisible()).toBe(true);
    await record(stage + "-prefix-phrase");
    await search.fill("Design notes. This");
    await expect.poll(() => linked.isVisible()).toBe(repaired);
    await expect.poll(() => plain.isVisible()).toBe(true);
    await record(stage + "-suffix-phrase");
    await search.fill(target);
    await expect.poll(() => linked.isVisible()).toBe(true);
    await expect.poll(() => plain.isVisible()).toBe(false);
    await record("raw-key");
    await search.fill("");
    await expect.poll(() => linked.isVisible()).toBe(true);
    await expect.poll(() => plain.isVisible()).toBe(true);
    await record("cleared");
    const script = await page.locator('script[type="module"][src]').first().getAttribute("src");
    const bytes = await (await context.request.get(new URL(script!, suite.server.baseUrl).href)).body();
    const report = { baseSha: "2217dcec0a6aef7fa434b61edc3ae2aca87bdcde", headSha: "95bb1475b04b7ff6137915fb99e2a55204b3d799", fixture: "Seeded messages with unused custom history-fixture provider; not stock-generated", stage,
      browser: suite.browser.version(), viewport: page.viewportSize(), theme: "light",
      transport: "real isolated Gateway, no mocked requests or DOM changes",
      servedAsset: script, servedAssetSha256: createHash("sha256").update(bytes).digest("hex"),
      states, pageErrors };
    await writeFile(path.join(suite.artifactDir, "report.json"), JSON.stringify(report, null, 2));
    console.log("CHAT_TITLE_PHRASE_PROOF", JSON.stringify(report));
  }, 120_000);
});
