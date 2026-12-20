import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempHomeEnv } from "../test-support.js";
import { createBrowserTool } from "./browser-tool.js";
import { getPlaywrightCore } from "./browser/playwright-core.runtime.js";
import { closeTrackedBrowserTabsForSessions } from "./browser/session-tab-registry.js";
import {
  cdpMocks,
  installSessionTabRegistrySqliteHarness,
} from "./browser/session-tab-registry.sqlite.test-harness.js";
import { getFreePort } from "./browser/test-port.js";
import { stopBrowserControlService } from "./control-service.js";

const PROFILE = "session-target-fixture";

let restoreHome: (() => Promise<void>) | undefined;

async function configureFixtureBrowser(): Promise<number> {
  restoreHome = (await createTempHomeEnv("openclaw-browser-session-target-")).restore;
  const cdpPort = await getFreePort();
  setRuntimeConfigSnapshot({
    browser: {
      enabled: true,
      defaultProfile: PROFILE,
      headless: true,
      noSandbox: true,
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
        getPlaywrightCore().chromium.executablePath(),
      profiles: { [PROFILE]: { cdpPort, color: "#FF4500" } },
    },
  });
  return cdpPort;
}

async function listPageTargetIds(cdpPort: number): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = (await response.json()) as Array<{ id: string; type: string }>;
  return targets.filter((target) => target.type === "page").map((target) => target.id);
}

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

    beforeEach(async () => {
      const real = await vi.importActual<typeof import("./browser/cdp.helpers.js")>(
        "./browser/cdp.helpers.js",
      );
      cdpMocks.closeTrackedCdpTarget.mockImplementation(real.closeTrackedCdpTarget);
    });

    it("drives each session's own tab when the call carries no targetId", async () => {
      const cdpPort = await configureFixtureBrowser();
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
        const livePages = await listPageTargetIds(cdpPort);
        expect(livePages).not.toContain(tabA);
        expect(livePages).toContain(tabB);
      } finally {
        server.close();
      }
    }, 90_000);
    it("follows a uniquely reconciled replacement tab on the next targetless call", async () => {
      const cdpPort = await configureFixtureBrowser();
      const server = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" }).end("<title>fixture</title>");
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const session = createBrowserTool({
          agentSessionKey: "agent:main:session-a",
          allowLocalLoopback: true,
          assertInvocationCurrent: () => {},
          assertLocalLoopbackCurrent: () => {},
        });
        await session.execute("start", { action: "start", profile: PROFILE });
        const opened = await session.execute("open", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const replacedTab = (opened.details as { targetId?: string }).targetId as string;
        const before = await listPageTargetIds(cdpPort);
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/a`)}`, {
          method: "PUT",
        });
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${replacedTab}`);
        const replacement = (await listPageTargetIds(cdpPort)).find(
          (id) => id !== replacedTab && !before.includes(id),
        );
        expect(replacement).toBeTypeOf("string");

        const navigated = await session.execute("nav", {
          action: "navigate",
          url: `${origin}/a-next`,
          profile: PROFILE,
        });

        expect(navigated.details).toMatchObject({
          targetId: replacement,
          url: `${origin}/a-next`,
        });
      } finally {
        server.close();
      }
    }, 90_000);
    it("follows A's replacement tab while B owns the profile default and closes only A's tab", async () => {
      const cdpPort = await configureFixtureBrowser();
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
        const tabA = (openedA.details as { targetId?: string }).targetId as string;
        const tabB = (openedB.details as { targetId?: string }).targetId as string;
        const before = await listPageTargetIds(cdpPort);
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/a`)}`, {
          method: "PUT",
        });
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA}`);
        const replacement = (await listPageTargetIds(cdpPort)).find(
          (id) => id !== tabA && !before.includes(id),
        );
        expect(replacement).toBeTypeOf("string");

        const navigated = await sessionA.execute("nav-a", {
          action: "navigate",
          url: `${origin}/a-next`,
          profile: PROFILE,
        });

        expect(navigated.details).toMatchObject({
          targetId: replacement,
          url: `${origin}/a-next`,
        });
        const targets = (await (
          await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
        ).json()) as Array<{
          id: string;
          url: string;
        }>;
        expect(targets.find((target) => target.id === tabB)?.url).toBe(`${origin}/b`);

        await sessionA.execute("close-a", { action: "close", profile: PROFILE });
        const livePages = await listPageTargetIds(cdpPort);
        expect(livePages).not.toContain(replacement);
        expect(livePages).toContain(tabB);
      } finally {
        server.close();
      }
    }, 90_000);
    it("refuses to navigate or close when A's tab is replaced by two candidates", async () => {
      const cdpPort = await configureFixtureBrowser();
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
        const tabA = (openedA.details as { targetId?: string }).targetId as string;
        const tabB = (openedB.details as { targetId?: string }).targetId as string;
        const before = await listPageTargetIds(cdpPort);
        for (const path of ["/c", "/d"]) {
          await fetch(
            `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}${path}`)}`,
            {
              method: "PUT",
            },
          );
        }
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA}`);
        const candidates = (await listPageTargetIds(cdpPort)).filter(
          (id) => id !== tabA && !before.includes(id),
        );
        expect(candidates).toHaveLength(2);

        await expect(
          sessionA.execute("nav-a", {
            action: "navigate",
            url: `${origin}/a-next`,
            profile: PROFILE,
          }),
        ).rejects.toThrow("action=tabs");
        await expect(
          sessionA.execute("close-a", { action: "close", profile: PROFILE }),
        ).rejects.toThrow("action=tabs");

        const targets = (await (
          await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
        ).json()) as Array<{
          id: string;
          url: string;
        }>;
        expect(targets.find((target) => target.id === tabB)?.url).toBe(`${origin}/b`);
        for (const candidate of candidates) {
          expect(targets.map((target) => target.id)).toContain(candidate);
          expect(targets.find((target) => target.id === candidate)?.url).not.toBe(
            `${origin}/a-next`,
          );
        }
      } finally {
        server.close();
      }
    }, 90_000);
  },
);
