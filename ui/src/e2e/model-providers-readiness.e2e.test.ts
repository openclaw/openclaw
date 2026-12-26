import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  emptyUsage,
  keyCapabilities,
  providerPageOptions,
} from "./model-catalog-fixtures.test-support.ts";
import {
  localPrepareOptions,
  localSetupFeatures,
  makeDetection,
  setupRpc,
} from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway } from "./model-setup.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Models provider inventory readiness" });

function observeModelsEntry() {
  const modelsPath = "/settings/model-providers";
  const controls = [
    "[data-models-catalog-search]",
    "[data-models-login-discover]",
    'button[aria-label="Refresh local models"]',
    ...["openrouter", "ollama", "llama-cpp", "lmstudio"].map(
      (id) => `[data-models-catalog-provider="${id}"] button`,
    ),
  ];
  const start = (from: number) => {
    let previous = "";
    const sample = () => {
      const boxes = controls.map((selector) => {
        const el = document.querySelector<HTMLElement>(selector);
        return el?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          !el.matches(":disabled") &&
          el.offsetWidth > 0 &&
          el.offsetHeight > 0
          ? el.getBoundingClientRect()
          : null;
      });
      const current =
        location.pathname === modelsPath && boxes.every(Boolean) ? JSON.stringify(boxes) : "";
      if (current && current === previous) {
        performance.measure("models-ready", { start: from, end: performance.now() });
        return;
      }
      previous = current;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  };
  if (location.pathname === modelsPath) {
    start(0);
  } else {
    document.addEventListener(
      "click",
      (event) => {
        if (event.target instanceof Element && event.target.closest("a")?.pathname === modelsPath) {
          start(performance.now());
        }
      },
      true,
    );
  }
}

suite.define(() => {
  it.each([400, 820, 1280])(
    "settles both catalogs without a live scan at %i px",
    async (width) => {
      const module = controlUiE2eBuiltModuleRequest(
        "ui/src/pages/model-setup/model-setup-page.tsx",
      );
      const options = "openclaw.setup.options";
      const model = "openai/gpt-5";
      const height = width === 400 ? 844 : width === 820 ? 1180 : 900;
      for (const entry of ["direct", "profile"]) {
        const visits: number[] = [];
        for (let visit = 0; visit < 3; visit++) {
          await suite.withPage(
            providerPageOptions(width, height, { reducedMotion: "reduce" }),
            async ({ page }) => {
              const gateway = await installSetupGateway(page, {
                agentModel: model,
                featureMethods: [
                  ...new Set([...defaultControlUiFeatureMethods, ...localSetupFeatures, options]),
                ],
                methodResponses: {
                  "config.get": sourceConfigSnapshot({ agents: { defaults: { model } } }),
                  "models.authStatus": {
                    ts: 1,
                    providers: [],
                    providerCapabilities: keyCapabilities("openai", "openrouter"),
                  },
                  [options]: makeDetection({
                    configuredModel: model,
                    setupComplete: true,
                    prepareOptions: localPrepareOptions(),
                  }),
                  ...emptyUsage(Date.now()),
                },
              });
              let loadedSetup = false;
              page.on("response", (response) => {
                if (module.test(new URL(response.url()).pathname) && response.ok()) {
                  loadedSetup = true;
                }
              });
              await page.addInitScript(observeModelsEntry);
              await page.goto(
                suite.server.baseUrl +
                  (entry === "direct" ? "settings/model-providers" : "settings/profile"),
              );
              if (entry === "profile") {
                await waitForControlUiRoute(page, {
                  pathname: "/settings/profile",
                  routeId: "profile",
                });
                if (width < 1280) {
                  await page.locator(".topbar-nav-toggle").click();
                }
                await page.getByRole("link", { name: "Models", exact: true }).click();
              }
              const sample = await page.waitForFunction(
                () => performance.getEntriesByName("models-ready")[0]?.duration,
              );
              const duration = await sample.jsonValue();
              if (!duration || duration <= 0) {
                throw new Error("Missing Models readiness duration");
              }
              visits.push(duration);
              expect(loadedSetup).toBe(true);
              expect(await gateway.getRequests(setupRpc.detect)).toHaveLength(0);
              expect(await gateway.getRequests(options)).toHaveLength(1);
            },
          );
        }
        console.log("[models-ready]", entry, width, visits.map((ms) => ms.toFixed(1)).join(","));
      }
    },
    120_000,
  );

  it("does not claim no configured providers after their inventory read fails", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 1000 },
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          models: [],
          featureMethods: [...defaultControlUiFeatureMethods],
          deferredMethods: ["models.authStatus"],
          methodResponses: {
            "config.get": sourceConfigSnapshot({}, "provider-readiness"),
            "models.list": { models: [], pendingProviders: [], providerOutcomes: [] },
            "models.authStatus": { ts: 1, providers: [] },
            ...emptyUsage(Date.now()),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        await gateway.waitForRequest("models.authStatus");
        const surface = page.locator("openclaw-model-providers-page");
        const empty = surface.getByText("No model providers configured", { exact: true });
        expect(await empty.count()).toBe(0);
        await gateway.rejectDeferred("models.authStatus", {
          code: "UNAVAILABLE",
          message: "Synthetic provider inventory unavailable",
        });
        const error = surface
          .getByRole("alert")
          .filter({ hasText: "Synthetic provider inventory unavailable" });
        await error.waitFor();
        const falseEmpty = await empty.count();
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const section = surface.locator(".model-providers__provider-list");
          const frame = await takeControlUiScreenshotFrame(page, section, [error], {
            animations: "disabled",
            scrollTo: section,
          });
          await writeFile(path.join(suite.artifactDir, "inventory-read-error.png"), frame.png);
        }
        await gateway.setMethodResponse("models.authStatus", {
          ts: 2,
          providers: [{ provider: "openai", profiles: [], apiKey: { source: "config" } }],
          providerCapabilities: [
            { provider: "openai", apiKeySupported: true, quickApiKeySetup: true },
          ],
        });
        await surface.getByRole("button", { name: "Retry", exact: true }).click();
        await expect.poll(() => error.count()).toBe(0);
        await surface.locator('[data-provider-id="openai"]').waitFor();
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        expect(falseEmpty, "A failed provider read cannot establish an empty inventory").toBe(0);
      },
    );
  });
});
