import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import { createOpenClawTestInstance, type OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { acquireGatewayTestClient } from "../../../test/helpers/gateway-client.ts";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const stage = process.env.OPENCLAW_CHAT_FIND_PROOF_STAGE ?? "after";
let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof acquireGatewayTestClient>>;
let readyAt = 0;
const suite = createControlUiE2eSuite({
  name: "Stock native status Chat Find observation",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      client = await acquireGatewayTestClient(
        {
          url: instance.url, token: instance.gatewayToken, env: instance.env,
          clientName: "cli", mode: "cli", scopes: ["operator.admin"],
          deviceIdentity: null, deviceAuthScope: instance.url, sharedStateMode: "read-only",
          caps: [GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY],
        },
        {
          signal, timeoutMs: 10_000,
          timeoutMessage: "Stock capability-aware client did not connect",
          closeMessage: "Stock capability-aware client closed during connect",
        },
      );
    },
    async close() { await client?.stopAndWait(); },
  },
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "chat-find-stock-native-status",
      entrypoint: ["dist/index.js"],
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined, OPENCLAW_SKIP_PROVIDERS: undefined },
      config: { gateway: { controlUi: { enabled: true } }, hooks: { enabled: false } },
    });
    try {
      ensureGatewayOwnerProfile("Isolated status viewer", { env: instance.env });
      await instance.startGateway();
      readyAt = Date.now();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: async () => {
        await instance.cleanup();
        await writeFile(path.join(suite.artifactDir, "gateway-cleanup.txt"), "isolated Gateway cleanup completed\n");
      } };
    } catch (error) {
      return runQaGatewayFixture(async () => { throw error; }, () => instance.cleanup());
    }
  },
});

