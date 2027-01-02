import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { openChatTaskProgress } from "./chat-details.test-support.ts";
import { polledClipboard, twoFrames } from "./chat-presentation.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat privacy boundaries" });
const first = createControlUiSessionRow(
  "agent:main:chat:12345678-1111-4111-8111-111111111111",
  "Synthetic first title",
  1,
);
const second = createControlUiSessionRow(
  "agent:main:chat:87654321-2222-4222-8222-222222222222",
  "Synthetic second title",
  2,
);
const firstBody = "Synthetic first conversation body";
const secondBody = "Synthetic second conversation body";
const draft = "Synthetic private unsent draft";
const transcript = (content: string) => ({
  messages: [{ role: "assistant", content, __openclaw: { id: content, seq: 1 } }],
});

function watchPreviousContent(markers: { title: string; body: string; draft: string }) {
  const observed = new Set<string>();
  const check = (kind: string, value: string | null | undefined, marker: string) => {
    if (value?.includes(marker)) {
      observed.add(kind);
    }
  };
  const sample = () => {
    check("title", document.title, markers.title);
    for (const header of document.querySelectorAll(".chat-pane__session-title-text")) {
      check("title", header.textContent, markers.title);
    }
    for (const thread of document.querySelectorAll(".chat-thread")) {
      check("body", thread.textContent, markers.body);
    }
    for (const field of document.querySelectorAll<HTMLTextAreaElement>(
      ".agent-chat__composer-combobox textarea",
    )) {
      check("draft", field.value, markers.draft);
    }
  };
  const value = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  Object.defineProperty(HTMLTextAreaElement.prototype, "value", {
    ...value,
    set(next: string) {
      if (this.matches(".agent-chat__composer-combobox textarea")) {
        check("draft", next, markers.draft);
      }
      value.set!.call(this, next);
    },
  });
  const inspectNode = (node: Node) => {
    if (!(node instanceof Element)) {
      return;
    }
    for (const element of [node, ...node.querySelectorAll("*")]) {
      if (element.matches(".chat-pane__session-title-text")) {
        check("title", element.textContent, markers.title);
      } else if (element.matches(".chat-thread")) {
        check("body", element.textContent, markers.body);
      } else if (
        element instanceof HTMLTextAreaElement &&
        element.matches(".agent-chat__composer-combobox textarea")
      ) {
        check("draft", element.value, markers.draft);
      }
    }
  };
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
        inspectNode(node);
      }
      if (mutation.target.parentElement?.closest(".chat-thread")) {
        check("body", mutation.oldValue, markers.body);
      }
      if (mutation.target.parentElement?.closest(".chat-pane__session-title-text, title")) {
        check("title", mutation.oldValue, markers.title);
      }
    }
    sample();
  }).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
  });
  const frame = () => {
    sample();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  Reflect.set(window, "previousContentSeen", () => [...observed]);
}

async function seen(page: Page) {
  return page.evaluate(() => Reflect.get(window, "previousContentSeen")() as string[]);
}

