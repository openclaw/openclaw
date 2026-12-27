import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it } from "vitest";
import { createKnowledgeFixture } from "../../../scripts/lib/plugin-view-benchmark-fixtures.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import {
  chatMessage,
  controlUiSessionUrl,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Knowledge reader wording" });
suite.define(() => {
  it("keeps the Name heading clear when scrolling past several days in Browse", async () => {
    await suite.withPage(
      { viewport: { width: 1180, height: 820 }, locale: "en-US" },
      async ({ page }) => {
        const fixture = createKnowledgeFixture(40, Date.UTC(2026, 11, 20));
        const records = fixture.pages.map((record, i) => ({
          ...record,
          updatedAt: new Date(fixture.now - i * 3_600_000 * 6).toISOString(),
        }));
        const answers: Record<string, unknown> = {
          stores_snapshot: { defaultAgent: "main", agents: [], stores: [] },
          status: fixture.status,
          ontology: { view: "catalog", nextOffset: null, definitions: [] },
          records_detail: { records, total: records.length, offset: 0, nextOffset: null },
        };
        await installNativePluginMockGateway(
          page,
          {
            operatorScopes: ["operator.read"],
            nativePlugins: [
              {
                pluginId: "knowledge",
                rootDir: path.resolve("extensions/knowledge"),
                source: "./src/control-ui.ts",
              },
            ],
          },
          {
            requestHandlers: {
              "plugins.sessionAction": (params) => {
                const action = requireString(requireRecord(params).actionId, "action");
                if (!(action in answers)) {
                  throw new Error("Unexpected browse action: " + action);
                }
                return { ok: true, result: answers[action] };
              },
            },
          },
        );
        await page.goto(
          new URL("/plugin?plugin=knowledge&id=overview&p.view=browse", suite.server.baseUrl).href,
        );
        await page.getByRole("button", { name: records[25]!.title }).scrollIntoViewIfNeeded();
        const heading = page.getByRole("columnheader", { name: "Name", exact: true });
        expect(
          await heading.evaluate((cell) => {
            const box = cell.getBoundingClientRect();
            return (
              document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === cell
            );
          }),
        ).toBe(true);
      },
    );
  });

  it.each(["citations", "identity-request", "version-layout", "breadcrumb"])(
    "opens the %s reader with accurate outcomes",
    async (scenario) => {
      await suite.withPage(
        {
          viewport:
            scenario === "breadcrumb" ? { width: 390, height: 844 } : { width: 1280, height: 1100 },
          hasTouch: scenario === "breadcrumb",
          isMobile: scenario === "breadcrumb",
          colorScheme: "light",
          locale: "en-US",
          reducedMotion: "reduce",
        },
        async ({ page }) => {
          const readerPath =
            "/plugin?plugin=knowledge&id=overview&p.agent=main&p.vault=fixture-vault&p.record=reader_record";
          const source = Array.from(
            { length: 25 },
            (_, index) => "Rollout note " + (index + 1) + ": Atlas will evaluate the pilot.",
          ).join("\n");
          const hash = createHash("sha256").update(source).digest("hex");
          const company = scenario === "identity-request";
          const versionLayout = scenario === "version-layout";
          const breadcrumb = scenario === "breadcrumb";
          const total = scenario === "citations" ? 25 : breadcrumb ? 0 : 1;
          const record = {
            id: "reader_record",
            title: company ? "Atlas Automation" : "Atlas pilot plan",
            kind: company || breadcrumb ? "page" : "claim",
            type: company ? "company" : breadcrumb ? "project" : "fact",
            path: "records/reader.md",
            revision: 1,
            lifecycle: "active",
            valid: true,
            hash: "a".repeat(64),
            body: company
              ? "A company being considered for the pilot."
              : "Atlas plans a three-week pilot.",
            claimKind: "fact",
            assertionOrigin: "source",
            metadata: company
              ? {
                  identity: {
                    status: "partial",
                    context: "Possible company rename",
                    candidates: [
                      { id: "atlas_company", basis: "The source uses both company names." },
                    ],
                  },
                }
              : { claim_kind: "fact", ...(versionLayout ? { supersedes: "prior_plan" } : {}) },
          };
          const candidate = {
            ...record,
            id: "atlas_company",
            title: "Atlas Robotics",
            metadata: {},
          };
          const offsets: unknown[] = [];
          let rejectNextCitationPage = scenario === "citations";
          let rejectRecent = breadcrumb;
          await installNativePluginMockGateway(
            page,
            {
              historyMessages: [chatMessage("assistant", "[Saved preference](" + readerPath + ")")],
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
                  const request = requireRecord(params),
                    action = requireString(request.actionId, "action"),
                    input = requireRecord(request.payload);
                  if (action === "recent" && rejectRecent) {
                    rejectRecent = false;
                    return {
                      __mockError: { code: "UNAVAILABLE", message: "Synthetic index refusal" },
                    };
                  }
                  if (action === "record_detail") {
                    const offset =
                      typeof input.evidenceOffset === "number" ? input.evidenceOffset : 0;
                    offsets.push(input.evidenceOffset);
                    if (offset === 20 && rejectNextCitationPage) {
                      rejectNextCitationPage = false;
                      return {
                        __mockError: {
                          code: "UNAVAILABLE",
                          message: "Synthetic citation diagnostic",
                        },
                      };
                    }
                    const result = {
                      view: "content",
                      record:
                        input.id === "prior_plan"
                          ? {
                              ...record,
                              id: "prior_plan",
                              title: "Earlier pilot plan",
                              body: "Start in May.",
                              lifecycle: "superseded",
                              metadata: { superseded_by: record.id },
                            }
                          : record,
                      content: { offset: 0, totalChars: record.body.length, nextOffset: null },
                      issues: [],
                      references: company ? [candidate] : [],
                      evidenceTotal: company ? 0 : total,
                      evidenceSourceTotal: company ? 0 : 1,
                      nextEvidenceOffset: total > offset + 20 ? offset + 20 : null,
                      evidence: company
                        ? []
                        : Array.from({ length: Math.min(20, total - offset) }, (_, index) => ({
                            path: "artifacts/reader-source.txt",
                            filename: "reader-source.txt",
                            sha256: hash,
                            mediaType: "text/plain",
                            size: Buffer.byteLength(source),
                            start_line: offset + index + 1,
                            end_line: offset + index + 1,
                            attribution: "Pilot planning notes",
                            excerpt: source.split("\n")[offset + index]!,
                            verified: true,
                            excerptTruncated: false,
                          })),
                    };
                    return { ok: true, result };
                  }
                  const answers: Record<string, unknown> = {
                    stores_snapshot: { defaultAgent: "main", agents: [], stores: [] },
                    status: {
                      agent: "main",
                      vault: "fixture-vault",
                      scope: "private",
                      store: "ready",
                      snapshot: "s1",
                    },
                    ontology: { view: "catalog", nextOffset: null, definitions: [] },
                    recent: {
                      upperSequence: 2,
                      nextBefore: null,
                      items: [
                        record,
                        { ...record, id: "appendix", title: "Atlas pilot appendix" },
                      ].map(({ id, title, kind, type }, index) => ({
                        sequence: 2 - index,
                        id,
                        title,
                        kind,
                        type,
                        at: "2026-12-08T12:00:00.000Z",
                        change: "created",
                      })),
                    },
                    connections_detail: { connections: [], nextOffset: null, snapshot: "s1" },
                    timeline: { items: [], nextOffset: null, snapshot: "s1" },
                    history: { mutations: [], entries: [], nextOffset: null },
                  };
                  if (!(action in answers)) {
                    throw new Error("Unexpected reader action: " + action);
                  }
                  return { ok: true, result: answers[action] };
                },
              },
            },
          );
          let documentStartedAt: number | undefined;
          if (scenario === "citations") {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
            const link = page.getByRole("link", { name: "Saved preference", exact: true });
            await link.waitFor();
            documentStartedAt = await page.evaluate(() => performance.timeOrigin);
            await link.click();
          } else {
            await page.goto(new URL(readerPath, suite.server.baseUrl).toString());
          }
          await page.getByRole("heading", { name: record.title, exact: true }).waitFor();
          if (documentStartedAt !== undefined) {
            expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
          }
          await page.getByText("No connections recorded.", { exact: true }).waitFor();
          if (scenario === "citations") {
            await page.locator(".knowledge-source-group > summary").click();
            expect(await page.locator(".knowledge-evidence-list > p").textContent()).toBe(
              "25 citations · 1 file",
            );
            await page.getByRole("button", { name: "More citations", exact: true }).waitFor();
          } else if (versionLayout) {
            const rows = page.locator(".knowledge-version");
            await expect.poll(() => rows.count()).toBe(2);
            for (const width of [1440, 820]) {
              await page.setViewportSize({ width, height: 1100 });
              await expect
                .poll(() =>
                  rows.evaluateAll((elements, compact) => {
                    const statusStarts = [];
                    for (const row of elements) {
                      const button = row.querySelector("button")!;
                      const box = button.getBoundingClientRect();
                      if (box.height < 32) {
                        return false;
                      }
                      const range = document.createRange();
                      range.selectNodeContents(button);
                      if (Math.abs(range.getBoundingClientRect().left - box.left) > 1) {
                        return false;
                      }
                      const status = row.querySelector("small")!.getBoundingClientRect();
                      if (
                        compact &&
                        (status.top < box.bottom || Math.abs(status.left - box.left) > 1)
                      ) {
                        return false;
                      }
                      statusStarts.push(status.left);
                    }
                    return Math.max(...statusStarts) - Math.min(...statusStarts) < 1;
                  }, width === 820),
                )
                .toBe(true);
            }
            await rows.first().getByRole("button").press("Tab");
            const previous = rows.last().getByRole("button", { name: "Start in May." });
            expect(await previous.evaluate((button) => button.matches(":focus-visible"))).toBe(
              true,
            );
            await page.keyboard.press("Enter");
            await page.getByRole("heading", { name: "Earlier pilot plan", exact: true }).waitFor();
          } else if (breadcrumb) {
            const back = page.getByRole("button", { name: "Back to Knowledge", exact: true });
            expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
            await back.press("Enter");
            const region = page.locator(".knowledge-content");
            const retry = page.getByRole("button", { name: "Retry", exact: true });
            await retry.waitFor();
            expect(await region.evaluate((pane) => document.activeElement === pane)).toBe(true);
            await page.keyboard.press("Tab");
            expect(await retry.evaluate((button) => document.activeElement === button)).toBe(true);
            await page.keyboard.press("Enter");
            const first = page.getByRole("button", { name: /Atlas pilot plan/ });
            await first.waitFor();
            await page.getByRole("button", { name: /Atlas pilot appendix/ }).waitFor();
            expect(await region.evaluate((pane) => document.activeElement === pane)).toBe(true);
            await page.keyboard.press("Tab");
            expect(await first.evaluate((button) => document.activeElement === button)).toBe(true);
            await page.keyboard.press("Enter");
            await page.getByRole("heading", { name: record.title, exact: true }).waitFor();
          } else {
            await page.getByText(/finds evidence they refer to the same subject/).waitFor();
          }
          if (scenario === "identity-request") {
            await page
              .locator(".knowledge-candidate")
              .getByRole("button", { name: /to check$/ })
              .click();
            expect(
              await page.getByRole("textbox", { name: "Request", exact: true }).inputValue(),
            ).toContain("refer to the same subject?");
            await page.getByRole("button", { name: "Cancel", exact: true }).click();
          }
          if (scenario === "citations") {
            const more = page.getByRole("button", { name: "More citations", exact: true });
            await more.click();
            await page
              .getByRole("status")
              .filter({ hasText: "Couldn’t load more citations." })
              .waitFor();
            expect(await page.locator(".knowledge-evidence-list").textContent()).not.toContain(
              "Synthetic citation diagnostic",
            );
            await more.click();
            await expect
              .poll(() => page.locator(".knowledge-source-group > summary").textContent())
              .toContain("25 citations");
            expect(await page.locator(".knowledge-source-group").count()).toBe(1);
            expect(offsets.filter((offset) => offset === 20)).toHaveLength(2);
            const params = new URL(page.url()).searchParams;
            expect([params.get("p.agent"), params.get("p.vault"), params.get("p.record")]).toEqual([
              "main",
              "fixture-vault",
              "reader_record",
            ]);
            await page.goBack();
            await page.getByRole("link", { name: "Saved preference", exact: true }).waitFor();
            expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
          }
        },
      );
    },
  );
});
