import path from "node:path";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import type { ChatQueueItem } from "../lib/chat/chat-types.ts";
import type { ChatPageHost } from "../pages/chat/chat-state-host.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiBundledGatewayUrl,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e-session-urls.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  createChatFlowE2eSuite,
  controlUiSessionUrl,
  expectRequestCountStable,
  installMockGateway,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { seedLegacyComposerDraft } from "./chat-outbox-legacy-draft.test-support.ts";
import {
  outboxPayloadFile as file,
  outboxPayloadHistory as history,
  outboxPageOptions,
  outboxAttachment,
  outboxButton as button,
  expectOutboxPayload,
  outboxPaneFor as paneFor,
  outboxComposerFor as composerFor,
  countOutboxPayloads as payloadCount,
  stageOutboxAttachment as stage,
} from "./chat-outbox-payloads.test-support.ts";
import {
  controlUiE2eBuiltModuleRequest,
  failControlUiModuleForDocuments,
} from "./control-ui-built-module.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const retainedText = "Mock Gateway: retained v3 Blob submission";
const retargetedText = "Mock Gateway: retargeted v3 Blob submission";
const upgradeText = "Mock Gateway: upgrade this inline queue";
const originalBytes = file.buffer.toString("base64");
const suite = createChatFlowE2eSuite();
type Gateway = Awaited<ReturnType<typeof installMockGateway>>;

async function restoreInput(page: Page, gateway: Gateway, text: string, destination: RegExp) {
  const notice = paneFor(page).locator(".chat-outbox-recovery");
  const row = notice.locator(".chat-outbox-recovery-row").filter({
    has: page.getByText(text, { exact: true }),
  });
  await row.waitFor();
  await expectRequestCountStable(gateway, "chat.send", 0);
  await button(row, "Restore").click();
  const dialog = page.locator("openclaw-modal-dialog");
  await dialog.getByText(destination).waitFor();
  await button(dialog, "Restore").click();
}

