import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { registerBrowserPlugin } from "../plugin-registration.js";
import type { OpenClawPluginApi } from "../runtime-api.js";
import { createTempHomeEnv } from "../test-support.js";
import { getBrowserControlState } from "./browser-control-state.js";
import { createBrowserTool } from "./browser-tool.js";
import { fetchJson, fetchOk } from "./browser/cdp.helpers.js";
import { launchChromium } from "./browser/pw-chromium.test-support.js";
import { closePlaywrightBrowserConnection } from "./browser/pw-session.js";
import { closeTrackedBrowserTabsForSessions } from "./browser/session-tab-registry.js";
import { ensureBrowserSessionTabStoreReady } from "./browser/session-tab-store.js";
import { stopBrowserControlService } from "./control-service.js";

const PROFILE = "dark-templar";
const SESSION_A = "agent:enzo:subagent:4187402e-1111-4000-8000-000000000001";
const SESSION_B = "agent:enzo:subagent:fdc82b16-2222-4000-8000-000000000002";
const SESSION_C = "agent:enzo:subagent:80db3c06-3333-4000-8000-000000000003";
const SESSION_D = "agent:enzo:subagent:91ec4d17-4444-4000-8000-000000000004";
const SESSION_E = "agent:enzo:subagent:a2fd5e28-5555-4000-8000-000000000005";

let restoreHome: (() => Promise<void>) | undefined;

