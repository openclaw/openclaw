import path from "node:path";
import { GATEWAY_SERVER_CAPS } from "@openclaw/gateway-protocol/frame-guards";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { pathForSession } from "../app-session-path-builder.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { recordControlUiE2eFailureFacts } from "../test-helpers/control-ui-e2e-diagnostics.ts";
import {
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";
import { polledClipboard } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

const suite = createControlUiE2eSuite({ name: "Snapshot route admission" });
const id = "b1c2cd3c-1234-4321-9876-123456789abc";
const sessionKey = `agent:main:chat:${id}`;
const transcript = "Saved conversation from the previous connection.";
const writerId = "route-writer";
const row = createControlUiSessionRow(sessionKey, "Snapshot conversation", 1);

const historyReply = {
  sessionId: row.sessionId,
  sessionInfo: row,
  messages: [{ role: "assistant", content: transcript }],
};
async function openCachedRoute(page: Page, mode?: "writer" | "prepared") {
  const bootstrapPreferences = mode === "writer" ? { profileId: writerId, entries: {} } : undefined;
  if (bootstrapPreferences) {
    await installControlUiMockBootstrapDocument(
      page,
      createControlUiMockBootstrapConfig({ bootstrapPreferences }),
    );
  }
  const gateway = await installMockGateway(page, {
    ...(bootstrapPreferences
      ? { bootstrapPreferences, presenceUsers: [{ id: writerId, self: true }] }
      : {}),
    ...(mode === "prepared"
      ? { connectCapabilities: [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] }
      : {}),
    subscriptionInitialHistory: false,
    sessionKey,
    authMethod: "trusted-proxy",
    authMode: "trusted-proxy",
    sessions: [],
    heldMethods: ["sessions.resolve", "chat.startup", "chat.send"],
    methodResponses: {
      "sessions.describe": { session: row },
      "sessions.resolve": { ok: true, ...row },
    },
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await gateway.waitForRequest("chat.startup");
  await gateway.resolveDeferred("chat.startup", historyReply);
  await page.getByText(transcript, { exact: true }).waitFor();
  await page.waitForFunction(() =>
    Object.keys(localStorage).some((key) => key.startsWith("openclaw.control.bootRecord.v1:")),
  );
  await page.evaluate(async () => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").flush();
  });
  return gateway;
}

async function expectRoutePending(page: Page, gateway: MockGatewayControls) {
  await gateway.waitForRequest("sessions.resolve");
  await page.locator(".lazy-view-state--route .loading-skeleton").waitFor();
  expect(await page.getByText(transcript, { exact: true }).count()).toBe(0);
  expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
}

async function expectHistoryPending(page: Page, gateway: MockGatewayControls, key = sessionKey) {
  const startup = await gateway.waitForRequest("chat.startup", { match: { sessionKey: key } });
  expect(startup.params).not.toHaveProperty("cursor");
  await page
    .locator(".chat-pane-cache__pane--active .chat-thread .lazy-view-state--loading")
    .waitFor();
  expect(await page.getByText(transcript, { exact: true }).count()).toBe(0);
}

async function typeStartupDraft(page: Page, draft: string) {
  await expect
    .poll(() => evaluateControlUiContext(page, (context) => context.gateway.snapshot.selfUser?.id))
    .toBe(writerId);
  const boot = page.locator(".lazy-view-state--route #openclaw-boot-composer");
  await boot.fill(draft);
  expect(await boot.inputValue()).toBe(draft);
  return boot;
}

suite.define(() => {
  it("keeps live metadata actions available while current history loads", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page, "prepared");
        const target = { agentId: "main", shortId: id.replaceAll("-", "") };
        await page.goto(new URL(`/chat/main/${target.shortId}`, suite.server.baseUrl).href);
        await expectRoutePending(page, gateway);
        expect((await gateway.waitForRequest("connect")).params).toMatchObject({
          modelCatalog: target,
        });
        await gateway.emitGatewayEvent("models.snapshot", {
          target,
          scope: { agentId: "main", sessionKey },
          catalog: { models: [] },
        });
        await expectHistoryPending(page, gateway);
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane
          .getByText("Snapshot conversation", { exact: true })
          .filter({ visible: true })
          .first()
          .waitFor();
        expect(new URL(page.url()).pathname).toBe(`/chat/main/${target.shortId}`);
        await pane.locator(".chat-header-session-menu__trigger").click();
        const rename = page.getByRole("menuitem", { name: "Rename…", exact: true });
        expect(await rename.isEnabled()).toBe(true);
        await rename.click();
        const name = pane.locator(".chat-pane__session-title-input");
        await name.fill("Renamed from live metadata");
        await name.press("Enter");
        const patch = await gateway.waitForRequest("sessions.patch");
        expect(patch.params).toMatchObject({
          key: sessionKey,
          expectedSessionId: row.sessionId,
          label: "Renamed from live metadata",
        });
        const send = pane.locator(".chat-send-btn--send");
        expect(await send.isDisabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("chat.startup", {
          ...historyReply,
          sessionInfo: { ...row, unread: true, sharingRole: "owner" },
        });
        await pane.getByText(transcript, { exact: true }).waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        await pane.locator(".chat-header-session-menu__trigger").click();
        expect(await rename.isEnabled()).toBe(true);
      },
    );
  });

  it("rejects stale route confirmation and preserves the draft across reconnect", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page, "writer");
        await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
        await expectRoutePending(page, gateway);
        const composer = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
        );
        await typeStartupDraft(page, "Keep this draft across route admission reconnect");
        const connects = (await gateway.getRequests("connect")).length;
        await gateway.deferNext("connect");
        await gateway.closeLatest(4000, "synthetic reconnect during route confirmation");
        await gateway.waitForRequest("connect", { after: connects });
        await gateway.resolveDeferred("sessions.resolve", {
          ok: true,
          ...row,
          key: `agent:other:chat:${id}`,
          agentId: "other",
        });
        expect(new URL(page.url()).pathname).toBe(`/chat/main/${id}`);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.setMethodResponse("sessions.resolve", { ok: true, ...row });
        await gateway.deferNext("sessions.resolve");
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("sessions.resolve", { after: 1 });
        await composer.waitFor({ state: "hidden" });
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
        await expectHistoryPending(page, gateway);
        await gateway.resolveDeferred("chat.startup", historyReply);
        await page.getByText(transcript, { exact: true }).waitFor();
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        expect(new URL(page.url()).pathname).toMatch(/^\/chat\/main\//);
        expect((await composer.inputValue()).trimEnd()).toBe(
          "Keep this draft across route admission reconnect",
        );
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await composer.press("Enter");
        const sent = await gateway.waitForRequest("chat.send");
        expect(sent.params).toMatchObject({
          sessionKey,
          message: "Keep this draft across route admission reconnect",
        });
      },
    );
  });

  it.each(["same", "missing"] as const)(
    "keeps restored input private until current %s route admission",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(page);
          await gateway.setOnline(false);
          await page.locator(".agent-chat__input--offline").waitFor();
          const message = "Restore this queued message only after route confirmation";
          await page.locator(".agent-chat__composer-combobox textarea").fill(message);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await page.locator(".chat-queue").getByText(message, { exact: true }).waitFor();
          const [queued] = await readOutboxQueue(page);
          expect(queued?.sendAttempts).toBe(0);
          expect(queued?.sendRunId).toBeTruthy();
          await page.goto(
            new URL(`/chat/main/${id.replaceAll("-", "")}`, suite.server.baseUrl).href,
          );
          await gateway.setOnline(true);
          await expectRoutePending(page, gateway);
          expect((await gateway.getRequests("sessions.resolve"))[0]?.params).toEqual({
            shortId: id.replaceAll("-", ""),
            agentId: "main",
            allowMissing: true,
          });
          const [restored] = await readOutboxQueue(page);
          expect(restored).toMatchObject({
            id: queued?.id,
            text: message,
            sendRunId: queued?.sendRunId,
            sendAttempts: 0,
          });
          const queueEntry = page.locator(".chat-queue").getByText(message, { exact: true });
          expect(await queueEntry.count()).toBe(0);
          const recovery = { sessionKey, limit: 1 };
          if (outcome === "same") {
            await gateway.deferNext("chat.history", recovery);
          }
          const resolution =
            outcome === "missing" ? { ok: false } : { ok: true, ...row, agentId: "main" };
          await gateway.setMethodResponse("sessions.resolve", resolution);
          await gateway.resolveDeferred("sessions.resolve", resolution);
          if (outcome === "missing") {
            await page.locator(".session-route-not-found").waitFor();
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            expect(await queueEntry.count()).toBe(0);
            expect((await readOutboxQueue(page))[0]).toMatchObject({
              id: queued?.id,
              text: message,
              sendRunId: queued?.sendRunId,
              sendAttempts: 0,
            });
            return;
          }
          await expectHistoryPending(page, gateway);
          await gateway.resolveDeferred("chat.startup", { messages: [], sessionInfo: row });
          await gateway.waitForRequest("chat.history", { match: recovery });
          await queueEntry.waitFor();
          expect((await readOutboxQueue(page))[0]?.sendRunId).toBe(queued?.sendRunId);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.resolveDeferred(
            "chat.history",
            { messages: [], sessionId: row.sessionId, sessionInfo: row },
            { match: recovery },
          );
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().routeReady === true,
          );
          const sent = await gateway.waitForRequest("chat.send");
          expect(sent.params).toMatchObject({
            sessionKey,
            message,
            idempotencyKey: queued?.sendRunId,
          });
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        },
      );
    },
  );

  it.each(["same", "deleted", "mismatch"] as const)(
    "withholds off-roster saved rows until the Gateway resolves a %s link",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(page);
          const reference = outcome === "same" ? id : id.replaceAll("-", "");
          await page.goto(new URL(`/chat/main/${reference}`, suite.server.baseUrl).href);
          await expectRoutePending(page, gateway);
          expect(new URL(page.url()).pathname).toBe(`/chat/main/${reference}`);
          if (captureUiProof) {
            await page.screenshot({ path: path.join(suite.artifactDir, `cached-${outcome}.png`) });
          }
          const destination =
            outcome === "mismatch"
              ? createControlUiSessionRow(
                  "agent:main:chat:98765432-1234-4321-9876-123456789abc",
                  row.displayName,
                  2,
                  { agentId: "main" },
                )
              : row;
          if (outcome === "mismatch") {
            await gateway.setMethodResponse("sessions.describe", { session: destination });
          }
          const resolution = outcome === "deleted" ? { ok: false } : { ok: true, ...destination };
          await gateway.setMethodResponse("sessions.resolve", resolution);
          const preReleasePathname = new URL(page.url()).pathname;
          await gateway.resolveDeferred("sessions.resolve", resolution);
          if (outcome === "deleted") {
            await page.locator(".session-route-not-found").waitFor();
            expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
            expect(await page.getByText(transcript, { exact: true }).count()).toBe(0);
          } else if (outcome === "mismatch") {
            const movedAgent = "main";
            const movedKey = destination.key;
            const targetPath = pathForSession(
              "chat",
              movedAgent,
              movedKey,
              new URL(suite.server.baseUrl).pathname,
              { displayName: destination.displayName },
            );
            const routeFacts = (url: URL) => ({
              expectedAgentPathMatches: url.pathname.startsWith(`/chat/${movedAgent}/`),
              expectedCanonicalPathMatches: url.pathname === targetPath,
              originalDashedIdPresent: url.pathname.includes(id),
              matchesPreReleasePath: url.pathname === preReleasePathname,
            });
            let urlChecksUpTo32 = 0;
            let lastUrlCheck: ReturnType<typeof routeFacts> | null = null;
            try {
              await page.waitForURL((url) => {
                urlChecksUpTo32 = Math.min(urlChecksUpTo32 + 1, 32);
                lastUrlCheck = routeFacts(url);
                return url.pathname === targetPath;
              });
            } catch (error) {
              recordControlUiE2eFailureFacts(page, {
                snapshotRoute: {
                  outcome,
                  resolutionReleaseReturned: true,
                  urlChecksUpTo32,
                  lastUrlCheck,
                  atFailure: routeFacts(new URL(page.url())),
                },
              });
              throw error;
            }
            const paneSelector = '.chat-pane-cache__pane--active[aria-hidden="false"]:not([inert])';
            await page.waitForFunction(
              ({ key, selector }) =>
                [...document.querySelectorAll(selector)].some(
                  (pane) =>
                    pane.checkVisibility({ visibilityProperty: true }) &&
                    Reflect.get(pane, "sessionKey") === key,
                ),
              { key: movedKey, selector: paneSelector },
            );
            await expectHistoryPending(page, gateway, movedKey);
            expect(await gateway.getRequests("chat.startup", { sessionKey })).toHaveLength(0);
            const liveText = "Current conversation at the resolved destination.";
            await gateway.resolveDeferred("chat.startup", {
              messages: [{ role: "assistant", content: liveText }],
              sessionId: destination.sessionId,
              sessionInfo: destination,
            });
            const pane = page.locator(paneSelector).filter({ visible: true });
            await pane.getByText(liveText, { exact: true }).waitFor();
            await pane.getByText(transcript, { exact: true }).waitFor({ state: "hidden" });
          } else {
            await expectHistoryPending(page, gateway);
            await gateway.resolveDeferred("chat.startup", historyReply);
            await page.getByText(transcript, { exact: true }).waitFor();
            await page.waitForFunction(
              () => window.openclawControlUi?.snapshot().routeReady === true,
            );
            expect(await gateway.getRequests("sessions.resolve")).toHaveLength(1);
          }
        },
      );
    },
  );

  it("keeps fresh link text copyable after a profile timeout without handing it to the next viewer", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page, context }) => {
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [row],
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          presenceUsers: [],
          deferredMethods: ["connect", "users.self"],
          awaitInitialRoster: false,
          sessionTranscripts: {
            [sessionKey]: { messages: [{ role: "assistant", content: "The chat is open." }] },
          },
        });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: new URL(suite.server.baseUrl).origin,
        });
        await page.goto(new URL(`/chat/main/${id.slice(0, 8)}`, suite.server.baseUrl).href);
        await gateway.waitForRequest("connect");
        const boot = page.locator("#openclaw-boot-composer");
        const hint = page.getByText("Copy before sign-in", { exact: true });
        const text = "Keep my note through sign-in";
        await page.locator(".lazy-view-state--route #openclaw-boot-composer").waitFor();
        await boot.fill(text);
        const original = await boot.elementHandle();
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("users.self");
        await page.getByText("The chat is open.", { exact: true }).waitFor();
        expect(await hint.isVisible()).toBe(true);
        await gateway.rejectDeferred("users.self", {
          code: "TIMEOUT",
          message: "Profile lookup timed out",
        });
        await expect
          .poll(() =>
            evaluateControlUiContext(
              page,
              ({ gateway: current }) => current.snapshot.selfProfileFailed,
            ),
          )
          .toBe(true);
        expect(await boot.isVisible()).toBe(true);
        expect(await boot.evaluate((node, first) => node === first, original)).toBe(true);
        expect(await hint.isVisible()).toBe(true);
        await boot.press("End");
        await boot.pressSequentially(" and copy it");
        await boot.press("ControlOrMeta+a");
        await boot.press("ControlOrMeta+c");
        await polledClipboard(page).toBe(text + " and copy it");
        await boot.press("Enter");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        const after = await gateway.deferNext("users.self");
        await gateway.emitGatewayEvent("sessions.changed", { reason: "profile-identity" });
        await gateway.waitForRequest("users.self", { after });
        await gateway.resolveDeferred("users.self", {
          profile: { id: "other-viewer", displayName: "Next viewer", emails: [], updatedAt: 1 },
        });
        await expect
          .poll(() =>
            evaluateControlUiContext(page, ({ gateway: current }) => current.snapshot.selfUser?.id),
          )
          .toBe("other-viewer");
        const editor = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
        );
        expect(await editor.inputValue()).toBe("");
        expect(await boot.count()).toBe(0);
        expect(await hint.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(JSON.stringify(await context.storageState({ indexedDB: true }))).not.toContain(text);
        expect(
          await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage))),
        ).not.toContain(text);
      },
    );
  });

  it("holds an early Enter until route authority settles, then sends it once", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openCachedRoute(page, "writer");
        await page.goto(new URL(`/chat/main/${id}`, suite.server.baseUrl).href);
        await expectRoutePending(page, gateway);
        const draft = "Keep this draft until the route is confirmed";
        const boot = await typeStartupDraft(page, draft);
        expect(await page.locator(".agent-chat__composer-combobox textarea").count()).toBe(0);
        await boot.press("Enter");
        expect(await boot.inputValue()).toBe(draft);
        expect(await boot.getAttribute("data-submit-queued")).toBe("");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        const resolution = { ok: true, ...row };
        await gateway.setMethodResponse("sessions.resolve", resolution);
        await gateway.resolveDeferred("sessions.resolve", resolution);
        await expectHistoryPending(page, gateway);
        const pane = page.locator(".chat-pane-cache__pane--active");
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        await pane.locator(".chat-queue").getByText(draft, { exact: true }).waitFor();
        expect(await pane.locator(".chat-send-btn--send").isDisabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("chat.startup", { messages: [], sessionInfo: row });
        await page.waitForFunction(() => {
          const active = document.querySelector(".chat-pane-cache__pane--active");
          return active && Reflect.get(active, "transcriptReady") === true;
        });
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().routeReady === true);
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          sessionKey,
          message: draft,
        });
        await expect.poll(() => composer.inputValue()).toBe("");
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      },
    );
  });
});
