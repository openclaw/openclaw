import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { emptyUsage } from "./model-catalog-fixtures.test-support.ts";

const SEARCH = "ollama.pull.search";
const MISSING_ROUTE =
  "Search isn't available on this llmman server. You can still type a model reference below and press Pull.";

const suite = createControlUiE2eSuite({ name: "Models pull card llmman search" });

async function openPullCard(page: Page) {
  const gateway = await installMockGateway(page, {
    models: [],
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      "ollama.pull.start",
      "ollama.pull.cancel",
      SEARCH,
    ],
    methodResponses: {
      "config.get": sourceConfigSnapshot({}, "pull-search"),
      "models.list": { models: [], pendingProviders: [], providerOutcomes: [] },
      "models.authStatus": { ts: 1, providers: [] },
      ...emptyUsage(Date.now()),
    },
  });
  await page.goto(suite.server.baseUrl + "settings/model-providers");
  const card = page
    .locator("section.settings-section")
    .filter({ has: page.getByRole("heading", { name: "Pull a model", exact: true }) });
  await card.getByRole("searchbox", { name: "Search llmman models" }).waitFor();
  return { gateway, card };
}

async function capture(page: Page, card: Locator, targets: Locator[], name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(page, card, targets, {
    animations: "disabled",
    scrollTo: card,
  });
  await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.png);
}

