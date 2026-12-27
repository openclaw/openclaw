import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "native session sidebar",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const captureUiProofEnabled = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const collapsedSessionSectionsStorageKey = "openclaw:sidebar:sessions:collapsed-sections";
const localHost = (sessions: unknown[]) => ({
  hostId: "gateway:local",
  label: "Gateway",
  kind: "gateway",
  connected: true,
  sessions,
});
const capabilities = { continueSession: true, archive: true };
const readOnlyCapabilities = { continueSession: true, archive: false };
const session = (threadId: string, name: string, overrides: Record<string, unknown> = {}) => ({
  threadId,
  name,
  status: "idle",
  archived: false,
  canContinue: true,
  canArchive: true,
  ...overrides,
});
const host = (hostId: string, label: string, overrides: Record<string, unknown> = {}) => ({
  hostId,
  label,
  kind: "node",
  connected: true,
  sessions: [],
  ...overrides,
});
const catalog = (hosts: unknown[], features = capabilities) => ({
  id: "codex",
  label: "Codex",
  capabilities: features,
  hosts,
});
const contextOptions = {
  deviceScaleFactor: 2,
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 1100, width: 1440 },
} as const;
function installCatalog(
  page: Page,
  catalogs: unknown[],
  options: Parameters<typeof installMockGateway>[1] = {},
) {
  return installMockGateway(page, {
    ...options,
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "sessions.catalog.list",
      ...(options.featureMethods ?? []),
    ],
    methodResponses: { "sessions.catalog.list": { catalogs } },
  });
}
async function withCatalogPage(run: (page: Page) => Promise<void>, hasTouch?: boolean) {
  await suite.withPage({ ...contextOptions, hasTouch }, async ({ page }) => {
    if (hasTouch === undefined) {
      await page.addInitScript(
        (key) => localStorage.removeItem(key),
        collapsedSessionSectionsStorageKey,
      );
    }
    await run(page);
  });
}
suite.define(() => {
  it("hides empty native hosts and the empty Coding section", async () => {
    await withCatalogPage(async (page) => {
      await installCatalog(page, [
        catalog([
          localHost([
            session("thread-shared", "Shared gateway session", { cwd: "/workspace/openclaw" }),
          ]),
          host("node:remote", "Remote Workstation", {
            nodeId: "remote",
            sessions: [
              session("thread-remote", "Remote-only session", {
                cwd: "/workspace/remote",
                canContinue: false,
                canArchive: false,
              }),
            ],
          }),
          host("node:empty", "Empty Workstation", { nodeId: "empty" }),
        ]),
      ]);

      await page.goto(`${suite.server.baseUrl}chat`);
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme", "openknot");
        document.documentElement.setAttribute("data-theme-mode", "dark");
      });
      const sessionGroups = page.locator(".sidebar-recent-sessions");
      const section = sessionGroups.locator(':scope > [data-session-section="catalog:codex"]');
      await section.waitFor({ state: "visible" });
      await section.getByText("Shared gateway session", { exact: true }).waitFor();
      await section.getByText("Remote-only session", { exact: true }).waitFor();
      if (captureUiProofEnabled) {
        await sessionGroups.screenshot({
          animations: "disabled",
          path: path.join(
            createControlUiE2eArtifactDir("native-session-discovery"),
            "08-after-deduplicated-session-hosts.png",
          ),
        });
      }

      expect(await sessionGroups.locator(':scope > [data-session-section="work"]').count()).toBe(0);
      expect(await section.getByText("Shared gateway session", { exact: true }).count()).toBe(1);
      expect(await section.locator('[data-session-catalog-host="node:remote"]').count()).toBe(1);
      expect(await section.locator('[data-session-catalog-host="node:empty"]').count()).toBe(0);
    });
  });

  it("includes adopted Claude sessions in batch actions from ordinary chats", async () => {
    await withCatalogPage(async (page) => {
      const adoptedKey = "agent:main:adopted-claude";
      const keys = ["agent:main:design", "agent:main:notes", adoptedKey] as const;
      const adopted = session("claude-thread", "Navigation labels", {
        source: "claude-cli",
        sessionKey: adoptedKey,
        canArchive: false,
      });
      const claude = {
        id: "claude",
        label: "Claude Code",
        capabilities: readOnlyCapabilities,
        hosts: [localHost([adopted])],
      };
      const gateway = await installCatalog(page, [claude], {
        sessionKey: "agent:main:main",
        sessions: ["agent:main:main", ...keys].map((key, updatedAt) => ({
          key,
          kind: "direct",
          label: key,
          updatedAt,
        })),
        featureMethods: [...defaultControlUiFeatureMethods],
      });

      await page.goto(`${suite.server.baseUrl}chat`);
      const sidebar = page.locator("openclaw-app-sidebar");
      const section = sidebar.locator('[data-session-section="catalog:claude"]');
      const link = (key: string) =>
        (key === adoptedKey ? section : sidebar).locator(
          `[data-session-key="${key}"] .sidebar-recent-session__link`,
        );
      for (const key of keys) {
        await link(key).click({ modifiers: ["Alt"] });
      }
      expect(await sidebar.locator(".sidebar-recent-session--selected").count()).toBe(3);
      await link(keys[0]).click({ button: "right" });
      const unread = page.locator('openclaw-session-menu [data-value="toggle-unread"]');
      await unread.waitFor();
      expect.soft(await unread.textContent()).toContain("Mark 3 as unread");
      await unread.click();
      const { params } = await gateway.waitForRequest("sessions.patchMany");
      expect(params).toMatchObject({
        patch: { unread: true },
        targets: expect.arrayContaining(keys.map((key) => expect.objectContaining({ key }))),
      });
      expect(params).toHaveProperty("targets.length", 3);
    });
  });

  it.each([false, true])(
    "uses native actions for adopted sessions (touch: %s)",
    async (hasTouch) => {
      const adoptedKey = "agent:main:adopted-native-menu";
      const proofRoot = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
      const proofDir = proofRoot
        ? createControlUiE2eArtifactDir("adopted-session-menu", proofRoot)
        : undefined;
      const adopted = session("adopted-thread", "Stale provider title", {
        status: "stored",
        sessionKey: adoptedKey,
        canOpenTerminal: true,
        canArchive: false,
      });
      await withCatalogPage(async (page) => {
        await installCatalog(page, [catalog([localHost([adopted])], readOnlyCapabilities)], {
          sessionKey: "agent:main:main",
          terminalEnabled: true,
          sessions: [
            { key: "agent:main:main", kind: "direct", label: "Main session", updatedAt: 2 },
            {
              key: adoptedKey,
              kind: "direct",
              derivedTitle: "Adopted native session",
              updatedAt: 1,
            },
          ],
          featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        });

        await page.goto(`${suite.server.baseUrl}chat`);
        const row = page.locator(`[data-session-key="${adoptedKey}"]`);
        await row.waitFor({ state: "visible" });
        expect(await row.locator(".sidebar-recent-session__name").textContent()).toBe(
          "Adopted native session",
        );
        const menuTrigger = row.locator(".sidebar-recent-session__link");
        const nativeMenu = () => page.locator("openclaw-session-menu");
        const menuValues = async () =>
          nativeMenu()
            .getByRole("menuitem")
            .evaluateAll((items) =>
              items
                .map((item) => item.getAttribute("data-value"))
                .filter((value): value is string => Boolean(value)),
            );
        const assertNativeMenu = async (entryPoint: string) => {
          await expect.poll(() => nativeMenu().count()).toBe(1);
          await nativeMenu().getByRole("menu").waitFor();
          await expect
            .poll(menuValues)
            .toEqual(expect.arrayContaining(["rename", "toggle-pin", "toggle-archived"]));
          expect(await nativeMenu().locator('[data-value="import"]').count()).toBe(0);
          expect(await nativeMenu().locator('[data-value="rename"]').isEnabled()).toBe(true);
          console.info(
            `[native-menu-proof] ${entryPoint} values=${(await menuValues()).join(",")}`,
          );
          if (proofDir) {
            await writeFile(
              path.join(proofDir, `${entryPoint}.png`),
              await takeControlUiViewportScreenshot(page, page.locator(".shell"), [
                row,
                nativeMenu().getByRole("menu"),
              ]),
            );
          }
        };

        const touchMenu = row.locator("[data-sidebar-session-menu]");
        if (hasTouch) {
          expect(await touchMenu.getAttribute("aria-label")).toBe(
            "Open session menu: Adopted native session",
          );
          await touchMenu.tap();
          await assertNativeMenu("touch");
        } else {
          expect(await touchMenu.isVisible()).toBe(false);
          await row.click({ button: "right" });
          await assertNativeMenu("context");
        }
        await page.keyboard.press("Escape");
        await expect.poll(() => nativeMenu().count()).toBe(0);

        for (const key of ["ContextMenu", "Shift+F10"]) {
          await menuTrigger.focus();
          await page.keyboard.press(key);
          await assertNativeMenu(key);
          await page.keyboard.press("Escape");
          await expect.poll(() => nativeMenu().count()).toBe(0);
        }
      }, hasTouch);
    },
  );
});
