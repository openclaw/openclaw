import { expect } from "playwright/test";
import { it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

async function searchProvider(
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
  input: import("playwright").Locator,
  providerId: string,
  agentId: string,
  query: string,
) {
  const match = { version: 1, agentId, query };
  const after = await gateway.deferNext("memory.search", match);
  await input.fill(query);
  await input.press("Enter");
  await gateway.waitForRequest("memory.search", { after, match });
  await gateway.rejectDeferred("memory.search", {
    code: "INVALID_REQUEST",
    message: `memory plugin "${providerId}" uses the provider runtime; retry memory.search with version: 2`,
  });
  await gateway.waitForRequest("memory.search", { after, match: { ...match, version: 2 } });
}

const suite = createControlUiE2eSuite({ name: "Packaged Memory search" });
suite.define(() => {
  it("searches packaged memories, shares safe file reads, and retires pending route work", async () => {
    await suite.withPage(
      {
        viewport: { width: 1440, height: 1000 },
        deviceScaleFactor: 1,
        locale: "en-US",
        colorScheme: "light",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const assets: Array<{ url: string; status: number }> = [];
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("response", (response) => {
          if (response.url().includes("/assets/plugins/memory-core/")) {
            assets.push({ url: new URL(response.url()).pathname, status: response.status() });
          }
        });
        const result = {
          path: "memory/people/ada.md",
          startLine: 2,
          endLine: 3,
          score: 0.876,
          snippet: "Ada prefers careful reviews.",
          source: "memory",
        };
        const response = {
          agentId: "main",
          provider: "local",
          searchMode: "hybrid",
          results: [
            result,
            { ...result, startLine: 1, endLine: 1 },
            { ...result, path: "memory/projects/Open Claw.md" },
            { ...result, path: "sessions/main/session-1.jsonl", source: "sessions" },
            { ...result, path: "memory/../outside.md" },
          ],
        };
        const file = {
          file: { encoding: "utf8", content: "first\nmatched two\nmatched three\nfourth" },
        };
        const config = {
          agents: { entries: { main: {} } },
          plugins: { slots: { memory: "file-provider" } },
        };
        const gateway = await installMockGateway(page, {
          assistantAgentId: "main",
          defaultAgentId: "main",
          communityInvite: false,
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "memory.search",
            "doctor.memory.status",
            "agents.workspace.get",
          ],
          methodResponses: {
            "config.get": sourceConfigSnapshot(config, "memory-search-config"),
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
            "plugins.controlUi.list": { plugins: [], diagnostics: [], revision: "empty" },
            "memory.search": response,
            "agents.workspace.get": file,
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/memory/memories`);
        await waitForControlUiRoute(page, { routeId: "memory" });
        const memories = page.locator(".memory-memories");
        const input = memories.getByRole("searchbox", { name: "Search memories" });
        const submit = memories.getByRole("button", { name: "Search", exact: true });
        const search = async (query: string) => {
          await input.fill(query);
          await submit.click();
        };
        await expect(input).toBeVisible();
        expect(await gateway.getRequests("memory.search")).toHaveLength(0);
        await search("  Ada  ");
        await gateway.waitForRequest("memory.search", {
          match: { version: 1, agentId: "main", query: "Ada" },
        });
        await expect(memories).toContainText("5 results");
        await expect(memories).toContainText("hybrid search");
        const rows = memories.locator("article > button");
        await expect(rows).toHaveCount(3);
        await expect(memories.locator("article > div.settings-row")).toHaveCount(2);
        const readCount = await gateway.deferNext("agents.workspace.get");
        await rows.nth(0).click();
        await gateway.waitForRequest("agents.workspace.get", {
          after: readCount,
          match: { agentId: "main", path: result.path },
        });
        await rows.nth(1).click();
        await expect(rows.nth(0)).toHaveAttribute("aria-expanded", "false");
        await expect(rows.nth(1)).toHaveAttribute("aria-expanded", "true");
        expect(await gateway.getRequests("agents.workspace.get")).toHaveLength(1);
        await gateway.resolveDeferred("agents.workspace.get", file);
        await expect(memories.locator("[data-memory-match]")).toHaveText("first");
        await rows.nth(0).click();
        await expect(memories.locator("[data-memory-match]")).toHaveText(
          "matched two\nmatched three",
        );
        await expect(memories.locator(".memory-memories__detail")).toHaveCount(1);
        expect(await gateway.getRequests("agents.workspace.get")).toHaveLength(1);
        for (const ext of [".js", ".css"]) {
          expect(assets.some((asset) => asset.url.endsWith(ext) && asset.status === 200)).toBe(
            true,
          );
        }
        await expect(page.locator("html")).toHaveAttribute("data-theme-mode", "light");

        const searchCount = await gateway.deferNext("memory.search");
        await search("Retired query");
        await gateway.waitForRequest("memory.search", { after: searchCount });
        await page.locator("#memory-tab-settings").click();
        await expect(memories).toHaveCount(0);
        await gateway.resolveDeferred("memory.search", response);
        await page.locator("#memory-tab-memories").click();
        await expect(input).toHaveValue("");
        await expect(memories.locator("article")).toHaveCount(0);
        await search("Ada again");
        await expect(rows).toHaveCount(3);
        const nextRead = await gateway.deferNext("agents.workspace.get");
        await rows.nth(0).click();
        await gateway.waitForRequest("agents.workspace.get", { after: nextRead });
        await page.locator("#memory-tab-settings").click();
        await expect(memories).toHaveCount(0);
        await gateway.rejectDeferred("agents.workspace.get", { message: "Retired file failure" });
        await page.locator("#memory-tab-memories").click();
        await expect(input).toHaveValue("");
        await expect(memories).not.toContainText("Retired file failure");
        await search("Fresh query");
        await expect(rows).toHaveCount(3);
        expect(await gateway.getRequests("plugins.controlUi.report")).toHaveLength(0);
        expect(errors).toEqual([]);
      },
    );
  });

  it("opens LanceDB hits by provider reference for the selected agent", async () => {
    await suite.withPage({}, async ({ page }) => {
      const reference = {
        providerId: "memory-lancedb",
        id: "record-42",
        revision: "3",
        fragment: "part",
      };
      const config = {
        plugins: { slots: { memory: reference.providerId } },
        agents: { entries: { research: {} } },
      };
      const gateway = await installMockGateway(page, {
        assistantAgentId: "research",
        defaultAgentId: "research",
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "doctor.memory.status",
          "memory.search",
          "memory.get",
        ],
        methodResponses: {
          "config.get": sourceConfigSnapshot(config, "lancedb"),
          "memory.search": {
            version: 2,
            agentId: "research",
            providerId: reference.providerId,
            hits: [{ reference, excerpt: "Ada prefers tea" }],
          },
          "memory.get": { status: "ok", reference, text: "Ada prefers tea with lemon." },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/memory/memories`);
      const memories = page.locator(".memory-memories");
      const input = memories.getByRole("searchbox");
      await searchProvider(gateway, input, reference.providerId, "research", "Ada");
      expect(await gateway.getRequests("doctor.memory.status")).toHaveLength(0);
      const row = memories.getByRole("button", { name: /Ada prefers tea/ });
      const detail = memories.locator(".memory-memories__detail");
      const pending = await gateway.deferNext("memory.get");
      await row.click();
      await gateway.waitForRequest("memory.get", {
        after: pending,
        match: { agentId: "research", reference },
      });
      await expect(detail.getByRole("status")).toBeVisible();
      await gateway.resolveDeferred("memory.get", { status: "not_found" });
      await expect(detail.getByRole("alert")).toContainText("Search again");
      await searchProvider(gateway, input, reference.providerId, "research", "Ada");
      await expect(detail).toHaveCount(0);
      const failed = await gateway.deferNext("memory.get");
      await row.click();
      await gateway.waitForRequest("memory.get", { after: failed });
      await gateway.rejectDeferred("memory.get", { message: "private diagnostics" });
      await expect(detail.getByRole("alert")).toContainText("Couldn’t open this memory");
      await expect(detail).not.toContainText("private diagnostics");
      await detail.getByRole("button", { name: "Retry" }).click();
      await expect(detail).toHaveText("Ada prefers tea with lemon.");
      const denied = {
        code: "UNAVAILABLE",
        message:
          "On a shared Gateway, reading an agent's private memory requires an administrator.",
      };
      await row.click();
      const read = await gateway.deferNext("memory.get");
      await row.click();
      await gateway.waitForRequest("memory.get", { after: read });
      await gateway.rejectDeferred("memory.get", denied);
      await expect(detail.getByRole("alert")).toContainText("Ask a Gateway administrator");
      await gateway.deferNext("memory.search", { version: 2 });
      await searchProvider(gateway, input, reference.providerId, "research", "Ada");
      await gateway.rejectDeferred("memory.search", denied);
      await expect(memories.getByRole("alert")).toContainText("Ask a Gateway administrator");
      await expect(memories.getByRole("button", { name: "Retry" })).toHaveCount(0);
      expect(await gateway.getRequests("memory.search")).toHaveLength(6);
      expect(await gateway.getRequests("agents.workspace.get")).toHaveLength(0);
    });
  });

  it("continues bounded Knowledge reads and shows warnings even without hits", async () => {
    await suite.withPage({}, async ({ page }) => {
      const reference = { providerId: "knowledge", id: "field-guide" };
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "doctor.memory.status",
          "memory.search",
          "memory.get",
        ],
        methodResponses: {
          "config.get": sourceConfigSnapshot(
            { plugins: { slots: { memory: "knowledge" } } },
            "knowledge",
          ),
          "memory.search": {
            providerId: "knowledge",
            hits: [{ reference, excerpt: "Orchid field guide" }],
          },
          "memory.get": {
            status: "ok",
            reference,
            text: "Orchids prefer indirect light.",
            truncated: true,
            nextFrom: 101,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/memory/memories`);
      const memories = page.locator(".memory-memories");
      const input = memories.getByRole("searchbox");
      await searchProvider(gateway, input, reference.providerId, "main", "Orchid");
      await memories.getByRole("button", { name: /Orchid field guide/ }).click();
      await gateway.deferNext("memory.get");
      await memories.getByRole("button", { name: "Show next part" }).click();
      await gateway.waitForRequest("memory.get", { match: { reference, from: 101 } });
      await gateway.resolveDeferred("memory.get", {
        status: "ok",
        reference,
        text: "Water weekly.",
        truncated: true,
      });
      await expect(memories.locator("pre")).toHaveText("Water weekly.");
      await expect(memories).toContainText("Only part of this memory is available.");
      await gateway.deferNext("memory.search", { version: 2 });
      await searchProvider(gateway, input, reference.providerId, "main", "Tulip");
      await gateway.resolveDeferred("memory.search", {
        providerId: "knowledge",
        hits: [],
        warning: "Some collections are offline.",
      });
      await expect(memories.getByRole("status")).toHaveText("Some collections are offline.");
      await expect(memories).toContainText("No memories matched");
    });
  });

  it("keeps Search in view after a long query finds no memories on mobile", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const noMatches = { agentId: "main", provider: "local", searchMode: "hybrid", results: [] };
      await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "memory.search"],
        methodResponses: { "memory.search": noMatches },
      });
      await page.goto(`${suite.server.baseUrl}settings/memory/memories`);
      const query = "deadbeef".repeat(8);
      const memories = page.locator(".memory-memories");
      await memories.getByRole("searchbox", { name: "Search memories" }).fill(query);
      const search = memories.getByRole("button", { name: "Search", exact: true });
      await search.click();
      await memories.getByText(`No memories matched “${query}”.`, { exact: true }).waitFor();
      await expect(search).toBeInViewport({ ratio: 1 });
    });
  });
});
