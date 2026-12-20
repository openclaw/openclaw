import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { createTempHomeEnv } from "../test-support.js";
import { createBrowserTool } from "./browser-tool.js";
import { getPlaywrightCore } from "./browser/playwright-core.runtime.js";
import { closeTrackedBrowserTabsForSessions } from "./browser/session-tab-registry.js";
import { installSessionTabRegistrySqliteHarness } from "./browser/session-tab-registry.sqlite.test-harness.js";
import { getFreePort } from "./browser/test-port.js";
import { stopBrowserControlService } from "./control-service.js";

const PROFILE = "session-target-fixture";

let restoreHome: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stopBrowserControlService();
  clearRuntimeConfigSnapshot();
  await restoreHome?.();
  restoreHome = undefined;
});

describe.runIf(process.env.OPENCLAW_BROWSER_SESSION_TARGET_E2E === "1")(
  "Browser tool implicit target with two sessions on one profile",
  () => {
    installSessionTabRegistrySqliteHarness();

    it("drives each session's own tab when the call carries no targetId", async () => {
      restoreHome = (await createTempHomeEnv("openclaw-browser-session-target-")).restore;
      setRuntimeConfigSnapshot({
        browser: {
          enabled: true,
          defaultProfile: PROFILE,
          headless: true,
          noSandbox: true,
          executablePath:
            process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
            getPlaywrightCore().chromium.executablePath(),
          profiles: { [PROFILE]: { cdpPort: await getFreePort(), color: "#FF4500" } },
        },
      });
      const server = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" }).end("<title>fixture</title>");
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const loopback = {
          allowLocalLoopback: true,
          assertInvocationCurrent: () => {},
          assertLocalLoopbackCurrent: () => {},
        };
        const sessionA = createBrowserTool({
          agentSessionKey: "agent:main:session-a",
          ...loopback,
        });
        const sessionB = createBrowserTool({
          agentSessionKey: "agent:main:session-b",
          ...loopback,
        });
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const openedA = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const openedB = await sessionB.execute("open-b", {
          action: "open",
          url: `${origin}/b`,
          profile: PROFILE,
        });
        const tabA = (openedA.details as { targetId?: string }).targetId;
        const tabB = (openedB.details as { targetId?: string }).targetId;
        expect(tabA).toBeTypeOf("string");
        expect(tabB).toBeTypeOf("string");
        expect(tabA).not.toBe(tabB);

        const navigated = await sessionA.execute("nav-a", {
          action: "navigate",
          url: `${origin}/a-next`,
          profile: PROFILE,
        });

        expect(navigated.details).toMatchObject({ targetId: tabA, url: `${origin}/a-next` });

        await closeTrackedBrowserTabsForSessions({ sessionKeys: ["agent:main:session-a"] });
        const afterCleanup = await sessionB.execute("nav-b", {
          action: "navigate",
          url: `${origin}/b-next`,
          profile: PROFILE,
        });

        expect(afterCleanup.details).toMatchObject({ targetId: tabB, url: `${origin}/b-next` });
      } finally {
        server.close();
      }
    }, 90_000);
  },
);
