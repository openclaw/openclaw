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
  const exact = createControlUiSessionRow(
    "agent:main:chat:1a2b3c4d-7890-4abc-8abc-123456789012",
    "Shared itinerary",
    3,
  );

  it.each([
    "mounted denial",
    "withdrawn after restore",
    "withdrawn sidebar row",
    "replaced conversation",
    "unidentified writer",
    "unidentified same account",
  ])("checks current access before using saved content (%s)", async (scenario) => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          presenceUsers: [{ id: "account-a", self: true }],
          sessionKey: exact.key,
          sessions: [exact, saved, target],
          sessionTranscripts: {
            [exact.key]: transcript(history),
            [target.key]: transcript(destination),
          },
          heldMethods: ["connect"],
          methodResponses: {
            "chat.send": { __mockError: { code: "FORBIDDEN", message: "Synthetic rejection" } },
          },
          subscriptionInitialHistory: false,
          awaitInitialRoster: false,
        });
        const url = controlUiSessionUrl(suite.server.baseUrl, exact.key);
        await page.goto(url);
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        const pane = page.locator(".chat-pane-cache__pane--active");
        const sidebar = page.locator("openclaw-app-sidebar");
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        await pane.getByText(history, { exact: true }).waitFor();
        await sidebar.getByText(saved.label!, { exact: true }).first().waitFor();
        await sidebar.locator('aside[data-snapshot-saved="true"]').waitFor();
        await pane.evaluate(async (element) =>
          Reflect.get(element, "sessionSnapshotStore").flush(),
        );
        expect(await composer.inputValue()).toBe("");
        const hello = await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.hello);
        const draft = "Check this message before sending";
        const switching = scenario === "unidentified writer";
        const earlyInput = switching || scenario === "unidentified same account";
        const replaced = scenario === "replaced conversation";
        const current = replaced ? { ...exact, sessionId: "replacement-session" } : exact;
        const withdrawn = scenario === "withdrawn after restore";
        const denied = scenario === "mounted denial" || withdrawn;
        const markers: [string, string] = [denied ? exact.label! : saved.label!, history];
        await page.addInitScript(watchSavedContent, markers);
        await page.goto(earlyInput ? `${suite.server.baseUrl}chat/main/1a2b3c4d` : url, {
          waitUntil: "domcontentloaded",
        });
        const auth = await gateway.waitForRequest("connect");
        const seen = () => page.evaluate(() => Reflect.get(window, "savedContentSeen")());
        const sends = () => gateway.getRequests("chat.send");
        await sidebar.locator(".sidebar-footer-bar__home").waitFor();
        if (earlyInput) {
          const boot = page.locator("#openclaw-boot-composer");
          await boot.fill(draft);
          await boot.press("Enter");
          await gateway.deferNext("sessions.resolve");
        } else {
          await pane.locator(".chat-pane__connection-state").waitFor();
          expect(await pane.evaluate((element) => Reflect.get(element, "state").sessionKey)).toBe(
            exact.key,
          );
        }
        await twoFrames(page);
        expect(await seen()).toEqual([]);
        expect(await sends()).toHaveLength(0);
        await gateway.setMethodDelay("sessions.list", "forever");
        await gateway.setSessionsListResponse({ sessions: denied ? [target] : [current, target] });
        if (earlyInput) {
          const client = isRecord(auth.params) ? auth.params.client : null;
          if (!hello || !isRecord(client)) {
            throw new Error("Missing sign-in fixture");
          }
          await gateway.setMethodResponse("chat.startup", {
            ...transcript(destination),
            sessionId: exact.sessionId,
          });
          await gateway.resolveDeferred(
            "connect",
            switching
              ? {
                  ...hello,
                  auth: { ...hello.auth, recoveryScope: "second-scope" },
                  snapshot: {
                    ...hello.snapshot,
                    presence: [
                      {
                        instanceId: client.instanceId,
                        reason: "connect",
                        user: { id: "account-b" },
                      },
                    ],
                  },
                }
              : undefined,
          );
          await gateway.waitForRequest("sessions.resolve");
          expect(
            await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id),
          ).toBe(switching ? "account-b" : "account-a");
          expect(await sends()).toHaveLength(0);
          await gateway.resolveDeferred("sessions.resolve");
        } else {
          if (denied) {
            if (withdrawn) {
              await gateway.deferNext("sessions.describe", { key: exact.key });
            } else {
              await gateway.setMethodResponse("sessions.describe", { session: null });
            }
            await gateway.deferNext("sessions.messages.subscribe", { key: exact.key });
            for (const method of ["chat.startup", "chat.history"]) {
              await gateway.setMethodResponse(method, {
                __mockError: { code: "FORBIDDEN", message: "No access to this conversation" },
              });
            }
          } else {
            await gateway.deferNext("sessions.describe", { key: exact.key });
            await gateway.deferNext("chat.startup");
          }
          await gateway.resolveDeferred("connect");
          await gateway.waitForRequest("sessions.messages.subscribe", {
            match: { key: exact.key },
          });
          if (denied) {
            await twoFrames(page);
            expect(await seen()).toEqual([]);
            if (withdrawn) {
              await gateway.waitForRequest("sessions.describe", { match: { key: exact.key } });
              await gateway.resolveDeferred("sessions.describe", { session: exact });
              await pane.getByText(history, { exact: true }).waitFor();
              await expect.poll(() => page.title()).toContain(exact.label);
              await composer.fill(draft);
            }
            await gateway.rejectDeferred("sessions.messages.subscribe", {
              code: "FORBIDDEN",
              message: "No access to this conversation",
            });
            await page
              .getByText(/No access to this conversation/u)
              .first()
              .waitFor();
            if (withdrawn) {
              await twoFrames(page);
              expect(await pane.getByText(history, { exact: true }).count()).toBe(0);
              expect(await page.getByText(exact.label!, { exact: true }).count()).toBe(0);
              expect(await page.title()).not.toContain(exact.label);
              expect(await composer.inputValue()).toBe(draft);
              await page.evaluate(watchSavedContent, markers);
            }
          } else {
            await gateway.waitForRequest("sessions.describe", { match: { key: exact.key } });
            await gateway.waitForRequest("chat.startup");
            await twoFrames(page);
            expect(await seen()).toEqual([]);
            await gateway.resolveDeferred("sessions.describe", { session: current });
            await pane
              .locator(".chat-pane__session-title-text")
              .filter({ hasText: exact.label })
              .waitFor();
            if (!replaced) {
              await pane.getByText(history, { exact: true }).waitFor();
              expect(await seen()).toEqual(["transcript"]);
            } else {
              await twoFrames(page);
              expect(await seen()).toEqual([]);
            }
            await gateway.resolveDeferred("chat.startup", {
              ...transcript(destination),
              sessionId: current.sessionId,
            });
          }
        }
        if (!denied) {
          await pane.getByText(destination, { exact: true }).waitFor();
        }
        await twoFrames(page);
        expect(await sends()).toHaveLength(0);
        if (earlyInput) {
          expect(await composer.inputValue()).toBe(draft);
          expect(await composer.isEditable()).toBe(true);
        }
        if (scenario === "withdrawn sidebar row" || scenario === "unidentified same account") {
          expect(await seen()).not.toContain("sidebar");
        } else {
          expect(await seen()).toEqual([]);
        }
        await gateway.setMethodDelay("sessions.list", null);
        await sidebar.getByText(target.label!, { exact: true }).first().waitFor();
        expect(await seen()).not.toContain("sidebar");
        expect(await sends()).toHaveLength(0);
        if (scenario === "unidentified same account") {
          await composer.press("Enter");
          const request = await gateway.waitForRequest("chat.send");
          expect(request.params).toMatchObject({ sessionKey: exact.key, message: draft });
          expect(await sends()).toHaveLength(1);
        }
      },
    );
  });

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
