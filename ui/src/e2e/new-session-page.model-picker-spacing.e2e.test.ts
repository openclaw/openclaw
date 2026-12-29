import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();

suite.define(() => {
  it.each([1440, 390, 320])(
    "keeps the model and Effort chips in place at %s pixels",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, colorScheme: "light" },
        async ({ page }) => {
          const models = [
            { id: "short", name: "GPT 5.5", provider: "example", reasoning: true },
            {
              id: "long",
              name: "A deliberately long model display name",
              provider: "example",
              reasoning: false,
            },
          ];
          await installMockGateway(page, { agentModel: "example/short", models });
          await page.goto(`${suite.server.baseUrl}new?agent=main`);
          const composer = page.locator(".new-session-page__composer");
          const trigger = composer.locator("[data-chat-model-select]");
          const label = trigger.locator(".chat-controls__inline-select-label");
          await expect.poll(() => label.textContent()).toBe(models[0]!.name);
          await composer.locator("textarea").fill("Help me plan the next release.");
          const effort = composer.locator(".chat-controls__effort-trigger");
          const boxes = async () => [await trigger.boundingBox(), await effort.boundingBox()];
          await effort.waitFor();
          const initialBoxes = await boxes();
          for (const id of ["short", "long", "short"]) {
            await trigger.click();
            await page.locator(`[data-chat-model-option="example/${id}"]`).click();
            await expect
              .poll(() => label.textContent())
              .toBe(models.find((model) => model.id === id)!.name);
            if (width < 480) {
              await page.keyboard.press("Escape");
            }
            await page.locator(".chat-controls__model-menu").waitFor({ state: "hidden" });
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              const frame = await takeControlUiScreenshotFrame(page, composer, [trigger, label], {
                animations: "disabled",
                elements: [composer],
              });
              await writeFile(path.join(suite.artifactDir, `${width}-${id}-page.png`), frame.png);
              await writeFile(
                path.join(suite.artifactDir, `${width}-${id}-composer.png`),
                frame.elements[0]!.png,
              );
            }
            expect(await boxes()).toEqual(initialBoxes);
            const effortBox = (await effort.boundingBox())!;
            const dictate = composer.getByRole("button", { name: "Dictate", exact: true });
            expect(effortBox.x + effortBox.width).toBeLessThanOrEqual(
              (await dictate.boundingBox())!.x,
            );
            await expect
              .poll(() => trigger.getAttribute("title"))
              .toContain(models.find((model) => model.id === id)!.name);
            if (id === "long") {
              await expect.poll(() => effort.getAttribute("aria-disabled")).toBe("true");
              expect(await effort.getAttribute("title")).toBe(
                "This model has no effort levels to choose",
              );
            }
            const geometry = await label.evaluate((element) => ({
              clipped: element.scrollWidth > element.clientWidth,
              textOverflow: getComputedStyle(element).textOverflow,
            }));
            expect(geometry.clipped).toBe(id === "long");
            expect(geometry.textOverflow).toBe("ellipsis");
          }
        },
      );
    },
  );
  it.each(
    [1440, 390].flatMap((width) => ["empty", "available"].map((catalog) => ({ width, catalog }))),
  )(
    "keeps the $catalog model control beside Dictate at $width pixels",
    async ({ width, catalog }) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, colorScheme: "dark" },
        async ({ page }) => {
          const empty = catalog === "empty";
          const gateway = await installMockGateway(page, {
            agentModel: empty ? undefined : "example/model-a",
            models: empty
              ? []
              : [{ id: "model-a", name: "Example Model", provider: "example", reasoning: false }],
          });
          await page.goto(`${suite.server.baseUrl}new?agent=main`);
          await gateway.waitForRequest("models.list");
          const composer = page.locator(".new-session-page__composer");
          const trigger = empty
            ? composer.getByRole("button", { name: "Set up a model", exact: true })
            : composer.locator('[data-chat-model-select="true"]');
          const settings = composer.locator(".chat-controls__model-settings");
          const microphone = composer.getByRole("button", { name: "Dictate", exact: true });
          const measurements = [];
          for (const state of empty ? ["setup"] : ["closed", "open", "closed-again"]) {
            if (state === "open") {
              await trigger.click();
              await page.locator(".chat-controls__model-menu").waitFor();
            } else if (state === "closed-again") {
              await page.keyboard.press("Escape");
              await page.locator(".chat-controls__model-menu").waitFor({ state: "hidden" });
            }
            await trigger.waitFor();
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              const frame = await takeControlUiScreenshotFrame(
                page,
                composer,
                [
                  trigger,
                  microphone,
                  ...(state === "open" ? [page.locator(".chat-controls__model-menu")] : []),
                ],
                {
                  animations: "disabled",
                  animationFrameBeforeCapture: true,
                },
              );
              await writeFile(
                path.join(suite.artifactDir, `${width}-${catalog}-${state}.png`),
                frame.png,
              );
            }
            const modelBox = await settings.boundingBox();
            const microphoneBox = await microphone.boundingBox();
            expect(modelBox).not.toBeNull();
            expect(microphoneBox).not.toBeNull();
            measurements.push({ state, gap: microphoneBox!.x - modelBox!.x - modelBox!.width });
          }
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await writeFile(
              path.join(suite.artifactDir, `${width}-${catalog}-measurements.json`),
              JSON.stringify(measurements),
            );
          }
          for (const { state, gap } of measurements) {
            expect(gap, `${state}: model-to-microphone gap`).toBeGreaterThanOrEqual(0);
            expect(gap, `${state}: model-to-microphone gap`).toBeLessThanOrEqual(
              width < 480 ? 32 : 8,
            );
            expect(
              Math.abs(gap - measurements[0]!.gap),
              `${state}: opening must not add blank space`,
            ).toBeLessThanOrEqual(1);
          }
        },
      );
    },
  );
});
