import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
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
  it.each([1440, 390])("keeps the Worktrees title above the hub tabs at %ipx", (width) =>
    suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: { "worktrees.list": { worktrees: [] } },
      });
      await page.goto(`${suite.server.baseUrl}worktrees`);
      await evaluateControlUiContext(page, (context) => context.theme.setMode("dark"));
      await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe("dark");
      const title = await page
        .getByRole("heading", { name: "Sessions – Worktrees", exact: true, level: 1 })
        .boundingBox();
      const hubTabs = page.getByRole("tablist", { name: "Session sections" });
      const tabs = await hubTabs.boundingBox();
      expect(title).not.toBeNull();
      expect(tabs).not.toBeNull();
      expect(tabs!.y).toBeGreaterThanOrEqual(title!.y + title!.height);
      const firstTab = await page
        .getByRole("tab", { name: "Sessions", exact: true })
        .evaluate((tab) => {
          const label = document.createRange();
          label.selectNodeContents(tab);
          const box = tab.getBoundingClientRect();
          return {
            labelLeft: label.getBoundingClientRect().left,
            leadingEdgeClickable: tab.contains(
              document.elementFromPoint(box.left + 1, box.top + box.height / 2),
            ),
          };
        });
      expect(firstTab.leadingEdgeClickable).toBe(true);
      if (width > 640) {
        expect(Math.abs(firstTab.labelLeft - title!.x)).toBeLessThanOrEqual(1);
      } else {
        const widths = await page
          .getByRole("tab")
          .evaluateAll((items) => items.map((tab) => tab.getBoundingClientRect().width));
        expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
      }
      for (const [name, heading] of [
        ["Sessions", "Sessions"],
        ["Projects", "Sessions – Projects"],
        ["Worktrees", "Sessions – Worktrees"],
      ]) {
        await page.getByRole("tab", { name, exact: true }).click();
        const pageTitle = page.getByRole("heading", { name: heading, exact: true, level: 1 });
        await pageTitle.waitFor();
        expect(await page.locator(".sessions-hub-header .page-subtitle").isVisible()).toBe(false);
        if (width > 640) {
          const headingBox = await pageTitle.boundingBox();
          const tabBox = await hubTabs.boundingBox();
          expect(tabBox!.y - (headingBox!.y + headingBox!.height)).toBe(22);
        }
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
          const triggers = page.getByRole("button", {
            name: "Worktree actions: " + name,
            exact: true,
          });
          await triggers.last().waitFor();
          expect(await triggers.count()).toBe(2);
          for (const [index, record] of records.entries()) {
            const row = page
              .locator("openclaw-worktrees-page .session-row")
              .filter({ has: page.locator(`#worktree-facts-${record.id}`) });
            const repository = row.locator(`.session-row__fact[title="${record.repoRoot}"]`);
            expect(await repository.textContent()).toBe(
              index === 0 ? "team/project" : "archive/project",
            );
            expect(await repository.getAttribute("title")).toBe(record.repoRoot);
            expect
              .soft(
                await repository.evaluate((element) => {
                  const text = document.createRange();
                  text.selectNodeContents(element);
                  const ink = text.getBoundingClientRect();
                  const facts = element.closest(".session-row__facts")!.getBoundingClientRect();
                  return ink.left >= facts.left && ink.right <= facts.right;
                }),
                "repository identity must be visible before opening its destructive action",
              )
              .toBe(true);
            const title = row.locator(".worktree-row__name");
            expect(await title.getAttribute("title")).toBe(name);
            const ending = await title.evaluate((node) => {
              const tail = node.lastElementChild!;
              return {
                text: tail.textContent,
                inside:
                  tail.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1,
              };
            });
            expect(ending).toEqual({ text: name.slice(-10), inside: true });
            expect
              .soft(
                await row.locator(`button[aria-label="Delete: ${name}"]`).evaluate((node) =>
                  (node.getAttribute("aria-describedby") ?? "")
                    .split(" ")
                    .map((id) => document.getElementById(id)?.textContent ?? "")
                    .join(" "),
                ),
              )
              .toContain(index === 0 ? "team/project" : "archive/project");
            const trigger = row.getByRole("button", {
              name: "Worktree actions: " + name,
              exact: true,
            });
            await trigger.focus();
            await trigger.press("Enter");
            await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
            const dialog = page.getByRole("dialog", { name: /Snapshot and delete/ });
            await dialog.waitFor();
            // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- innerText proves the opened text is rendered, not just present.
            expect.soft(await dialog.innerText()).toContain(record.path);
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
            expect.soft(await trigger.evaluate((node) => node.matches(":focus"))).toBe(true);
          }
          expect(await gateway.getRequests("worktrees.remove")).toHaveLength(0);
        },
      ),
  );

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
      const base = page.getByRole("button", { name: /^Base branch:/ });
      for (const value of [undefined, "main", "Automatic base"]) {
        await page.getByRole("button", { name: "New worktree", exact: true }).click();
        await base.click();
        if (value === undefined) {
          await page.getByRole("option", { name: "main", exact: true }).waitFor();
          await page.keyboard.press("Escape");
          expect(await base.textContent()).toContain("Automatic base");
        } else {
          await page.getByRole("option", { name: value, exact: true }).click();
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

  it("requires an explicit safe retry for preserved removal", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const cleanup = {
        state: "preserved",
        reason: "Nested repository preserved. Repair the checkout before retrying.",
        attempts: 1,
        nextAttemptAt: null,
      };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "worktrees.list": {
            worktrees: [{ ...restorableWorktree, removedAt: undefined }],
          },
          "worktrees.remove": { removed: false, preserved: cleanup },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/worktrees`);
      await page.getByRole("button", { name: "Delete: restorable-test", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Delete", exact: true }).click();
      await gateway.waitForRequest("worktrees.remove");
      await dialog.getByRole("heading", { name: "Retry cleanup", exact: true }).waitFor();
      const action = dialog.getByRole("button", { name: /^(Delete|Retry)$/ });
      const frame = await takeControlUiScreenshotFrame(page, dialog, [action], {
        elements: [action],
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, "preserved-remove.png"), frame.png);
      await writeFile(
        path.join(suite.artifactDir, "preserved-remove-annotated.png"),
        await rasterizeProofAnnotations(suite.browser, {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => window.devicePixelRatio),
          image: frame.png,
          annotations: [
            {
              kind: "outline",
              rect: frame.elements[0]!.bounds,
              text:
                (await action.textContent()) === "Retry"
                  ? "Explicit retry keeps snapshot safety"
                  : "Incorrect force-delete prompt",
              labelAt: { x: 680, y: 610 },
              color: "#E57373",
            },
          ],
        }),
      );
      expect(await dialog.textContent()).toContain(cleanup.reason);
      await dialog.getByRole("button", { name: "Retry", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("worktrees.remove")).length).toBe(2);
      expect((await gateway.getRequests("worktrees.remove")).map(({ params }) => params)).toEqual([
        { id: "worktree-1" },
        { id: "worktree-1", retryPreserved: true },
      ]);
      await expect
        .poll(() => page.locator(".callout.danger").textContent())
        .toContain(cleanup.reason);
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
