import { expect as pw } from "playwright/test";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { ownerRoster, sessionPerson } from "./session-ownership-fixtures.test-support.ts";
import { catalogList } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar owner labels" });

suite.define(() => {
  it.each([390, 1280])("filters by the chosen same-named owner at %i px", async (width) => {
    await suite.withPage(
      { viewport: { width, height: 844 }, colorScheme: "light", reducedMotion: "reduce" },
      async ({ page }) => {
        const firstId = width === 390 ? "a1c8" : "2f018457-8ec3-417a-a35f-44c3e2d85c11";
        const secondId = width === 390 ? "b702" : "2f018457-8ec3-417a-a35f-44c3e2d85c12";
        const owners = [
          sessionPerson(firstId, "Alex Morgan"),
          sessionPerson(secondId, "Alex Morgan"),
          sessionPerson("c309", "Sam Reed"),
          { type: "human" as const, id: "d40f" },
        ];
        const rows = owners.map((actor, i) =>
          createControlUiSessionRow(
            "agent:main:work-" + i,
            ["Release notes", "Design review", "Roadmap", "Intake"][i]!,
            Date.now() - i,
            { owner: { actor }, createdActor: actor },
          ),
        );
        const gateway = await installMockGateway(page, {
          presenceUsers: [{ self: true, id: "riley", name: "Riley" }],
          sessions: rows,
          operatorScopes: ["operator.read", "operator.write"],
          featureMethods: [...defaultControlUiFeatureMethods, "sessions.catalog.list"],
          methodResponses: {
            "sessions.list": {
              cases: [
                ...owners.map((actor, i) => ({
                  match: { ownerId: actor.id },
                  response: ownerRoster([rows[i]!], owners),
                })),
                { response: ownerRoster(rows, owners) },
              ],
            },
            "sessions.catalog.list": catalogList({
              id: "cli-tools",
              label: "CLI tools",
              host: "Workstation",
              thread: "cli-thread",
              name: "Release planning",
              status: "stored",
              archive: false,
            }),
          },
        });
        await page.goto(suite.server.baseUrl + "new");
        if (width < 1000) {
          await navigationDrawerToggle(page).click();
        }
        const trigger = page.locator("#sidebar-session-owner-title");
        await trigger.click();
        await page.getByRole("option", { name: "All owners", exact: true }).click();
        await page
          .locator('[data-session-section="catalog:cli-tools"] .sidebar-recent-sessions__head')
          .first()
          .click({ button: "right" });
        const beforeMenu = (await gateway.getRequests("users.list")).length;
        if (width < 1000) {
          await page.locator('[data-value="compact:open-specific-owner"]').click();
        } else {
          await page.locator('[data-value="specific-owner"]').hover();
        }
        const checkedOption = page.getByRole("menuitemradio", {
          name: "Alex Morgan (" + secondId + ")",
          exact: true,
        });
        await pw(checkedOption).toBeVisible();
        expect(
          await checkedOption
            .locator(".session-menu__text")
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        expect(await gateway.getRequests("users.list")).toHaveLength(beforeMenu);
        await checkedOption.click();
        for (const [i, label] of [
          [1, "Alex Morgan (" + secondId + ")"],
          [0, "Alex Morgan (" + firstId + ")"],
          [2, "Sam Reed"],
          [3, "d40f"],
        ] as const) {
          if (i !== 1) {
            await trigger.click();
            await page.getByRole("option", { name: label, exact: true }).click();
          }
          await gateway.waitForRequest("sessions.list", { match: { ownerId: owners[i]!.id } });
          await pw(trigger).toHaveAccessibleName("Owners: " + label);
          const sidebar = page.locator("openclaw-app-sidebar");
          await pw(
            sidebar.locator('[data-session-key="' + rows[i]!.key + '"]').first(),
          ).toBeVisible();
          await pw(
            sidebar.locator('[data-session-key="' + rows[(i + 1) % rows.length]!.key + '"]'),
          ).toHaveCount(0);
        }
      },
    );
  });
});