suite.define(() => {
  it("guides successful Ollama downloads to local model connection", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 1000 },
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const { gateway, card } = await openPullCard(page);
        await card.getByRole("radio", { name: "Ollama", exact: true }).check();
        const model = "gemma4:e4b";
        const match = { provider: "ollama", model };
        await card.getByRole("textbox", { name: "Model" }).fill(model);
        const after = await gateway.deferNext("ollama.pull.start", match);
        await card.getByRole("button", { name: "Pull", exact: true }).click();
        await gateway.waitForRequest("ollama.pull.start", { after, match });
        await gateway.resolveDeferred(
          "ollama.pull.start",
          { outcome: "succeeded", ...match },
          { match },
        );
        const alert = card
          .getByRole("status")
          .filter({ hasText: "gemma4:e4b was pulled to Ollama." });
        await alert.waitFor();
        await capture(page, card, [alert], "ollama-pull-success");
        expect(await alert.textContent()).toContain(
          "Find local models → Ollama → Choose connection → Local only",
        );
      },
    );
  });
  for (const colorScheme of ["light", "dark"] as const) {
    it(`reserves no result space before a query (${colorScheme})`, async () => {
      await suite.withPage(
        {
          viewport: { width: 1280, height: 1000 },
          locale: "en-US",
          colorScheme,
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const { card } = await openPullCard(page);
          const search = card.getByRole("searchbox", { name: "Search llmman models" });
          const model = card.getByRole("textbox", { name: "Model" });
          await capture(page, card, [search, model], `empty-${colorScheme}`);
          expect(await card.locator(".model-pull-search__results").count()).toBe(0);
          const gap = (await model.boundingBox())!.y - (await search.boundingBox())!.y;
          expect(gap, "Model sits directly under the search box").toBeLessThan(120);
        },
      );
    });
  }

  it("lists results and keeps Model still when the next search fails or finds nothing", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 1000 },
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const { gateway, card } = await openPullCard(page);
        const search = card.getByRole("searchbox", { name: "Search llmman models" });
        const qwen = { query: "qwen" };
        const afterQwen = await gateway.deferNext(SEARCH, qwen);
        await search.fill("qwen");
        await gateway.waitForRequest(SEARCH, { after: afterQwen, match: qwen });
        await gateway.resolveDeferred(
          SEARCH,
          {
            models: [
              { name: "docker.io/ai/qwen3:8B", pulls: 1_200_000, size: 5_000_000_000, fit: 16 },
              { name: "hf.co/Qwen/Qwen3-32B-GGUF", pulls: 48_000, size: 19_800_000_000, fit: 74 },
              {
                name: "hf.co/Qwen/Qwen3-235B-A22B-GGUF",
                pulls: 9_100,
                size: 142_000_000_000,
                fit: 118,
              },
            ],
          },
          { match: qwen },
        );
        const first = card.getByRole("button", { name: /docker\.io\/ai\/qwen3:8B/ });
        await first.waitFor();
        const model = card.getByRole("textbox", { name: "Model" });
        await capture(page, card, [search, first, model], "results");
        const withResults = (await model.boundingBox())!.y;

        const gemma = { query: "gemma" };
        const afterGemma = await gateway.deferNext(SEARCH, gemma);
        await search.fill("gemma");
        await gateway.waitForRequest(SEARCH, { after: afterGemma, match: gemma });
        await gateway.rejectDeferred(
          SEARCH,
          { code: "UNAVAILABLE", message: MISSING_ROUTE },
          { match: gemma },
        );
        const routeAlert = card.getByRole("alert").filter({ hasText: MISSING_ROUTE });
        await routeAlert.waitFor();
        const afterMissingRoute = (await model.boundingBox())!.y;
        await capture(page, card, [search, routeAlert, model], "results-then-missing-route");

        const nothing = { query: "zzz" };
        const afterNothing = await gateway.deferNext(SEARCH, nothing);
        await search.fill("zzz");
        await gateway.waitForRequest(SEARCH, { after: afterNothing, match: nothing });
        await gateway.resolveDeferred(SEARCH, { models: [] }, { match: nothing });
        await card.getByRole("status").filter({ hasText: "No models found." }).waitFor();
        const afterEmpty = (await model.boundingBox())!.y;

        expect(await model.isEnabled()).toBe(true);
        expect({ afterMissingRoute, afterEmpty }).toEqual({
          afterMissingRoute: withResults,
          afterEmpty: withResults,
        });
      },
    );
  });

  it("keeps Model still when a search ends with no results or a missing route", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 1000 },
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const { gateway, card } = await openPullCard(page);
        const search = card.getByRole("searchbox", { name: "Search llmman models" });
        const model = card.getByRole("textbox", { name: "Model" });
        const searching = card.getByRole("status").filter({ hasText: "Searching…" });
        const modelTop = async () => (await model.boundingBox())!.y;

        const nothing = { query: "zzz" };
        const afterNothing = await gateway.deferNext(SEARCH, nothing);
        await search.fill("zzz");
        await gateway.waitForRequest(SEARCH, { after: afterNothing, match: nothing });
        await searching.waitFor();
        const whileSearching = await modelTop();
        await capture(page, card, [search, searching], "searching");
        await gateway.resolveDeferred(SEARCH, { models: [] }, { match: nothing });
        const noResults = card.getByRole("status").filter({ hasText: "No models found." });
        await noResults.waitFor();
        const afterEmpty = await modelTop();
        await capture(page, card, [search, noResults], "no-results");

        const gemma = { query: "gemma" };
        const afterGemma = await gateway.deferNext(SEARCH, gemma);
        await search.fill("gemma");
        await gateway.waitForRequest(SEARCH, { after: afterGemma, match: gemma });
        await searching.waitFor();
        const whileSearchingAgain = await modelTop();
        await gateway.rejectDeferred(
          SEARCH,
          { code: "UNAVAILABLE", message: MISSING_ROUTE },
          { match: gemma },
        );
        const alert = card.getByRole("alert").filter({ hasText: MISSING_ROUTE });
        await alert.waitFor();
        const afterMissingRoute = await modelTop();
        await capture(page, card, [search, alert], "missing-route");

        expect({ whileSearching, afterEmpty, whileSearchingAgain, afterMissingRoute }).toEqual({
          whileSearching,
          afterEmpty: whileSearching,
          whileSearchingAgain: whileSearching,
          afterMissingRoute: whileSearching,
        });
      },
    );
  });
});
