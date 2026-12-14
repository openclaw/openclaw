import { expect, it } from "vitest";
import { installMockGateway } from "./chat-flow.test-support.ts";
import { modelPicker } from "./chat-runtime-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Model order within a provider" });

suite.define(() => {
  it("reorders provider models without selecting them and remembers the order", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const models = [
          { provider: "google", id: "gemini-flash", name: "Gemini Flash" },
          { provider: "google", id: "gemini-pro", name: "Gemini Pro" },
          { provider: "google", id: "gemini-ultra", name: "Gemini Ultra" },
          { provider: "openai", id: "example-large", name: "Example Large" },
        ];
        const gateway = await installMockGateway(page, {
          agentModel: "openai/example-large",
          models,
        });
        await page.goto(suite.server.baseUrl + "chat");
        const { picker, trigger, search } = modelPicker(page);
        const google = picker.getByRole("tab", { name: "Google AI Studio" });
        const list = picker.locator('[data-chat-model-provider-group="google"]');
        const row = (id: string) => list.locator(`[data-chat-model-option="google/${id}"]`);
        const order = () =>
          list
            .locator("[data-chat-model-option]:visible")
            .evaluateAll((rows) => rows.map((item) => item.getAttribute("data-chat-model-option")));
        const refs = (...ids: string[]) => ids.map((id) => `google/${id}`);

        await trigger.click();
        await google.click();
        const original = await order();
        expect(original).toHaveLength(3);
        const [first, second, third] = original.map((ref) => ref!.slice("google/".length));
        await row(third!)
          .locator(".chat-controls__model-option-name")
          .dragTo(row(first!), {
            targetPosition: { x: 80, y: 5 },
          });
        await expect.poll(order).toEqual(refs(third!, first!, second!));

        await search.fill("Gemini");
        await expect.poll(() => list.locator('[draggable="true"]:visible').count()).toBe(0);
        await search.clear();
        await expect.poll(order).toEqual(refs(third!, first!, second!));

        await page.reload();
        await trigger.click();
        await google.click();
        await expect.poll(order).toEqual(refs(third!, first!, second!));
        await row(third!).press("Alt+ArrowDown");
        await expect.poll(order).toEqual(refs(first!, third!, second!));
        expect(await row(third!).evaluate((element) => document.activeElement === element)).toBe(
          true,
        );
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
        expect(await gateway.getRequests("users.prefs.set")).toHaveLength(0);
      },
    );
  });

  it("moves a model out of All models while keeping keyboard focus on it", async () => {
    await suite.withPage({ reducedMotion: "reduce" }, async ({ page }) => {
      await installMockGateway(page, {
        agentModel: "google/model-00",
        models: Array.from({ length: 12 }, (_, index) => {
          const number = String(index).padStart(2, "0");
          return { provider: "google", id: "model-" + number, name: "Model " + number };
        }),
      });
      await page.goto(suite.server.baseUrl + "chat");
      const { picker, trigger } = modelPicker(page);
      await trigger.click();
      const defaultRow = picker.locator("[data-chat-model-default]");
      await defaultRow.waitFor();
      expect(await defaultRow.getAttribute("draggable")).toBeNull();
      await picker.locator("[data-chat-model-more-toggle]").click();
      const more = picker.locator("[data-chat-model-more]");
      const firstMore = more.getByRole("option").first();
      await firstMore.waitFor();
      const ref = await firstMore.getAttribute("data-chat-model-option");
      const promoted = picker.locator('[data-chat-model-option="' + ref + '"]');
      await firstMore.press("Alt+ArrowUp");
      await expect
        .poll(() => more.locator('[data-chat-model-option="' + ref + '"]').count())
        .toBe(0);
      await expect
        .poll(() => promoted.evaluate((row) => document.activeElement === row))
        .toBe(true);
    });
  });
});
