import { createHash } from "node:crypto";
import path from "node:path";
import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import { createKnowledgeFixture } from "../../../scripts/lib/plugin-view-benchmark-fixtures.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { requireRecord } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Knowledge raw Markdown recovery" });
const method = "plugins.sessionAction";
const fixture = createKnowledgeFixture(2, Date.UTC(2026, 11, 9, 12));
const failure = "Synthetic raw Markdown read unavailable";
const nextFailure = "Synthetic raw Markdown retry unavailable";

suite.define(() => {
  it.each(["initial", "continuation"] as const)(
    "keeps the %s raw read reachable through repeated refusal and recovery",
    async (scenario) => {
      await suite.withPage(
        { locale: "en-US", viewport: { width: 1280, height: 1000 } },
        async ({ page }) => {
          const { baseUrl } = suite.server;
          const long = scenario === "continuation";
          const title = long ? "Fern Loop field journal" : "Moss Walk field journal";
          const id = long ? "field-journal-fern" : "field-journal-moss";
          const recordPath = "pages/" + id + ".md";
          const body =
            "# " +
            title +
            "\n\n" +
            Array.from(
              { length: long ? 420 : 40 },
              (_, i) =>
                "- Trail " + (i + 1) + ": record shade, trail marker, and ground conditions.",
            ).join("\n") +
            "\n\n**End of field journal.**\n";
          const raw = [
            "---",
            "format: knowledge-record-v1",
            "id: " + id,
            "kind: page",
            "type: project",
            "title: " + title,
            "revision: 1",
            "scope:",
            "  visibility: private",
            "recorded_at: " + fixture.at,
            "updated_at: " + fixture.at,
            "lifecycle: active",
            "---",
            body,
          ].join("\n");
          const record = {
            ...fixture.pages[0],
            id,
            title,
            path: recordPath,
            hash: createHash("sha256").update(raw).digest("hex"),
          };
          const second = long ? 23_700 : raw.length;
          const offset = long ? second : 0;
          const match = (at: number) => ({
            pluginId: "knowledge",
            actionId: "record_detail",
            payload: { id, offset: at, view: "raw", metadataView: "none", maxChars: 65_536 },
          });
          await page.route("**/*", (route) =>
            new URL(route.request().url()).origin === new URL(baseUrl).origin
              ? route.continue()
              : route.abort(),
          );
          const gateway = await installNativePluginMockGateway(
            page,
            {
              operatorScopes: ["operator.read"],
              nativePlugins: [
                {
                  pluginId: "knowledge",
                  rootDir: path.resolve("extensions/knowledge"),
                  source: "src/control-ui.ts",
                },
              ],
            },
            {
              requestHandlers: {
                [method]: (params) => {
                  const request = requireRecord(params);
                  const input = requireRecord(request.payload);
                  switch (request.actionId) {
                    case "stores_snapshot":
                      return {
                        ok: true,
                        result: {
                          defaultAgent: "main",
                          agents: [
                            {
                              id: "main",
                              name: "Fixture",
                              supported: true,
                              binding: "isolated:main",
                            },
                          ],
                          stores: [
                            {
                              binding: "isolated:main",
                              kind: "isolated",
                              owner: "main",
                              label: "Fixture",
                              members: ["main"],
                              retained: false,
                              state: "ready",
                              records: 1,
                            },
                          ],
                          canChange: false,
                          issues: [],
                        },
                      };
                    case "status":
                      return {
                        ok: true,
                        result: {
                          ...fixture.status,
                          records: 1,
                          validRecords: 1,
                          writesEnabled: false,
                        },
                      };
                    case "ontology":
                      return {
                        ok: true,
                        result: { view: "catalog", nextOffset: null, definitions: [] },
                      };
                    case "timeline":
                      return { ok: true, result: { items: [], total: 0, nextOffset: null } };
                    case "history":
                      return {
                        ok: true,
                        result: { git: { state: "idle", pending: 0 }, entries: [], mutations: [] },
                      };
                    case "connections_detail":
                      return {
                        ok: true,
                        result: {
                          connections: [],
                          endpoints: [],
                          total: 0,
                          nextOffset: null,
                          snapshot: fixture.hash,
                        },
                      };
                    case "record_detail": {
                      if (input.id !== id) {
                        throw new Error("Unexpected fixture record");
                      }
                      if (input.view === "raw") {
                        if (input.offset !== 0 && input.offset !== offset) {
                          throw new Error("Unexpected raw offset");
                        }
                        const end = input.offset === 0 ? second : raw.length;
                        return {
                          ok: true,
                          result: {
                            view: "raw",
                            record: { ...record, raw: raw.slice(input.offset, end) },
                            content: {
                              offset: input.offset,
                              totalChars: raw.length,
                              nextOffset: end < raw.length ? end : null,
                            },
                            issues: [],
                          },
                        };
                      }
                      return {
                        ok: true,
                        result: {
                          view: "content",
                          record: { ...record, body },
                          content: { offset: 0, totalChars: body.length, nextOffset: null },
                          issues: [],
                          links: [],
                          references: [],
                          evidence: [],
                          referenceTotal: 0,
                          evidenceTotal: 0,
                          evidenceSourceTotal: 0,
                          sourceFiles: [],
                        },
                      };
                    }
                    default:
                      throw new Error("Unexpected fixture read: " + String(request.actionId));
                  }
                },
              },
            },
          );
          await page.goto(
            new URL(
              "/plugin?plugin=knowledge&id=overview&p.agent=main&p.vault=fixture-vault&p.record=" +
                id,
              baseUrl,
            ).href,
          );
          const panel = page.locator(".knowledge-file-details");
          const text = panel.locator(".knowledge-file-panel > pre");
          const errors = panel.locator(".knowledge-error");
          const view = panel.getByRole("button", { name: "View Markdown", exact: true });
          const more = panel.getByRole("button", { name: "Read more Markdown", exact: true });
          await panel.locator("summary").first().press("Enter");
          await page.keyboard.press("Tab");
          await browserExpect(view).toBeFocused();
          if (long) {
            await page.keyboard.press("Enter");
            await expect.poll(() => text.textContent()).toBe(raw.slice(0, second));
            expect.soft(await text.evaluate((node) => node === document.activeElement)).toBe(true);
            await page.keyboard.press("Tab");
            expect.soft(await more.evaluate((node) => node === document.activeElement)).toBe(true);
            if (!(await more.evaluate((node) => node === document.activeElement))) {
              await more.focus();
            }
          }
          const action = long ? more : view;
          const selector = { match: match(offset), exactParams: true };
          for (const message of [failure, nextFailure]) {
            const before = await gateway.deferNext(method, selector.match, selector);
            await page.keyboard.press("Enter");
            await gateway.waitForRequest(method, { ...selector, after: before });
            await browserExpect(action).toBeDisabled();
            expect
              .soft(await action.evaluate((node) => node === document.activeElement))
              .toBe(true);
            await page.keyboard.press("Enter");
            await expect(
              gateway.getRequests(method, selector.match, selector),
            ).resolves.toHaveLength(before + 1);
            await gateway.rejectDeferred(method, { code: "UNAVAILABLE", message }, selector);
            await browserExpect(errors.filter({ hasText: message })).toBeVisible();
            await browserExpect(action).toBeEnabled({ timeout: 1500 });
            expect.soft(await errors.count()).toBe(1);
            expect
              .soft(await action.evaluate((node) => node === document.activeElement))
              .toBe(true);
            if (!(await action.evaluate((node) => node === document.activeElement))) {
              await action.focus();
            }
          }
          await page.keyboard.press("Enter");
          await expect.poll(() => text.textContent()).toBe(raw);
          expect.soft(await text.evaluate((node) => node === document.activeElement)).toBe(true);
          expect.soft(await errors.count()).toBe(0);
          await browserExpect(more).toHaveCount(0);
          await expect(gateway.getRequests(method, selector.match, selector)).resolves.toHaveLength(
            3,
          );
        },
      );
    },
  );
});
