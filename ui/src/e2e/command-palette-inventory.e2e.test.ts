import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Command palette inventory" });
const unavailable = { __mockError: { code: "UNAVAILABLE", message: "Fixture inventory error" } };
const searchSessions = {
  cases: ["Field Notes Plugin", "Field Notes"].map((search) => ({
    match: { search },
    response: { sessions: [] },
  })),
};
const skills = {
  skills: [{ skillKey: "field-notes", name: "Field Notes Skill", description: "Field notes" }],
};
const plugins = {
  plugins: [
    {
      id: "field-notes",
      name: "Field Notes Plugin",
      installed: true,
      enabled: true,
      state: "enabled",
    },
  ],
  diagnostics: [],
  mutationAllowed: true,
};

suite.define(() => {
  it("does not mistake an advertised inventory failure for no matches", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 800 }, colorScheme: "light" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: ["skills.status", "plugins.list"],
          methodResponses: {
            "sessions.list": searchSessions,
            "skills.status": skills,
            "plugins.list": unavailable,
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await page.locator(".agent-chat__composer-combobox > textarea").waitFor();
        await page.keyboard.press("ControlOrMeta+K");
        const palette = page.locator("openclaw-command-palette");
        const input = palette.locator(".cmd-palette__input");
        await input.fill("Field Notes Plugin");
        await gateway.waitForRequest("plugins.list");
        expect((await gateway.waitForRequest("skills.status")).params).toEqual({ agentId: "main" });
        const noResults = palette.getByText("No results match your search.", { exact: true });
        const failure = palette.getByText(
          "Couldn’t search plugins. Change your search to try again.",
          { exact: true },
        );
        await expect.poll(() => failure.isVisible()).toBe(true);
        expect(await noResults.isVisible()).toBe(false);
        expect(await input.evaluate((element) => element === document.activeElement)).toBe(true);
        await input.fill("Field Notes");
        const skill = palette.getByRole("option", { name: /Field Notes Skill/ });
        await skill.waitFor();
        expect(await skill.getAttribute("href")).toBe("/skills/installed/field-notes?agent=main");
        await gateway.waitForRequest("plugins.list", { after: 1 });
        await expect
          .poll(() => palette.getByRole("listbox").getAttribute("aria-busy"))
          .toBe("false");
        expect(await failure.isVisible()).toBe(true);
        expect(await gateway.getRequests("skills.status")).toHaveLength(1);
        await gateway.setMethodResponse("plugins.list", plugins);
        await input.fill("Field Notes Plugin");
        const plugin = palette.getByRole("option", { name: /Field Notes Plugin/ });
        await plugin.waitFor();
        expect(await plugin.getAttribute("href")).toBe("/settings/plugins/field-notes");
        expect(await failure.isVisible()).toBe(false);
        expect(await gateway.getRequests("skills.status")).toHaveLength(1);
        await input.press("Enter");
        await page.waitForURL("**/settings/plugins/field-notes");
      },
    );
  });

  it.each(["empty", "unsupported"] as const)(
    "settles normally with an %s plugin inventory",
    async (state) => {
      await suite.withPage({}, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: state === "empty" ? ["skills.status", "plugins.list"] : ["skills.status"],
          methodResponses: {
            "sessions.list": searchSessions,
            "skills.status": skills,
            "plugins.list": { ...plugins, plugins: [] },
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await page.locator(".agent-chat__composer-combobox > textarea").waitFor();
        await page.keyboard.press("ControlOrMeta+K");
        const palette = page.locator("openclaw-command-palette");
        await palette.locator(".cmd-palette__input").fill("Field Notes Plugin");
        await gateway.waitForRequest("skills.status");
        await palette.getByText("No results match your search.", { exact: true }).waitFor();
        expect(await palette.locator(".cmd-palette__source-error").count()).toBe(0);
        expect(await gateway.getRequests("plugins.list")).toHaveLength(state === "empty" ? 1 : 0);
      });
    },
  );
});
