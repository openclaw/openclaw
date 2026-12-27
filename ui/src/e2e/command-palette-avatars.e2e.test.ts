import path from "node:path";
import { expect, it } from "vitest";
import { waitForControlUiProofSurface } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "command palette avatars" });
const avatarSvg = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="${fill}"/></svg>`;
const owner = {
  type: "human" as const,
  id: "profile-alex",
  identity: { type: "profile" as const, id: "profile-alex" },
  label: "Alex Rivera",
  avatarUrl: "/api/users/profile-alex/avatar?v=1",
};
const rows = (
  [
    ["agent:main:search-design", "Missing errors in the conversation", 240_000],
    ["agent:main:worker", "Post-migration worker launch failure", 7_200_000],
    ["agent:reviewer:dashboard", "Dashboard creation and browser permissions", 86_400_000],
  ] satisfies [string, string, number][]
).map(([key, displayName, age], index) => ({
  key,
  displayName,
  kind: "direct",
  updatedAt: Date.now() - age,
  owner: index < 2 ? { actor: owner } : undefined,
}));
const roster = { ts: 1, path: "", count: rows.length, defaults: {}, sessions: rows };
const snippets = [
  "After the migration, we are missing errors when a worker fails to start.",
  "The missing errors should appear in the session, not only in the logs.",
];
const transcript = {
  sessions: rows.slice(1),
  results: rows.slice(1).map((row, index) => ({
    sessionKey: row.key,
    sessionId: "fixture-" + index,
    messageId: "message-" + index,
    role: "assistant",
    timestamp: row.updatedAt,
    snippet: snippets[index],
    score: 10 - index,
  })),
};
const agent = (id: string, name: string, avatarUrl: string, emoji: string) => ({
  id,
  name,
  identity: { name, ...(avatarUrl ? { avatarUrl } : {}), emoji },
});
const agents = [
  agent("main", "Lobster", "/avatar/main", "🦞"),
  agent("reviewer", "Review bot", "", "🦀"),
];
suite.define(() => {
  it("opens session and message results in new tabs without closing search", async () => {
    await suite.withPage({}, async ({ context, page }) => {
      await installMockGateway(page, {
        methodResponses: {
          "sessions.list": { ...roster, count: 1, sessions: rows.slice(0, 1) },
          "sessions.search": transcript,
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      await page.locator(".shell").waitFor({ state: "visible" });
      await page.keyboard.press("ControlOrMeta+K");
      const palette = page.locator(".cmd-palette");
      const input = palette.locator(".cmd-palette__input");
      await input.fill("missing errors");
      const session = palette.getByRole("option").filter({ hasText: rows[0]!.displayName });
      const message = palette.getByRole("option").filter({ hasText: rows[1]!.displayName });
      await session.waitFor();
      await message.waitFor();
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await palette.screenshot({
          animations: "disabled",
          path: path.join(suite.artifactDir, "palette-new-tab-results.png"),
        });
      }
      const originalUrl = page.url();
      for (const [result, click, destination] of [
        [session, { button: "middle" }, "/chat/main/search-design"],
        [
          message,
          { modifiers: ["ControlOrMeta"] },
          "/chat/main/worker?message=message-0&transcript=fixture-0#hit=entry",
        ],
      ] satisfies [typeof session, Parameters<typeof session.click>[0], string][]) {
        expect(await result.getAttribute("href")).toBe(destination);
        const [tab] = await Promise.all([context.waitForEvent("page"), result.click(click)]);
        await tab.waitForURL(new URL(destination, originalUrl).href);
        expect(page.url()).toBe(originalUrl);
        expect(await input.inputValue()).toBe("missing errors");
        await tab.close();
      }
    });
  });

  it.each([
    { width: 1280, height: 900, mode: "light" },
    { width: 1280, height: 900, mode: "dark" },
    { width: 390, height: 844, mode: "light" },
  ] as const)(
    "keeps avatar search readable and actionable at $width px in $mode",
    async ({ width, height, mode }) => {
      await suite.withPage({ viewport: { width, height }, colorScheme: mode }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "agent.identity.get": {
              cases: agents.map(({ id, name, identity }, index) => ({
                ...(index === 0 ? { match: { agentId: id } } : {}),
                response: { agentId: id, name, avatar: identity.avatarUrl ?? "" },
              })),
            },
            "sessions.list": {
              cases: [
                {
                  match: { search: "missing errors" },
                  response: { ...roster, count: 1, sessions: rows.slice(0, 1) },
                },
                { match: {}, response: roster },
              ],
            },
            "sessions.search": { ...transcript, indexing: true },
            "agents.list": {
              defaultId: "main",
              mainKey: "main",
              scope: "per-sender",
              agents,
            },
            "models.list": {
              models: [{ provider: "fixture", id: "fixture-model", name: "Fixture model" }],
              refreshFailed: true,
            },
          },
        });
        await page.route("**/avatar/main", (route) =>
          route.fulfill({ contentType: "image/svg+xml", body: avatarSvg("#b8553c") }),
        );
        await page.route("**/api/users/profile-alex/avatar*", (route) =>
          route.fulfill({ contentType: "image/svg+xml", body: avatarSvg("#2b4968") }),
        );
        await page.goto(suite.server.baseUrl + "chat");
        await page.locator(".shell").waitFor({ state: "visible" });
        await page.keyboard.press("ControlOrMeta+K");
        const input = page.locator(".cmd-palette__input");
        await input.fill("missing errors");
        const results = page.locator(".cmd-palette__results");
        await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
        await expect.poll(() => results.getByRole("option").count()).toBe(3);
        await expect
          .poll(() =>
            results
              .locator(".cmd-palette__avatar img")
              .evaluateAll(
                (images) =>
                  images.filter(
                    (image) =>
                      image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
                  ).length,
              ),
          )
          .toBe(4);
        await waitForControlUiProofSurface(page.locator(".cmd-palette"), [results]);
        const transcriptRequests = await gateway.getRequests("sessions.search");
        const request = {
          query: "missing errors",
          limit: 25,
          scope: {
            includeGlobal: false,
            includeUnknown: false,
            configuredAgentsOnly: true,
            excludeSubagents: true,
            excludeCron: true,
            excludeSystem: true,
            excludeDock: true,
          },
        };
        const expectedRequests = [
          request,
          { ...request, scope: { ...request.scope, archived: true } },
        ];
        expect(transcriptRequests.map(({ params }) => params)).toEqual(expectedRequests);
        expect(await results.locator(".cmd-palette__avatar").count()).toBe(3);
        expect(await results.locator(".cmd-palette__owner").count()).toBe(2);
        expect(await results.locator("mark").count()).toBeGreaterThan(0);
        expect(await results.getByRole("status").count()).toBe(0);
        const bounds = await page.locator(".cmd-palette").boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        expect(await results.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const filters = page.getByRole("group", { name: "Filter search results" });
        for (const [name, count] of [
          [/^Messages/, 2],
          [/^Sessions/, 1],
          [/^All/, 3],
        ] as const) {
          await filters.getByRole("button", { name }).click();
          await expect.poll(() => results.getByRole("option").count()).toBe(count);
        }
        expect(
          await page.locator(".cmd-palette__search").getByRole("status").allTextContents(),
        ).toEqual([]);
        expect(await page.getByText(/Search notices|may be incomplete/).count()).toBe(0);
        expect(await input.isVisible()).toBe(true);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await page.locator(".cmd-palette").screenshot({
            animations: "disabled",
            path: path.join(suite.artifactDir, `palette-completeness-${width}-${mode}.png`),
          });
        }
        await gateway.setMethodResponse("sessions.search", {
          ...transcript,
          truncated: true,
        });
        await input.fill("missing errors ");
        await expect
          .poll(async () =>
            (await gateway.getRequests("sessions.search")).map(({ params }) => params),
          )
          .toEqual([...expectedRequests, ...expectedRequests]);
        await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
        await expect.poll(() => results.getByRole("option").count()).toBe(3);
        expect(
          await page.locator(".cmd-palette__search").getByRole("status").allTextContents(),
        ).toEqual(["More matches may exist. Refine your search."]);
        expect(await page.getByText(/Search notices|may be incomplete/).count()).toBe(0);
        await input.focus();
        await input.press("ArrowDown");
        await input.press("Enter");
        await expect.poll(() => input.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      });
    },
  );
});
