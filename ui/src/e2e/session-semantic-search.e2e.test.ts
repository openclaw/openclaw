import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "session search related by meaning" });
const captureProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const now = Date.now();
// Polish inflects nouns: "ogrzewania" (genitive) does not match "ogrzewanie" (nominative).
const query = "ogrzewania";
const rows = (
  [
    ["agent:main:heating-quote", "Boiler service quote", 3_600_000],
    ["agent:main:heating-plan", "Winter heating schedule", 86_400_000],
    ["agent:main:thermostat", "Thermostat automation ideas", 172_800_000],
  ] satisfies [string, string, number][]
).map(([key, displayName, age]) => ({
  key,
  displayName,
  kind: "direct",
  updatedAt: now - age,
}));
const roster = { ts: now, path: "", count: rows.length, defaults: {}, sessions: rows };
const literal = {
  sessions: rows.slice(0, 1),
  results: [
    {
      sessionKey: rows[0]!.key,
      sessionId: "session-quote",
      messageId: "message-quote",
      role: "user",
      timestamp: rows[0]!.updatedAt,
      snippet: "Koszt przeglądu kotła przed sezonem ogrzewania.",
      score: 4,
    },
  ],
};
const semantic = {
  results: [],
  semantic: "ok",
  sessions: rows,
  semanticResults: [
    {
      // Already shown as a literal match, so it is not repeated below.
      sessionKey: rows[0]!.key,
      sessionId: "session-quote",
      snippet: "Koszt przeglądu kotła przed sezonem ogrzewania.",
      score: 0.91,
    },
    {
      sessionKey: rows[1]!.key,
      sessionId: "session-plan",
      snippet: "Ogrzewanie w tygodniu od 6:00 do 22:00, w weekend dłużej.",
      score: 0.84,
    },
    {
      sessionKey: rows[2]!.key,
      sessionId: "session-thermostat",
      snippet: "Termostat obniża temperaturę, gdy nikogo nie ma w domu.",
      score: 0.62,
    },
  ],
};

// Clean viewport frame plus the measured bounds that the annotated copy marks.
async function captureFrame(page: Page, name: string, targets: Locator[]) {
  const boxes = await Promise.all(targets.map((target) => target.boundingBox()));
  if (boxes.length === 0 || boxes.some((box) => !box)) {
    throw new Error(`${name}: proof target is not visible`);
  }
  const rects = boxes as NonNullable<(typeof boxes)[number]>[];
  const left = Math.min(...rects.map((box) => box.x));
  const top = Math.min(...rects.map((box) => box.y));
  const right = Math.max(...rects.map((box) => box.x + box.width));
  const bottom = Math.max(...rects.map((box) => box.y + box.height));
  await page.screenshot({
    animations: "disabled",
    path: path.join(suite.artifactDir, `${name}.png`),
  });
  await writeFile(
    path.join(suite.artifactDir, `${name}.json`),
    JSON.stringify({ rect: { x: left, y: top, width: right - left, height: bottom - top } }),
  );
}

function searchResponses(semanticResponse: Record<string, unknown>) {
  return {
    "sessions.list": {
      cases: [
        { match: { search: query }, response: { ...roster, count: 0, sessions: [] } },
        { match: {}, response: roster },
      ],
    },
    "sessions.search": {
      cases: [
        { match: { mode: "semantic" }, response: semanticResponse },
        { match: {}, response: literal },
      ],
    },
  };
}

suite.define(() => {
  it.each([
    { name: "before", response: { results: [], semantic: "disabled", semanticResults: [] } },
    { name: "after", response: semantic },
  ])(
    "command palette lists conversations related by meaning ($name)",
    async ({ name, response }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: searchResponses(response),
        });
        await page.goto(suite.server.baseUrl + "chat");
        await page.locator(".shell").waitFor({ state: "visible" });
        await page.keyboard.press("ControlOrMeta+K");
        const palette = page.locator(".cmd-palette");
        await palette.locator(".cmd-palette__input").fill(query);
        const options = palette.getByRole("option");
        await options.filter({ hasText: "Boiler service quote" }).first().waitFor();
        if (name === "after") {
          const plan = options.filter({ hasText: "Winter heating schedule" });
          await plan.waitFor();
          await expect.poll(() => palette.getByText("Related by meaning").count()).toBe(1);
          // The literal match is not repeated in the related group.
          expect(await options.filter({ hasText: "Boiler service quote" }).count()).toBe(1);
          expect(await options.filter({ hasText: "Thermostat automation ideas" }).count()).toBe(1);
        }
        await gateway.waitForRequest("sessions.search", { match: { mode: "semantic" } });
        if (name === "before") {
          expect(await palette.getByText("Related by meaning").count()).toBe(0);
        }
        if (captureProof) {
          await captureFrame(
            page,
            `palette-related-by-meaning-${name}`,
            name === "after"
              ? [
                  palette.locator(".cmd-palette__group-label", { hasText: "Related by meaning" }),
                  options.filter({ hasText: "Thermostat automation ideas" }),
                ]
              : [palette.getByRole("listbox")],
          );
        }
        if (name === "after") {
          await options.filter({ hasText: "Winter heating schedule" }).click();
          await page.waitForURL(/\/chat\/main\/heating-plan/);
        }
      });
    },
  );

  it.each([
    { name: "before", response: { results: [], semantic: "disabled", semanticResults: [] } },
    { name: "after", response: semantic },
  ])(
    "Threads transcript search lists related conversations ($name)",
    async ({ name, response }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: searchResponses(response),
        });
        await page.goto(new URL("sessions", suite.server.baseUrl).href);
        const search = page.getByRole("search", { name: "Search chats" });
        await search.getByRole("button", { name: "Search chats" }).click();
        const input = search.getByRole("searchbox");
        await input.fill(query);
        await input.press("Enter");
        const results = page.locator(".sessions-transcript-search__result");
        await results.filter({ hasText: "Boiler service quote" }).waitFor();
        await gateway.waitForRequest("sessions.search", { match: { mode: "semantic" } });
        const related = page.getByRole("group", { name: "Related by meaning" });
        if (name === "after") {
          // Literal and related results reveal together.
          await expect
            .poll(() => related.locator(".sessions-transcript-search__result").count())
            .toBe(2);
          expect(await results.filter({ hasText: "Boiler service quote" }).count()).toBe(1);
        } else {
          expect(await related.count()).toBe(0);
        }
        if (captureProof) {
          await captureFrame(
            page,
            `threads-related-by-meaning-${name}`,
            name === "after"
              ? [related]
              : [page.locator(".sessions-transcript-search__results").first()],
          );
        }
      });
    },
  );
});
