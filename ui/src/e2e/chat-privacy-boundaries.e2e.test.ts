import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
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

suite.define(() => {
  it.each(["different", "same"] as const)(
    "keeps an unidentified startup submission unsent for the %s account",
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
          await page.goto(`${suite.server.baseUrl}chat/main/12345678`, {
            waitUntil: "domcontentloaded",
          });
          const auth = await gateway.waitForRequest("connect");
          const boot = page.locator("#openclaw-boot-composer");
          await boot.fill(draft);
          await boot.press("Enter");
          expect(await boot.inputValue()).toBe(draft);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          await gateway.deferNext("sessions.resolve");
          const client = isRecord(auth.params) ? auth.params.client : null;
          if (!hello || !isRecord(client)) {
            throw new Error("Missing synthetic handshake");
          }
          const switchedHello = {
            ...hello,
            auth: { ...hello.auth, recoveryScope: "account-b-scope" },
            snapshot: {
              ...hello.snapshot,
              presence: [
                { instanceId: client.instanceId, reason: "connect", user: { id: "account-b" } },
              ],
            },
          };
          if (account === "different") {
            await gateway.setMethodResponse("connect", switchedHello);
            await gateway.resolveDeferred("connect", switchedHello);
          } else {
            await gateway.resolveDeferred("connect");
          }
          await gateway.waitForRequest("sessions.resolve");
          await expect
            .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
            .toBe(account === "different" ? "account-b" : "account-a");
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          await gateway.resolveDeferred("sessions.resolve");
          await page.getByText(firstBody, { exact: true }).waitFor();
          const composer = page.locator(
            ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
          );
          await expect.poll(() => composer.isEditable()).toBe(true);
          await twoFrames(page);
          await page.screenshot({ path: `${suite.artifactDir}/unidentified-${account}.png` });
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          if (account === "same") {
            expect(await composer.inputValue()).toBe(draft);
            await composer.fill(`${draft} edited`);
            expect(await gateway.getRequests("chat.send")).toEqual([]);
            return;
          }
          expect(await composer.inputValue()).toBe("");
          expect(await seen(page)).not.toContain("draft");
          const storage = JSON.stringify(await context.storageState({ indexedDB: true }));
          expect(storage).not.toContain(draft);
          expect(
            await page.evaluate(() =>
              JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
            ),
          ).not.toContain(draft);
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
                  user: { id: "account-b" },
                },
              ],
            },
          });
          await expect
            .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
            .toBe("account-b");
          await page.getByText(firstBody, { exact: true }).waitFor();
          await expect.poll(() => composer.inputValue()).toBe("");
          await twoFrames(page);
          expect(await seen(page)).not.toContain("draft");
          expect(await gateway.getRequests("chat.send")).toEqual([]);
        },
      );
    },
  );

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
});
