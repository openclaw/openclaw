import { expect, it } from "vitest";
import type { MigrationsMemoryPlanResult } from "../../../packages/gateway-protocol/src/schema/migrations.js";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Memory import readiness",
  startServerBeforeBrowser: true,
});
const summary = {
  total: 0,
  planned: 0,
  migrated: 0,
  skipped: 0,
  conflicts: 0,
  errors: 0,
  sensitive: 0,
};
const plan: MigrationsMemoryPlanResult = {
  agentId: "main",
  workspace: "/tmp/synthetic-workspace",
  providers: [
    {
      providerId: "claude",
      label: "Claude",
      found: false,
      error: "Cannot read memory source: permission denied",
      summary,
      items: [],
    },
  ],
};

suite.define(() => {
  it("restores the open file list and its scroll position only for the same history entry and plan", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const items = Array.from({ length: 45 }, (_, index) => ({
        id: `note-${index + 1}`,
        status: "planned" as const,
        details: { collectionId: "notes", collectionLabel: "Notes" },
      }));
      const provider = {
        providerId: "codex",
        label: "Codex",
        found: true,
        planFingerprint: "a".repeat(64),
        summary: { ...summary, total: items.length, planned: items.length },
        items,
      };
      const preview = { ...plan, providers: [provider] };
      const gateway = await installMockGateway(page, {
        methodResponses: { "migrations.memory.plan": preview },
      });
      await page.goto(new URL("settings/memory/settings", suite.server.baseUrl).href);
      const launcher = page.getByRole("link", { name: /^Import memory/u });
      const details = page.locator(".memory-import__collection details");
      const review = details.locator("summary");
      const list = details.locator(".memory-import__files");
      const selectCollection = page.locator(".memory-import__collection input[type=checkbox]");
      const isOpen = () => details.evaluate((element) => element.hasAttribute("open"));
      const offset = () => list.evaluate((element) => element.scrollTop);

      const settingsUrl = page.url();
      const documentIdentity = await page.evaluate(() => performance.timeOrigin);
      const [newTab] = await Promise.all([
        page.context().waitForEvent("page"),
        launcher.click({ modifiers: ["ControlOrMeta"] }),
      ]);
      await newTab.waitForURL("**/memory-import?agent=main");
      await newTab.close();
      expect(page.url()).toBe(settingsUrl);
      await launcher.click();
      await review.click();
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentIdentity);
      await list.hover();
      await page.mouse.wheel(0, 440);
      await expect.poll(offset).toBe(440);
      await selectCollection.uncheck();
      const usageUpdatedAt = Date.now();
      await gateway.emitGatewayEvent("chat.metadata.changed", { agentId: "main", usageUpdatedAt });
      await expect
        .poll(() =>
          evaluateControlUiContext(
            page,
            (app) => app.gateway.snapshot.usagePublications?.main?.usageUpdatedAt,
          ),
        )
        .toBe(usageUpdatedAt);
      expect(await isOpen()).toBe(true);
      expect(await offset()).toBe(440);
      expect(await selectCollection.isChecked()).toBe(false);

      await page.goBack();
      await launcher.waitFor();
      await page.goForward();
      await expect.poll(isOpen).toBe(true);
      await expect.poll(offset).toBe(440);
      expect(await selectCollection.isChecked()).toBe(true);

      await page.goBack();
      await launcher.press("Enter");
      await expect.poll(isOpen).toBe(false);
      await review.click();
      await expect.poll(offset).toBe(0);
      await list.hover();
      await page.mouse.wheel(0, 440);
      await expect.poll(offset).toBe(440);

      await page.goBack();
      await launcher.waitFor();
      const changedItems = items.slice(1);
      await gateway.setMethodResponse("migrations.memory.plan", {
        ...preview,
        providers: [
          {
            ...provider,
            planFingerprint: "b".repeat(64),
            summary: { ...summary, total: changedItems.length, planned: changedItems.length },
            items: changedItems,
          },
        ],
      });
      await page.goForward();
      await expect.poll(() => list.locator("li").count()).toBe(changedItems.length);
      await expect.poll(isOpen).toBe(false);
      await review.click();
      await expect.poll(offset).toBe(0);
    });
  });

  it.each(["agents/main/memory", "memory/settings"])(
    "plans for the Settings agent when launched from %s",
    async (entry) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "doctor.memory.status"],
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", ada: "Ada" }, "main", "agent"),
          },
        });
        await page.goto(new URL("settings/" + entry, suite.server.baseUrl).href);
        await page.locator(".settings-sidebar__agent .agent-select__trigger").click();
        await page.getByRole("option", { name: "Ada", exact: true }).click();
        const launcher = page.getByRole(entry === "memory/settings" ? "link" : "button", {
          name: /^Import memory/u,
        });
        await launcher.click();
        await gateway.waitForRequest("migrations.memory.plan", { match: { agentId: "ada" } });
        expect(
          (await gateway.getRequests("migrations.memory.plan")).map(({ params }) => params),
        ).toEqual([{ agentId: "ada", overwrite: false }]);
        const picker = page.locator(".memory-import .agent-select__trigger");
        expect(await picker.textContent()).toContain("Ada");
        await picker.click();
        await page.getByRole("option", { name: "Main", exact: true }).click();
        await gateway.waitForRequest("migrations.memory.plan", { match: { agentId: "main" } });
        expect(await gateway.getRequests("migrations.memory.apply")).toHaveLength(0);
      });
    },
  );

  it("waits for a valid destination instead of substituting the only visible agent", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        methodResponses: { "agents.list": agentRoster({ main: "Main" }, "main", "agent") },
      });
      await page.goto(new URL("memory-import?agent=missing", suite.server.baseUrl).href);
      const picker = page.locator(".memory-import .agent-select__trigger");
      await picker.getByText("Choose an agent").waitFor();
      expect(await gateway.getRequests("migrations.memory.plan")).toHaveLength(0);
      await picker.click();
      await page.getByRole("option", { name: "Main", exact: true }).click();
      await gateway.waitForRequest("migrations.memory.plan", { match: { agentId: "main" } });
    });
  });

  it("shows the complete filename when reviewing an import and reading its report on a phone", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      async ({ page }) => {
        const relativePath =
          "release-readiness/customer-support-handoff/documentation_review_for_the_responsive_release_checklist_approved.md";
        const reportDir =
          "/studio/operator-state/migration-reports/claude/release-readiness-2026-11-22T05-17-00.000Z";
        const item = {
          id: "memory:claude-auto:studio:" + relativePath,
          status: "planned" as const,
          source: "/studio/memory/" + relativePath,
          details: { collectionId: "studio", collectionLabel: "Studio", relativePath },
        };
        const provider = {
          providerId: "claude",
          label: "Claude",
          found: true,
          source: "/studio/memory",
          target: "/workspace/studio",
          planFingerprint: "a".repeat(64),
          summary: { ...summary, total: 1, planned: 1 },
          items: [item],
        };
        await installMockGateway(page, {
          methodResponses: {
            "migrations.memory.plan": {
              agentId: "main",
              workspace: provider.target,
              providers: [provider],
            },
            "migrations.memory.apply": {
              providerId: provider.providerId,
              source: provider.source,
              target: provider.target,
              reportDir,
              summary: { ...summary, total: 1, migrated: 1 },
              items: [{ ...item, status: "migrated" }],
            },
          },
        });
        await page.goto(suite.server.baseUrl + "memory-import");
        const section = page.locator('[data-provider-id="claude"]');
        const lastCharacterFits = (el: Element) => {
          const text = el.firstChild!;
          const range = document.createRange();
          range.setStart(text, text.textContent!.length - 1);
          range.setEnd(text, text.textContent!.length);
          const suffix = range.getBoundingClientRect();
          return [el, el.closest(".settings-group")!].every((container) => {
            const box = container.getBoundingClientRect();
            return suffix.left >= box.left - 1 && suffix.right <= box.right + 1;
          });
        };
        const file = section.locator(".memory-import__files code");
        await file.waitFor();
        expect(await file.textContent()).toBe(relativePath);
        expect(await file.getAttribute("title")).toBe(item.source);
        const compact = await file.locator(".memory-import__filename").evaluate((el) => {
          const text = el.querySelector("bdi")!.firstChild!;
          const range = document.createRange();
          range.selectNodeContents(text);
          const lines = new Set(Array.from(range.getClientRects(), (r) => r.top));
          range.setStart(text, text.textContent!.lastIndexOf("_") + 1);
          const ending = range.getBoundingClientRect();
          const box = el.getBoundingClientRect();
          return lines.size === 1 && ending.left >= box.left - 1 && ending.right <= box.right + 1;
        });
        expect(compact).toBe(true);
        await section.getByRole("button", { name: "Import selected" }).tap();
        await page.locator('[data-test-id="memory-import-confirm"]').press("Enter");
        const report = section.locator(".memory-import__result-path code");
        await report.waitFor();
        expect(await report.textContent()).toBe(reportDir);
        expect(await report.evaluate(lastCharacterFits)).toBe(true);
      },
    );
  });

  it("fits a short destination agent and paths beside their labels on a phone", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: {
          "agents.list": agentRoster({ main: "Molty", writer: "Writer" }, "main", "agent"),
          "migrations.memory.plan": {
            ...plan,
            providers: [
              {
                providerId: "codex",
                label: "Codex",
                found: true,
                source: "/studio/notes",
                target: "/studio",
                summary,
                items: [],
              },
            ],
          },
        },
      });
      await page.goto(new URL("/memory-import", suite.server.baseUrl).toString());
      const host = page.locator(".memory-import");
      await host.getByText("/studio/memory/imports/", { exact: true }).waitFor();
      const rows = host
        .locator(".settings-row")
        .filter({ has: page.locator(".agent-select__trigger, .settings-row__value") });
      expect(await rows.count()).toBe(3);
      for (const row of await rows.all()) {
        const label = await row.locator(".settings-row__title").boundingBox();
        const value = await row
          .locator(".agent-select__trigger, .settings-row__value")
          .boundingBox();
        expect(label!.y + label!.height / 2).toBeCloseTo(value!.y + value!.height / 2, 0);
      }
    });
  });

  it("does not claim a provider was not found when its memory scan failed", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        methodResponses: { "migrations.memory.plan": plan },
      });
      await page.goto(new URL("/memory-import", suite.server.baseUrl).toString());
      await gateway.waitForRequest("migrations.memory.plan");
      const provider = page.locator('[data-provider-id="claude"]');
      const error = provider.getByRole("alert");
      await expect.poll(() => error.textContent()).toContain("permission denied");
      expect(await provider.getByText("Not found", { exact: true }).count()).toBe(0);
      expect(
        await provider
          .getByText("No memory to import yet on this computer.", { exact: true })
          .count(),
      ).toBe(0);
      expect(await provider.locator('[data-test-id="memory-import-provider-button"]').count()).toBe(
        0,
      );

      const missing: MigrationsMemoryPlanResult = {
        ...plan,
        providers: [{ providerId: "claude", label: "Claude", found: false, summary, items: [] }],
      };
      await gateway.setMethodResponse("migrations.memory.plan", missing);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await provider
        .getByText("No memory to import yet on this computer.", { exact: true })
        .waitFor();
      expect(await provider.getByText("Not found", { exact: true }).count()).toBe(1);
      expect(await error.count()).toBe(0);

      const available: MigrationsMemoryPlanResult = {
        ...plan,
        providers: [
          {
            providerId: "claude",
            label: "Claude",
            found: true,
            planFingerprint: "a".repeat(64),
            summary: { ...summary, total: 1, planned: 1 },
            items: [
              { id: "claude-memory", source: "/tmp/synthetic-memory/MEMORY.md", status: "planned" },
            ],
          },
        ],
      };
      await gateway.setMethodResponse("migrations.memory.plan", available);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await provider.locator('[data-test-id="memory-import-provider-button"]').waitFor();
      await expect.poll(() => provider.textContent()).toContain("1 file");
      expect(await provider.getByText("Not found", { exact: true }).count()).toBe(0);
      expect(await gateway.getRequests("migrations.memory.apply")).toHaveLength(0);
    });
  });
});
