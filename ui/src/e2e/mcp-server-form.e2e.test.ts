import { expect, it } from "vitest";
import { buildConfigSchemaCore } from "../../../src/config/schema.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "MCP server settings" });
const existing = "production_documentation_search_index_for_customer_support_knowledge_base";
suite.define(() => {
  it("shows the distinguishing suffix of each MCP server name beside its switch on phones", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
      async ({ page }) => {
        const names = [existing + "_north", existing + "_south"];
        const url = "https://docs.example.invalid/mcp";
        await installMockGateway(page, {
          methodResponses: {
            "config.get": configSnapshot(
              { mcp: { servers: Object.fromEntries(names.map((name) => [name, { url }])) } },
              "saved",
            ),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/mcp");
        const card = page.locator("openclaw-mcp-servers-card");
        const summaries = names.map((name) =>
          card.getByRole("button", { name: name + " " + url, exact: true }),
        );
        const suffixStarts = ["_north", "_south"];
        for (const [index, summary] of summaries.entries()) {
          await summary.waitFor();
          const suffixStart = suffixStarts[index]!;
          const label = summary.locator(".mcp-server-row__name");
          await expect
            .poll(() =>
              label.evaluate((element, suffix) => {
                const text = element.firstChild!;
                const value = text.textContent!;
                const range = document.createRange();
                range.setStart(text, value.lastIndexOf(suffix));
                range.setEnd(text, value.length);
                const bounds = element.getBoundingClientRect();
                const glyphs = [...range.getClientRects()];
                return (
                  glyphs.length > 0 &&
                  glyphs.every(
                    (rect) =>
                      rect.left >= bounds.left - 1 &&
                      rect.right <= bounds.right + 1 &&
                      rect.bottom <= bounds.bottom + 1,
                  )
                );
              }, suffixStart),
            )
            .toBe(true);
          const toggle = card.getByRole("switch", { name: names[index], exact: true });
          await expect.poll(() => toggle.isEnabled()).toBe(true);
        }
        await summaries[0]!.tap();
        expect(await summaries[0]!.getAttribute("aria-expanded")).toBe("true");
        expect(await summaries[1]!.getAttribute("aria-expanded")).toBe("false");
        await summaries[1]!.press("Enter");
        expect(await summaries[0]!.getAttribute("aria-expanded")).toBe("false");
        expect(await summaries[1]!.getAttribute("aria-expanded")).toBe("true");
        const secondDetail = card.locator(
          "#" + (await summaries[1]!.getAttribute("aria-controls")),
        );
        expect(await secondDetail.getByRole("button", { name: "Remove " + names[1] }).count()).toBe(
          1,
        );
      },
    );
  });
  it("previews the requested switch without enabling sign-in before the save", async () => {
    await suite.withPage({}, async ({ page }) => {
      const server = { url: "https://docs.example.invalid/mcp", auth: "oauth" };
      const saved = (enabled: boolean) =>
        configSnapshot(
          { mcp: { servers: { docs: { ...server, enabled } } } },
          enabled ? "on" : "off",
          true,
        );
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "mcp.authLogin", "mcp.authStatus"],
        methodResponses: {
          "config.get": saved(false),
          "mcp.authStatus": { servers: [{ serverName: "docs", state: "unauthenticated" }] },
        },
      });
      await page.goto(suite.server.baseUrl + "settings/mcp");
      const card = page.locator("openclaw-mcp-servers-card");
      await card.getByRole("button", { name: /^docs /u }).click();
      const toggle = card.getByRole("switch", { name: "docs", exact: true });
      const signIn = card.getByRole("button", { name: "Sign in to docs" });
      await gateway.deferNext("config.patch");
      await toggle.click();
      await gateway.waitForRequest("config.patch");
      expect(await toggle.isChecked()).toBe(true);
      await page.getByText("Saving…", { exact: true }).waitFor();
      expect(await toggle.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await signIn.count()).toBe(0);
      await gateway.rejectDeferred("config.patch", {
        code: "UNAVAILABLE",
        message: "Configuration could not be saved.",
      });
      await card.getByRole("alert").waitFor();
      expect(await toggle.isChecked()).toBe(false);
      await gateway.deferNext("config.patch");
      await toggle.press("Space");
      await gateway.waitForRequest("config.patch", { after: 1 });
      await gateway.setMethodResponse("config.get", saved(true));
      await gateway.resolveDeferred("config.patch", saved(true));
      await signIn.waitFor();
      expect(await toggle.isChecked()).toBe(true);
      expect(await card.getByRole("alert").count()).toBe(0);
    });
  });
  it("keeps keyboard focus in an existing stdio editor when the command changes", async () => {
    await suite.withPage({}, async ({ page }) => {
      const command = "/nonexistent-test/stdio-placeholder";
      const replacement = "/nonexistent-test/stdio-placeholder-edited";
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "config.get": configSnapshot(
            { mcp: { servers: { archive: { command, args: ["literal spaced value"] } } } },
            "stdio-base",
            true,
          ),
          "config.schema": buildConfigSchemaCore(),
        },
      });
      await page.goto(suite.server.baseUrl + "settings/mcp");
      const card = page.locator("openclaw-mcp-servers-card");
      await card.getByRole("button", { name: /^archive /u }).press("Enter");
      const editor = card.locator(".mcp-server-editor");
      const commandInput = editor.getByRole("textbox", { name: "Command", exact: true });
      const argsInput = editor.getByRole("textbox", { name: "Arguments", exact: true });
      await gateway.deferNext("config.set");
      await commandInput.fill(replacement);
      await page.keyboard.press("Tab");
      expect(await commandInput.inputValue()).toBe(replacement);
      expect(await argsInput.evaluate((input) => input === document.activeElement)).toBe(true);
      expect(await argsInput.inputValue()).toBe("literal spaced value");
      await gateway.waitForRequest("config.set");
      await gateway.resolveDeferred("config.set");
    });
  });

  it.each(["settings", "composer"] as const)(
    "keeps a long duplicate name and both dialog actions inside the phone form from %s",
    async (entry) => {
      await suite.withPage(
        {
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
          deviceScaleFactor: 1,
        },
        async ({ page }) => {
          const sessionKey = "agent:main:docs-session";
          const gateway = await installMockGateway(page, {
            sessionKey,
            sessions: [{ key: sessionKey, sessionId: "docs-session" }],
            methodResponses: {
              "config.get": configSnapshot(
                { mcp: { servers: { [existing]: { url: "https://docs.example.invalid/mcp" } } } },
                "saved",
              ),
            },
          });
          if (entry === "settings") {
            await page.goto(suite.server.baseUrl + "settings/mcp");
            await page.getByRole("button", { name: "Add server", exact: true }).tap();
          } else {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
            await pane.getByRole("button", { name: "Add attachment", exact: true }).tap();
            const menu = pane.locator(".agent-chat__capability-menu");
            await menu.getByRole("menuitem", { name: /^Plugins/u }).tap();
            await menu.getByRole("menuitem", { name: "Add MCP server", exact: true }).tap();
          }
          const form = page.locator(".mcp-server-form"),
            name = form.getByRole("textbox", { name: "Name", exact: true }),
            target = form.getByRole("textbox", { name: "URL or command" }),
            add = form.getByRole("button", { name: "Add server", exact: true });
          await name.fill(existing);
          await target.fill("https://another.example.invalid/mcp");
          await add.tap();
          await expect
            .poll(() => form.getByRole("alert").textContent())
            .toBe(`An MCP server named “${existing}” already exists. Choose an unused name.`);
          expect(await name.inputValue()).toBe(existing);
          expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          expect(
            await form.evaluate((el) => {
              const r = el.getBoundingClientRect();
              return [...el.querySelectorAll("button")].every((b) => {
                const box = b.getBoundingClientRect();
                return (
                  box.left >= r.left - 1 &&
                  box.right <= r.right + 1 &&
                  b.contains(
                    document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2),
                  )
                );
              });
            }),
          ).toBe(true);
          // Retry from the same dialog, without saving a server or dropping the draft.
          await name.fill("_notes");
          await add.tap();
          await expect
            .poll(() => form.getByRole("alert").textContent())
            .toBe(
              "Start the name with A–Z, a–z, or 0–9. After that, you can also use dots, dashes, and underscores.",
            );
          expect(await name.inputValue()).toBe("_notes");
          expect(await target.inputValue()).toBe("https://another.example.invalid/mcp");
          await add.press("Escape");
          await form.waitFor({ state: "hidden" });
          expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        },
      );
    },
  );
});
