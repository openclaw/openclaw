import path from "node:path";
import { expect, it } from "vitest";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { requireRecord, requireString } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
const suite = createControlUiE2eSuite({ name: "Knowledge uncertain settings outcomes" });
suite.define(() => {
  it.each(["assignment", "access", "applied-access"])(
    "reads back a saved %s without resubmission",
    async (kind) => {
      const committedMessage = "Access saved. Stopping previously started work is unconfirmed.";
      await suite.withPage(
        {
          viewport: { width: 1280, height: 1000 },
          colorScheme: "light",
          reducedMotion: "reduce",
          locale: "en-US",
        },
        async ({ page }) => {
          let applied = false;
          let mutations = 0;
          const sessionKey = "agent:main:discord:channel:team";
          const snapshot = () => ({
            revision: (applied ? "b" : "a").repeat(64),
            grants: {
              revision: (applied ? "b" : "a").repeat(64),
              entries: [
                {
                  sessionKey,
                  agent: "main",
                  access: applied && kind !== "assignment" ? "read-write" : "read",
                },
              ],
            },
            defaultAgent: "main",
            canChange: true,
            issues: [],
            agents: [
              {
                id: "main",
                name: "Research",
                supported: true,
                binding: applied && kind === "assignment" ? "named:team" : "agent:main",
              },
              { id: "scout", name: "scout", supported: true, binding: "named:team" },
            ],
            stores: [
              {
                binding: "agent:main",
                kind: "isolated",
                owner: "main",
                label: "Research",
                members: applied && kind === "assignment" ? [] : ["main"],
                retained: false,
                state: "ready",
                records: 4,
              },
              {
                binding: "named:team",
                kind: "named",
                key: "team",
                label: "Field notes",
                members: applied && kind === "assignment" ? ["main", "scout"] : ["scout"],
                retained: false,
                state: "ready",
                records: 8,
              },
            ],
          });
          await installNativePluginMockGateway(
            page,
            {
              nativePlugins: [
                {
                  pluginId: "knowledge",
                  rootDir: path.resolve("extensions/knowledge"),
                  source: "./src/control-ui.ts",
                },
              ],
              operatorScopes: ["operator.admin", "operator.read", "operator.write"],
              methodResponses: {
                "agents.list": { defaultId: "main", agents: [{ id: "main", name: "Research" }] },
                "sessions.list": {
                  ts: 1,
                  count: 1,
                  defaults: {},
                  sessions: [
                    {
                      key: sessionKey,
                      kind: "group",
                      chatType: "channel",
                      label: "Team discussion",
                      updatedAt: 1,
                    },
                  ],
                },
                "cron.list": { jobs: [] },
              },
            },
            {
              requestHandlers: {
                "plugins.sessionAction": (params) => {
                  const action = requireString(requireRecord(params).actionId, "feature action");
                  if (action === (kind === "assignment" ? "stores_change" : "stores_grant")) {
                    applied = true;
                    mutations += 1;
                    if (kind === "applied-access") {
                      return {
                        ok: true,
                        result: { outcome: "applied", message: committedMessage },
                      };
                    }
                    return {
                      __mockError: { code: "UNAVAILABLE", message: "Response interrupted" },
                    };
                  }
                  const answers: Record<string, unknown> = {
                    stores_snapshot: snapshot(),
                    status: {
                      agent: "main",
                      vault: "vault-fixture",
                      scope: "private",
                      store: "ready",
                      snapshot: "s1",
                    },
                    ontology: { view: "catalog", nextOffset: null, definitions: [] },
                    recent: { items: [], upperSequence: 0, nextBefore: null },
                  };
                  if (!(action in answers)) {
                    throw new Error("Unexpected fixture action: " + action);
                  }
                  return { ok: true, result: answers[action] };
                },
              },
            },
          );
          await page.goto(
            new URL(
              "/plugin?plugin=knowledge&id=overview&p.view=settings",
              suite.server.baseUrl,
            ).toString(),
          );
          const root = page.locator(".knowledge-page");
          await root.getByRole("heading", { name: "Stores & sharing", exact: true }).waitFor();
          let panel;
          if (kind === "assignment") {
            await root
              .getByRole("button", { name: /Change store for/ })
              .first()
              .click();
            await root.getByRole("menuitem", { name: /^Use shared store/ }).click();
            panel = root.locator(".knowledge-store-dialog");
            await panel.getByRole("button", { name: "Use Field notes", exact: true }).click();
          } else {
            panel = root.locator(".knowledge-grants");
            await panel
              .getByLabel("Access for Team discussion", { exact: true })
              .selectOption("read-write");
          }
          const feedback = panel.locator(".knowledge-dialog-feedback");
          await expect
            .poll(() => feedback.textContent())
            .toContain(
              kind === "assignment"
                ? "Couldn’t confirm the assignment."
                : kind === "applied-access"
                  ? committedMessage
                  : "Couldn’t confirm the access change.",
            );
          expect(await feedback.textContent()).not.toContain("Response interrupted");
          expect(mutations).toBe(1);
          if (kind === "assignment") {
            await panel.getByRole("button", { name: "Cancel", exact: true }).click();
          }
          await root.getByRole("button", { name: "Stores & sharing", exact: true }).click();
          if (kind === "assignment") {
            await expect
              .poll(() => root.locator(".knowledge-store-bar").textContent())
              .toContain("Field notes");
            await root.getByRole("button", { name: "Recent", exact: true }).click();
            await page.setViewportSize({ width: 390, height: 844 });
            const scope = root.locator(".knowledge-store-context");
            await scope.getByText("· Shared with scout", { exact: true }).waitFor();
            await page.evaluate(() => document.fonts.ready);
            expect(
              await scope
                .locator("strong, span")
                .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
            ).toBe(true);
            await root.locator(".knowledge-agent-select select").focus();
            await page.keyboard.press("Tab");
            expect(await scope.evaluate((n) => document.activeElement === n)).toBe(true);
            await page.keyboard.press("Enter");
            await root.getByRole("table", { name: "Agent store assignments" }).waitFor();
          } else {
            await expect
              .poll(() =>
                root.getByLabel("Access for Team discussion", { exact: true }).inputValue(),
              )
              .toBe("read-write");
          }
          if (kind === "applied-access") {
            await expect.poll(() => feedback.textContent()).toBe(committedMessage);
          }
          expect(mutations).toBe(1);
        },
      );
    },
  );
});