async function startFixtureHttpServer() {
  const server = createServer((req, res) => {
    const pathname = req.url ?? "/";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (pathname === "/a") {
      res.end("<html><head><title>Page A</title></head><body>SESSION_A_PAGE</body></html>");
      return;
    }
    if (pathname === "/b") {
      res.end("<html><head><title>Page B</title></head><body>SESSION_B_PAGE</body></html>");
      return;
    }
    if (pathname === "/c") {
      res.end("<html><head><title>Page C</title></head><body>SESSION_C_PAGE</body></html>");
      return;
    }
    if (pathname === "/d") {
      res.end("<html><head><title>Page D</title></head><body>SESSION_D_PAGE</body></html>");
      return;
    }
    if (pathname === "/e") {
      res.end("<html><head><title>Page E</title></head><body>SESSION_E_PAGE</body></html>");
      return;
    }
    res.end("<html><head><title>Blank</title></head><body>INITIAL_PAGE</body></html>");
  });
  server.listen(0, "127.0.0.2");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.2:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function readTargetIdFromResult(result: { details?: unknown }): string {
  const details = result.details as Record<string, unknown> | undefined;
  const browserTab = details?.browserTab as Record<string, unknown> | undefined;
  const targetId =
    (typeof details?.targetId === "string" ? details.targetId : undefined) ??
    (typeof browserTab?.targetId === "string" ? browserTab.targetId : undefined);
  expect(targetId).toBeTruthy();
  return targetId as string;
}

afterEach(async () => {
  await stopBrowserControlService();
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  await restoreHome?.();
  restoreHome = undefined;
});

describe.runIf(process.env.OPENCLAW_BROWSER_SESSION_TARGET_E2E === "1")(
  "concurrent browser sessions on a shared attachOnly Chromium profile (#206535)",
  () => {
    it("isolates implicit target selection across concurrent first-use opens, unowned-tab retirement, owner cleanup, and own stale-target protection", async () => {
      const tempHome = await createTempHomeEnv("openclaw-browser-206535-");
      restoreHome = tempHome.restore;
      resetPluginStateStoreForTests();
      registerBrowserPlugin(
        createTestPluginApi({
          id: "browser",
          name: "Browser",
          source: "test",
          rootDir: "/plugins/browser",
          config: {},
          runtime: {
            state: {
              openKeyedStore: (options: OpenKeyedStoreOptions) =>
                createPluginStateKeyedStoreForTests("browser", options),
            },
          } as unknown as OpenClawPluginApi["runtime"],
        }),
      );
      await ensureBrowserSessionTabStoreReady();

      const http = await startFixtureHttpServer();
      const { context, cdpUrl } = await launchChromium(tempHome.home);

      try {
        setRuntimeConfigSnapshot({
          browser: {
            enabled: true,
            defaultProfile: PROFILE,
            ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
            profiles: {
              [PROFILE]: { cdpUrl, color: "#123456", attachOnly: true },
            },
          },
        });

        const toolA = createBrowserTool({ agentId: "enzo", agentSessionKey: SESSION_A });
        const toolB = createBrowserTool({ agentId: "enzo", agentSessionKey: SESSION_B });
        const toolC = createBrowserTool({ agentId: "enzo", agentSessionKey: SESSION_C });
        const toolD = createBrowserTool({ agentId: "enzo", agentSessionKey: SESSION_D });
        const toolE = createBrowserTool({ agentId: "enzo", agentSessionKey: SESSION_E });

        for (const page of context.pages()) {
          await page.close();
        }

        const [navA, navB] = await Promise.all([
          toolA.execute("nav-a", {
            action: "navigate",
            profile: PROFILE,
            url: `${http.baseUrl}/a`,
          }),
          toolB.execute("nav-b", {
            action: "navigate",
            profile: PROFILE,
            url: `${http.baseUrl}/b`,
          }),
        ]);
        const tabA = readTargetIdFromResult(navA);
        const tabB = readTargetIdFromResult(navB);
        expect(tabB).not.toBe(tabA);

        const textA = await toolA.execute("text-a", { action: "text", profile: PROFILE });
        const textB = await toolB.execute("text-b", { action: "text", profile: PROFILE });
        expect((textA.details as Record<string, unknown>).text).toContain("SESSION_A_PAGE");
        expect((textB.details as Record<string, unknown>).text).toContain("SESSION_B_PAGE");

        const closedACount = await closeTrackedBrowserTabsForSessions({
          sessionKeys: [SESSION_A],
        });
        expect(closedACount).toBe(1);
        expect(
          getBrowserControlState()?.profiles.get(PROFILE)?.lastTargetIdBySession?.has(SESSION_A),
        ).toBe(false);

        getBrowserControlState()?.profiles.get(PROFILE)?.lastTargetIdBySession?.clear();
        const navC = await toolC.execute("nav-c", {
          action: "navigate",
          profile: PROFILE,
          url: `${http.baseUrl}/c`,
        });
        const tabC = readTargetIdFromResult(navC);
        expect(tabC).not.toBe(tabA);
        expect(tabC).not.toBe(tabB);

        const textBAfterRestart = await toolB.execute("text-b-2", {
          action: "text",
          profile: PROFILE,
        });
        expect((textBAfterRestart.details as Record<string, unknown>).text).toContain(
          "SESSION_B_PAGE",
        );

        const closedBCount = await closeTrackedBrowserTabsForSessions({
          sessionKeys: [SESSION_B],
        });
        expect(closedBCount).toBe(1);
        expect(
          getBrowserControlState()?.profiles.get(PROFILE)?.lastTargetIdBySession?.has(SESSION_B),
        ).toBe(false);
        const remainingTabs = await fetchJson<Array<{ id?: string }>>(
          `${cdpUrl}/json/list`,
          undefined,
          undefined,
          { dangerouslyAllowPrivateNetwork: true },
        );
        expect(remainingTabs.some((t) => t.id === tabB)).toBe(false);

        const preExisting = await context.newPage();
        await preExisting.goto(`${http.baseUrl}/d`);
        const navD = await toolD.execute("nav-d", {
          action: "navigate",
          profile: PROFILE,
          url: `${http.baseUrl}/d`,
        });
        const tabD = readTargetIdFromResult(navD);
        expect(tabD).not.toBe(tabC);
        const closedDCount = await closeTrackedBrowserTabsForSessions({
          sessionKeys: [SESSION_D],
        });
        expect(closedDCount).toBe(0);
        expect(
          getBrowserControlState()?.profiles.get(PROFILE)?.lastTargetIdBySession?.has(SESSION_D),
        ).toBe(false);
        const navE = await toolE.execute("nav-e", {
          action: "navigate",
          profile: PROFILE,
          url: `${http.baseUrl}/e`,
        });
        const tabE = readTargetIdFromResult(navE);
        expect(tabE).toBe(tabD);

        await fetchOk(`${cdpUrl}/json/close/${tabC}`, undefined, undefined, {
          dangerouslyAllowPrivateNetwork: true,
        });
        await expect(
          toolC.execute("text-c-stale", { action: "text", profile: PROFILE }),
        ).rejects.toThrow(new RegExp(`tab not found.*${tabC}`, "i"));
      } finally {
        await closePlaywrightBrowserConnection({ cdpUrl });
        await context.close();
        await http.close();
      }
    }, 60_000);
  },
);
