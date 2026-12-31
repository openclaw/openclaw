import type { BrowserContext, Page } from "playwright";
import { expect, it } from "vitest";
import { createActiveSessionPlacement } from "../test-helpers/session-placement.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { waitForRequestCount } from "./new-session-page.scenario.test-support.ts";
import {
  controlUiSessionUrl,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  installMockGateway,
  pollCount,
  pollLocatorText,
  waitForCommittedChatRoute,
  waitForGatewayRecoveryScope,
} from "./new-session-page.test-support.ts";
import {
  cloudWorkspaceResponses,
  expectNoRequests,
  openCloudDraft,
} from "./new-session-startup-family.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const sessionKey = "agent:cloud:closed-tab-start";
const sessionId = `session:${sessionKey}`;
const message = "Keep this first message when the tab closes";
const recoveryPrefix = "openclaw.new-session.session-placement-recovery.v1:";
const placement = createActiveSessionPlacement({
  updatedAtMs: 2,
  stateChangedAtMs: 2,
  environmentId: "worker-closed-tab",
  workspaceBaseManifestRef: "manifest-closed-tab",
  remoteWorkspaceDir: "/workspace/closed-tab",
});

async function openTab(
  context: BrowserContext,
  active: boolean,
  deferredMethods = ["sessions.dispatch"],
) {
  const page = await context.newPage();
  const [row] = createdSessionListResult(sessionKey).sessions;
  const session = { ...row, sessionId, ...(active ? { placement } : {}) };
  const gateway = await installMockGateway(page, {
    defaultAgentId: "cloud",
    workspaceGit: true,
    deferredMethods,
    methodResponses: {
      ...cloudWorkspaceResponses(sessionKey),
      "sessions.describe": { session },
      "sessions.reclaim": { ok: true },
      "chat.send": { status: "started" },
    },
  });
  return { page, gateway };
}

async function startAndWaitForDispatch(context: BrowserContext) {
  const tab = await openTab(context, false);
  await openCloudDraft(tab.page, suite.server.baseUrl, tab.gateway);
  await tab.page.locator(".new-session-page__message").fill(message);
  await tab.page.getByRole("button", { name: "Start session", exact: true }).click();
  await tab.gateway.waitForRequest("sessions.dispatch");
  await waitForCommittedChatRoute(tab.page);
  return tab;
}

async function reopen(context: BrowserContext, active: boolean) {
  const tab = await openTab(context, active);
  await tab.page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await waitForGatewayRecoveryScope(tab.page);
  return tab;
}

function savedMessageIds(page: Page) {
  return page.evaluate(
    (prefix) =>
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => (JSON.parse(value) as { messageId: string }).messageId),
    recoveryPrefix,
  );
}

