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
import { fetchOk } from "./browser/cdp.helpers.js";
import { launchChromium } from "./browser/pw-chromium.test-support.js";
import { closePlaywrightBrowserConnection } from "./browser/pw-session.js";
import { closeTrackedBrowserTabsForSessions } from "./browser/session-tab-registry.js";
import { ensureBrowserSessionTabStoreReady } from "./browser/session-tab-store.js";
import { stopBrowserControlService } from "./control-service.js";

const PROFILE = "dark-templar";
const SESSION_A = "agent:enzo:subagent:4187402e-1111-4000-8000-000000000001";
const SESSION_B = "agent:enzo:subagent:fdc82b16-2222-4000-8000-000000000002";
const SESSION_C = "agent:enzo:subagent:80db3c06-3333-4000-8000-000000000003";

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
    it("isolates implicit target selection across sessions, survives owner cleanup, and keeps own stale-target protection", async () => {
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

        // 1. Session A opens its own tab on the shared attachOnly profile.
        const openedA = await toolA.execute("open-a", {
          action: "open",
          profile: PROFILE,
          url: `${http.baseUrl}/a`,
        });
        const tabA = readTargetIdFromResult(openedA);

        // 2. Session B calls navigate WITHOUT targetId -> must NOT hijack Session A's live tab.
        const navB = await toolB.execute("nav-b", {
          action: "navigate",
          profile: PROFILE,
          url: `${http.baseUrl}/b`,
        });
        const tabB = readTargetIdFromResult(navB);
        expect(tabB).not.toBe(tabA);

        // Both sessions keep reading their own pages on subsequent targetless calls.
        const textA = await toolA.execute("text-a", { action: "text", profile: PROFILE });
        const textB = await toolB.execute("text-b", { action: "text", profile: PROFILE });
        expect((textA.details as Record<string, unknown>).text).toContain("SESSION_A_PAGE");
        expect((textB.details as Record<string, unknown>).text).toContain("SESSION_B_PAGE");

        // 3. Session A ends and its durable tracked tab is cleaned up over real CDP.
        const closedCount = await closeTrackedBrowserTabsForSessions({
          sessionKeys: [SESSION_A],
        });
        expect(closedCount).toBe(1);
        expect(
          getBrowserControlState()?.profiles.get(PROFILE)?.lastTargetIdBySession?.has(SESSION_A),
        ).toBe(false);

        // 4. Fresh Session C calls navigate WITHOUT targetId -> must NOT hit phantom tab not found for tabA.
        const navC = await toolC.execute("nav-c", {
          action: "navigate",
          profile: PROFILE,
          url: `${http.baseUrl}/c`,
        });
        const tabC = readTargetIdFromResult(navC);
        expect(tabC).not.toBe(tabA);
        expect(tabC).not.toBe(tabB);

        // Session B still works on its own tab after Session A's cleanup.
        const textBAfterCleanup = await toolB.execute("text-b-2", {
          action: "text",
          profile: PROFILE,
        });
        expect((textBAfterCleanup.details as Record<string, unknown>).text).toContain(
          "SESSION_B_PAGE",
        );

        // 5. Anti-spoofing / stale-identity control: externally closing Session B's own tab
        //    still causes Session B's targetless call to fail with tab not found for tabB,
        //    while sibling Session C keeps working cleanly.
        await fetchOk(`${cdpUrl}/json/close/${tabB}`, undefined, undefined, {
          dangerouslyAllowPrivateNetwork: true,
        });
        await expect(
          toolB.execute("text-b-stale", { action: "text", profile: PROFILE }),
        ).rejects.toThrow(new RegExp(`tab not found.*${tabB}`, "i"));

        const textC = await toolC.execute("text-c", { action: "text", profile: PROFILE });
        expect((textC.details as Record<string, unknown>).text).toContain("SESSION_C_PAGE");
      } finally {
        await closePlaywrightBrowserConnection({ cdpUrl });
        await context.close();
        await http.close();
      }
    }, 60_000);
  },
);
