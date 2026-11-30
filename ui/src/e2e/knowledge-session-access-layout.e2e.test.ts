import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { requireRecord, requireString } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Knowledge session access layout" });
const sessionKey = "agent:main:discord:channel:123456789012345678";
const unknownKey = "agent:main:discord:channel:987654321098765432";
const title =
  "Review the provider configuration and document mobile verification for openclaw/lane03-390-contributions";

suite.define(() => {
  it.each([
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ])("keeps session labels separate from access controls at $width px", async (viewport) => {
    await suite.withPage(
      { viewport, colorScheme: "light", reducedMotion: "reduce", locale: "en-US" },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(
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
                    label: title,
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
                const answers: Record<string, unknown> = {
                  stores_snapshot: {
                    revision: "a".repeat(64),
                    defaultAgent: "main",
                    canChange: true,
                    issues: [],
                    grants: {
                      revision: "a".repeat(64),
                      entries: [sessionKey, unknownKey].map((key) => ({
                        sessionKey: key,
                        agent: "main",
                        access: "read",
                      })),
                    },
                    agents: [
                      { id: "main", name: "Research", supported: true, binding: "agent:main" },
                    ],
                    stores: [
                      {
                        binding: "agent:main",
                        kind: "isolated",
                        owner: "main",
                        label: "Research",
                        members: ["main"],
                        retained: false,
                        state: "ready",
                        records: 4,
                      },
                    ],
                  },
                  status: {
                    agent: "main",
                    vault: "fixture-vault",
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
          new URL("/plugin?plugin=knowledge&id=overview", suite.server.baseUrl).toString(),
        );
        const root = page.locator(".knowledge-page");
        await root.getByRole("button", { name: "Settings", exact: true }).click();
        const grants = root.locator(".knowledge-grants");
        const rows = grants.locator(".knowledge-grant-row");
        await rows.nth(1).waitFor();
        await grants.scrollIntoViewIfNeeded();
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator("body"),
          [rows.first(), rows.nth(1)],
          {
            animations: "disabled",
          },
        );
        const geometry = await rows.evaluateAll((elements) =>
          elements.map((row) => {
            const copy = row.querySelector<HTMLElement>(".knowledge-store-copy")!;
            const label = copy.querySelector<HTMLElement>("strong")!;
            const actions = row.querySelector<HTMLElement>(".knowledge-grant-actions")!;
            const box = (element: Element) => {
              const r = element.getBoundingClientRect();
              return {
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
              };
            };
            const a = box(actions),
              c = box(copy),
              t = box(label);
            return {
              row: box(row),
              copy: c,
              title: t,
              actions: a,
              copyScrollWidth: copy.scrollWidth,
              copyClientWidth: copy.clientWidth,
              titleSeparated:
                t.right <= a.left + 1 ||
                a.right <= t.left + 1 ||
                t.bottom <= a.top + 1 ||
                a.bottom <= t.top + 1,
              copySeparated:
                c.right <= a.left + 1 ||
                a.right <= c.left + 1 ||
                c.bottom <= a.top + 1 ||
                a.bottom <= c.top + 1,
              controls: [...actions.querySelectorAll("select,button")].map(box),
            };
          }),
        );
        await writeFile(path.join(suite.artifactDir, `access-${viewport.width}.png`), frame.png);
        await writeFile(
          path.join(suite.artifactDir, `access-${viewport.width}.json`),
          JSON.stringify(geometry, null, 2),
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
          viewport.width,
        );
        for (const row of geometry) {
          expect(row.titleSeparated, "session title overlaps its access controls").toBe(true);
          expect(row.copySeparated, "session copy overlaps its access controls").toBe(true);
          expect(row.copyScrollWidth).toBeLessThanOrEqual(row.copyClientWidth + 1);
          for (const control of row.controls) {
            expect(control.left).toBeGreaterThanOrEqual(row.row.left);
            expect(control.right).toBeLessThanOrEqual(row.row.right);
          }
        }
        for (const row of [rows.first(), rows.nth(1)]) {
          await row.getByRole("button", { name: /^Remove access for/ }).click({ trial: true });
          await row.getByRole("combobox").click({ trial: true });
        }
        expect(
          (await gateway.getRequests("plugins.sessionAction")).some(
            (request) => requireRecord(request.params).actionId === "stores_grant",
          ),
        ).toBe(false);
      },
    );
  });
});
