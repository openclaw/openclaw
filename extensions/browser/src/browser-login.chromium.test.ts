import { createServer } from "node:http";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";
import { respondToObservedDialogOnPage } from "./browser/pw-session-state.js";
import { ensurePageState, getPageForTargetId } from "./browser/pw-session.js";
import { initializeBrowserSessionTabStore } from "./browser/session-tab-store.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.env.OPENCLAW_BROWSER_RESPONSE_E2E === "1")(
  "excludes private activity from logs without hiding other tabs",
  async () => {
    const server = createServer((_req, res) =>
      res.setHeader("Content-Type", "text/html").end("<p>Sample</p>"),
    );
    const port = await listenOnLoopback(server);
    try {
      await withChromiumPage(
        dirs.make("private-"),
        "",
        async ({ page: driverPage, target: { cdpUrl, targetId } }) => {
          driverPage.context().on("dialog", () => {});
          const runtime = initializeBrowserSessionTabStore({
            state: {
              openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options),
            },
          });
          const profile = "openclaw";
          const page = await getPageForTargetId({ cdpUrl, cdpPolicy: {}, targetId });
          const observed = ensurePageState(page);
          const visit = async (marker: string, tab = page) => {
            await tab.goto(`http://127.0.0.1:${port}/${marker}`);
            const error = tab.waitForEvent("pageerror");
            await tab.evaluate((name) => {
              console.info(name);
              setTimeout(() => {
                throw new Error(name);
              }, 0);
            }, marker);
            await error;
            const opened = tab.waitForEvent("dialog");
            await tab.evaluate((name) => {
              setTimeout(() => prompt(name, name), 0);
            }, marker);
            const dialog = await opened;
            expect(dialog.message()).toBe(marker);
            await respondToObservedDialogOnPage({ page: tab, accept: false });
          };
          await visit("before-entry");
          const capture = vi.fn<PluginRuntime["system"]["captureSessionEventTarget"]>();
          runtime.loginRequests = new Map([
            [
              targetId,
              {
                id: "request",
                origin: "https://example.test",
                sessionKey: "agent:main:chat",
                agentId: "main",
                tab: { target: "host", profile, targetId },
                expectedTarget: await capture("main", "agent:main:chat"),
              },
            ],
          ]);
          await visit("during-entry");
          const other = await page.context().newPage();
          await visit("other-tab", other);
          const activity = ensurePageState(other);
          expect.soft(activity.console.at(-1)?.text).toBe("other-tab");
          expect.soft(activity.errors.at(-1)?.message).toBe("other-tab");
          expect.soft(activity.recentDialogs.at(-1)?.message).toBe("other-tab");
          await other.close();
          runtime.loginRequests.delete(targetId);
          await visit("after-entry");
          for (const records of [
            observed.console,
            observed.errors,
            observed.readNetworkRequests?.(),
            observed.recentDialogs,
          ]) {
            const text = JSON.stringify(records);
            expect(text).toContain("before-entry");
            expect(text).toContain("after-entry");
            expect.soft(text).not.toContain("during-entry");
          }
        },
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  30000,
);