const denial = "Synthetic access denied";
const progressStep = "Check opening times";
async function mountFirstChat(page: Page) {
  const gateway = await installMockGateway(page, {
    sessionKey: first.key,
    featureMethods: [...defaultControlUiFeatureMethods, "progressCard.get"],
    methodResponses: {
      "progressCard.get": {
        card: {
          sessionKey: first.key,
          revision: 1,
          updatedAt: 1,
          markdown: "Verify the sample itinerary",
          steps: [{ step: progressStep, status: "in_progress" }],
        },
      },
    },
    sessions: [first, second],
    sessionTranscripts: {
      [first.key]: transcript(firstBody),
      [second.key]: transcript(secondBody),
    },
    subscriptionInitialHistory: false,
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
  await page.getByText(firstBody, { exact: true }).waitFor({ state: "visible" });
  return gateway;
}

suite.define(() => {
  it.each(["different", "same", "newly cached", "line break"] as const)(
    "keeps unmatched startup edits out of a signed-in account (%s)",
    async (account) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page, context }) => {
          const gateway = await installMockGateway(page, {
            authMethod: "trusted-proxy",
            authMode: "trusted-proxy",
            presenceUsers: [{ id: "account-a", self: true }],
            sessionKey: first.key,
            sessions: [first],
            sessionTranscripts: { [first.key]: transcript(firstBody) },
            heldMethods: ["connect"],
            subscriptionInitialHistory: false,
            awaitInitialRoster: false,
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
          await gateway.waitForRequest("connect");
          await gateway.resolveDeferred("connect");
          await page.getByText(firstBody, { exact: true }).waitFor();
          const hello = await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.hello);
          expect(hello).toBeTruthy();

          await page.addInitScript(watchPreviousContent, { title: "", body: "", draft });
          await context.grantPermissions(["clipboard-read", "clipboard-write"], {
            origin: new URL(suite.server.baseUrl).origin,
          });
          await page.evaluate(() => navigator.clipboard.writeText("Clipboard control"));
          const hint = page.getByText("Copy before sign-in", { exact: true });
          const restored = account === "different" || account === "line break";
          if (restored) {
            await installControlUiMockBootstrapDocument(
              page,
              createControlUiMockBootstrapConfig({
                bootstrapPreferences: { profileId: "account-a", entries: {} },
              }),
            );
          }
          const entry =
            account === "newly cached"
              ? await holdModuleResponse(page, controlUiE2eBuiltModuleRequest("ui/src/main.ts"))
              : null;
          try {
            await page.goto(`${suite.server.baseUrl}chat/main/12345678`, {
              waitUntil: entry ? "commit" : "domcontentloaded",
            });
            await entry?.request;
            const boot = page.locator("#openclaw-boot-composer");
            if (!entry) {
              await page.locator(".lazy-view-state--route #openclaw-boot-composer").waitFor();
            }
            if (!entry) {
              await boot.fill("Browser-restored note");
              await page.goto(`${suite.server.baseUrl}favicon.svg`);
              await page.goBack({ waitUntil: "domcontentloaded" });
              await page.locator(".lazy-view-state--route #openclaw-boot-composer").waitFor();
              expect(await boot.inputValue()).toBe(restored ? "Browser-restored note" : "");
            }
            expect(await hint.isVisible()).toBe(false);
            if (account === "different") {
              await boot.press("End");
              await boot.pressSequentially(" edited");
              expect(await hint.isVisible()).toBe(true);
            }
            if (account === "line break") {
              await boot.press("ControlOrMeta+a");
              await boot.press("Shift+Enter");
              await boot.pressSequentially("New line");
              expect(await boot.inputValue()).toBe("\nNew line");
              expect(await hint.isVisible()).toBe(true);
            }
            await boot.fill(draft);
            expect(await hint.isVisible()).toBe(true);
            if (account === "newly cached") {
              expect(
                await page.evaluate(() =>
                  window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
                ),
              ).toBe(false);
              await boot.press("ControlOrMeta+z");
              expect(await boot.inputValue()).toBe("");
              expect(await hint.isVisible()).toBe(false);
              await boot.press("ControlOrMeta+Shift+z");
              expect(await boot.inputValue()).toBe(draft);
              expect(await hint.isVisible()).toBe(true);
              await boot.press("ControlOrMeta+a");
              await boot.press("ControlOrMeta+c");
              await polledClipboard(page).toBe(draft);
              await page.evaluate(() => navigator.clipboard.writeText("Clipboard control"));
            }
            await boot.press("Enter");
            expect(await boot.inputValue()).toBe(draft);
            if (entry) {
              const peer = await context.newPage();
              await peer.goto(`${suite.server.baseUrl}favicon.svg`);
              const previous = await peer.evaluate(() => {
                const key = Object.keys(localStorage).find((name) =>
                  name.startsWith("openclaw.control.bootRecord.v1:"),
                );
                if (!key) {
                  throw new Error("Expected the first account's saved sign-in");
                }
                const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
                if (!saved || typeof saved !== "object" || !("profileId" in saved)) {
                  throw new Error("Expected a saved account");
                }
                localStorage.setItem(
                  key,
                  JSON.stringify({
                    ...saved,
                    profileId: "account-b",
                    recoveryScope: "account-b-scope",
                  }),
                );
                return saved.profileId;
              });
              expect(previous).toBe("account-a");
              await peer.close();
            }
          } finally {
            entry?.release();
          }
          const auth = await gateway.waitForRequest("connect");
          if (entry) {
            const boot = page.locator(".lazy-view-state--route #openclaw-boot-composer");
            expect(await boot.inputValue()).toBe(draft);
            expect(await hint.isVisible()).toBe(true);
          }
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          await gateway.deferNext("sessions.resolve");
          const client = isRecord(auth.params) ? auth.params.client : null;
          if (!hello || !isRecord(client)) {
            throw new Error("Missing synthetic handshake");
          }
          const viewer = account === "same" ? "account-a" : "account-b";
          const switchedHello = {
            ...hello,
            auth:
              account === "same" ? hello.auth : { ...hello.auth, recoveryScope: "account-b-scope" },
            snapshot: {
              ...hello.snapshot,
              presence: [
                { instanceId: client.instanceId, reason: "connect", user: { id: viewer } },
              ],
            },
          };
          if (account !== "same") {
            await gateway.setMethodResponse("connect", switchedHello);
            await gateway.resolveDeferred("connect", switchedHello);
          } else {
            await gateway.resolveDeferred("connect");
          }
          await gateway.waitForRequest("sessions.resolve");
          await expect
            .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
            .toBe(viewer);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          expect(await hint.isVisible()).toBe(false);
          expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
          await gateway.resolveDeferred("sessions.resolve");
          await page.getByText(firstBody, { exact: true }).waitFor();
          const composer = page.locator(
            ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
          );
          await expect.poll(() => composer.isEditable()).toBe(true);
          await twoFrames(page);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          expect(await composer.inputValue()).toBe("");
          expect(await seen(page)).not.toContain("draft");
          const storage = JSON.stringify(await context.storageState({ indexedDB: true }));
          expect(storage).not.toContain(draft);
          expect(
            await page.evaluate(() =>
              JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
            ),
          ).not.toContain(draft);
          expect(await hint.isVisible()).toBe(false);
          expect(await page.getByRole("status").getByRole("button", { name: "Copy" }).count()).toBe(
            0,
          );
          await polledClipboard(page).toBe("Clipboard control");
          await page.reload({ waitUntil: "domcontentloaded" });
          const reconnect = await gateway.waitForRequest("connect");
          const reconnectClient = isRecord(reconnect.params) ? reconnect.params.client : null;
          if (!isRecord(reconnectClient)) {
            throw new Error("Missing synthetic reconnect");
          }
          await gateway.resolveDeferred("connect", {
            ...switchedHello,
            snapshot: {
              ...switchedHello.snapshot,
              presence: [
                {
                  instanceId: reconnectClient.instanceId,
                  reason: "connect",
                  user: { id: viewer },
                },
              ],
            },
          });
          await expect
            .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
            .toBe(viewer);
          await page.getByText(firstBody, { exact: true }).waitFor();
          await expect.poll(() => composer.inputValue()).toBe("");
          await twoFrames(page);
          expect(await seen(page)).not.toContain("draft");
          expect(await gateway.getRequests("chat.send")).toEqual([]);
        },
      );
    },
  );

  it("keeps fresh text copyable in the original editor until profile confirmation", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page, context }) => {
        const gateway = await installMockGateway(page, {
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          presenceUsers: [],
          sessionKey: first.key,
          sessions: [first],
          sessionTranscripts: { [first.key]: transcript(firstBody) },
          heldMethods: ["connect", "users.self"],
          subscriptionInitialHistory: false,
          awaitInitialRoster: false,
        });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: new URL(suite.server.baseUrl).origin,
        });
        await page.goto(suite.server.baseUrl + "chat/main/12345678", {
          waitUntil: "domcontentloaded",
        });
        await gateway.waitForRequest("connect");
        const boot = page.locator("#openclaw-boot-composer");
        const hint = page.getByText("Copy before sign-in", { exact: true });
        await boot.fill(draft);
        const original = await boot.elementHandle();
        expect(await hint.isVisible()).toBe(true);
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("users.self");
        await page.getByText(firstBody, { exact: true }).waitFor();
        await twoFrames(page);
        expect(await boot.isVisible()).toBe(true);
        expect(await boot.evaluate((current, initial) => current === initial, original)).toBe(true);
        expect(await boot.inputValue()).toBe(draft);
        expect(await hint.isVisible()).toBe(true);
        await boot.press("End");
        await boot.pressSequentially(" while waiting");
        await boot.press("ControlOrMeta+a");
        await boot.press("ControlOrMeta+c");
        await polledClipboard(page).toBe(draft + " while waiting");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred("users.self", {
          profile: { id: "account-b", displayName: "Next viewer", emails: [], updatedAt: 1 },
        });
        await expect
          .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
          .toBe("account-b");
        const editor = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
        );
        await editor.waitFor();
        expect(await editor.inputValue()).toBe("");
        expect(await boot.count()).toBe(0);
        expect(await hint.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(JSON.stringify(await context.storageState({ indexedDB: true }))).not.toContain(
          draft,
        );
        expect(
          await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage))),
        ).not.toContain(draft);
      },
    );
  });

  it("never paints the previous chat title, body or draft through an incoming link", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page, context }) => {
        const gateway = await installMockGateway(page, {
          authMethod: "device-token",
          authMode: "token",
          deviceToken: "synthetic-grant",
          presenceUsers: [{ id: "account-a", self: true }],
          sessionKey: first.key,
          sessions: [first, second],
          sessionTranscripts: {
            [first.key]: transcript(firstBody),
            [second.key]: transcript(secondBody),
          },
          heldMethods: ["connect"],
          subscriptionInitialHistory: false,
          awaitInitialRoster: false,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await page.getByText(firstBody, { exact: true }).waitFor();
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane.locator(".agent-chat__composer-combobox textarea").fill(draft);
        await waitForCommittedComposerDraft(page, `chat:v3:${first.key}\u0000agent:main`, draft, 0);
        await pane.evaluate(async (element) =>
          Reflect.get(element, "sessionSnapshotStore").flush(),
        );
        const cached = JSON.stringify(await context.storageState({ indexedDB: true }));
        expect(cached).toContain(firstBody);
        expect(cached).toContain(first.label);
        expect(cached).toContain(draft);
        await page.addInitScript(watchPreviousContent, {
          title: first.label!,
          body: firstBody,
          draft,
        });
        await page.goto(`${suite.server.baseUrl}chat/main/87654321`, {
          waitUntil: "domcontentloaded",
        });
        await gateway.waitForRequest("connect");
        await page
          .locator(".loading-skeleton, .chat-pane__connection-state, .chat-pane__header")
          .first()
          .waitFor({ state: "attached" });
        await twoFrames(page);
        expect(await seen(page)).toEqual([]);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.resolveDeferred("connect");
        await page.getByText(secondBody, { exact: true }).waitFor();
        const composer = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
        );
        await expect.poll(() => composer.isEditable()).toBe(true);
        expect(await composer.inputValue()).toBe("");
        await twoFrames(page);
        expect(await seen(page)).toEqual([]);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      },
    );
  });
  it("does not show stale transcript or roster while reconnect reads are held", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await mountFirstChat(page);
        const progress = await openChatTaskProgress(page);
        if ((await progress.getAttribute("open")) === null) {
          await progress.locator("summary").click();
        }
        await progress.locator(".task-progress-details__plan").getByText(progressStep).waitFor();
        await gateway.deferNext("progressCard.get", { sessionKey: first.key });
        const sidebar = page.locator("openclaw-app-sidebar");
        const oldRow = sidebar.locator(`[data-session-key="${first.key}"]`);
        await oldRow.waitFor({ state: "visible" });
        expect(await page.locator(".chat-pane__session-title-text").textContent()).toBe(
          first.label,
        );
        await gateway.setMethodDelay("sessions.describe", "forever");
        const startupAfter = await gateway.deferNext("chat.startup", {
          sessionKey: first.key,
        });
        const rosterAfter = await gateway.deferNext("sessions.list");
        await gateway.setOnline(false);
        await gateway.setSessionsListResponse({ sessions: [second] });
        await gateway.setOnline(true);
        await gateway.waitForRequest("chat.startup", {
          after: startupAfter,
          match: { sessionKey: first.key },
        });
        await gateway.waitForRequest("sessions.list", { after: rosterAfter });
        await twoFrames(page);
        expect(await page.getByText(progressStep).count()).toBe(0);
        const header = page.locator(".chat-pane-cache__pane--active .chat-pane__header");
        expect(await header.textContent()).not.toContain(first.label);
        expect(await page.title()).not.toContain(first.label);
        expect(await page.getByText(firstBody, { exact: true }).isVisible()).toBe(false);
        expect((await oldRow.textContent())?.trim()).toBe("chat:…1111");
        expect(await sidebar.textContent()).not.toContain(first.label);
        expect(await sidebar.textContent()).not.toContain(second.label);
        expect(
          await page
            .locator(
              ".loading-skeleton, .chat-pane__connection-state, .chat-thread :is(openclaw-panel-loading-skeleton, .lazy-view-state--loading)",
            )
            .count(),
        ).toBeGreaterThan(0);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.rejectDeferred(
          "chat.startup",
          { code: "FORBIDDEN", message: denial },
          { match: { sessionKey: first.key } },
        );
        await gateway.resolveDeferred("sessions.list");
        await page.getByText(denial, { exact: false }).first().waitFor();
        expect(await page.getByText(progressStep).count()).toBe(0);
        await sidebar.locator(`[data-session-key="${second.key}"]`).waitFor({ state: "visible" });
        expect(await sidebar.textContent()).not.toContain(first.label);
        expect(await header.textContent()).not.toContain(first.label);
        await sidebar
          .locator(`[data-session-key="${second.key}"] a.sidebar-recent-session__link`)
          .click();
        await page.getByText(secondBody, { exact: true }).waitFor({ state: "visible" });
        expect(await oldRow.isVisible()).toBe(false);
        expect(await header.textContent()).toContain(second.label);
        expect(await page.getByText(firstBody, { exact: true }).isVisible()).toBe(false);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      },
    );
  });

  it("removes a mounted transcript after access denial without affecting another chat", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await mountFirstChat(page);
        const after = await gateway.deferNext("chat.startup", { sessionKey: first.key });
        await gateway.setMethodDelay("sessions.describe", "forever");
        await gateway.setSessionsListResponse({ sessions: [second] });
        await gateway.setOnline(false);
        await gateway.setOnline(true);
        await gateway.waitForRequest("chat.startup", {
          after,
          match: { sessionKey: first.key },
        });
        await gateway.rejectDeferred(
          "chat.startup",
          { code: "FORBIDDEN", message: denial },
          { match: { sessionKey: first.key } },
        );
        await page.getByText(denial, { exact: false }).first().waitFor({ state: "visible" });
        expect(await page.locator(".chat-pane__header").textContent()).not.toContain(first.label);
        expect(await page.title()).not.toContain(first.label);
        expect(await page.getByText(firstBody, { exact: true }).isVisible()).toBe(false);
        await gateway.emitGatewayEvent("chat", {
          sessionKey: first.key,
          runId: "synthetic-denied-run",
          state: "delta",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic denied stream" }],
          },
        });
        await gateway.emitGatewayEvent("agent", {
          sessionKey: first.key,
          runId: "synthetic-denied-run",
          seq: 1,
          ts: 1000,
          stream: "tool",
          data: {
            phase: "result",
            toolCallId: "synthetic-tool",
            name: "read",
            result: { content: [{ type: "text", text: "Synthetic denied tool result" }] },
          },
        });
        await gateway.emitGatewayEvent("chat", {
          sessionKey: first.key,
          runId: "synthetic-denied-run",
          state: "error",
          errorMessage: "Synthetic denied run error",
        });
        await twoFrames(page);
        for (const text of [
          firstBody,
          "Synthetic denied stream",
          "Synthetic denied tool result",
          "Synthetic denied run error",
        ]) {
          expect(await page.getByText(text, { exact: true }).isVisible(), text).toBe(false);
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await page
          .locator(
            `openclaw-app-sidebar [data-session-key="${second.key}"] a.sidebar-recent-session__link`,
          )
          .click();
        await page.getByText(secondBody, { exact: true }).waitFor({ state: "visible" });
        expect(await page.getByText(firstBody, { exact: true }).isVisible()).toBe(false);
      },
    );
  });
});
