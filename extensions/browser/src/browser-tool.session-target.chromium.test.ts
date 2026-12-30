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
import { createBrowserRouteDispatcher } from "./browser/routes/dispatcher.js";
import { initializeBrowserSessionTabStore } from "./browser/session-tab-store.js";
import { getFreePort } from "./browser/test-port.js";
import { createBrowserControlContext, stopBrowserControlService } from "./control-service.js";

const PROFILE = "session-target-fixture";
let restoreHome: (() => Promise<void>) | undefined;
let server: ReturnType<typeof createServer> | undefined;

type HeldNavigation = { started: () => void; release: Promise<void> };

async function useIsolatedManagedBrowser(hold?: HeldNavigation) {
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
  server = createServer((req, res) => {
    const send = () => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>fixture</title>");
    };
    if (req.url === "/slow" && hold) {
      hold.started();
      void hold.release.then(send);
    } else {
      send();
    }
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

async function seedManagedProfileAtCap(hold?: HeldNavigation): Promise<string> {
  const origin = await useIsolatedManagedBrowser(hold);
  const owner = createBrowserTool({
    agentId: "main",
    agentSessionKey: "agent:main:eviction-proof",
  });
  await owner.execute("start", { action: "start", profile: PROFILE });
  const old: string[] = [];
  for (let i = 0; i < 8; i++) {
    const url = `${origin}/old-${i}`;
    const opened = await owner.execute(`old-${i}`, { action: "open", url, profile: PROFILE });
    const id = (opened.details as { targetId: string }).targetId;
    expect(typeof id).toBe("string");
    old.push(id);
  }
  await expect
    .poll(
      async () => {
        const urls = await tabUrls();
        return { count: urls.size, allTracked: old.every((id) => urls.has(id)) };
      },
      { timeout: 5_000 },
    )
    .toEqual({ count: 8, allTracked: true });
  return origin;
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

    it("keeps four fresh raw tabs once the managed cap settles", async () => {
      const origin = await seedManagedProfileAtCap();
      const opens = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          dispatchBrowserControlRequest({
            method: "POST",
            path: "/tabs/open",
            query: { profile: PROFILE },
            body: { url: `${origin}/fresh-${i}` },
          }),
        ),
      );
      const fresh = opens.map((response) => {
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return (response.body as { targetId: string }).targetId;
      });
      expect(new Set(fresh).size).toBe(4);
      await expect
        .poll(async () => (await tabUrls()).size, { timeout: 5_000 })
        .toBeLessThanOrEqual(8);
      const live = await tabUrls();
      expect(fresh.map((id) => live.get(id))).toEqual(fresh.map((_, i) => `${origin}/fresh-${i}`));
      expect(live.size).toBe(8);
    }, 60_000);

    it("keeps a fresh raw tab when a sibling reaches eviction in a later sweep", async () => {
      const origin = await seedManagedProfileAtCap();
      const dispatcher = createBrowserRouteDispatcher(createBrowserControlContext());
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const delayed = dispatcher.dispatch({
        method: "POST",
        path: "/tabs/open",
        query: { profile: PROFILE },
        body: { url: `${origin}/delayed` },
        assertCurrent: async () => {
          waiting.resolve();
          await release.promise;
        },
      });
      let firstId: string;
      try {
        await waiting.promise;
        const first = await dispatcher.dispatch({
          method: "POST",
          path: "/tabs/open",
          query: { profile: PROFILE },
          body: { url: `${origin}/first` },
        });
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        firstId = (first.body as { targetId: string }).targetId;
        await expect.poll(async () => (await tabUrls()).size, { timeout: 5_000 }).toBe(8);
        expect((await tabUrls()).get(firstId)).toBe(`${origin}/first`);
      } finally {
        release.resolve();
        await delayed;
      }
      const second = await delayed;
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      const secondId = (second.body as { targetId: string }).targetId;
      await expect.poll(async () => (await tabUrls()).size, { timeout: 5_000 }).toBe(8);
      const live = await tabUrls();
      expect([live.get(firstId), live.get(secondId)]).toEqual([
        `${origin}/first`,
        `${origin}/delayed`,
      ]);
    }, 60_000);

    it("reclaims idle tabs while a sibling navigation is still loading", async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const origin = await seedManagedProfileAtCap({
        started: started.resolve,
        release: release.promise,
      });
      const rawOpen = (name: string) =>
        dispatchBrowserControlRequest({
          method: "POST",
          path: "/tabs/open",
          query: { profile: PROFILE },
          body: { url: `${origin}/${name}` },
        });
      const slow = rawOpen("slow");
      try {
        await started.promise;
        const fast = await Promise.all([rawOpen("fast-a"), rawOpen("fast-b")]);
        expect(fast.map((r) => r.status)).toEqual([200, 200]);
        await expect
          .poll(async () => (await tabUrls()).size, { timeout: 3_000 })
          .toBeLessThanOrEqual(9);
      } finally {
        release.resolve();
        await slow;
      }
      expect((await slow).status).toBe(200);
      await expect.poll(async () => (await tabUrls()).size, { timeout: 5_000 }).toBe(8);
      expect([...(await tabUrls()).values()]).toEqual(
        expect.arrayContaining([`${origin}/slow`, `${origin}/fast-a`, `${origin}/fast-b`]),
      );
    }, 60_000);
  },
);
