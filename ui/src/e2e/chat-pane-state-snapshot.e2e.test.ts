import { Buffer } from "node:buffer";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledGatewayUrl,
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Cached session state presentation" });

type SessionStatePaint = {
  archived: boolean;
  readOnly: boolean;
  parent: string | null;
  height: number;
};

async function seedBoundaryQueue(
  page: Parameters<typeof installMockGateway>[0],
  key: string,
  items: Array<{
    id: string;
    text: string;
    createdAt: number;
    orderKey?: number;
    routingSessionKey?: string;
    sessionId?: string | null;
    sendState: "waiting-idle" | "held";
  }>,
) {
  await page.addInitScript(
    ({ sessionKey, queue }) => {
      const gatewayOwner = `ws://${location.host}`;
      const recoveryScope = "e2e-recovery-scope";
      sessionStorage.setItem(
        `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(recoveryScope)}`,
        JSON.stringify({
          version: 4,
          gatewayOwner,
          recovery: {},
          sessions: {
            [`${sessionKey.toLowerCase()}\u0000agent:main`]: {
              updatedAt: Date.now(),
              queue: queue.map((item) => ({
                ...item,
                sessionKey: sessionKey.toLowerCase(),
                agentId: "main",
                storageScope: JSON.stringify([gatewayOwner, recoveryScope]),
                sendRunId: `${item.id}-run`,
                sendAttempts: 0,
              })),
            },
          },
        }),
      );
    },
    { sessionKey: key, queue: items },
  );
}

