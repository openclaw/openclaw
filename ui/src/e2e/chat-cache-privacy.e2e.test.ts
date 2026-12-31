import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Saved chat isolation", trackBrowserContexts: true });
const saved = createControlUiSessionRow("agent:main:saved-alpha", "Private itinerary", 1);
const target = createControlUiSessionRow("agent:main:linked-topic", "Linked conversation", 2);
const history = "Private itinerary transcript";
const destination = "A new destination reply";
const transcript = (content: string) => ({
  messages: [{ role: "assistant", content, __openclaw: { id: content, seq: 1 } }],
});

function watchSavedContent([label, message]: [string, string]) {
  const seen = new Set<string>();
  const sample = (mutations: MutationRecord[] = []) => {
    const text = [
      document.body?.textContent,
      ...mutations.flatMap((m) => [
        m.oldValue,
        ...Array.from(m.removedNodes, (node) => node.textContent),
      ]),
    ];
    if (text.some((value) => value?.includes(message))) {
      seen.add("transcript");
    }
    if (document.querySelector("openclaw-app-sidebar")?.textContent?.includes(label)) {
      seen.add("sidebar");
    }
    if (document.querySelector(".chat-pane__session-title-text")?.textContent?.includes(label)) {
      seen.add("header");
    }
    if (document.title.includes(label) || /saved.alpha/iu.test(document.title)) {
      seen.add("title");
    }
  };
  new MutationObserver(sample).observe(document, {
    subtree: true,
    childList: true,
    characterDataOldValue: true,
  });
  const frame = () => {
    sample();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  Reflect.set(window, "savedContentSeen", () => Array.from(seen));
}

suite.define(() => {
  it.each([
    "unconfirmed",
    "offline",
    "signed out",
    "different account",
    "revoked",
    "session denied",
    "incoming link",
  ])("keeps saved content out of the first frame (%s)", async (state) => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page, context }) => {
        const gateway = await installMockGateway(page, {
          authMethod: "device-token",
          authMode: "token",
          deviceToken: "fixture-grant",
          presenceUsers: [{ id: "account-a", self: true }],
          sessions: [saved, target],
          sessionKey: saved.key,
          sessionTranscripts: {
            [saved.key]: transcript(history),
            [target.key]: transcript(destination),
          },
          heldMethods: ["connect"],
          subscriptionInitialHistory: false,
          awaitInitialRoster: false,
        });
        const url = (key: string) => controlUiSessionUrl(suite.server.baseUrl, key);
        const reply = page.locator(".chat-thread-inner").getByText(history, { exact: true });
        const sidebar = page.locator("openclaw-app-sidebar");
        await page.goto(url(saved.key));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await reply.waitFor();
        await sidebar.getByText(saved.label!, { exact: true }).first().waitFor();
        await page.locator('aside.sidebar[data-snapshot-saved="true"]').waitFor();
        const hello = await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.hello);
        await expect
          .poll(async () => {
            const { origins } = await context.storageState({ indexedDB: true });
            const stored = JSON.stringify(
              origins.map((origin) => ("indexedDB" in origin ? origin.indexedDB : null)),
            );
            return stored.includes(history) && stored.includes(saved.label!);
          })
          .toBe(true);
        await page.waitForFunction(() =>
          Object.keys(localStorage).some((key) =>
            key.startsWith("openclaw.control.bootRecord.v1:"),
          ),
        );
        const records = await page.evaluate(() =>
          Object.entries(localStorage).filter(
            ([key]) =>
              key.startsWith("openclaw.device.auth.v1:") ||
              key.startsWith("openclaw.control.bootRecord.v1:"),
          ),
        );
        const versions = records.map(([, raw]) => JSON.parse(raw).version);
        expect(versions).toHaveLength(2);
        expect(versions).toEqual(expect.arrayContaining([1, 2]));
        const markers: [string, string] = [saved.label!, history];
        await page.addInitScript(watchSavedContent, markers);
        const incoming = state === "incoming link";
        if (state === "offline") {
          await gateway.setOnline(false);
        }
        await page.goto(url(incoming ? target.key : saved.key), { waitUntil: "domcontentloaded" });
        const auth = state === "offline" ? null : await gateway.waitForRequest("connect");
        await sidebar.locator(".sidebar-footer-bar__home").waitFor();
        await page
          .locator(
            ".chat-pane__header, .chat-pane__connection-state, .loading-skeleton, .chat-conversation-loading",
          )
          .first()
          .waitFor({ state: "attached" });
        await twoFrames(page);
        const seen = () => page.evaluate(() => Reflect.get(window, "savedContentSeen")());
        expect(await seen()).toEqual([]);
        expect(await reply.count()).toBe(0);
        expect(
          await page.evaluate(
            (original) => original.every(([key, value]) => localStorage.getItem(key) === value),
            records,
          ),
        ).toBe(true);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        if (!auth) {
          expect(await gateway.getRequests("connect")).toEqual([]);
          return;
        }
        if (state === "revoked" || state === "signed out") {
          await gateway.rejectDeferred("connect", {
            code: "INVALID_REQUEST",
            message: "Sign-in revoked",
            details: {
              code: state === "revoked" ? "AUTH_DEVICE_TOKEN_STALE" : "AUTH_TOKEN_MISSING",
            },
          });
          await page.locator("openclaw-login-gate").waitFor();
          await twoFrames(page);
          expect(await seen()).toEqual([]);
        } else if (state === "different account" || state === "session denied") {
          await gateway.setSessionsListResponse({ sessions: [target] });
          const switched = state === "different account";
          if (switched) {
            const client = isRecord(auth.params) ? auth.params.client : null;
            if (!hello || !isRecord(client)) {
              throw new Error("Expected handshake");
            }
            await gateway.resolveDeferred("connect", {
              ...hello,
              auth: { ...hello.auth, recoveryScope: "second-scope" },
              snapshot: {
                ...hello.snapshot,
                presence: [
                  { instanceId: client.instanceId, reason: "connect", user: { id: "account-b" } },
                ],
              },
            });
          } else {
            await gateway.resolveDeferred("connect");
          }
          await page.locator(".session-route-not-found").waitFor();
          expect(
            await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id),
          ).toBe(switched ? "account-b" : "account-a");
          await sidebar.getByText(target.label!, { exact: true }).first().waitFor();
          expect(await seen()).toEqual([]);
        } else {
          await gateway.resolveDeferred("connect");
          if (incoming) {
            await page
              .locator(".chat-thread-inner")
              .getByText(destination, { exact: true })
              .waitFor();
            expect(await seen()).not.toContain("transcript");
            expect(await seen()).not.toContain("title");
            expect(await seen()).not.toContain("header");
          } else {
            await reply.waitFor();
            await sidebar.getByText(saved.label!, { exact: true }).first().waitFor();
          }
        }
      },
    );
  });
});
