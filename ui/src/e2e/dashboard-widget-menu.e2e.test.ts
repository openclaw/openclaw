import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { boardSnapshot, dashboardWidget } from "./session-dashboard.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Dashboard widget action identity",
  startServerBeforeBrowser: true,
});
const sessionKey = "agent:main:dashboard:12345678-90ab-4def-8234-567890abcdef";
const sharedTitle = "International Collections Digitization and Conservation Operations Dashboard";
const widgets = ["East", "West"].map((room, position) =>
  dashboardWidget(room.toLowerCase(), `${sharedTitle} — ${room} Reading Room`, {
    position,
    contentKind: "plugin",
    pluginKind: "session:report",
    grantState: "none",
    props: { blocks: [{ type: "text", text: "Two batches awaiting verification." }] },
  }),
);

suite.define(() => {
  it("shows the full target name before a widget action on a touch screen", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      async ({ page }) => {
        const row = {
          ...createControlUiSessionRow(sessionKey, "Collection review", Date.now()),
          boardFace: "dashboard" as const,
          boardPresentation: "expanded" as const,
          hasBoard: true,
        };
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [row],
          controlUiWidgetKinds: [{ pluginId: "session", kind: "session:report", label: "Report" }],
          featureMethods: ["board.get", "board.update", "sessions.resolve"],
          methodResponses: {
            "sessions.resolve": { ...row, ok: true, agentId: "main" },
            "board.get": { ...boardSnapshot, sessionKey, widgets },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "dashboard"));
        await page
          .getByText("Two batches awaiting verification.", { exact: true })
          .first()
          .waitFor();
        for (const widget of widgets) {
          const options = page
            .locator(`[data-widget-name="${widget.name}"]`)
            .getByRole("button", { name: "Widget options", exact: true });
          await options.tap();
          const menu = page.getByRole("menu", { name: "Widget options", exact: true });
          const identity = menu.getByText(widget.title, { exact: true });
          await identity.waitFor();
          expect(
            await identity.evaluate((element) => {
              const text = document.createRange();
              text.selectNodeContents(element);
              const menu = element.closest('[role="menu"]')!.getBoundingClientRect();
              return [...text.getClientRects()].every(
                (line) => line.left >= menu.left && line.right <= menu.right,
              );
            }),
          ).toBe(true);
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
          expect(await options.evaluate((element) => element.matches(":focus"))).toBe(true);
        }
        expect(await gateway.getRequests("board.update")).toHaveLength(0);
      },
    );
  });
});
