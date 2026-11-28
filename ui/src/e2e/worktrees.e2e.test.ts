import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Worktrees mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

const restorableWorktree = {
  baseRef: "main",
  branch: "openclaw/test",
  createdAt: 1,
  id: "worktree-1",
  lastActiveAt: 2,
  name: "restorable-test",
  ownerKind: "manual",
  path: "/tmp/repo/.worktrees/restorable-test",
  removedAt: 3,
  repoFingerprint: "0123456789abcdef",
  repoRoot: "/tmp/repo",
};

suite.define(() => {
  it.each([1440, 390])("keeps the Worktrees title above left-aligned hub tabs at %ipx", (width) =>
    suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: { "worktrees.list": { worktrees: [] } },
      });
      await page.goto(`${suite.server.baseUrl}worktrees`);
      await evaluateControlUiContext(page, (context) => context.theme.setMode("dark"));
      await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe("dark");
      const title = await page.getByRole("heading", { name: "Worktrees", level: 1 }).boundingBox();
      const tabs = await page.getByRole("tablist", { name: "Session sections" }).boundingBox();
      expect(title).not.toBeNull();
      expect(tabs).not.toBeNull();
      expect(tabs!.y).toBeGreaterThan(title!.y + title!.height);
      expect(Math.abs(tabs!.x - title!.x)).toBeLessThan(12);
      for (const [name, subtitle] of [
        ["Sessions", "Active sessions and defaults."],
        ["Worktrees", "Isolated agent task checkouts and recovery snapshots."],
      ]) {
        await page.getByRole("tab", { name, exact: true }).click();
        await page.getByRole("heading", { name, level: 1 }).waitFor();
        expect(await page.locator(".page-subtitle").textContent()).toContain(subtitle);
      }
    }),
  );

  it.each([
    [390, 844],
    [820, 1180],
    [1180, 820],
    [1440, 900],
  ])(
    "distinguishes matching checkout names and returns focus when deletion is canceled at %i × %i",
    (width, height) =>
      suite.withPage(
        { viewport: { width, height }, hasTouch: true, reducedMotion: "reduce" },
        async ({ page }) => {
          const name = "regionalaccessibilityandinterpretationserviceintegrationreview01";
          // oxlint-disable-next-line oxc/no-map-spread -- each record must be an independent copy of the shared fixture.
          const records = ["/synthetic/team/project", "/synthetic/archive/project"].map(
            (repoRoot, index) => ({
              ...restorableWorktree,
              id: "worktree-" + index,
              repoFingerprint: "0123456789abcde" + index,
              removedAt: undefined,
              repoRoot,
              path: repoRoot + "/.worktrees/" + name,
              name,
              branch: "openclaw/" + name,
            }),
          );
          const gateway = await installMockGateway(page, {
            methodResponses: { "worktrees.list": { worktrees: records } },
          });
          await page.goto(suite.server.baseUrl + "worktrees");
          const buttons = page.getByRole("button", { name: "Delete: " + name, exact: true });
          await buttons.last().waitFor();
          expect(await buttons.count()).toBe(2);
          for (const [index, record] of records.entries()) {
            const row = page.locator("openclaw-worktrees-page .settings-row").filter({
              has: page.locator(`[aria-describedby="worktree-repository-${record.id}"]`),
            });
            const button = row.getByRole("button", { name: "Delete: " + name, exact: true });
            const details = row.locator(".worktree-row__details");
            const summary = details.locator("summary");
            expect(await summary.textContent()).toBe(
              index === 0 ? "team/project" : "archive/project",
            );
            expect(await row.locator(".worktree-row__name").getAttribute("title")).toBe(name);
            await summary.press("Enter");
            // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- innerText proves the opened text is rendered, not just present.
            expect(await details.innerText()).toContain(record.repoRoot);
            // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- innerText proves the opened text is rendered, not just present.
            expect(await details.innerText()).toContain(record.branch);
            await summary.press("Enter");
            expect
              .soft(
                await button.evaluate((node) => {
                  const id = node.getAttribute("aria-describedby");
                  return id ? document.getElementById(id)?.textContent : null;
                }),
              )
              .toBe(record.repoRoot);
            await button.focus();
            await button.press("Enter");
            const dialog = page.getByRole("dialog", { name: /Snapshot and delete/ });
            await dialog.waitFor();
            const checkout = dialog.locator(".exec-approval-command");
            await checkout.waitFor({ state: "visible" });
            expect.soft(await checkout.textContent()).toBe(record.path);
            for (const item of await dialog.locator("h2,.exec-approval-command").all()) {
              expect
                .soft(await item.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
                .toBe(true);
            }
            if (index === 0) {
              await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
            } else {
              await page.keyboard.press("Escape");
            }
            await dialog.waitFor({ state: "hidden" });
            expect.soft(await button.evaluate((node) => node.matches(":focus"))).toBe(true);
          }
          expect(await gateway.getRequests("worktrees.remove")).toHaveLength(0);
        },
      ),
  );

  it("names the exact checkout in the stable force-delete confirmation", () =>
    suite.withPage(undefined, async ({ page }) => {
      const record = { ...restorableWorktree, removedAt: undefined };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "worktrees.list": { worktrees: [record] },
          "worktrees.remove": { removed: false, snapshotError: "snapshot unavailable" },
        },
      });
      await page.goto(suite.server.baseUrl + "worktrees");
      await page.getByRole("button", { name: "Delete: restorable-test", exact: true }).click();
      const initial = page.getByRole("dialog", { name: /Snapshot and delete/ });
      await initial.getByRole("button", { name: "Delete", exact: true }).click();
      const force = page.getByRole("dialog", { name: "Delete without a snapshot?" });
      await force.waitFor();
      const checkout = force.locator(".exec-approval-command");
      await checkout.waitFor({ state: "visible" });
      expect(await checkout.textContent()).toBe(record.path);
      await force.getByRole("button", { name: "Cancel", exact: true }).click();
      await force.waitFor({ state: "hidden" });
      expect((await gateway.getRequests("worktrees.remove")).map(({ params }) => params)).toEqual([
        { id: record.id },
      ]);
    }));

  it("uses the remote default until a base branch is explicitly selected", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const repoRoot = "/synthetic/repo";
      const gateway = await installMockGateway(page, {
        workspace: repoRoot,
        workspaceGit: true,
        methodResponses: {
          "worktrees.list": { worktrees: [] },
          "worktrees.branches": {
            branches: [{ name: "main", kind: "local" }],
            defaultBranch: "main",
            headBranch: "old-feature",
          },
          "worktrees.create": {},
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/worktrees`);
      const base = page.getByLabel("Base branch", { exact: true });
      const branches = page.locator("#worktrees-create-branches");
      for (const value of [undefined, "main", ""]) {
        await page.getByRole("button", { name: "New worktree", exact: true }).click();
        if (value === undefined) {
          await branches.locator('option[value="main"]').waitFor({ state: "attached" });
          expect(await base.inputValue()).toBe("");
        } else {
          await base.fill(value);
        }
        await page.getByRole("button", { name: "Create", exact: true }).click();
        await base.waitFor({ state: "hidden" });
      }
      const requests = await gateway.getRequests("worktrees.create");
      expect(requests.map(({ params }) => params)).toEqual([
        { repoRoot },
        { repoRoot, baseRef: "main" },
        { repoRoot },
      ]);
    }));

  it("keeps a restore failure visible after the automatic list refresh succeeds", () =>
    suite.withPage(undefined, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        deferredMethods: ["worktrees.restore"],
        methodResponses: {
          "worktrees.list": { worktrees: [restorableWorktree] },
        },
      });
      const response = await page.goto(`${suite.server.baseUrl}settings/worktrees`);
      expect(response?.status()).toBe(200);
      const error = { message: "source repository is unavailable" };
      await page.getByRole("button", { name: "Restore" }).click();
      await gateway.waitForRequest("worktrees.restore");
      await gateway.rejectDeferred("worktrees.restore", error);
      await expect
        .poll(async () => (await gateway.getRequests("worktrees.list")).length)
        .toBeGreaterThanOrEqual(2);
      await expect(page.locator(".callout.danger").textContent()).resolves.toContain(error.message);
      await expect(page.getByRole("alert").count()).resolves.toBe(1);
      await expect(page.getByRole("button", { name: "Restore" }).count()).resolves.toBe(1);
    }));
});
