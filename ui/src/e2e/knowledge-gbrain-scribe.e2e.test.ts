import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { requireRecord } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Knowledge GBrain scribe" });
const sourceTool = (mcpServer: string, mcpToolName: string) => ({
  source: "mcp",
  mcpServer,
  mcpToolName,
});
const sourceTools = (server: string) => [
  sourceTool(server, "list_pages"),
  sourceTool(server, "get_page"),
];

suite.define(() => {
  it.each(["connected", "empty", "unavailable"] as const)(
    "handles %s GBrain discovery in the actual Scribes page",
    async (scenario) => {
      await suite.withPage(
        {
          viewport: { width: 1280, height: 1100 },
          colorScheme: "light",
          locale: "en-US",
          reducedMotion: "reduce",
          timezoneId: "America/New_York",
        },
        async ({ page }) => {
          const controls = await installNativePluginMockGateway(
            page,
            {
              operatorScopes: ["operator.read", "operator.write"],
              nativePlugins: [
                {
                  pluginId: "knowledge",
                  rootDir: path.resolve("extensions/knowledge"),
                  source: "./src/control-ui.ts",
                },
              ],
              methodResponses: { "cron.list": { jobs: [] } },
            },
            {
              requestHandlers: {
                "plugins.sessionAction": (params) => {
                  const action = requireRecord(params).actionId;
                  if (action === "stores_snapshot") {
                    return { ok: true, result: { defaultAgent: "main", agents: [], stores: [] } };
                  }
                  if (action === "status") {
                    return {
                      ok: true,
                      result: {
                        agent: "main",
                        vault: "fixture-vault",
                        scope: "private",
                        store: "ready",
                        writesEnabled: true,
                      },
                    };
                  }
                  if (action === "recent") {
                    return { ok: true, result: { items: [], nextOffset: null } };
                  }
                  return { ok: true, result: {} };
                },
                "tools.effective": () =>
                  scenario === "unavailable"
                    ? {
                        __mockError: {
                          code: "FORBIDDEN",
                          message: "Synthetic inventory permission refusal",
                        },
                      }
                    : {
                        groups:
                          scenario === "empty"
                            ? []
                            : [
                                {
                                  tools: [
                                    ...sourceTools("atlas-notes"),
                                    ...sourceTools("project-archive"),
                                    sourceTool("incomplete-brain", "list_pages"),
                                  ],
                                },
                              ],
                      },
              },
            },
          );
          const url = new URL(
            "/plugin?plugin=knowledge&id=overview&p.agent=main&p.vault=fixture-vault",
            suite.server.baseUrl,
          );
          await page.goto(url.toString());
          await page.getByRole("button", { name: /^Scribes(?:\b|$)/ }).click();
          const row = page.locator(".scribe-row").filter({ hasText: "Learn from GBrain" });
          await row.waitFor();
          const save = async (name: string, target = row) => {
            const { png } = await takeControlUiScreenshotFrame(page, target, [target], {
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, name + ".png"), png);
          };
          if (scenario === "connected") {
            await save("after-scribes");
            await controls.setMethodDelay("tools.effective", "forever");
          }
          await row.getByRole("button", { name: "Set up…", exact: true }).click();
          const dialog = page.getByRole("dialog");
          const start = dialog.getByRole("button", { name: "Start", exact: true });
          if (scenario === "connected") {
            await dialog.getByText("Checking this agent’s MCP connections…").waitFor();
            expect(await start.isDisabled()).toBe(true);
            await save("after-loading", dialog);
            await controls.setMethodDelay("tools.effective", null);
            const atlas = dialog.getByRole("checkbox", { name: "atlas-notes" });
            await atlas.waitFor();
            expect(await atlas.isChecked()).toBe(false);
            expect(await dialog.getByRole("checkbox", { name: "incomplete-brain" }).count()).toBe(
              0,
            );
            expect(await dialog.getByRole("radio", { name: /Keep learning/ }).count()).toBe(0);
            await atlas.check();
            expect(await start.isEnabled()).toBe(true);
            await save("after-selected", dialog);
            await dialog.getByText("Prompt", { exact: true }).click();
            const prompt = dialog.getByRole("textbox", { name: "Prompt" });
            await prompt.waitFor();
            expect(await prompt.isEditable()).toBe(false);
            expect(await prompt.inputValue()).toContain('- GBrain brains: ["atlas-notes"].');
            await save("after-prompt", dialog);
            await dialog.getByText("Prompt", { exact: true }).click();
            const beforeSend = (await controls.getRequests("chat.send")).length;
            await start.click();
            const sent = await controls.waitForRequest("chat.send", { after: beforeSend });
            expect(sent.params).toMatchObject({
              message: expect.stringContaining('- GBrain brains: ["atlas-notes"].'),
            });
            expect(await controls.getRequests("cron.add")).toHaveLength(0);
          } else {
            const message =
              scenario === "empty"
                ? /No GBrain sources found/
                : /Couldn’t check this agent’s MCP connections/;
            await dialog.getByText(message).waitFor();
            expect(await start.isDisabled()).toBe(true);
            expect(
              await dialog.getByRole("link", { name: "Open MCP settings" }).getAttribute("href"),
            ).toContain("/settings/mcp");
            await save("after-" + scenario, dialog);
          }
        },
      );
    },
  );
});
