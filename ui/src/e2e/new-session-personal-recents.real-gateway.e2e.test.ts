import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import { replaceSessionEntrySync } from "../../../src/config/sessions/session-accessor.ts";
import type { OperatorScope } from "../../../src/gateway/operator-scopes.ts";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { setDisplayName } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import { createOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import {
  createGatewayProxy,
  createPermissionGatewayConfig,
  gatewayProxyRoute,
} from "./gateway-proxy.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "New Session recents with two people on a real Gateway",
  startServerBeforeBrowser: true,
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});
const people = { alice: "alice@example.test", bob: "bob@example.test" };
const scopes: OperatorScope[] = ["operator.read", "operator.write"];

function seedSession(id: string, label: string, minutesAgo: number, ownerId?: string) {
  const sessionKey = "agent:main:dashboard:" + id;
  replaceSessionEntrySync(
    { agentId: "main", sessionKey },
    {
      sessionId: id,
      label,
      updatedAt: Date.now() - minutesAgo * 60_000,
      visibility: "shared",
      ...(ownerId ? { createdActor: { type: "human", source: "profile", id: ownerId } } : {}),
    },
  );
  return sessionKey;
}

function recents(page: Page) {
  return page.locator(".agent-chat__recent-name").allTextContents();
}

async function capture(page: Page, name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
    const list = page.locator(".agent-chat__recents");
    const frame = await takeControlUiScreenshotFrame(page, list, [list], {
      animations: "disabled",
    });
    await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
  }
}

suite.define(() => {
  it("lists only sessions that involve the person who opened New Session", async () => {
    const port = await getFreePort();
    const state = await createOpenClawTestState({
      label: "personal-recents",
      layout: "home",
      env: {
        ...deviceGatewayEnv,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
      },
    });
    let gateway: GatewayServer | undefined;
    const proxies: ViteDevServer[] = [];
    const openNewSession = async (page: Page, email: string) => {
      const proxy = await createGatewayProxy(state.workspaceDir, {
        "/": gatewayProxyRoute(port, email),
      });
      proxies.push(proxy);
      await proxy.listen();
      const gatewayUrl = new URL(proxy.resolvedUrls!.local[0]!);
      gatewayUrl.protocol = "ws:";
      const url = new URL("new", suite.server.baseUrl);
      url.hash = new URLSearchParams({ gatewayUrl: gatewayUrl.href }).toString();
      await page.goto(url.href);
      await page
        .locator("openclaw-gateway-url-confirmation")
        .getByRole("button", { name: "Switch to " + gatewayUrl.host, exact: true })
        .click();
      await waitForControlUiGatewayReady(page);
    };
    const view = {
      locale: "en-US",
      reducedMotion: "reduce",
      colorScheme: "dark",
      viewport: { width: 1280, height: 900 },
    } as const;
    try {
      const alice = ensureProfileForEmail(people.alice);
      setDisplayName(alice.id, "Alice");
      const { config, trustedProxy } = createPermissionGatewayConfig({
        port,
        workspaceDir: state.workspaceDir,
        uiBaseUrl: suite.server.baseUrl,
        users: Object.values(people),
        scopes,
        roles: {
          default: "member",
          definitions: {
            member: { agents: ["main"], sessions: { others: "write" }, scopes },
          },
        },
      });
      await state.writeConfig(config);
      seedSession("alice-notes", "Alice planning notes", 20, alice.id);
      seedSession("terminal", "Started from the terminal", 10);
      const { startGatewayServer } = await import("../../../src/gateway/server.js");
      gateway = await startGatewayServer(port, {
        auth: { mode: "trusted-proxy", trustedProxy },
        bind: "loopback",
        controlUiEnabled: false,
        sidecarStartup: "defer",
      });

      await suite.withPage(view, async ({ page: alicePage }) => {
        await openNewSession(alicePage, people.alice);
        await expect
          .poll(() => recents(alicePage))
          .toEqual(["Started from the terminal", "Alice planning notes"]);
        await capture(alicePage, "one-person");

        const bob = ensureProfileForEmail(people.bob);
        setDisplayName(bob.id, "Bob");
        seedSession("bob-notes", "Bob budget draft", 5, bob.id);
        const release = seedSession("release", "Release planning", 2, bob.id);

        await suite.withPage(view, async ({ page: bobPage }) => {
          await openNewSession(bobPage, people.bob);
          await expect
            .poll(() => recents(bobPage))
            .toEqual(["Release planning", "Bob budget draft"]);
          await capture(bobPage, "bob");

          await alicePage.reload();
          await waitForControlUiGatewayReady(alicePage);
          await expect.poll(() => recents(alicePage)).toEqual(["Alice planning notes"]);
          await capture(alicePage, "alice");

          await evaluateControlUiContext(
            bobPage,
            async (app, { sessionKey, profileId }) => {
              await app.gateway.snapshot.client!.request("chat.send", {
                sessionKey,
                message: "@Alice please review",
                mentions: [{ profileId, start: 0, end: 6 }],
                idempotencyKey: crypto.randomUUID(),
              });
            },
            { sessionKey: release, profileId: alice.id },
          );
          await expect
            .poll(() => recents(alicePage))
            .toEqual(["Release planning", "Alice planning notes"]);
          await expect
            .poll(() => alicePage.locator(".agent-chat__recent-sub").allTextContents())
            .toEqual(["Bob mentioned you"]);
          await capture(alicePage, "alice-mentioned");
        });
      });
    } finally {
      await runQaGatewayFixture(
        async () => {},
        ...proxies.map((proxy) => () => proxy.close()),
        () => gateway?.close(),
        () => state.cleanup(),
      );
    }
  }, 180_000);
});
