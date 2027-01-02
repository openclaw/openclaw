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
import { polledClipboard, twoFrames } from "./chat-presentation.test-support.ts";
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
const moved = createControlUiSessionRow(`agent:other:chat:${id}`, "Live snapshot conversation", 2, {
  agentId: "other",
});

async function openCachedRoute(
  page: Page,
  mode?: "writer" | "prepared" | "identity" | "prepared-identity",
) {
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
    ...(mode === "prepared" || mode === "prepared-identity"
      ? { connectCapabilities: [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] }
      : {}),
    ...(mode === "identity" || mode === "prepared-identity"
      ? { presenceUsers: [], deferredMethods: ["users.self"] }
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
  if (mode === "identity" || mode === "prepared-identity") {
    await gateway.waitForRequest("users.self");
    await gateway.resolveDeferred("users.self");
  }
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
  it.each(["identity", "conflict"] as const)(
    "retries a null prepared confirmation after %s",
    async (change) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(
            page,
            change === "identity" ? "prepared-identity" : "prepared",
          );
          const target = { agentId: "main", shortId: id.replaceAll("-", "") };
          await page.goto(new URL(`/chat/main/${target.shortId}`, suite.server.baseUrl).href);
          await expectRoutePending(page, gateway);
          await gateway.emitGatewayEvent("models.snapshot", {
            target,
            scope: { agentId: "main", sessionKey },
            catalog: { models: [] },
          });
          await expectHistoryPending(page, gateway);
          await gateway.resolveDeferred("chat.startup", historyReply);
          await page.getByText(transcript, { exact: true }).waitFor();
          if (change === "identity") {
            await gateway.waitForRequest("users.self");
            await gateway.resolveDeferred("users.self", {
              profile: {
                id: "profile-1",
                displayName: "Confirmed viewer",
                emails: [],
                updatedAt: 1,
              },
            });
            await expect
              .poll(() => evaluateControlUiContext(page, (c) => c.gateway.snapshot.selfUser?.id))
              .toBe("profile-1");
          }
          const pane = page.locator(".chat-pane-cache__pane--active");
          const editor = pane.locator(".agent-chat__composer-combobox textarea");
          const text = "Sent after current confirmation";
          await editor.fill(text);
          await editor.press("Enter");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.resolveDeferred("sessions.resolve", {
            ok: true,
            ...row,
            ...(change === "conflict"
              ? { key: "agent:main:chat:87654321-1234-4321-9876-123456789abc" }
              : {}),
          });
          const retry = page.getByRole("button", { name: "Retry", exact: true });
          await retry.waitFor();
          expect(await editor.inputValue()).toBe(text);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          const after = await gateway.deferNext("sessions.resolve");
          await retry.click();
          await gateway.waitForRequest("sessions.resolve", { after });
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
          await pane.getByText(transcript, { exact: true }).waitFor();
          await expect.poll(() => gateway.getRequests("chat.send")).toHaveLength(1);
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            sessionKey,
            message: text,
          });
          await expect.poll(() => editor.inputValue()).toBe("");
        },
      );
    },
  );

  it("releases a literal conversation send after the first connection", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [row],
          subscriptionInitialHistory: false,
          heldMethods: ["connect", "chat.startup", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await gateway.waitForRequest("connect");
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane.waitFor();
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("chat.startup");
        await gateway.resolveDeferred("chat.startup", historyReply);
        await pane.getByText(transcript, { exact: true }).waitFor();
        const editor = pane.locator(".agent-chat__composer-combobox textarea");
        const text = "A message on the literal route";
        await editor.fill(text);
        await editor.press("Enter");
        await expect.poll(() => gateway.getRequests("chat.send")).toHaveLength(1);
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          sessionKey,
          message: text,
        });
      },
    );
  });

  it.each(["confirmed", "reconnected"] as const)(
    "keeps live metadata actions available while the short link is %s",
    async (timing) => {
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
          expect(await pane.locator(".chat-send-btn--send").isDisabled()).toBe(true);
          expect(await pane.getByText(transcript, { exact: true }).count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.resolveDeferred("chat.startup", {
            ...historyReply,
            sessionInfo: { ...row, unread: true, sharingRole: "owner" },
          });
          await pane.getByText(transcript, { exact: true }).waitFor();
          const editor = pane.locator(".agent-chat__composer-combobox textarea");
          const text = "Wait for route confirmation";
          await editor.fill(text);
          await editor.press("Enter");
          await twoFrames(page);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await editor.inputValue()).toBe(text);
          expect(await pane.locator(".agent-chat__input--submit-queued").count()).toBe(1);
          if (timing === "reconnected") {
            const connectAfter = await gateway.deferNext("connect");
            await gateway.closeLatest(4000, "synthetic reconnect while resolving a prepared route");
            await gateway.waitForRequest("connect", { after: connectAfter });
            await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
            const after = await gateway.deferNext("sessions.resolve");
            await gateway.resolveDeferred("connect");
            await gateway.waitForRequest("sessions.resolve", { after });
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          }
          await gateway.resolveDeferred("sessions.resolve", { ok: true, ...row });
          await expect.poll(() => gateway.getRequests("chat.send")).toHaveLength(1);
          const sent = await gateway.waitForRequest("chat.send");
          expect(sent.params).toMatchObject({ sessionKey, message: text });
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await expect.poll(() => editor.inputValue()).toBe("");
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().routeReady === true,
          );
          await pane.locator(".chat-header-session-menu__trigger").click();
          expect(await rename.isEnabled()).toBe(true);
        },
      );
    },
  );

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

  it.each([
    "same",
    "deleted",
    "moved",
    "background",
    "identity",
    "reconnect",
    "reload",
    "storage-failure",
    "attempted",
  ] as const)(
    "holds a restored outbox across reload until %s route confirmation",
    async (outcome) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await openCachedRoute(
            page,
            outcome === "identity" ? "identity" : undefined,
          );
          await gateway.setOnline(false);
          await page.locator(".agent-chat__input--offline").waitFor();
          const message = "Restore this queued message only after route confirmation";
          await page.locator(".agent-chat__composer-combobox textarea").fill(message);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await page.locator(".chat-queue").getByText(message, { exact: true }).waitFor();
          const [queued] = await readOutboxQueue(page);
          expect(queued?.sendAttempts).toBe(0);
          expect(queued?.sendRunId).toBeTruthy();
          if (outcome === "attempted") {
            await page.addInitScript((runId) => {
              for (const key of Object.keys(sessionStorage).filter((k) =>
                k.startsWith("openclaw.control.chatComposer.v4:"),
              )) {
                const data = JSON.parse(sessionStorage.getItem(key)!);
                let changed = false;
                for (const session of Object.values(data.sessions) as Array<{
                  queue?: Array<Record<string, unknown>>;
                }>) {
                  const entry = session.queue?.find((item) => item.sendRunId === runId);
                  if (entry) {
                    Object.assign(entry, {
                      sendState: "sending",
                      sendAttempts: 0,
                      sendRequestStartedAtMs: 1234,
                    });
                    changed = true;
                  }
                }
                if (changed) {
                  sessionStorage.setItem(key, JSON.stringify(data));
                }
              }
            }, queued!.sendRunId);
          }
          const requestedAgent = outcome === "background" ? "other" : "main";
          await page.goto(new URL(`/chat/${requestedAgent}/${id}`, suite.server.baseUrl).href);
          await gateway.setOnline(true);
          await expectRoutePending(page, gateway);
          const [restored] = await readOutboxQueue(page);
          expect(restored).toMatchObject({
            text: message,
            sendRunId: queued?.sendRunId,
            sendAttempts: 0,
          });
          const queueEntry = page.locator(".chat-queue").getByText(message, { exact: true });
          expect(await queueEntry.count()).toBe(0);
          const recovery = { sessionKey, limit: 1 };
          const redirected = [
            "moved",
            "identity",
            "reconnect",
            "reload",
            "storage-failure",
          ].includes(outcome);
          const waitsForRecovery = outcome === "same" || outcome === "background";
          if (waitsForRecovery) {
            await gateway.deferNext("chat.history", recovery);
          }
          await gateway.setMethodResponse("chat.history", {
            messages: [],
            sessionId: row.sessionId,
            sessionInfo: row,
          });
          const destination = {
            ...row,
            key: `agent:other:chat:${id}`,
            agentId: "other",
            sessionId: outcome === "background" ? "independent-session" : row.sessionId,
          };
          const resolution =
            outcome === "deleted"
              ? { ok: false }
              : { ok: true, ...(outcome === "same" ? row : destination) };
          if (outcome === "identity") {
            await gateway.waitForRequest("users.self");
            await gateway.resolveDeferred("users.self");
            await expect
              .poll(() =>
                evaluateControlUiContext(page, (c) => c.gateway.snapshot.selfUser !== undefined),
              )
              .toBe(true);
          }
          if (outcome === "storage-failure") {
            await page.evaluate(() => {
              const previous = Storage.prototype.setItem;
              Reflect.set(window, "restoreQueueWrite", () => {
                Storage.prototype.setItem = previous;
              });
              Storage.prototype.setItem = function (key, value) {
                if (
                  this === sessionStorage &&
                  key.startsWith("openclaw.control.chatComposer.v4:")
                ) {
                  throw new DOMException("Synthetic unavailable storage", "QuotaExceededError");
                }
                return previous.call(this, key, value);
              };
            });
          }
          await gateway.setMethodResponse("sessions.resolve", resolution);
          await gateway.resolveDeferred("sessions.resolve", resolution);
          if (outcome === "storage-failure") {
            const failure = page.getByText("Chat outbox storage is unavailable. Try again.", {
              exact: true,
            });
            await page.getByText("Show details", { exact: true }).click();
            await failure.waitFor();
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            expect((await readOutboxQueue(page))[0]).toMatchObject({
              text: message,
              sendRunId: queued?.sendRunId,
              sendAttempts: 0,
            });
            await page.evaluate(() => Reflect.get(window, "restoreQueueWrite")());
            await page.getByRole("button", { name: "Retry", exact: true }).click();
          }

          if (outcome === "deleted") {
            await page.locator(".session-route-not-found").waitFor();
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            return;
          }
          const target = outcome === "same" ? row : destination;
          if (outcome !== "same") {
            await page.waitForURL((url) => url.pathname.startsWith("/chat/other/"));
          }
          await expectHistoryPending(page, gateway, target.key);
          const retained = {
            sessionKey,
            sessionId: row.sessionId,
            text: message,
            sendRunId: queued?.sendRunId,
            sendAttempts: 0,
            sendState: "failed",
            sendError: expect.stringContaining("Review this message"),
          };
          if (redirected) {
            await expect.poll(async () => (await readOutboxQueue(page))[0]).toMatchObject(retained);
            expect(await gateway.getRequests("chat.history", recovery)).toHaveLength(0);
          }
          if (outcome === "reconnect") {
            const after = await gateway.deferNext("connect");
            await gateway.closeLatest(4000, "synthetic reconnect after moved link");
            await gateway.waitForRequest("connect", { after });
            await gateway.resolveDeferred("connect");
          } else if (outcome === "reload") {
            await page.reload();
            await gateway.waitForRequest("sessions.resolve");
            await gateway.setMethodResponse("chat.history", {
              messages: [],
              sessionId: row.sessionId,
              sessionInfo: row,
            });
            await gateway.resolveDeferred("sessions.resolve", resolution);
          }
          if (outcome === "same") {
            await gateway.resolveDeferred("chat.startup", { messages: [], sessionInfo: row });
            await queueEntry.waitFor();
          }
          if (waitsForRecovery) {
            await gateway.waitForRequest("chat.history", { match: recovery });
            expect((await readOutboxQueue(page))[0]?.sendRunId).toBe(queued?.sendRunId);
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            await gateway.resolveDeferred("chat.history", undefined, { match: recovery });
          }
          if (outcome !== "same") {
            await gateway.waitForRequest("chat.startup", {
              match: { sessionKey: destination.key },
            });
            await gateway.resolveDeferred("chat.startup", {
              sessionId: destination.sessionId,
              sessionInfo: destination,
              messages: [{ role: "assistant", content: "Conversation at the new address" }],
            });
            await page.getByText("Conversation at the new address", { exact: true }).waitFor();
            expect(await queueEntry.count()).toBe(0);
          }
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().routeReady === true,
          );
          if (redirected) {
            expect((await readOutboxQueue(page))[0]).toMatchObject(retained);
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            expect(await gateway.getRequests("chat.history", recovery)).toHaveLength(0);
            return;
          }
          await expect.poll(() => gateway.getRequests("chat.send")).toHaveLength(1);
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

  it.each(["same", "deleted", "moved", "mismatch"] as const)(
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
              : outcome === "moved"
                ? moved
                : row;
          if (outcome === "moved" || outcome === "mismatch") {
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
          } else if (outcome === "moved" || outcome === "mismatch") {
            const movedAgent = outcome === "moved" ? "other" : "main";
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
            if (outcome === "moved") {
              await pane
                .getByText("Live snapshot conversation", { exact: true })
                .filter({ visible: true })
                .first()
                .waitFor();
            }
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