suite.define(() => {
  it.each(["archived", "read-only", "active", "deleted-parent"] as const)(
    "withholds saved history and restores %s controls after a current read",
    async (mode) => {
      await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
        const archived = mode === "archived" || mode === "deleted-parent";
        const parent = createControlUiSessionRow(
          "agent:main:chat:parent",
          "Previous conversation",
          1,
        );
        const session = createControlUiSessionRow(
          "agent:main:chat:archived",
          "Archived conversation",
          2,
          {
            archived,
            visibility: mode === "read-only" ? "read-only" : "shared",
            sharingRole: mode === "read-only" ? "viewer" : "owner",
            parentSessionKey: parent.key,
          },
        );
        const text = "Synthetic archived conversation content.";
        const current = "Current authorized conversation content.";
        const gateway = await installMockGateway(page, {
          sessionKey: session.key,
          subscriptionInitialHistory: false,
          sessions: [parent, session],
          historyMessages: [{ role: "assistant", content: text }],
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          deferredMethods: ["connect"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        const pane = page.locator(".chat-pane-cache__pane--active");
        const unarchive = pane.getByRole("button", { name: "Unarchive", exact: true });
        const breadcrumb = pane.locator(".chat-pane__parent-session");
        const appearance = () =>
          unarchive.evaluate((button) => {
            const style = getComputedStyle(button);
            return {
              opacity: style.opacity,
              cursor: style.cursor,
              height: button.getBoundingClientRect().height,
            };
          });
        await page.getByText(text, { exact: true }).waitFor();
        await expect.poll(() => breadcrumb.textContent()).toBe(parent.displayName);
        if (archived) {
          await unarchive.waitFor();
        } else if (mode === "read-only") {
          await pane
            .getByText("Only the session owner and members can act in this session.", {
              exact: true,
            })
            .waitFor();
        } else {
          await expect.poll(() => pane.locator("textarea").isEnabled()).toBe(true);
        }
        const liveAppearance = archived ? await appearance() : undefined;
        const flushSnapshot = () =>
          page.evaluate(async () => {
            await Reflect.get(
              document.querySelector(".chat-pane-cache__pane--active")!,
              "sessionSnapshotStore",
            ).flush();
          });
        await flushSnapshot();
        if (mode === "deleted-parent") {
          await gateway.setSessionsListResponse({ sessions: [session] });
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: parent.key,
            agentId: "main",
            sessionId: parent.sessionId,
            reason: "delete",
          });
          await expect.poll(() => breadcrumb.count()).toBe(0);
          await flushSnapshot();
        }
        await page.addInitScript(
          ({ saved, admitted }) => {
            const frames: SessionStatePaint[] = [];
            let sawSaved = false;
            let active = true;
            const sample = () => {
              if (!active) {
                return;
              }
              const cachedPane = document.querySelector(".chat-pane-cache__pane--active");
              const composer = cachedPane?.querySelector(".agent-chat__composer-shell");
              const transcript = cachedPane?.querySelector(".chat-thread")?.textContent;
              sawSaved ||= transcript?.includes(saved) === true;
              if (composer?.checkVisibility() && transcript?.includes(admitted)) {
                frames.push({
                  archived: Boolean(
                    cachedPane?.querySelector(".agent-chat__disabled-banner--replacement"),
                  ),
                  readOnly:
                    cachedPane?.textContent?.includes(
                      "Only the session owner and members can act in this session.",
                    ) === true,
                  parent:
                    cachedPane?.querySelector(".chat-pane__parent-session")?.textContent ?? null,
                  height: composer.getBoundingClientRect().height,
                });
              }
              requestAnimationFrame(sample);
            };
            Reflect.set(window, "cachedSessionStatePaints", () => {
              active = false;
              return { frames, sawSaved };
            });
            requestAnimationFrame(sample);
          },
          { saved: text, admitted: current },
        );
        await page.reload();
        await gateway.waitForRequest("connect");
        await page.locator(".loading-skeleton").first().waitFor();
        expect(await page.getByText(text, { exact: true }).count()).toBe(0);
        expect(await breadcrumb.count()).toBe(0);
        expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
        const match = { sessionKey: session.key };
        await gateway.deferNext("chat.startup", match);
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("chat.startup", { match });
        await pane.locator(".chat-thread .loading-skeleton").first().waitFor();
        expect(await page.getByText(text, { exact: true }).count()).toBe(0);
        expect(await page.getByText(current, { exact: true }).count()).toBe(0);
        await gateway.resolveDeferred(
          "chat.startup",
          {
            sessionId: session.sessionId,
            sessionInfo: session,
            messages: [{ role: "assistant", content: current }],
          },
          { match },
        );
        await pane.locator(".chat-thread-inner").getByText(current, { exact: true }).waitFor();
        const { frames: paints, sawSaved } = await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          return Reflect.get(window, "cachedSessionStatePaints")() as {
            frames: SessionStatePaint[];
            sawSaved: boolean;
          };
        });
        expect(sawSaved).toBe(false);
        expect(paints.length).toBeGreaterThan(0);
        expect(paints.every((paint) => paint.archived === archived)).toBe(true);
        expect(paints.every((paint) => paint.readOnly === (mode === "read-only"))).toBe(true);
        expect(
          paints.every((paint) =>
            mode === "deleted-parent" ? paint.parent === null : paint.parent === parent.displayName,
          ),
        ).toBe(true);
        expect(new Set(paints.map((paint) => paint.height)).size).toBe(1);
        expect(await unarchive.count()).toBe(archived ? 1 : 0);
        if (mode === "read-only") {
          expect(await pane.locator("textarea").isDisabled()).toBe(true);
          expect(
            await pane
              .getByText("Only the session owner and members can act in this session.", {
                exact: true,
              })
              .count(),
          ).toBe(1);
        }
        if (mode === "deleted-parent") {
          expect(await breadcrumb.count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          return;
        }
        expect(await breadcrumb.textContent()).toBe(parent.displayName);
        if (archived) {
          expect(await appearance()).toEqual(liveAppearance);
        }
        const after = await gateway.deferNext("connect");
        await gateway.setOnline(false);
        await pane.locator(".chat-thread .loading-skeleton").first().waitFor();
        expect(await pane.getByText(current, { exact: true }).count()).toBe(0);
        if (archived) {
          await browserExpect(unarchive).toBeDisabled();
          await page.screenshot({ path: `${suite.artifactDir}/archived-cached.png` });
          await unarchive.click({ force: true });
          await unarchive.press("Enter");
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
        const live = {
          ...session,
          archived: mode === "active",
          visibility: "shared" as const,
          sharingRole: "owner" as const,
          updatedAt: 3,
          parentSessionKey: undefined,
        };
        await gateway.setSessionsListResponse({ sessions: [live] });
        await gateway.setMethodResponse("sessions.describe", { session: live });
        await gateway.setOnline(true);
        await gateway.waitForRequest("connect", { after });
        await gateway.resolveDeferred("connect");
        await expect.poll(() => unarchive.count()).toBe(mode === "active" ? 1 : 0);
        await expect.poll(() => breadcrumb.count()).toBe(0);
        if (mode !== "active") {
          await expect.poll(() => pane.locator("textarea").isEnabled()).toBe(true);
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );
  it("keeps opaque Matrix replies and compaction in their own restored conversation", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const first = createControlUiSessionRow("agent:main:main:thread:$Ab", "First thread", 3);
      const second = createControlUiSessionRow("agent:main:main:thread:$ab", "Second thread", 2);
      const other = createControlUiSessionRow("agent:main:other", "Other conversation", 1);
      const message = (text: string, id: string, seq = 1) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        __openclaw: { id, seq },
      });
      const gateway = await installMockGateway(page, {
        sessionKey: first.key,
        sessions: [first, second, other],
        subscriptionInitialHistory: false,
        sessionTranscripts: {
          [first.key]: { messages: [message("Original first-thread reply", "first")] },
          [second.key]: { messages: [message("Original second-thread reply", "second")] },
          [other.key]: { messages: [message("Other conversation reply", "other")] },
        },
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        deferredMethods: ["connect"],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const compactionStatus = pane.locator(".chat-compaction-activity").getByRole("status");
      const expectReply = async (text: string) => {
        const reply = pane.locator(".chat-group.assistant .chat-text").filter({ hasText: text });
        await reply.waitFor();
        await browserExpect(reply).toHaveText(text);
      };
      await expectReply("Original first-thread reply");
      await navigateToControlUiSession(page, second.key);
      await expectReply("Original second-thread reply");
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-second-thread.png"),
        fullPage: true,
      });
      await navigateToControlUiSession(page, other.key);
      await expectReply("Other conversation reply");
      const secondFinal = message("New second-thread reply", "second-final", 2);
      const otherFinal = message("Other conversation event barrier", "other-final", 2);
      for (const method of ["chat.startup", "chat.history"]) {
        await gateway.setMethodResponse(method, {
          cases: [
            {
              match: { sessionKey: second.key },
              response: {
                sessionId: second.sessionId,
                sessionInfo: second,
                thinkingLevel: null,
                messages: [message("Original second-thread reply", "second"), secondFinal],
              },
            },
            {
              match: { sessionKey: other.key },
              response: {
                sessionId: other.sessionId,
                sessionInfo: other,
                thinkingLevel: null,
                messages: [message("Other conversation reply", "other"), otherFinal],
              },
            },
          ],
        });
      }
      await gateway.emitGatewayEvent("chat", {
        sessionKey: second.key,
        runId: "second-final",
        state: "final",
        message: secondFinal,
      });
      await gateway.emitGatewayEvent("chat", {
        sessionKey: other.key,
        runId: "other-final",
        state: "final",
        message: otherFinal,
      });
      await expectReply("Other conversation event barrier");
      await pane.evaluate(async (element) => {
        await Reflect.get(element, "sessionSnapshotStore").flush();
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      await gateway.waitForRequest("connect");
      expect(await gateway.getRequests("connect")).toHaveLength(1);
      await page.locator(".loading-skeleton").first().waitFor();
      expect(await page.getByText("Original first-thread reply", { exact: true }).count()).toBe(0);
      expect(await page.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
      const match = { sessionKey: first.key };
      await gateway.deferNext("chat.startup", match);
      await gateway.resolveDeferred("connect");
      await gateway.waitForRequest("chat.startup", { match });
      await pane.locator(".chat-thread .loading-skeleton").first().waitFor();
      expect(await pane.getByText("Original first-thread reply", { exact: true }).count()).toBe(0);
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      await gateway.resolveDeferred("chat.startup", undefined, { match });
      await expectReply("Original first-thread reply");
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-admitted-first-thread.png"),
        fullPage: true,
      });
      await expect
        .poll(async () => (await getInitialHistoryRequests(gateway, first.key)).length)
        .toBeGreaterThan(0);
      await navigateToControlUiSession(page, second.key);
      await expectReply("New second-thread reply");
      const operation = {
        sessionKey: second.key,
        agentId: "main",
        operationId: "second-compaction",
        operation: "compact",
        ts: Date.now(),
      };
      await gateway.emitGatewayEvent("session.operation", { ...operation, phase: "start" });
      await compactionStatus.filter({ hasText: /^Compacting$/ }).waitFor();
      await navigateToControlUiSession(page, other.key);
      await expectReply("Other conversation reply");
      expect(await compactionStatus.filter({ hasText: /^Compacting$/ }).count()).toBe(0);
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      await gateway.emitGatewayEvent("session.operation", {
        ...operation,
        phase: "end",
        completed: true,
      });
      await navigateToControlUiSession(page, second.key);
      await compactionStatus.filter({ hasText: /^Compacted context$/ }).waitFor();
      await navigateToControlUiSession(page, first.key);
      await expectReply("Original first-thread reply");
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      expect(await compactionStatus.filter({ hasText: /^Compacted context$/ }).count()).toBe(0);
      const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
      const freshInput = "Fresh first-thread request";
      const sentBefore = await gateway.deferNext("chat.send");
      await composer.fill(freshInput);
      await pane.getByRole("button", { name: "Send message", exact: true }).click();
      const sent = await gateway.waitForRequest("chat.send", { after: sentBefore });
      expect(sent.params).toMatchObject({
        sessionKey: first.key,
        sessionId: first.sessionId,
        message: freshInput,
      });
      const runId = (sent.params as { idempotencyKey?: unknown }).idempotencyKey;
      if (typeof runId !== "string") {
        throw new Error("Fresh send did not carry its idempotency key");
      }
      let acknowledgementPending = true;
      try {
        await navigateToControlUiSession(page, second.key);
        await expectReply("New second-thread reply");
        await composer.fill("Keep the sibling draft");
        await gateway.resolveDeferred("chat.send", { runId, status: "started" });
        acknowledgementPending = false;
        const acknowledgementBarrier = { ...operation, operationId: "after-send-ack" };
        await gateway.emitGatewayEvent("session.operation", {
          ...acknowledgementBarrier,
          phase: "start",
        });
        await compactionStatus.filter({ hasText: /^Compacting$/ }).waitFor();
        await browserExpect(composer).toHaveValue("Keep the sibling draft");
        expect(await pane.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0);
        expect(await pane.getByText(freshInput, { exact: true }).count()).toBe(0);
        const firstReply = message("Fresh first-thread answer", "first-fresh-answer", 3);
        const firstInput = {
          role: "user",
          content: [{ type: "text", text: freshInput }],
          __openclaw: { id: "first-fresh-input", seq: 2, idempotencyKey: runId, runId },
        };
        for (const method of ["chat.startup", "chat.history"]) {
          await gateway.setMethodResponse(method, {
            cases: [
              {
                match: { sessionKey: first.key },
                response: {
                  sessionId: first.sessionId,
                  sessionInfo: first,
                  thinkingLevel: null,
                  messages: [
                    message("Original first-thread reply", "first"),
                    firstInput,
                    firstReply,
                  ],
                },
              },
              {
                match: { sessionKey: second.key },
                response: {
                  sessionId: second.sessionId,
                  sessionInfo: second,
                  thinkingLevel: null,
                  messages: [message("Original second-thread reply", "second"), secondFinal],
                },
              },
              {
                match: { sessionKey: other.key },
                response: {
                  sessionId: other.sessionId,
                  sessionInfo: other,
                  thinkingLevel: null,
                  messages: [message("Other conversation reply", "other"), otherFinal],
                },
              },
            ],
          });
        }
        await gateway.emitGatewayEvent("chat", {
          sessionKey: first.key,
          runId,
          state: "final",
          message: firstReply,
        });
        await gateway.emitGatewayEvent("session.operation", {
          ...acknowledgementBarrier,
          phase: "end",
          completed: true,
        });
        await compactionStatus.filter({ hasText: /^Compacted context$/ }).waitFor();
        await browserExpect(composer).toHaveValue("Keep the sibling draft");
        expect(await pane.getByText("Fresh first-thread answer", { exact: true }).count()).toBe(0);
        expect(await pane.getByText(freshInput, { exact: true }).count()).toBe(0);
        await navigateToControlUiSession(page, first.key);
        await expectReply("Fresh first-thread answer");
        await browserExpect(
          pane.locator(".chat-group.user .chat-text").filter({ hasText: freshInput }),
        ).toHaveText(freshInput);
      } finally {
        if (acknowledgementPending) {
          await gateway.resolveDeferred("chat.send", { runId, status: "started" });
        }
      }
      const requests = (await getInitialHistoryRequests(gateway)).map(({ params }) => params.key);
      expect(requests).toContain(first.key);
      expect(requests).toContain(second.key);
      const build = await page.evaluate(async () => {
        const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
        if (!script) {
          throw new Error("Built UI entry is missing");
        }
        const bytes = await (await fetch(script.src)).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return {
          buildId: document.documentElement.getAttribute("data-openclaw-control-ui-build-id"),
          sourceCommit: Reflect.get(globalThis, "OPENCLAW_CONTROL_UI_BUILD_INFO")?.commit,
          dirty: Reflect.get(globalThis, "OPENCLAW_CONTROL_UI_BUILD_INFO")?.dirty,
          entry: new URL(script.src).pathname,
          sha256: Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        };
      });
      expect(build.buildId).toBeTruthy();
      await writeFile(
        join(suite.artifactDir, "matrix-live-identity.json"),
        JSON.stringify(
          {
            build,
            browser: page.context().browser()?.version(),
            requests,
            first: first.key,
            second: second.key,
            restoredBeforeReconnect: false,
            foregroundEventBarrier: "other-final",
            foreignFinalAbsent: true,
            foreignCompactionAbsent: true,
            freshSend: { sessionKey: first.key, runId, delayedAckSiblingUnchanged: true },
          },
          null,
          2,
        ),
      );
    });
  });
  it("holds an invalid saved destination without sending and explains the recovery", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const session = createControlUiSessionRow("agent:main:main:thread:$Ab", "Saved thread", 1);
      const gateway = await installMockGateway(page, {
        sessionKey: session.key,
        sessions: [session],
        historyMessages: [{ role: "assistant", content: "Review the saved message below." }],
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
      });
      await page.addInitScript(
        ({ key }) => {
          const seedMarker = "openclaw.e2e.invalid-destination-seeded";
          if (sessionStorage.getItem(seedMarker)) {
            return;
          }
          const gatewayOwner = `ws://${location.host}`;
          const recoveryScope = "e2e-recovery-scope";
          const storageKey = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(recoveryScope)}`;
          sessionStorage.setItem(
            storageKey,
            JSON.stringify({
              version: 4,
              gatewayOwner,
              recovery: {},
              sessions: {
                [`${key.toLowerCase()}\u0000agent:main`]: {
                  updatedAt: 1,
                  queue: [
                    {
                      id: "invalid-saved-destination",
                      text: "Review this saved message",
                      createdAt: 1,
                      sessionKey: key.toLowerCase(),
                      agentId: "other",
                      routingSessionKey: "agent:other:main:thread:$Ab",
                      storageScope: JSON.stringify([gatewayOwner, recoveryScope]),
                      sendState: "waiting-idle",
                      sendRunId: "invalid-destination-run",
                      sendAttempts: 0,
                    },
                  ],
                },
              },
            }),
          );
          sessionStorage.setItem(seedMarker, "1");
        },
        { key: session.key },
      );
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
      const queue = page
        .locator(".chat-pane-cache__pane--active .chat-queue__item")
        .filter({ hasText: "Review this saved message" });
      await queue
        .getByText(
          "The saved destination doesn’t match this queued message. Nothing was sent. Review or discard it.",
          { exact: true },
        )
        .waitFor();
      await browserExpect(
        queue.getByRole("button", { name: "Retry queued message", exact: true }),
      ).toBeVisible();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await readOutboxQueue(page)).toMatchObject([
        { id: "invalid-saved-destination", agentId: "other" },
      ]);
      await queue.getByRole("button", { name: "Retry queued message", exact: true }).click();
      // The invalid-destination retry settles before its first await. Cross the
      // click task's microtask checkpoint before checking the recorded non-send.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            queueMicrotask(resolve);
          }),
      );
      await browserExpect(queue.locator(".chat-queue__error-text")).toHaveText(
        "The saved destination doesn’t match this queued message. Nothing was sent. Review or discard it.",
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-invalid-destination.png"),
        fullPage: true,
      });
      await queue.getByRole("button", { name: "Remove queued message", exact: true }).click();
      await browserExpect(queue).toHaveCount(0);
      expect(await readOutboxQueue(page)).toEqual([]);
      await page.reload();
      await page
        .locator(".chat-pane-cache__pane--active")
        .getByRole("textbox", { name: "Chat composer", exact: true })
        .waitFor();
      await browserExpect(queue).toHaveCount(0);
      expect(await readOutboxQueue(page)).toEqual([]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
  it("keeps queued editing and steer actions with their recorded opaque thread", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const first = createControlUiSessionRow(
        "agent:main:main:thread:$Ab",
        "Queued first thread",
        2,
        {
          hasActiveRun: true,
          activeRunIds: ["first-existing-run"],
          status: "running",
        },
      );
      const second = createControlUiSessionRow(
        "agent:main:main:thread:$ab",
        "Queued second thread",
        1,
        {
          hasActiveRun: true,
          activeRunIds: ["second-existing-run"],
          status: "running",
        },
      );
      const gateway = await installMockGateway(page, {
        sessionKey: first.key,
        sessions: [first, second],
        sessionTranscripts: {
          [first.key]: { messages: [{ role: "assistant", content: "First thread is running." }] },
          [second.key]: { messages: [{ role: "assistant", content: "Second thread is running." }] },
        },
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        deferredMethods: ["chat.send"],
      });
      await seedBoundaryQueue(page, first.key, [
        {
          id: "queued-first-thread",
          text: "Keep first thread queued input",
          createdAt: 1,
          routingSessionKey: first.key,
          sessionId: first.sessionId,
          sendState: "waiting-idle",
        },
      ]);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      const pane = page.locator(".chat-pane-cache__pane--active");
      const row = pane.locator(".chat-queue__item");
      await row.filter({ hasText: "Keep first thread queued input" }).waitFor();
      const originalQueue = await readOutboxQueue(page);
      await navigateToControlUiSession(page, second.key);
      await pane.locator(".chat-text").filter({ hasText: "Second thread is running." }).waitFor();
      await browserExpect(row).toHaveCount(0);
      await pane.getByRole("textbox", { name: "Chat composer", exact: true }).press("Enter");
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            queueMicrotask(resolve);
          }),
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await readOutboxQueue(page)).toEqual(originalQueue);
      await navigateToControlUiSession(page, first.key);
      await row.filter({ hasText: "Keep first thread queued input" }).dblclick();
      await row.locator(".chat-queue__edit-input").fill("Edited first thread queued input");
      await row.locator(".chat-queue__edit-submit").click();
      await row.filter({ hasText: "Edited first thread queued input" }).waitFor();
      expect(await readOutboxQueue(page)).toEqual([
        expect.objectContaining({
          text: "Edited first thread queued input",
          routingSessionKey: first.key,
        }),
      ]);
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-queue-owner.png"),
        fullPage: true,
      });
      await row.getByRole("button", { name: "Steer queued message", exact: true }).click();
      const send = await gateway.waitForRequest("chat.send");
      let acknowledgementPending = true;
      try {
        expect(send.params).toMatchObject({
          sessionKey: first.key,
          sessionId: first.sessionId,
          message: "Edited first thread queued input",
        });
        await gateway.resolveDeferred("chat.send", {
          status: "started",
          runId: (send.params as { idempotencyKey: string }).idempotencyKey,
        });
        acknowledgementPending = false;
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      } finally {
        if (acknowledgementPending) {
          await gateway.resolveDeferred("chat.send", {
            status: "started",
            runId: (send.params as { idempotencyKey: string }).idempotencyKey,
          });
        }
      }
    });
  });
  it("reorders an opaque thread without rewriting its hidden sibling", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const first = createControlUiSessionRow(
        "agent:main:main:thread:$Ab",
        "Reorder first thread",
        2,
        {
          hasActiveRun: true,
          activeRunIds: ["first-running"],
          status: "running",
        },
      );
      const second = createControlUiSessionRow(
        "agent:main:main:thread:$ab",
        "Reorder second thread",
        1,
      );
      const gateway = await installMockGateway(page, {
        sessionKey: first.key,
        sessions: [first, second],
        sessionTranscripts: { [first.key]: { messages: [] }, [second.key]: { messages: [] } },
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
      });
      await seedBoundaryQueue(page, first.key, [
        {
          id: "reorder-first",
          text: "First thread older",
          createdAt: 1000,
          orderKey: 1000,
          routingSessionKey: first.key,
          sessionId: first.sessionId,
          sendState: "waiting-idle",
        },
        {
          id: "reorder-hidden",
          text: "Hidden second thread",
          createdAt: 1000,
          orderKey: 1000,
          routingSessionKey: second.key,
          sessionId: second.sessionId,
          sendState: "held",
        },
        {
          id: "reorder-last",
          text: "First thread newer",
          createdAt: 1000,
          orderKey: 1000,
          routingSessionKey: first.key,
          sessionId: first.sessionId,
          sendState: "waiting-idle",
        },
      ]);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      const pane = page.locator(".chat-pane-cache__pane--active");
      const rows = pane.locator(".chat-queue__item");
      await browserExpect(rows).toHaveCount(2);
      const hiddenBefore = (await readOutboxQueue(page)).find(
        (item) => item.id === "reorder-hidden",
      );
      expect(hiddenBefore).toBeDefined();
      await rows
        .filter({ hasText: "First thread newer" })
        .getByRole("button", { name: "Reorder queued message with the arrow keys", exact: true })
        .press("ArrowUp");
      await expect
        .poll(async () =>
          (await rows.allTextContents()).map((text) =>
            text.includes("newer") ? "newer" : "older",
          ),
        )
        .toEqual(["newer", "older"]);
      expect((await readOutboxQueue(page)).find((item) => item.id === "reorder-hidden")).toEqual(
        hiddenBefore,
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-queue-reorder.png"),
        fullPage: true,
      });
    });
  });
  it("attributes a legacy provider hold to its actual opaque thread", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const first = createControlUiSessionRow(
        "agent:main:main:thread:$Ab",
        "Review first thread",
        2,
        {
          providerReview: {
            id: "first-review",
            runId: "first-stopped",
            explanation: "Review the first thread before continuing.",
            continuationMessage: "Continue first thread only.",
            canContinue: true,
          },
        },
      );
      const second = createControlUiSessionRow(
        "agent:main:main:thread:$ab",
        "Unblocked second thread",
        1,
      );
      const gateway = await installMockGateway(page, {
        sessionKey: second.key,
        sessions: [first, second],
        sessionTranscripts: { [first.key]: { messages: [] }, [second.key]: { messages: [] } },
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
      });
      await seedBoundaryQueue(page, second.key, [
        {
          id: "review-legacy",
          text: "Legacy unknown destination",
          createdAt: 1,
          sendState: "waiting-idle",
        },
        {
          id: "review-first",
          text: "Recorded first destination",
          createdAt: 2,
          routingSessionKey: first.key,
          sessionId: first.sessionId,
          sendState: "waiting-idle",
        },
        {
          id: "review-second",
          text: "Recorded second destination",
          createdAt: 3,
          routingSessionKey: second.key,
          sessionId: second.sessionId,
          sendState: "waiting-idle",
        },
      ]);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, second.key));
      const pane = page.locator(".chat-pane-cache__pane--active");
      await pane
        .locator(".chat-queue__item")
        .filter({ hasText: "Recorded second destination" })
        .waitFor();
      await expect
        .poll(async () =>
          Object.fromEntries(
            (await readOutboxQueue(page)).map((item) => [item.id, item.sendState]),
          ),
        )
        .toEqual({
          "review-legacy": "held",
          "review-first": "held",
          "review-second": "waiting-idle",
        });
      await browserExpect(
        pane.locator(".chat-queue__item").filter({ hasText: "Recorded first destination" }),
      ).toHaveCount(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-provider-hold-owner.png"),
        fullPage: true,
      });
    });
  });
  it("preserves tagged stable user state while rebuilding obsolete snapshot projection", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const key = "agent:main:matrix:direct:@alice:example.org:thread:$ab";
      const session = createControlUiSessionRow(key, "Stable saved thread", 1);
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session],
        historyMessages: [{ role: "assistant", content: "Fresh upgraded history" }],
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        deferredMethods: ["connect", "chat.send"],
      });
      const freshHistory = page
        .locator(".chat-pane-cache__pane--active .chat-group.assistant .chat-text")
        .filter({ hasText: "Fresh upgraded history" });
      const expectFreshHistory = async () => {
        await freshHistory.waitFor();
        await browserExpect(freshHistory).toHaveText("Fresh upgraded history");
      };
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      await expectFreshHistory();
      await page.locator(".chat-pane-cache__pane--active").evaluate(async (pane) => {
        await Reflect.get(pane, "sessionSnapshotStore").flush();
      });
      // The old document must release its writers before synthetic tagged-writer records are installed.
      await page.route("**/stable-upgrade-seed", (route) =>
        route.fulfill({ contentType: "text/html", body: "Synthetic stable state seed" }),
      );
      await page.goto(new URL("stable-upgrade-seed", suite.server.baseUrl).href);
      const seed = await page.evaluate(
        async ({ key: sessionKey, sessionId, gatewayOwner, settingsKey }) => {
          const recoveryScope = "e2e-recovery-scope";
          const ownerKey = JSON.stringify([gatewayOwner, recoveryScope]);
          const scopeKey = `chat:v3:${sessionKey}\u0000agent:main`;
          const snapshotKey = `scope:${ownerKey}\u0000${sessionKey}`;
          const queueId = "stable-queued-input";
          const runId = "stable-queued-run";
          const tabId = "stable-outbox-tab";
          const payloadKey = JSON.stringify([
            gatewayOwner,
            recoveryScope,
            queueId,
            "stable-payload-id",
          ]);
          const now = Date.now();
          const blob = new Blob(["Stable attachment bytes"], { type: "text/plain" });
          const attachment = {
            blob,
            mimeType: "text/plain",
            fileName: "stable.txt",
            origin: "file",
          };
          const open = (name: string, version: number) =>
            new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open(name, version);
              request.addEventListener("success", () => resolve(request.result), { once: true });
              request.addEventListener(
                "error",
                () => reject(request.error ?? new Error("IndexedDB request failed")),
                { once: true },
              );
            });
          const complete = (transaction: IDBTransaction) =>
            new Promise<void>((resolve, reject) => {
              transaction.addEventListener("complete", () => resolve(), { once: true });
              const failed = () => reject(transaction.error ?? new Error("IndexedDB write failed"));
              transaction.addEventListener("abort", failed, { once: true });
              transaction.addEventListener("error", failed, { once: true });
            });
          // Source-conformant v2026.12.14 records; this fixture does not execute an old release binary.
          const database = await open("openclaw-control-ui", 2);
          try {
            const tx = database.transaction(["composerDrafts", "outboxPayloads"], "readwrite");
            const done = complete(tx);
            tx.objectStore("composerDrafts").put({
              key: JSON.stringify([gatewayOwner, recoveryScope, scopeKey]),
              ownerKey,
              gatewayOwner,
              recoveryScope,
              scopeKey,
              text: "Stable unsent draft",
              revision: 1,
              writeId: "stable-write",
              updatedAt: now,
              attachments: [attachment],
            });
            tx.objectStore("outboxPayloads").put({
              key: payloadKey,
              owner: { tabId, gatewayOwner, recoveryScope, queueId },
              bytes: blob.size,
              attachments: [attachment],
            });
            await done;
          } finally {
            database.close();
          }
          const snapshots = await open("openclaw-chat-snapshots", 8);
          try {
            const tx = snapshots.transaction(["snapshots", "snapshotMetadata"], "readwrite");
            const done = complete(tx);
            const record = {
              sessionKey: snapshotKey,
              projectionVersion: 19,
              savedAt: now,
              sessionId,
              snapshot: {
                sessionId,
                messages: [{ role: "assistant", content: "OLD V19 SENTINEL" }],
                pagination: { hasMore: false, completeSnapshot: true },
              },
            };
            tx.objectStore("snapshots").put(record);
            tx.objectStore("snapshotMetadata").put({
              sessionKey: snapshotKey,
              savedAt: now,
              weight: JSON.stringify(record).length,
              thumbnailCount: 0,
              thumbnailBytes: 0,
            });
            await done;
          } finally {
            snapshots.close();
          }
          sessionStorage.setItem("openclaw.control.outboxTab.v1", tabId);
          sessionStorage.setItem(
            `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(recoveryScope)}`,
            JSON.stringify({
              version: 4,
              gatewayOwner,
              recovery: {},
              sessions: {
                [`${sessionKey}\u0000agent:main`]: {
                  updatedAt: now,
                  queue: [
                    {
                      id: queueId,
                      text: "Stable queued input",
                      createdAt: now,
                      sessionKey,
                      agentId: "main",
                      sessionId,
                      sendRunId: runId,
                      sendAttempts: 1,
                      sendState: "waiting-reconnect",
                      storageScope: ownerKey,
                      attachments: [
                        {
                          id: "stable-attachment",
                          mimeType: "text/plain",
                          fileName: "stable.txt",
                          origin: "file",
                        },
                      ],
                      attachmentPayload: { key: payloadKey, recoveryScope, tabId },
                    },
                  ],
                },
              },
            }),
          );
          localStorage.setItem(
            settingsKey,
            JSON.stringify({
              ...JSON.parse(localStorage.getItem(settingsKey) ?? "{}"),
              themeMode: "light",
              fontUi: "geist",
              navWidth: 320,
            }),
          );
          return {
            snapshotKey,
            scopeKey,
            runId,
            payloadKey,
            controlDbVersion: 2,
            snapshotDbVersion: 8,
          };
        },
        {
          key,
          sessionId: session.sessionId,
          gatewayOwner: controlUiBundledGatewayUrl(suite.server.baseUrl),
          settingsKey: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
        },
      );
      await page.addInitScript(() => {
        let seen = false;
        const containsOldReply = (node: Node) =>
          node.textContent?.includes("OLD V19 SENTINEL") === true;
        new MutationObserver((records) => {
          seen ||= records.some((record) =>
            record.type === "characterData"
              ? containsOldReply(record.target)
              : [...record.addedNodes].some(containsOldReply),
          );
        }).observe(document, { childList: true, characterData: true, subtree: true });
        Reflect.set(window, "stableUpgradeSawOldReply", () => seen);
      });
      const readStableState = () =>
        page.evaluate(async ({ snapshotKey, scopeKey }) => {
          const open = (name: string) =>
            new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open(name);
              request.addEventListener("success", () => resolve(request.result), { once: true });
              request.addEventListener(
                "error",
                () => reject(request.error ?? new Error("IndexedDB request failed")),
                { once: true },
              );
            });
          const getAll = <T>(database: IDBDatabase, store: string) =>
            new Promise<T[]>((resolve, reject) => {
              const request = database.transaction(store).objectStore(store).getAll();
              request.addEventListener("success", () => resolve(request.result), { once: true });
              request.addEventListener(
                "error",
                () => reject(request.error ?? new Error("IndexedDB request failed")),
                { once: true },
              );
            });
          const db = await open("openclaw-control-ui");
          const snapshots = await open("openclaw-chat-snapshots");
          try {
            const drafts = await getAll<{
              scopeKey: string;
              text: string;
              attachments: { blob: Blob }[];
            }>(db, "composerDrafts");
            const draft = drafts.find((row) => row.scopeKey === scopeKey);
            const records = await getAll<{ sessionKey: string; projectionVersion: number }>(
              snapshots,
              "snapshots",
            );
            return {
              controlDbVersion: db.version,
              snapshotDbVersion: snapshots.version,
              draft: draft?.text,
              attachment: await draft?.attachments[0]?.blob.text(),
              oldProjectionPresent: records.some(
                (row) => row.sessionKey === snapshotKey && row.projectionVersion === 19,
              ),
            };
          } finally {
            db.close();
            snapshots.close();
          }
        }, seed);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await gateway.waitForRequest("connect");
      let connected = false;
      let acknowledged = false;
      try {
        await page.locator(".loading-skeleton").first().waitFor();
        expect(await freshHistory.count()).toBe(0);
        expect(await page.getByText("OLD V19 SENTINEL", { exact: true }).count()).toBe(0);
        expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
        expect(await readStableState()).toMatchObject({
          controlDbVersion: 2,
          snapshotDbVersion: 8,
          draft: "Stable unsent draft",
          attachment: "Stable attachment bytes",
        });
        expect(
          await evaluateControlUiContext(page, (app) => ({
            themeMode: app.theme.settings.themeMode,
            fontUi: app.theme.settings.fontUi,
            navWidth: app.theme.settings.navWidth,
          })),
        ).toEqual({ themeMode: "light", fontUi: "geist", navWidth: 320 });
        const saved = await readOutboxQueue(page);
        expect(saved).toHaveLength(1);
        expect(saved[0]!.routingSessionKey).toBeUndefined();
        await gateway.resolveDeferred("connect");
        connected = true;
        const request = await gateway.waitForRequest("chat.send");
        expect(request.params).toMatchObject({
          sessionKey: key,
          sessionId: session.sessionId,
          idempotencyKey: seed.runId,
          message: "Stable queued input",
          attachments: [
            {
              type: "file",
              mimeType: "text/plain",
              fileName: "stable.txt",
              content: Buffer.from("Stable attachment bytes").toString("base64"),
            },
          ],
        });
        await gateway.resolveDeferred("chat.send", {
          status: "ok",
          runId: seed.runId,
          messageSeq: 1,
        });
        acknowledged = true;
        await expect.poll(async () => (await readOutboxQueue(page)).length).toBe(0);
        await expectFreshHistory();
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane.evaluate(async (element) =>
          Reflect.get(element, "sessionSnapshotStore").flush(),
        );
        await expect.poll(async () => (await readStableState()).oldProjectionPresent).toBe(false);
        await browserExpect(
          pane.getByRole("textbox", { name: "Chat composer", exact: true }),
        ).toHaveValue("Stable unsent draft");
        await browserExpect(
          pane.getByRole("button", { name: "Remove stable.txt", exact: true }),
        ).toBeVisible();
        expect(await page.evaluate(() => Reflect.get(window, "stableUpgradeSawOldReply")())).toBe(
          false,
        );
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        expect(await readStableState()).toMatchObject({
          controlDbVersion: 2,
          snapshotDbVersion: 8,
          draft: "Stable unsent draft",
          attachment: "Stable attachment bytes",
        });
      } finally {
        if (!connected) {
          await gateway.resolveDeferred("connect");
        }
        if (!acknowledged && (await gateway.getRequests("chat.send")).length) {
          await gateway.resolveDeferred("chat.send", {
            status: "ok",
            runId: seed.runId,
            messageSeq: 1,
          });
        }
      }
    });
  });
});
