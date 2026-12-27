import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Page, WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { loadPersistedAuthProfileStoreAtDatabasePath } from "../../../src/agents/auth-profiles/persisted.ts";
import { resolveOpenClawStateSqlitePath } from "../../../src/state/openclaw-state-db.paths.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { resolveAgentModelPrimary } from "../lib/agents/display.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { callGateway } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  connectPairedGateway,
  loginOrigin,
  loginProvider,
  startProviderBrowserLoginFixture,
} from "./provider-browser-login.test-support.ts";

// A phone user leaves the Control UI for the provider's page: the socket drops, or the
// browser discards and reloads the tab. The same sign-in must still be there and finish.
type LoginFixture = Awaited<ReturnType<typeof startProviderBrowserLoginFixture>>;
type Entry = "unseeded" | "manage" | "first-run";
const loginLabel = "Fixture browser sign-in";
const savedProfile = `${loginProvider}:saved`;
const primary = `${loginProvider}/ready`;
const accountWrites = [
  /^models\.auth(?:Login|Logout|OrderSet|ProfileRename|SetApiKey)$/u,
  /^config\.(?:apply|patch|set)$/u,
  /^openclaw\.setup\.(?!options$|detect$)/u,
  /^wizard\.(?:start|next|cancel)$/u,
];

async function expectAccountState(fixture: LoginFixture, profileIds: string[]) {
  const status: ModelAuthStatusResult = JSON.parse(
    await callGateway(fixture.instance, "models.authStatus", { agentId: "main" }),
  );
  expect(status.unavailable).toBeUndefined();
  const ids = status.providers
    .filter((provider) => provider.provider === loginProvider)
    .flatMap((provider) => provider.profiles.map((profile) => profile.profileId));
  expect(ids.toSorted()).toEqual(profileIds.toSorted());
  const config = JSON.parse(await fs.readFile(fixture.instance.configPath, "utf8"));
  const effectivePrimary = resolveAgentModelPrimary(config, "main");
  expect(effectivePrimary).toBe(primary);
  return { profiles: ids.toSorted(), primary: effectivePrimary };
}

async function beginSignIn(page: Page, fixture: LoginFixture, entry: Entry, artifactDir: string) {
  const writes: string[] = [];
  const requestsBeforeVisit = fixture.requests.length;
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const { method } = JSON.parse(String(payload)) as { method?: string };
      if (method && accountWrites.some((action) => action.test(method))) {
        writes.push(method);
      }
    });
  });
  const search = entry === "first-run" ? "?firstRun=1" : "";
  await page.goto(`${loginOrigin}/settings/model-providers${search}`);
  await connectPairedGateway(page, fixture.instance);
  await page.locator("[data-models-catalog-search]").fill(loginProvider);
  const card = page.locator(`[data-models-catalog-provider="${loginProvider}"]`);
  const account = `[data-profile-id="${savedProfile}"]`;
  if (entry !== "unseeded") {
    await card
      .locator("p")
      .filter({ hasText: /\bConnected\b/u })
      .waitFor();
  }
  if (entry === "manage") {
    const manage = card.getByRole("button", { name: /^Manage:/u });
    await manage.waitFor();
    const row = page.locator(`li[data-provider-id="${loginProvider}"]`);
    await row.locator('.provider-row__summary[aria-expanded="false"]').waitFor();
    await card.screenshot({ path: path.join(artifactDir, "normal-connected-manage.png") });
    await manage.click();
    await page.waitForURL((url) => url.searchParams.get("provider") === loginProvider);
    expect(new URL(page.url()).searchParams.has("connect")).toBe(false);
    await row.locator('.provider-row__summary[aria-expanded="true"]').waitFor();
    await row.locator(account).waitFor();
    const add = row.getByRole("button", { name: /^Add account:/u });
    await add.waitFor();
    await row.screenshot({ path: path.join(artifactDir, "normal-saved-account-actions.png") });
    await add.click();
  } else {
    const connect = card.getByRole("button", { name: /^Connect:/u });
    if (entry === "first-run") {
      await page.locator(".model-setup__results").getByText(primary, { exact: true }).waitFor();
      await connect.waitFor();
      await card.screenshot({ path: path.join(artifactDir, "first-run-connected-connect.png") });
    }
    expect(writes).toEqual([]);
    await connect.click();
  }
  const modal = page.getByRole("dialog");
  const loginMethod = modal.getByRole("button", { name: loginLabel, exact: true });
  const link = modal.locator(".wizard-step__external-link");
  if (entry === "unseeded") {
    // A provider with no accounts can go straight to its only sign-in method.
    await loginMethod.or(link).first().waitFor();
    if (await loginMethod.isVisible()) {
      await loginMethod.click();
    }
  } else {
    await modal.locator(account).waitFor();
    await loginMethod.waitFor();
    expect(writes).toEqual([]);
    const requests = fixture.requests.slice(requestsBeforeVisit);
    expect(requests).not.toContain("/authorize");
    expect(requests).not.toContain("/token");
    await loginMethod.click();
  }
  await link.waitFor();
  const popup = page.context().waitForEvent("page");
  await link.click();
  const providerPage = await popup;
  await providerPage.getByRole("heading", { name: "Authorize fixture account" }).waitFor();
  expect(writes.filter((method) => method !== "wizard.next")).toEqual(["models.authLogin"]);
  expect(fixture.loginAgents.at(-1)).toBe("main");
  return { providerPage, writes };
}

