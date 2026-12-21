import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempHomeEnv } from "../test-support.js";
import { createBrowserTool } from "./browser-tool.js";
import { startBrowserBridgeServer, stopBrowserBridgeServer } from "./browser/bridge-server.js";
import { resolveBrowserConfig } from "./browser/config.js";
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

const OTHER_PROFILE = "session-target-other";

function setFixtureProfiles(profiles: Record<string, number>, defaultProfile: string): void {
  setRuntimeConfigSnapshot({
    browser: {
      enabled: true,
      defaultProfile,
      headless: true,
      noSandbox: true,
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
        getPlaywrightCore().chromium.executablePath(),
      profiles: Object.fromEntries(
        Object.entries(profiles).map(([name, cdpPort]) => [name, { cdpPort, color: "#FF4500" }]),
      ),
    },
  });
}

async function configureFixtureBrowser(): Promise<number> {
  restoreHome = (await createTempHomeEnv("openclaw-browser-session-target-")).restore;
  const cdpPort = await getFreePort();
  setFixtureProfiles({ [PROFILE]: cdpPort }, PROFILE);
  return cdpPort;
}

async function waitForCdpDown(cdpPort: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const up = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(
      () => true,
      () => false,
    );
    if (!up) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  throw new Error("profile browser still listening after the profile was removed");
}

async function listPageTargetIds(cdpPort: number): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = (await response.json()) as Array<{ id: string; type: string }>;
  return targets.filter((target) => target.type === "page").map((target) => target.id);
}

async function listPageTargets(cdpPort: number): Promise<Array<{ id: string; url: string }>> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = (await response.json()) as Array<{ id: string; type: string; url: string }>;
  return targets.filter((target) => target.type === "page");
}