suite.define(() => {
  it("observes genuine native status output without a custom provider or transcript seeding", async () => {
    const observations: Record<string, unknown> = {
      stage, headSha: "95bb1475b04b7ff6137915fb99e2a55204b3d799",
      baseSha: "2217dcec0a6aef7fa434b61edc3ae2aca87bdcde",
      clientCapabilities: [GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY],
      correction: "Earlier no-capabilities client received omitted manualSelectionAllowed fields; selectableCount 0 did not establish refusal or model unavailability",
      boundary: "Bundled defaults, real isolated Gateway, native /status; no seeded messages, no custom providers, no inference",
      isolation: "Temporary HOME/state, token/device pairing; helper suppresses unrelated channel/cron/browser/canvas services; provider and minimal-Gateway suppression removed",
    };
    const created = await client.request<{ key: string; sessionId: string }>("sessions.create", {
      agentId: "main", label: "Status check",
    });
    const key = created.key;
    observations.session = created;
    const context = await suite.newBrowserContext({
      viewport: { width: 1280, height: 900 }, colorScheme: "light",
      reducedMotion: "reduce", serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      await pairFixture(page, instance);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await waitForControlUiGatewayReady(page);
      await assertServedUi(page, suite.server.baseUrl);
      const { pane, composer, send } = chatControls(page);
      const capture = async (name: string) => {
        const rows = pane.locator(".chat-bubble");
        const visibleRows = [];
        for (let i = 0; i < await rows.count(); i++) {
          const row = rows.nth(i);
          const bounds = await row.boundingBox();
          if (bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1280 && bounds.y + bounds.height <= 900) visibleRows.push(row);
        }
        const frame = await takeControlUiScreenshotFrame(page, pane, [composer], {
          animations: "disabled", elements: visibleRows,
        });
        await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
        await writeFile(path.join(suite.artifactDir, name + "-frame.json"), JSON.stringify({
          viewport: page.viewportSize(), scale: await page.evaluate(() => devicePixelRatio),
          pixelBounds: { x: 0, y: 0, width: 1280, height: 900 }, crop: null,
          replies: await Promise.all(frame.elements.map(async (element, index) => ({
            entryId: await visibleRows[index]!.getAttribute("data-entry-id"),
            text: await visibleRows[index]!.innerText(), bounds: element.bounds, pixelBounds: element.pixelBounds,
          }))),
        }, null, 2));
      };
      const attemptStatus = async (name: string) => {
        await composer.fill("/status");
        const enabled = await send.isEnabled();
        observations[name + "SendEnabled"] = enabled;
        if (!enabled) { await capture(name); return false; }
        const statusRows = pane.locator(".chat-bubble").filter({ hasText: name === "default-status" ? "Model: not configured" : "Session" });
        const before = await statusRows.count();
        await send.click();
        await expect.poll(() => statusRows.count(), { timeout: 30_000 }).toBeGreaterThan(before);
        observations[name + "VisibleText"] = await pane.innerText();
        await capture(name);
        return true;
      };
      try { await attemptStatus("default-status"); }
      catch (error) { observations.defaultStatusError = String(error); await capture("default-status-observation"); }
      const catalog = await client.request<{ models: { id: string; provider: string; name: string; manualSelectionAllowed?: boolean; available?: boolean }[] }>("models.list", { view: "all", sessionKey: key });
      observations.catalogCount = catalog.models.length;
      const publicModel = (model: typeof catalog.models[number]) => ({
        id: model.id, provider: model.provider, name: model.name,
        ...(Object.hasOwn(model, "available") ? { available: model.available } : {}),
        ...(Object.hasOwn(model, "manualSelectionAllowed") ? { manualSelectionAllowed: model.manualSelectionAllowed } : {}),
        manualSelectionField: Object.hasOwn(model, "manualSelectionAllowed") ? "present" : "omitted",
      });
      observations.catalogRows = catalog.models.map(publicModel);
      observations.selectableCount = catalog.models.filter((m) => m.manualSelectionAllowed === true).length;
      observations.explicitlyDisallowedCount = catalog.models.filter((m) => m.manualSelectionAllowed === false).length;
      observations.omittedSelectionPolicyCount = catalog.models.filter((m) => !Object.hasOwn(m, "manualSelectionAllowed")).length;
      await writeFile(path.join(suite.artifactDir, "catalog-public-rows.json"), JSON.stringify(observations.catalogRows, null, 2));
      const selected = catalog.models.find((m) => m.manualSelectionAllowed === true && m.provider === "kimi" && m.id === "kimi-for-coding")
        ?? catalog.models.find((m) => m.manualSelectionAllowed === true);
      if (selected) {
        observations.catalogSelection = publicModel(selected);
        try {
          observations.patch = await client.request("sessions.patch", { key, model: selected.provider + "/" + selected.id });
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await attemptStatus("selected-model-status");
        } catch (error) { observations.modelSelectionOrStatusError = String(error); }
      } else {
        observations.blocker = observations.omittedSelectionPolicyCount
          ? "Selection-policy fields remain omitted despite the declared capability; model eligibility remains unknown."
          : "Capability-aware catalog returned no model with explicit manual-selection permission; no fabricated entry or credentials supplied.";
      }
      await capture("stock-unfiltered");
      observations.finalVisibleText = await pane.innerText();
      const titled = pane.locator("a.markdown-session-link--titled");
      observations.titledLinks = await titled.allTextContents();
      if (await titled.count()) {
        const link = titled.last();
        const title = (await link.innerText()).trim();
        const row = link.locator("xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' chat-bubble ')][1]");
        const rowId = await row.getAttribute("data-entry-id");
        observations.statusRowId = rowId;
        observations.statusRowText = await row.innerText();
        const text = (await row.innerText()).replace(/\s+/g, " ").trim();
        const at = text.indexOf(title);
        const suffix = text.slice(at + title.length).trim().split(" ").slice(0, 1).join(" ");
        const prefix = text.slice(0, at).trim().split(" ").slice(-1).join(" ");
        const queries = [title, prefix + " " + title, title + " " + suffix].filter((q) => q.trim());
        await composer.press("ControlOrMeta+f");
        const search = pane.getByRole("textbox", { name: "Search loaded messages" });
        await search.waitFor();
        const states: unknown[] = [];
        for (let i = 0; i < queries.length; i++) {
          await search.fill(queries[i]!);
          await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          states.push({ query: queries[i], statusVisible: await row.isVisible(), visibleText: await pane.innerText() });
          await capture("stock-find-" + i);
        }
        observations.findStates = states;
      } else {
        observations.blocker = observations.blocker ?? "The genuine native /status output did not render a titled session link in the real UI, so it did not exercise the cross-title phrase defect.";
      }
      const script = await page.locator('script[type="module"][src]').first().getAttribute("src");
      const bytes = await (await context.request.get(new URL(script!, suite.server.baseUrl).href)).body();
      observations.servedAsset = script;
      observations.servedAssetSha256 = createHash("sha256").update(bytes).digest("hex");
      const relevantAssets = await page.evaluate(() => [...new Set(performance.getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname)
        .filter((name) => /\/assets\/(control-ui-boot-chat-|chat-transcript-runtime-).*\.js$/.test(name)))]);
      const hashes = [];
      for (const asset of relevantAssets) {
        const served = await (await context.request.get(new URL(asset, suite.server.baseUrl).href)).body();
        const built = await readFile(path.join(process.cwd(), "dist/control-ui", asset));
        const servedSha256 = createHash("sha256").update(served).digest("hex");
        const builtSha256 = createHash("sha256").update(built).digest("hex");
        expect(servedSha256, "Served relevant chat chunk must match this stage build").toBe(builtSha256);
        hashes.push({ asset, servedSha256, builtSha256 });
      }
      observations.servedRelevantAssets = hashes;
    } catch (error) {
      observations.attemptError = String(error);
      throw error;
    } finally {
      observations.pageErrors = pageErrors;
      observations.elapsedSinceRuntimeReadyMs = Date.now() - readyAt;
      await writeFile(path.join(suite.artifactDir, "stock-report.json"), JSON.stringify(observations, null, 2));
      console.log("CHAT_FIND_STOCK_REPORT", JSON.stringify(observations));
    }
  }, 540_000);
});