suite.define(() => {
  it("sends the first message once after the tab closes during setup", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const first = await startAndWaitForDispatch(context);
      const [messageId] = await savedMessageIds(first.page);
      expect(messageId).toBeTruthy();
      await expectNoRequests(first.gateway, "chat.send");
      await first.page.close();

      const tabs = await Promise.all([reopen(context, true), reopen(context, true)]);
      const sends = async () =>
        (await Promise.all(tabs.map((tab) => tab.gateway.getRequests("chat.send")))).flat();
      await expect.poll(async () => (await sends()).length).toBe(1);
      expect((await sends())[0]?.params).toMatchObject({
        sessionKey,
        sessionId,
        message,
        idempotencyKey: messageId,
      });
      await expect.poll(() => savedMessageIds(tabs[0].page)).toEqual([]);

      const later = await reopen(context, true);
      await waitForCommittedChatRoute(later.page);
      await expectNoRequests(later.gateway, "chat.send");
      expect(await sends()).toHaveLength(1);
      for (const tab of [...tabs, later]) {
        await expectNoRequests(tab.gateway, "sessions.create", "sessions.dispatch");
      }
    });
  });

  it("brings the message back in New Session when the tab closes before the session exists", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const first = await openTab(context, false, ["sessions.create"]);
      await openCloudDraft(first.page, suite.server.baseUrl, first.gateway);
      await first.page.locator(".new-session-page__message").fill(message);
      await first.page.getByRole("button", { name: "Start session", exact: true }).click();
      const created = await first.gateway.waitForRequest("sessions.create");
      const { key } = created.params as { key: string };
      const [messageId] = await savedMessageIds(first.page);
      await first.page.close();

      const idle = await reopen(context, true);
      await waitForCommittedChatRoute(idle.page);
      const { page, gateway } = await openTab(context, false);
      await page.goto(`${suite.server.baseUrl}new`);
      await expect
        .poll(() => page.locator(".new-session-page__message").inputValue())
        .toBe(message);
      await pollLocatorText(
        page.locator("#new-session-where-trigger .new-session-page__trigger-label"),
      ).toBe("aws");
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({ key });
      await gateway.waitForRequest("sessions.dispatch");
      await gateway.resolveDeferred("sessions.dispatch", { sessionId, placement });
      await waitForRequestCount(gateway, 1, "chat.send");
      expect((await gateway.getRequests("chat.send"))[0]?.params).toMatchObject({
        message,
        idempotencyKey: messageId,
      });
    });
  });

  it("keeps the text being typed in New Session when another tab closes during a start", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const typing = await openTab(context, false);
      await typing.page.goto(`${suite.server.baseUrl}new`);
      const composer = typing.page.locator(".new-session-page__message");
      await composer.fill("A newer draft");

      const closing = await openTab(context, false, ["sessions.create"]);
      await openCloudDraft(closing.page, suite.server.baseUrl, closing.gateway);
      await closing.page.locator(".new-session-page__message").fill(message);
      await closing.page.getByRole("button", { name: "Start session", exact: true }).click();
      await closing.gateway.waitForRequest("sessions.create");
      const saved = await savedMessageIds(closing.page);
      await closing.page.close();

      const connects = (await typing.gateway.getRequests("connect")).length;
      await typing.gateway.closeLatest(1001, "test reconnect");
      await waitForRequestCount(typing.gateway, connects + 1, "connect");
      await waitForGatewayRecoveryScope(typing.page);
      await typing.page.waitForTimeout(500);
      expect(await composer.inputValue()).toBe("A newer draft");
      expect(await savedMessageIds(typing.page)).toEqual(saved);
    });
  });

  it("keeps text typed while New Session is still looking for an interrupted start", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const first = await openTab(context, false, ["sessions.create"]);
      await openCloudDraft(first.page, suite.server.baseUrl, first.gateway);
      await first.page.locator(".new-session-page__message").fill(message);
      await first.page.getByRole("button", { name: "Start session", exact: true }).click();
      await first.gateway.waitForRequest("sessions.create");
      const saved = await savedMessageIds(first.page);
      await first.page.close();

      const { page } = await openTab(context, false);
      await page.addInitScript(() => {
        const request = navigator.locks.request.bind(navigator.locks) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        navigator.locks.request = (async (...args: unknown[]) => {
          if (String(args[0]).startsWith("openclaw.session-placement:")) {
            document.documentElement.dataset.placementLock = "waiting";
            await new Promise((resolve) => {
              setTimeout(resolve, 3_000);
            });
            document.documentElement.dataset.placementLock = "granted";
          }
          return request(...args);
        }) as typeof navigator.locks.request;
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await page.locator('html[data-placement-lock="waiting"]').waitFor();
      const composer = page.locator(".new-session-page__message");
      await composer.fill("A newer draft");
      await page.locator('html[data-placement-lock="granted"]').waitFor();
      await page.waitForTimeout(500);
      expect(await composer.inputValue()).toBe("A newer draft");
      expect(await savedMessageIds(page)).toEqual(saved);
    });
  });

  it("brings back an interrupted start while another tab is still creating its own", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const begin = async (text: string) => {
        const tab = await openTab(context, false, ["sessions.create"]);
        await openCloudDraft(tab.page, suite.server.baseUrl, tab.gateway);
        await tab.page.locator(".new-session-page__message").fill(text);
        await tab.page.getByRole("button", { name: "Start session", exact: true }).click();
        const created = await tab.gateway.waitForRequest("sessions.create");
        return { ...tab, text, key: (created.params as { key: string }).key };
      };
      const starts = [await begin("First start"), await begin("Second start")].toSorted((a, b) =>
        a.key.localeCompare(b.key),
      );
      await starts[1]!.page.close();

      const { page } = await openTab(context, false);
      await page.goto(`${suite.server.baseUrl}new`);
      await expect
        .poll(() => page.locator(".new-session-page__message").inputValue())
        .toBe(starts[1]!.text);
    });
  });

  it("hands a start that failed in an unrelated tab to the open chat", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const first = await startAndWaitForDispatch(context);
      const [messageId] = await savedMessageIds(first.page);
      await first.page.close();
      const unrelated = await openTab(context, false);
      await unrelated.page.goto(`${suite.server.baseUrl}new`);
      await unrelated.gateway.waitForRequest("sessions.describe");
      const { page, gateway } = await reopen(context, false);
      await waitForCommittedChatRoute(page);

      const reason = "session placement could not be verified";
      const turn = page.locator(".chat-group.user", { hasText: message });
      await pollLocatorText(turn.locator(".chat-send-status")).toContain("Not sent");
      await pollLocatorText(page.getByRole("alert").filter({ hasText: reason })).toContain(reason);
      await expectNoRequests(gateway, "sessions.dispatch", "chat.send");

      await turn.getByRole("button", { name: "Retry queued message" }).click();
      await gateway.waitForRequest("sessions.dispatch");
      await gateway.resolveDeferred("sessions.dispatch", { sessionId, placement });
      await waitForRequestCount(gateway, 1, "chat.send");
      expect((await gateway.getRequests("chat.send"))[0]?.params).toMatchObject({
        message,
        idempotencyKey: messageId,
      });
      await expect.poll(() => savedMessageIds(page)).toEqual([]);
      await expectNoRequests(unrelated.gateway, "chat.send");
    });
  });

  it("leaves a running start to the tab that owns it", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const owner = await startAndWaitForDispatch(context);
      const other = await reopen(context, true);
      await waitForCommittedChatRoute(other.page);

      const followUp = "Follow-up from the other tab";
      const composer = other.page.locator(".agent-chat__composer-combobox textarea");
      await composer.fill(followUp);
      await composer.press("Enter");
      await other.page.getByText(followUp, { exact: true }).waitFor();
      await expectNoRequests(other.gateway, "chat.send", "sessions.dispatch", "sessions.reclaim");

      await owner.gateway.resolveDeferred("sessions.dispatch", { sessionId, placement });
      await waitForRequestCount(owner.gateway, 1, "chat.send");
      await expect.poll(() => savedMessageIds(other.page)).toEqual([]);
      await waitForRequestCount(other.gateway, 1, "chat.send");
      expect((await other.gateway.getRequests("chat.send"))[0]?.params).toMatchObject({
        message: followUp,
      });
      await expectNoRequests(other.gateway, "sessions.dispatch", "sessions.reclaim");
      expect(await owner.gateway.getRequests("sessions.dispatch")).toHaveLength(1);
    });
  });

  it.each([
    { start: "a refused setup", reason: "cloud profile was removed", refused: true },
    { start: "an hours-old start", reason: "more than an hour ago", refused: false },
  ])("shows $start as not sent after reopening and retries it once", async (scenario) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      const { reason, refused } = scenario;
      const first = await startAndWaitForDispatch(context);
      const [messageId] = await savedMessageIds(first.page);
      if (refused) {
        await first.gateway.rejectDeferred("sessions.dispatch", {
          code: "INVALID_REQUEST",
          message: reason,
        });
        await pollLocatorText(first.page.getByRole("alert").filter({ hasText: reason })).toContain(
          reason,
        );
      } else {
        await first.page.evaluate((prefix) => {
          const key = Object.keys(localStorage).find((name) => name.startsWith(prefix))!;
          const row = JSON.parse(localStorage.getItem(key)!) as { savedAt: number };
          row.savedAt -= 2 * 60 * 60 * 1_000;
          localStorage.setItem(key, JSON.stringify(row));
        }, recoveryPrefix);
      }
      await first.page.close();
      const elsewhere = await openTab(context, false);
      await elsewhere.page.goto(`${suite.server.baseUrl}new`);
      await waitForGatewayRecoveryScope(elsewhere.page);
      await elsewhere.page.waitForTimeout(500);

      const { page, gateway } = await reopen(context, false);
      const turn = page.locator(".chat-group.user", { hasText: message });
      await pollLocatorText(turn.locator(".chat-send-status")).toContain("Not sent");
      await pollLocatorText(page.getByRole("alert").filter({ hasText: reason })).toContain(reason);
      await expectNoRequests(gateway, "sessions.dispatch", "chat.send");

      await turn.getByRole("button", { name: "Retry queued message" }).click();
      await gateway.waitForRequest("sessions.dispatch");
      await gateway.resolveDeferred("sessions.dispatch", { sessionId, placement });
      await waitForRequestCount(gateway, 1, "chat.send");
      expect((await gateway.getRequests("chat.send"))[0]?.params).toMatchObject({
        message,
        idempotencyKey: messageId,
      });
      expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(1);
      await pollCount(turn).toBe(1);
      await expect.poll(() => savedMessageIds(page)).toEqual([]);
    });
  });

  it("still starts the session when permanent storage is full", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ context }) => {
      await context.addInitScript((prefix) => {
        const setItem = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")
          ?.value as Storage["setItem"];
        Storage.prototype.setItem = function (key: string, value: string) {
          if (this === localStorage && key.startsWith(prefix)) {
            throw new DOMException("full", "QuotaExceededError");
          }
          setItem.call(this, key, value);
        };
      }, recoveryPrefix);
      const { page, gateway } = await startAndWaitForDispatch(context);
      expect(await savedMessageIds(page)).toEqual([]);
      await gateway.resolveDeferred("sessions.dispatch", { sessionId, placement });
      await waitForRequestCount(gateway, 1, "chat.send");
    });
  });
});