async function launchStandaloneChromium(executablePath: string, cdpPort: number) {
  const userDataDir = await mkdtemp(path.join(tmpdir(), "openclaw-bridge-chromium-"));
  const child = spawn(
    executablePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const up = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(
      () => true,
      () => false,
    );
    if (up) {
      break;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return {
    stop: async () => {
      child.kill("SIGKILL");
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}

async function startFixtureServer() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }).end("<title>fixture</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function redactTrace(value: unknown): string {
  return JSON.stringify(value).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
}

function createTracedTool(
  session: string,
  cdpPort: number,
  toolOptions: Partial<Parameters<typeof createBrowserTool>[0]> = {},
) {
  const tool = createBrowserTool({
    agentSessionKey: `agent:main:${session}`,
    allowLocalLoopback: true,
    assertInvocationCurrent: () => {},
    assertLocalLoopbackCurrent: () => {},
    ...toolOptions,
  });
  return {
    execute: async (callId: string, params: Record<string, unknown>) => {
      console.log(`[trace] ${session} request ${callId} ${redactTrace(params)}`);
      try {
        const result = await tool.execute(callId, params);
        console.log(`[trace] ${session} response ${callId} ${redactTrace(result.details)}`);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(`[trace] ${session} error ${callId} ${redactTrace(message)}`);
        throw error;
      } finally {
        const pages = await listPageTargets(cdpPort).catch(() => "unavailable");
        console.log(`[trace] pages after ${callId} ${redactTrace(pages)}`);
      }
    },
  };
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
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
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
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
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
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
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

    it("refuses to navigate or close when A's label spells B's stable tab id and A's tab is gone", async () => {
      const cdpPort = await configureFixtureBrowser();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const openedB = await sessionB.execute("open-b", {
          action: "open",
          url: `${origin}/b`,
          profile: PROFILE,
        });
        const { targetId: tabB, tabId: stableTabIdB } = openedB.details as {
          targetId: string;
          tabId: string;
        };
        const openedA = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
          label: stableTabIdB,
        });
        const tabA = (openedA.details as { targetId: string }).targetId;
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA}`);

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

        const targets = await listPageTargets(cdpPort);
        expect(targets.find((target) => target.id === tabB)?.url).toBe(`${origin}/b`);
      } finally {
        server.close();
      }
    }, 90_000);

    it("refuses to follow A's stale tab id into B's tab after the browser-control service restarted", async () => {
      const cdpPort = await configureFixtureBrowser();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const openedA = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const { targetId: tabA, tabId: stableTabIdA } = openedA.details as {
          targetId: string;
          tabId: string;
        };

        await stopBrowserControlService();
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA}`).catch(() => undefined);
        await sessionB.execute("start", { action: "start", profile: PROFILE });
        const openedB = await sessionB.execute("open-b", {
          action: "open",
          url: `${origin}/b`,
          profile: PROFILE,
        });
        const { targetId: tabB, tabId: stableTabIdB } = openedB.details as {
          targetId: string;
          tabId: string;
        };
        expect(stableTabIdB).toBe(stableTabIdA);
        expect(tabB).not.toBe(tabA);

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

        const targets = await listPageTargets(cdpPort);
        expect(targets.find((target) => target.id === tabB)?.url).toBe(`${origin}/b`);
      } finally {
        server.close();
      }
    }, 90_000);

    it("refuses to follow A's stale tab id into B's tab after the profile was deleted and recreated with the control service and tab store retained", async () => {
      const cdpPort = await configureFixtureBrowser();
      const otherPort = await getFreePort();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        const sessionB = createTracedTool("session-b", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const openedA = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const { targetId: tabA, tabId: stableTabIdA } = openedA.details as {
          targetId: string;
          tabId: string;
        };

        setFixtureProfiles({ [OTHER_PROFILE]: otherPort }, OTHER_PROFILE);
        await sessionB.execute("status-other", { action: "status", profile: OTHER_PROFILE });
        await waitForCdpDown(cdpPort);
        setFixtureProfiles({ [PROFILE]: cdpPort, [OTHER_PROFILE]: otherPort }, PROFILE);
        await sessionB.execute("start", { action: "start", profile: PROFILE });
        expect(await listPageTargetIds(cdpPort)).not.toContain(tabA);
        const openedB = await sessionB.execute("open-b", {
          action: "open",
          url: `${origin}/b`,
          profile: PROFILE,
        });
        const { targetId: tabB, tabId: stableTabIdB } = openedB.details as {
          targetId: string;
          tabId: string;
        };
        expect(stableTabIdB).toBe(stableTabIdA);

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

        const targets = await listPageTargets(cdpPort);
        expect(targets.find((target) => target.id === tabB)?.url).toBe(`${origin}/b`);
      } finally {
        server.close();
      }
    }, 120_000);

    it("keeps A's older tab reachable after A's newest tab, replaced by a new tab, is closed", async () => {
      const cdpPort = await configureFixtureBrowser();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const opened1 = await sessionA.execute("open-a1", {
          action: "open",
          url: `${origin}/a1`,
          profile: PROFILE,
        });
        const opened2 = await sessionA.execute("open-a2", {
          action: "open",
          url: `${origin}/a2`,
          profile: PROFILE,
        });
        const tabA1 = (opened1.details as { targetId: string }).targetId;
        const tabA2 = (opened2.details as { targetId: string }).targetId;
        const before = await listPageTargetIds(cdpPort);
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/a2`)}`, {
          method: "PUT",
        });
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA2}`);
        const replacement = (await listPageTargetIds(cdpPort)).find(
          (id) => id !== tabA2 && !before.includes(id),
        );

        await sessionA.execute("close-replacement", { action: "close", profile: PROFILE });
        const navigated = await sessionA.execute("nav-a1", {
          action: "navigate",
          url: `${origin}/a1-next`,
          profile: PROFILE,
        });

        expect(await listPageTargetIds(cdpPort)).not.toContain(replacement);
        expect(navigated.details).toMatchObject({ targetId: tabA1, url: `${origin}/a1-next` });
      } finally {
        server.close();
      }
    }, 90_000);

    it("follows an explicit focus on a tab the session did not open", async () => {
      const cdpPort = await configureFixtureBrowser();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const opened = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const tabA = (opened.details as { targetId: string }).targetId;
        const before = await listPageTargetIds(cdpPort);
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/u`)}`, {
          method: "PUT",
        });
        const userTab = (await listPageTargetIds(cdpPort)).find((id) => !before.includes(id));
        expect(userTab).toBeTypeOf("string");

        await sessionA.execute("focus-u", { action: "focus", targetId: userTab, profile: PROFILE });
        const navigated = await sessionA.execute("nav-after-focus", {
          action: "navigate",
          url: `${origin}/u-next`,
          profile: PROFILE,
        });

        expect(navigated.details).toMatchObject({ targetId: userTab, url: `${origin}/u-next` });
        const targets = await listPageTargets(cdpPort);
        expect(targets.find((target) => target.id === tabA)?.url).toBe(`${origin}/a`);
      } finally {
        server.close();
      }
    }, 90_000);

    it("follows the unowned tab named by an explicit targetId over an earlier focus", async () => {
      const cdpPort = await configureFixtureBrowser();
      const { server, origin } = await startFixtureServer();
      try {
        const sessionA = createTracedTool("session-a", cdpPort);
        await sessionA.execute("start", { action: "start", profile: PROFILE });
        const opened = await sessionA.execute("open-a", {
          action: "open",
          url: `${origin}/a`,
          profile: PROFILE,
        });
        const tabA = (opened.details as { targetId: string }).targetId;
        const unownedIds: string[] = [];
        for (const path of ["u", "v"]) {
          const before = await listPageTargetIds(cdpPort);
          await fetch(
            `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/${path}`)}`,
            {
              method: "PUT",
            },
          );
          const created = (await listPageTargetIds(cdpPort)).find((id) => !before.includes(id));
          expect(created).toBeTypeOf("string");
          unownedIds.push(created as string);
        }
        const [tabU, tabV] = unownedIds;

        await sessionA.execute("focus-u", { action: "focus", targetId: tabU, profile: PROFILE });
        await sessionA.execute("nav-v", {
          action: "navigate",
          url: `${origin}/v-next`,
          targetId: tabV,
          profile: PROFILE,
        });
        const navigated = await sessionA.execute("nav-implicit", {
          action: "navigate",
          url: `${origin}/v-after`,
          profile: PROFILE,
        });

        expect(navigated.details).toMatchObject({ targetId: tabV, url: `${origin}/v-after` });
        const targets = await listPageTargets(cdpPort);
        expect(targets.find((target) => target.id === tabU)?.url).toBe(`${origin}/u`);
        expect(targets.find((target) => target.id === tabA)?.url).toBe(`${origin}/a`);
      } finally {
        server.close();
      }
    }, 90_000);

    it("keeps each session on its own page through a real sandbox bridge without a profile", async () => {
      restoreHome = (await createTempHomeEnv("openclaw-browser-session-bridge-")).restore;
      const cdpPort = await getFreePort();
      const hostPort = await getFreePort();
      const { server, origin } = await startFixtureServer();
      const executablePath =
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
        getPlaywrightCore().chromium.executablePath();
      setRuntimeConfigSnapshot({});
      const sandboxChromium = await launchStandaloneChromium(executablePath, cdpPort);
      const bridge = await startBrowserBridgeServer({
        resolved: resolveBrowserConfig({
          enabled: true,
          defaultProfile: PROFILE,
          ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
          profiles: {
            [PROFILE]: { cdpUrl: `http://127.0.0.1:${cdpPort}`, attachOnly: true },
          },
        }),
        port: 0,
        authToken: randomBytes(32).toString("hex"),
      });
      const bridgeTool = (session: string) =>
        createTracedTool(session, cdpPort, {
          sandboxBridgeUrl: bridge.baseUrl,
          allowHostControl: false,
        });
      try {
        const sessionA = bridgeTool("session-a");
        const sessionB = bridgeTool("session-b");
        await sessionA.execute("start", { action: "start" });
        const openedA = await sessionA.execute("open-a", { action: "open", url: `${origin}/a` });
        const openedB = await sessionB.execute("open-b", { action: "open", url: `${origin}/b` });
        const tabA = (openedA.details as { targetId: string }).targetId;
        const tabB = (openedB.details as { targetId: string }).targetId;
        expect(tabA).not.toBe(tabB);

        const navigated = await sessionA.execute("nav-a", {
          action: "navigate",
          url: `${origin}/a-next`,
        });
        expect(navigated.details).toMatchObject({ targetId: tabA, url: `${origin}/a-next` });
        expect((await listPageTargets(cdpPort)).find((t) => t.id === tabB)?.url).toBe(
          `${origin}/b`,
        );

        const before = await listPageTargetIds(cdpPort);
        await fetch(
          `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${origin}/a-next`)}`,
          {
            method: "PUT",
          },
        );
        await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tabA}`);
        const replacement = (await listPageTargetIds(cdpPort)).find(
          (id) => id !== tabA && !before.includes(id),
        );
        expect(replacement).toBeTypeOf("string");

        setFixtureProfiles({ [PROFILE]: hostPort }, PROFILE);
        const hostSession = createTracedTool("host-session", hostPort);
        await hostSession.execute("start-host", { action: "start", profile: PROFILE });
        expect(await listPageTargetIds(hostPort)).toBeInstanceOf(Array);
        const afterHostProfile = await sessionA.execute("nav-a-replaced", {
          action: "navigate",
          url: `${origin}/a-replaced`,
        });
        expect(afterHostProfile.details).toMatchObject({ url: `${origin}/a-replaced` });
        expect((await listPageTargets(cdpPort)).find((t) => t.id === tabB)?.url).toBe(
          `${origin}/b`,
        );

        await sessionA.execute("close-a", { action: "close" });
        const live = await listPageTargetIds(cdpPort);
        expect(live).not.toContain(replacement);
        expect(live).toContain(tabB);
      } finally {
        await stopBrowserBridgeServer(bridge.server);
        await sandboxChromium.stop();
        server.close();
      }
    }, 120_000);
  },
);