async function finishSignIn(page: Page, providerPage: Page, entry: Entry): Promise<void> {
  const dialog = page.locator("openclaw-modal-dialog");
  await dialog.getByText(loginLabel).first().waitFor();
  const callback = providerPage.waitForResponse(
    (response) => new URL(response.url()).pathname === "/oauth/provider/callback",
  );
  await providerPage.getByRole("button", { name: "Approve sign-in" }).click();
  expect((await callback).status()).toBe(200);
  if (entry !== "unseeded") {
    await dialog.getByLabel(/^Name this .+ account \(optional\)$/u).fill("Work");
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  }
  await dialog.getByRole("heading", { name: `${loginLabel} connected`, exact: true }).waitFor();
}

const pageOptions = {
  ignoreHTTPSErrors: true,
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { width: 390, height: 844 },
} as const;

// Each scenario owns a Gateway and a fresh store; a previous login cannot supply :default.
function defineLeaveCase(entry: Entry, interruption: "reload" | "reconnect", name: string) {
  let fixture: LoginFixture;
  const browserArgs: string[] = [];
  const saved =
    entry === "unseeded"
      ? undefined
      : {
          type: "oauth",
          provider: loginProvider,
          access: randomUUID(),
          refresh: randomUUID(),
          expires: Date.now() + 86_400_000,
        };
  const checkSavedAccount = () => {
    if (!saved) {
      return;
    }
    const database = resolveOpenClawStateSqlitePath(fixture.instance.env);
    const store = loadPersistedAuthProfileStoreAtDatabasePath(database, "shared-state");
    expect(isDeepStrictEqual(store?.profiles[savedProfile], saved)).toBe(true);
  };
  const suite = createControlUiE2eSuite({
    name: `Provider sign-in survives leaving the tab: ${entry} ${interruption}`,
    startServerBeforeBrowser: true,
    browserLaunchOptions: { args: browserArgs },
    async startServer() {
      fixture = await startProviderBrowserLoginFixture({
        savedModelAccess: saved?.access,
        async bootstrap({ instance, startCandidate }) {
          if (saved) {
            await instance.state.writeAuthProfiles({
              version: 1,
              profiles: { [savedProfile]: saved },
            });
          }
          await startCandidate();
        },
      });
      browserArgs.push(
        `--host-resolver-rules=MAP files.proxy.test:443 127.0.0.1:${fixture.edgePort}`,
        "--no-proxy-server",
      );
      return { baseUrl: fixture.baseUrl, close: () => fixture.close() };
    },
  });
  suite.define(() => {
    it(
      name,
      async () => {
        const initial = saved ? [savedProfile] : [];
        const before = await expectAccountState(fixture, initial);
        checkSavedAccount();
        await suite.withPage(pageOptions, async ({ page }) => {
          const reconnect = Promise.withResolvers<void>();
          let gatewaySocket: WebSocketRoute | undefined;
          let holdReconnect = false;
          if (interruption === "reconnect") {
            const url = new URL(loginOrigin);
            url.protocol = "wss:";
            await page.routeWebSocket(`${url.origin}/**`, async (socket) => {
              if (holdReconnect) {
                await reconnect.promise;
              }
              gatewaySocket = socket.connectToServer();
            });
          }

          const { providerPage, writes } = await beginSignIn(
            page,
            fixture,
            entry,
            suite.artifactDir,
          );
          if (interruption === "reload") {
            await page.reload();
          } else {
            // Offline emulation can leave an established WebSocket open. Drop the
            // transport and hold its replacement until the wizard reports the loss.
            expect(gatewaySocket).toBeDefined();
            holdReconnect = true;
            try {
              await gatewaySocket!.close({ code: 3999, reason: "fixture browser link loss" });
              await page
                .getByRole("dialog")
                .getByText("Disconnected. Waiting to reconnect…", { exact: true })
                .waitFor();
            } finally {
              holdReconnect = false;
              reconnect.resolve();
            }
          }
          await waitForControlUiGatewayReady(page, 30_000);
          await finishSignIn(page, providerPage, entry);
          expect(writes.filter((method) => method !== "wizard.next")).toEqual(["models.authLogin"]);
          expect(fixture.requests.filter((endpoint) => endpoint === "/token")).toHaveLength(1);
          const after = await expectAccountState(fixture, [...initial, `${loginProvider}:default`]);
          checkSavedAccount();
          await fs.writeFile(
            path.join(suite.artifactDir, `${entry}-${interruption}-accounts.json`),
            JSON.stringify({ entry, interruption, agent: "main", before, after }),
          );
        });
      },
      120_000,
    );
  });
}

defineLeaveCase("unseeded", "reconnect", "finishes the first account sign-in after reconnecting");
defineLeaveCase(
  "manage",
  "reconnect",
  "adds an account from Manage and finishes sign-in after reconnecting",
);
defineLeaveCase(
  "manage",
  "reload",
  "adds an account from Manage and finishes sign-in after reload",
);
defineLeaveCase(
  "first-run",
  "reload",
  "adds an account from first-run Connect and finishes sign-in after reload",
);
