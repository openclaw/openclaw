import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { createTempHomeEnv } from "../test-support.js";
import { createBrowserTool } from "./browser-tool.js";
import { dispatchBrowserControlRequest } from "./browser/local-dispatch.runtime.js";
import { getPlaywrightCore } from "./browser/playwright-core.runtime.js";
import { initializeBrowserSessionTabStore } from "./browser/session-tab-store.js";
import { getFreePort } from "./browser/test-port.js";
import { stopBrowserControlService } from "./control-service.js";

const PROFILE = "session-target-fixture";
let restoreHome: (() => Promise<void>) | undefined;
let server: ReturnType<typeof createServer> | undefined;

async function useIsolatedManagedBrowser() {
  restoreHome = (await createTempHomeEnv("openclaw-browser-session-target-")).restore;
  initializeBrowserSessionTabStore({
    state: {
      openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options),
    },
  });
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
      // The fixture server is on loopback.
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    },
  });
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>fixture</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function tabUrls(): Promise<Map<string, string>> {
  const tabs = await dispatchBrowserControlRequest({
    method: "GET",
    path: "/tabs",
    query: { profile: PROFILE },
  });
  return new Map(
    (tabs.body as { tabs: { targetId: string; url: string }[] }).tabs.map((tab) => [
      tab.targetId,
      tab.url,
    ]),
  );
}

afterEach(async () => {
  await stopBrowserControlService();
  clearRuntimeConfigSnapshot();
  server?.close();
  server = undefined;
  await restoreHome?.();
  restoreHome = undefined;
});

describe.runIf(process.env.OPENCLAW_BROWSER_SESSION_TARGET_E2E === "1")(
  "Browser tool targetless actions on a shared profile",
  () => {
    it("keeps each session on its own tab and survives a sibling closing its tab", async () => {
      const origin = await useIsolatedManagedBrowser();
      const profile = PROFILE;
      const toolA = createBrowserTool({ agentId: "main", agentSessionKey: "agent:main:sub-a" });
      const toolB = createBrowserTool({ agentId: "main", agentSessionKey: "agent:main:sub-b" });
      await toolA.execute("start", { action: "start", profile });
      const openedA = await toolA.execute("open-a", {
        action: "open",
        url: `${origin}/a`,
        profile,
      });
      const openedB = await toolB.execute("open-b", {
        action: "open",
        url: `${origin}/b`,
        profile,
      });
      const tabA = (openedA.details as { targetId: string }).targetId;
      const tabB = (openedB.details as { targetId: string }).targetId;

      // B opened last, so the profile's last tab is B's. A's targetless call must stay on A's tab.
      await toolA.execute("nav-a", { action: "navigate", url: `${origin}/a-next`, profile });
      let urls = await tabUrls();
      expect(urls.get(tabA)).toBe(`${origin}/a-next`);
      expect(urls.get(tabB)).toBe(`${origin}/b`);

      // A's targetless close closes A's tab only; B's targetless calls keep working on B's tab.
      await toolA.execute("close-a", { action: "close", profile });
      await toolB.execute("nav-b", { action: "navigate", url: `${origin}/b-next`, profile });
      urls = await tabUrls();
      expect(urls.has(tabA)).toBe(false);
      expect(urls.get(tabB)).toBe(`${origin}/b-next`);
    });
  },
);