async function readQueue(page: Page): Promise<ChatQueueItem[]> {
  return paneFor(page).evaluate((element) => {
    const { state } = element as HTMLElement & { state: ChatPageHost };
    const account = state.client?.recoveryScope ?? state.client?.offlineRecoveryScope;
    if (!account) {
      throw new Error("Expected the retained composer account");
    }
    const gatewayOwner = state.settings.gatewayUrl.trim() || "default";
    const key = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(account)}`;
    const store = JSON.parse(sessionStorage.getItem(key) ?? '{"sessions":{}}') as {
      sessions: Record<string, { queue?: ChatQueueItem[] }>;
    };
    return Object.values(store.sessions).flatMap((session) => session.queue ?? []);
  });
}

suite.define(() => {
  it("retains saved recovery and the composer when its rows chunk fails, then recovers its actions", () =>
    suite.withPage({ ...outboxPageOptions, locale: "en-US" }, async ({ page }) => {
      const gateway = await installMockGateway(page, { historyMessages: history });
      await page.route("**/recovery-chunk-seed", (route) =>
        route.fulfill({ contentType: "text/html", body: "Synthetic recovery chunk fixture" }),
      );
      await page.goto(`${suite.server.baseUrl}recovery-chunk-seed`);
      await page.evaluate((gatewayOwner) => {
        sessionStorage.setItem(
          `openclaw.control.chatComposer.v2:${encodeURIComponent(gatewayOwner)}`,
          JSON.stringify({
            version: 2,
            gatewayOwner,
            sessions: {
              "global\u0000agent:main": {
                draft: "Saved input survives a missing recovery view",
                draftRevision: 1,
                updatedAt: 1,
              },
            },
          }),
        );
      }, controlUiBundledGatewayUrl(suite.server.baseUrl));
      const failure = await failControlUiModuleForDocuments(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/chat-outbox-recovery-content.tsx"),
      );
      let available = false;
      await page.route("**/*", async (route) => {
        if (route.request().headers()["x-openclaw-reachability-probe"] === "1" && !available) {
          await route.fulfill({ status: 503 });
          return;
        }
        await route.fallback();
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
      await waitForControlUiGatewayReady(page);
      const pane = paneFor(page);
      const composer = composerFor(page);
      const recovery = pane.locator(".chat-outbox-recovery");
      const error = recovery.locator(".lazy-view-error");
      await error.waitFor();
      expect(await error.textContent()).toContain("Failed to fetch dynamically imported module");
      expect(failure.documentCount()).toBe(1);
      await composer.fill("Keep editing while recovery is unavailable");
      await waitForCommittedComposerDraft(
        page,
        "chat:v3:agent:main:main\u0000agent:main",
        "Keep editing while recovery is unavailable",
        0,
      );
      expect(
        await page.evaluate((gatewayOwner) => {
          const prefix = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}`;
          return Object.keys(sessionStorage)
            .filter((key) => key.startsWith(prefix))
            .some((key) =>
              sessionStorage.getItem(key)?.includes("Saved input survives a missing recovery view"),
            );
        }, controlUiBundledGatewayUrl(suite.server.baseUrl)),
      ).toBe(true);
      await expectRequestCountStable(gateway, "chat.send", 0);
      const reloaded = page.waitForEvent("domcontentloaded");
      await error.locator(".lazy-view-error__action").click();
      available = true;
      await reloaded;
      await waitForControlUiGatewayReady(page);
      const row = recovery.locator(".chat-outbox-recovery-row", {
        hasText: "Saved input survives a missing recovery view",
      });
      await row.waitFor();
      expect(failure.documentCount()).toBe(2);
      expect(await error.count()).toBe(0);
      expect(await composer.inputValue()).toBe("Keep editing while recovery is unavailable");
      await button(row, "Delete").click();
      const dialog = page.locator("openclaw-modal-dialog");
      await dialog
        .getByText("Saved input survives a missing recovery view", { exact: true })
        .waitFor();
      await button(dialog, "Delete").click();
      await row.waitFor({ state: "detached" });
      expect(await composer.inputValue()).toBe("Keep editing while recovery is unavailable");
      await expectRequestCountStable(gateway, "chat.send", 0);
    }));

  it("preserves qualified and global v3 Blobs through migration, reload, explicit retries and independent retirement", () =>
    suite.withPage({ ...outboxPageOptions, locale: "en-US" }, async ({ page }) => {
      const pane = paneFor(page);
      const destinations = [
        {
          sessionKey: "agent:main:topic",
          legacySessionKey: "agent:main:topic",
          text: retainedText,
        },
        { sessionKey: "agent:main:main", legacySessionKey: "global", text: retargetedText },
      ];
      const gateway = await installMockGateway(page, {
        sessionKey: destinations[0]!.sessionKey,
        sessions: destinations.map(({ sessionKey }) => ({
          key: sessionKey,
          kind: "direct",
          updatedAt: 1,
          hasActiveRun: false,
          activeRunIds: [],
        })),
        historyMessages: history,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, destinations[0]!.sessionKey));
      await waitForControlUiGatewayReady(page);
      await pane.getByText("Mock Gateway: payload lifecycle proof.", { exact: true }).waitFor();
      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      const inputs = [];
      for (const [index, destination] of destinations.entries()) {
        if (index > 0) {
          await navigateToControlUiSession(page, destination.sessionKey);
        }
        const draftScope = `chat:v3:${destination.sessionKey}\u0000agent:main`;
        await stage(page, destination.text);
        await waitForCommittedComposerDraft(page, draftScope, destination.text, [file.name]);
        await button(pane, "Send message").click();
        await expect.poll(async () => (await readQueue(page)).length).toBe(index + 1);
        const original = (await readQueue(page)).find((item) => item.text === destination.text);
        assert(original, "Each composer must independently admit its own input");
        const reference = original.attachmentPayload;
        assert(reference, "Admission must own the Blob before migration");
        inputs.push({ ...destination, original, reference });
        await waitForCommittedComposerDraft(page, draftScope, null, 0);
      }
      const [topic, global] = inputs;
      assert(topic && global);
      expect(topic.original.id).not.toBe(global.original.id);
      expect(topic.reference.key).not.toBe(global.reference.key);
      expect(topic.original.storageScope).toBe(global.original.storageScope);
      await page.route("**/outbox-legacy-seed", (route) =>
        route.fulfill({ contentType: "text/html", body: "Synthetic v3 metadata seed" }),
      );
      await page.goto(`${suite.server.baseUrl}outbox-legacy-seed`);
      const legacyKey = await page.evaluate((retained) => {
        const first = retained[0]!;
        if (!first.original.storageScope) {
          throw new Error("Missing admitted account ownership");
        }
        const [gatewayOwner, recoveryScope] = JSON.parse(first.original.storageScope) as [
          string,
          string,
        ];
        const currentKey = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(recoveryScope)}`;
        if (!sessionStorage.getItem(currentKey)) {
          throw new Error("Missing admitted metadata");
        }
        const sessions = Object.fromEntries(
          retained.map(({ original, legacySessionKey }) => {
            const { storageScope: _storageScope, ...legacyItem } = original;
            const queue = [
              {
                ...legacyItem,
                sessionKey: legacySessionKey,
                agentId: "main",
                sendAttempts: 1,
                sendState: "waiting-reconnect",
              },
            ];
            return [
              `${legacySessionKey}\u0000agent:main`,
              { updatedAt: 10, draftRevision: 42, queue },
            ];
          }),
        );
        const key = `openclaw.control.chatComposer.v3:${encodeURIComponent(gatewayOwner)}`;
        sessionStorage.setItem(key, JSON.stringify({ version: 3, gatewayOwner, sessions }));
        sessionStorage.removeItem(currentKey);
        return key;
      }, inputs);
      await gateway.setOnline(true);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, topic.sessionKey));
      await waitForControlUiGatewayReady(page);
      await expect
        .poll(() => page.evaluate((key) => sessionStorage.getItem(key), legacyKey))
        .toBeNull();
      for (const { text, reference } of inputs) {
        await expectOutboxPayload(page, reference.key);
        await pane.locator(".chat-outbox-recovery-row").getByText(text, { exact: true }).waitFor();
      }
      expect(await readQueue(page)).toEqual([]);
      expect(await pane.locator(".chat-queue__item").count()).toBe(0);
      expect(await pane.getByText("Needs review", { exact: true }).count()).toBe(0);
      await restoreInput(page, gateway, topic.text, /Add this saved copy to “topic”/);
      const topicRow = pane.locator(".chat-group.user", { hasText: topic.text });
      const globalRow = pane.locator(".chat-queue__item", { hasText: global.text });
      await topicRow.getByText("Needs review", { exact: true }).waitFor();
      await navigateToControlUiSession(page, global.sessionKey);
      await restoreInput(page, gateway, global.text, /Add this saved copy to “Main session”/);
      await globalRow.getByText("Failed", { exact: true }).waitFor();
      await page.reload();
      await globalRow.getByText("Failed", { exact: true }).waitFor();
      for (const input of [global, topic]) {
        if (input === topic) {
          await navigateToControlUiSession(page, topic.sessionKey);
          await topicRow.getByText("Needs review", { exact: true }).waitFor();
        }
        const recovered = (await readQueue(page)).find((item) => item.id === input.original.id);
        expect(recovered).toMatchObject({
          id: input.original.id,
          sessionKey: input.sessionKey,
          agentId: "main",
          attachmentPayload: input.reference,
          storageScope: input.original.storageScope,
        });
        expect(recovered?.sendRunId).toBe(input === global ? undefined : input.original.sendRunId);
        expect(recovered?.sendAttempts ?? 0).toBe(input === global ? 0 : 1);
        await expectOutboxPayload(page, input.reference.key);
      }
      await expectRequestCountStable(gateway, "chat.send", 0);
      for (const [index, input] of inputs.entries()) {
        if (input === global) {
          await navigateToControlUiSession(page, global.sessionKey);
        }
        const row = input === topic ? topicRow : globalRow;
        const previous = await gateway.deferNext("chat.send");
        await row.getByRole("button", { name: /Retry/i }).click();
        const sent = await gateway.waitForRequest("chat.send", { after: previous });
        expect(sent.params).toMatchObject({
          sessionKey: input.sessionKey,
          attachments: [outboxAttachment],
        });
        const sentRunId = requireString(requireRecord(sent.params).idempotencyKey, "submission id");
        if (input === global) {
          expect(sentRunId).not.toBe(input.original.sendRunId);
        } else {
          expect(sentRunId).toBe(input.original.sendRunId);
        }
        expect(requireRecord(sent.params).agentId).toBeUndefined();
        await expectOutboxPayload(page, input.reference.key);
        await gateway.resolveDeferred("chat.send");
        await expect
          .poll(async () => (await readQueue(page)).length)
          .toBe(inputs.length - index - 1);
        await expect.poll(() => payloadCount(page)).toBe(inputs.length - index - 1);
        if (input === topic) {
          expect((await readQueue(page))[0]?.id).toBe(global.original.id);
          await expectOutboxPayload(page, global.reference.key);
        }
        await expectRequestCountStable(gateway, "chat.send", index + 1);
      }
    }));

  it("upgrades inline queues and the existing draft database, then edits and cancels without touching a newer composer", () =>
    suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const pane = paneFor(page);
      const composer = composerFor(page);
      await page.route("**/outbox-upgrade", (route) =>
        route.fulfill({ contentType: "text/html", body: "Mock upgrade seed" }),
      );
      await page.goto(`${suite.server.baseUrl}outbox-upgrade`);
      await page.evaluate(async (content) => {
        const gatewayOwner = `ws://${location.host}`;
        const scopeKey = "agent:main:main\u0000agent:main";
        const attachment = {
          id: "legacy-file",
          mimeType: "text/plain",
          fileName: "mock-original.txt",
          dataUrl: `data:text/plain;base64,${content}`,
        };
        const item = {
          id: "legacy-input",
          text: "Mock Gateway: upgrade this inline queue",
          createdAt: Date.now(),
          sendRunId: "legacy-idempotency",
          sendAttempts: 0,
          sendState: "waiting-reconnect",
          attachments: [attachment],
        };
        const sessions = { [scopeKey]: { updatedAt: Date.now(), queue: [item] } };
        sessionStorage.setItem(
          `openclaw.control.chatComposer.v2:${encodeURIComponent(gatewayOwner)}`,
          JSON.stringify({ version: 2, gatewayOwner, sessions }),
        );
      }, originalBytes);
      await seedLegacyComposerDraft(page, {
        gatewayOwner: `ws://${new URL(suite.server.baseUrl).host}`,
        scopeKey: "agent:main:main\u0000agent:main",
        text: "Mock Gateway: old durable draft",
        writeId: "upgrade-draft",
        attachment: { content: "draft bytes", fileName: "draft.txt" },
      });
      const gateway = await installMockGateway(page, {
        historyMessages: history,
        sessionInfo: {
          key: "main",
          hasActiveRun: true,
          activeRunIds: ["mock-held-run"],
          status: "running",
        },
        inFlightRun: { runId: "mock-held-run", text: "Mock Gateway: keeping upgrade queue held." },
      });
      await page.goto(`${suite.server.baseUrl}chat`, { waitUntil: "domcontentloaded" });
      await expect.poll(() => composer.inputValue()).toBe("Mock Gateway: old durable draft");
      await expect.poll(() => pane.locator(".chat-attachment-thumb").count()).toBe(1);
      expect(await readQueue(page)).toEqual([]);
      expect(await pane.locator(".chat-queue__item").count()).toBe(0);
      await composer.fill("");
      await button(pane, "Remove draft.txt").click();
      await waitForCommittedComposerDraft(page, "chat:v3:agent:main:main\u0000agent:main", null, 0);
      await restoreInput(page, gateway, upgradeText, /Add this saved copy to “Main/);
      await expect
        .poll(() => readQueue(page))
        .toMatchObject([{ sendRunId: "legacy-idempotency", sendAttempts: 0, sendState: "failed" }]);
      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      await composer.fill("Mock Gateway: newer independent draft");
      await pane.locator(".agent-chat__file-input").setInputFiles({
        name: "draft.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("draft bytes"),
      });
      await expect.poll(() => pane.locator(".chat-attachment-thumb").count()).toBe(1);
      const row = pane.locator(".chat-queue__item");
      await row.dblclick();
      await row.locator(".chat-queue__edit-input").fill("cancel this edit");
      await row.locator(".chat-queue__edit-cancel").click();
      expect((await readQueue(page))[0]?.text).toBe(upgradeText);
      await row.dblclick();
      await row.locator(".chat-queue__edit-input").fill("Mock Gateway: edited with original bytes");
      await row.locator(".chat-queue__edit-submit").click();
      await expect
        .poll(async () => (await readQueue(page))[0]?.text)
        .toBe("Mock Gateway: edited with original bytes");
      expect((await readQueue(page))[0]?.attachmentPayload).toBeDefined();
      expect(await composer.inputValue()).toBe("Mock Gateway: newer independent draft");
      expect(await pane.locator(".chat-attachment-thumb").count()).toBe(1);
      await expect.poll(() => payloadCount(page)).toBe(1);
      await button(row, "Remove queued message").click();
      await expect.poll(() => payloadCount(page)).toBe(0);
      expect(await composer.inputValue()).toBe("Mock Gateway: newer independent draft");
      await expectRequestCountStable(gateway, "chat.send", 0);
    }));

  it.each([
    { label: "different bucket", destination: "agent:main:review", same: false },
    {
      label: "case-distinct sibling",
      destination: "agent:main:matrix:direct:@alice:example.org:thread:$ab",
      same: false,
    },
    {
      label: "same opaque conversation",
      destination: "agent:main:matrix:direct:@alice:example.org:thread:$Ab",
      same: true,
    },
  ])(
    "restores a recorded Blob only to its confirmed $label",
    async ({ label, destination, same }) =>
      suite.withPage({ ...outboxPageOptions, locale: "en-US" }, async ({ page }) => {
        const source = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
        const sourcePhysical = "recorded-source-physical";
        const destinationPhysical = same ? sourcePhysical : "recorded-destination-physical";
        const text = "Recorded Blob for confirmed recovery";
        const gateway = await installMockGateway(page, {
          authMethod: "device-token",
          sessionKey: source,
          sessions: [
            createControlUiSessionRow(source, "Recorded source", 1, { sessionId: sourcePhysical }),
            ...(same
              ? []
              : [
                  createControlUiSessionRow(destination, "Chosen destination", 2, {
                    sessionId: destinationPhysical,
                  }),
                ]),
          ],
          historyMessages: history,
          deferredMethods: ["chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, source));
        await waitForControlUiGatewayReady(page);
        await paneFor(page)
          .getByText("Mock Gateway: payload lifecycle proof.", { exact: true })
          .waitFor();
        await stage(page, text);
        await button(paneFor(page), "Send message").click();
        const first = await gateway.waitForRequest("chat.send");
        expect(first.params).toMatchObject({
          sessionKey: source,
          sessionId: sourcePhysical,
          message: text,
          attachments: [outboxAttachment],
        });
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        const original = (await readQueue(page))[0];
        assert(original?.attachmentPayload && original.storageScope);
        expect(original.routingSessionKey).toBe(source);
        await expectOutboxPayload(page, original.attachmentPayload.key);
        await page.route("**/recorded-recovery-seed", (route) =>
          route.fulfill({ contentType: "text/html", body: "Synthetic recorded recovery fixture" }),
        );
        await page.goto(`${suite.server.baseUrl}recorded-recovery-seed`);
        await page.evaluate((item) => {
          const [gatewayOwner, recoveryScope] = JSON.parse(item.storageScope!) as [string, string];
          const key = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${encodeURIComponent(recoveryScope)}`;
          const store = JSON.parse(sessionStorage.getItem(key) ?? "null") as {
            sessions: Record<string, { queue?: ChatQueueItem[]; updatedAt: number }>;
            recovery: Record<string, unknown>;
          };
          const scopeKey = `${item.sessionKey}\u0000agent:${item.agentId}`;
          const current = store.sessions[scopeKey];
          if (!current?.queue?.some((row) => row.id === item.id)) {
            throw new Error("Missing recorded source custody");
          }
          store.recovery[`confirmed:${item.id}`] = {
            sourceVersion: 4,
            sourceScopeKey: scopeKey,
            session: { ...current, queue: [item] },
          };
          delete store.sessions[scopeKey];
          sessionStorage.setItem(key, JSON.stringify(store));
        }, original);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, destination));
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        let retryPending = false;
        try {
          await restoreInput(
            page,
            gateway,
            text,
            same
              ? /Add this saved copy to “Recorded source”/
              : /Add this saved copy to “Chosen destination”/,
          );
          await expect
            .poll(async () => (await readQueue(page)).some((item) => item.id === original.id))
            .toBe(true);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          const retry = paneFor(page).getByRole("button", {
            name: "Retry queued message",
            exact: true,
          });
          await retry.waitFor();
          await expectRequestCountStable(gateway, "chat.send", 0);
          await expectOutboxPayload(page, original.attachmentPayload.key);
          await retry.click();
          const sent = await gateway.waitForRequest("chat.send");
          retryPending = true;
          const params = requireRecord(sent.params);
          expect(params).toMatchObject({
            sessionKey: destination,
            sessionId: destinationPhysical,
            message: text,
            attachments: [outboxAttachment],
          });
          if (same) {
            expect(params.idempotencyKey).toBe(original.sendRunId);
          } else {
            expect(params.idempotencyKey).not.toBe(original.sendRunId);
          }
          await expectOutboxPayload(page, original.attachmentPayload.key);
          await gateway.resolveDeferred("chat.send");
          retryPending = false;
          await expect.poll(async () => (await readQueue(page)).length).toBe(0);
          await expect.poll(() => payloadCount(page)).toBe(0);
          await expectRequestCountStable(gateway, "chat.send", 1);
          await page.screenshot({
            path: path.join(
              suite.artifactDir,
              `recorded-recovery-${label.replaceAll(" ", "-")}.png`,
            ),
          });
        } finally {
          if (retryPending) {
            await gateway.resolveDeferred("chat.send");
          }
        }
      }),
  );

  it.each([
    {
      label: "original destination",
      known: true,
      message:
        "This saved action belongs to another session or agent. Open its original destination to restore it. Your saved copy is unchanged.",
    },
    {
      label: "unverifiable destination",
      known: false,
      message:
        "This saved action’s original destination cannot be verified. Review its contents and recreate it in the intended session. Your saved copy is unchanged.",
    },
  ])("explains a restricted recovery's $label", ({ known, message }) =>
    suite.withPage({ ...outboxPageOptions, locale: "en-US" }, async ({ page }) => {
      const source = "agent:main:original";
      const destination = "agent:main:review";
      const text = "Retained restricted recovery";
      const gateway = await installMockGateway(page, {
        sessionKey: destination,
        sessions: [
          createControlUiSessionRow(source, "Original destination", 1),
          createControlUiSessionRow(destination, "Review destination", 2),
        ],
        historyMessages: history,
      });
      const gatewayOwner = controlUiBundledGatewayUrl(suite.server.baseUrl);
      const recoveryScope = "e2e-recovery-scope";
      const storageKey = `openclaw.control.chatComposer.v4:${encodeURIComponent(gatewayOwner)}:account:${recoveryScope}`;
      await page.route("**/restricted-recovery-seed", (route) =>
        route.fulfill({ contentType: "text/html", body: "Synthetic restricted recovery fixture" }),
      );
      await page.goto(`${suite.server.baseUrl}restricted-recovery-seed`);
      await page.evaluate(
        (seed) => {
          sessionStorage.setItem(
            seed.storageKey,
            JSON.stringify({
              version: 4,
              gatewayOwner: seed.gatewayOwner,
              sessions: {},
              recovery: {
                restricted: {
                  sourceVersion: 4,
                  sourceScopeKey: seed.known ? `${seed.source}\u0000agent:main` : "unverifiable",
                  session: {
                    updatedAt: 1,
                    queue: [
                      {
                        id: "restricted",
                        text: seed.text,
                        createdAt: 1,
                        agentId: "main",
                        ...(seed.known ? { sessionKey: seed.source } : {}),
                        localCommandName: "compact",
                        storageScope: JSON.stringify([seed.gatewayOwner, seed.recoveryScope]),
                      },
                    ],
                  },
                },
              },
            }),
          );
        },
        { storageKey, gatewayOwner, recoveryScope, source, known, text },
      );
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, destination));
      await waitForControlUiGatewayReady(page);
      await restoreInput(page, gateway, text, /Review destination/);
      const error = paneFor(page).locator(".chat-outbox-recovery__error");
      await expect.poll(() => error.textContent()).toBe(message);
      expect(await readQueue(page)).toEqual([]);
      await expectRequestCountStable(gateway, "chat.send", 0);
      await expectRequestCountStable(gateway, "sessions.compact", 0);
      await page.screenshot({
        path: path.join(
          suite.artifactDir,
          `restricted-recovery-${known ? "known" : "unknown"}.png`,
        ),
      });
      await page.reload();
      await waitForControlUiGatewayReady(page);
      await paneFor(page).getByText(text, { exact: true }).waitFor();
      expect(
        await page.evaluate(
          (key) => JSON.parse(sessionStorage.getItem(key)!).recovery.restricted.session.queue[0].id,
          storageKey,
        ),
      ).toBe("restricted");
      expect(await readQueue(page)).toEqual([]);
      if (known) {
        await navigateToControlUiSession(page, source);
        await restoreInput(page, gateway, text, /Original destination/);
        await expect.poll(async () => (await readQueue(page)).length).toBe(1);
        expect((await readQueue(page))[0]).toMatchObject({
          id: "restricted",
          sessionKey: source,
          localCommandName: "compact",
          sendState: "failed",
        });
      }
      await expectRequestCountStable(gateway, "chat.send", 0);
      await expectRequestCountStable(gateway, "sessions.compact", 0);
    }),
  );
});
