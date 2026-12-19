import { expect, it } from "vitest";
import type { ChatQueueItem, ChatReplyTarget } from "../lib/chat/chat-types.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { expectRequestCountStable, requireRecord } from "./chat-flow.test-support.ts";
import { composerStore, composerStorePage } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI composer recovery fences",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const withStore = composerStorePage(suite);

suite.define(() => {
  it("captures a restore baseline before native storage yields to a new edit", async () => {
    await withStore(async ({ page, store: storeHandle }) => {
      const persistenceHandle = await page.evaluateHandle<
        typeof import("../pages/chat/durable-composer-persistence.ts")
      >('import("/src/pages/chat/durable-composer-persistence.ts")');
      const result = await page.evaluate(
        async ({ store, composer }) => {
          const scope = {
            gatewayOwner: "restore-order-gateway",
            recoveryScope: "restore-order-owner",
            scopeKey: "restore-order-draft",
          };
          const written = await store.seed(scope, "Older saved draft", 10, "stored-draft");
          if (written.status !== "persisted") {
            throw new Error("failed to seed restore-order draft");
          }
          const current = { text: "Before restore", revision: 1 };
          let prepared = 0;
          let appliedText: string | null = null;
          let storageFailed = false;
          let currentWins = false;
          const { promise: observed, resolve: observeRestore } = Promise.withResolvers<void>();
          const persistence = new composer.DurableChatComposerPersistence(
            () => {
              storageFailed = true;
              observeRestore();
            },
            () => {},
          );
          persistence.restore(
            scope,
            () => {
              prepared++;
              return {
                latestRevision: current.revision,
                signature: current.text,
                onCurrentWins: () => {
                  currentWins = true;
                },
              };
            },
            () => {
              observeRestore();
              return { scope, signature: current.text, revision: current.revision };
            },
            (draft) => {
              appliedText = draft.text;
            },
          );
          current.text = "New edit during restore";
          current.revision = 2;
          await observed;
          return { prepared, appliedText, storageFailed, currentWins, text: current.text };
        },
        { store: storeHandle, composer: persistenceHandle },
      );
      expect(result).toEqual({
        prepared: 1,
        appliedText: null,
        storageFailed: false,
        currentWins: false,
        text: "New edit during restore",
      });
    });
  });

  it("reopens composer storage after the browser forcibly closes its database", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ context, page }) => {
      await page.route("**/composer-storage-reopen", (route) =>
        route.fulfill({ contentType: "text/html", body: "Composer storage recovery" }),
      );
      await page.goto(`${suite.server.baseUrl}composer-storage-reopen`);
      const draftStore = await composerStore(page);
      const scope = {
        gatewayOwner: "reopen-gateway",
        recoveryScope: "reopen-owner",
        scopeKey: "chat:v3:agent:main:reopen\u0000agent:main",
      };
      expect(
        await draftStore.evaluate((store, destination) => store.prepare(destination), scope),
      ).toEqual({ status: "ready", entries: [] });
      const database = await page.evaluateHandle<
        typeof import("../lib/chat/control-ui-database.runtime.ts")
      >('import("/src/lib/chat/control-ui-database.runtime.ts")');
      const lifecycle = await database.evaluateHandle(async (store) => {
        const connection = await store.openControlUiDatabase();
        return {
          closed: new Promise<void>((resolve) => {
            connection.addEventListener("close", () => resolve(), { once: true });
          }),
        };
      });
      const protocol = await context.newCDPSession(page);
      try {
        await protocol.send("Storage.clearDataForOrigin", {
          origin: new URL(suite.server.baseUrl).origin,
          storageTypes: "indexeddb",
        });
        await lifecycle.evaluate((state) => state.closed);
      } finally {
        await protocol.detach();
      }
      const result = await draftStore.evaluate(async (store, destination) => {
        const recovered = await store.prepare(destination);
        const written = await store.seed(
          destination,
          "Draft after browser storage recovery",
          1,
          "after-reopen",
        );
        return { recovered, written, read: await store.read(destination) };
      }, scope);
      expect(result).toMatchObject({
        recovered: { status: "ready", entries: [] },
        written: { status: "persisted" },
        read: { status: "found", draft: { text: "Draft after browser storage recovery" } },
      });
    });
  });

  it("keeps a storage failure stable across refreshes and clears it after recovery", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 820 },
      },
      async ({ page }) => {
        await installMockGateway(page, {
          historyMessages: [
            {
              role: "assistant",
              content: "Your conversation stays available while browser storage is unavailable.",
            },
          ],
        });
        await page.addInitScript(() => {
          const open = indexedDB.open.bind(indexedDB);
          const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
            ?.value as IDBObjectStore["put"];
          let hold = false;
          let recovered = false;
          let writesRecovered = false;
          const pending: EventTarget[] = [];
          window.addEventListener("test:hold-storage", () => {
            hold = true;
          });
          window.addEventListener("test:recover-storage", () => {
            recovered = true;
          });
          window.addEventListener("test:release-storage", () => {
            hold = false;
            for (const request of pending.splice(0)) {
              request.dispatchEvent(new Event("error"));
            }
          });
          window.addEventListener("test:recover-writes", () => {
            writesRecovered = true;
          });
          IDBObjectStore.prototype.put = function (value, key) {
            if (!writesRecovered && this.name === "composerDrafts") {
              this.transaction.abort();
              window.dispatchEvent(new Event("test:storage-write-failed"));
              throw new DOMException("Draft write unavailable", "UnknownError");
            }
            return key === undefined ? put.call(this, value) : put.call(this, value, key);
          };
          Object.defineProperty(IDBFactory.prototype, "open", {
            value(...args: Parameters<typeof open>) {
              if (recovered) {
                return open(...args);
              }
              const request = new EventTarget();
              Object.defineProperty(request, "error", {
                value: new DOMException("Storage unavailable", "UnknownError"),
              });
              if (hold) {
                pending.push(request);
                window.dispatchEvent(new Event("test:storage-requested"));
              } else {
                queueMicrotask(() => request.dispatchEvent(new Event("error")));
              }
              return request;
            },
          });
        });
        await page.goto(`${suite.server.baseUrl}chat/main`);
        await waitForControlUiGatewayReady(page);
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const notice = page.locator(".chat-outbox-recovery");
        const alert = notice.getByRole("alert");
        await alert.waitFor();
        expect(await alert.textContent()).toContain("Couldn’t access your saved messages.");
        const saveWarning = page.getByText("Couldn’t save the previous draft.", { exact: true });
        expect(await composer.inputValue()).toBe("");
        expect(await saveWarning.count()).toBe(0);
        expect(await notice.textContent()).not.toContain("Free browser storage");
        expect(await notice.textContent()).not.toContain("older browser");
        expect(await notice.getByRole("button", { name: "Restore", exact: true }).count()).toBe(0);
        const original = await alert.elementHandle();
        const hold = await page.evaluateHandle(() => {
          window.dispatchEvent(new Event("test:hold-storage"));
          return {
            requested: new Promise<void>((resolve) => {
              window.addEventListener("test:storage-requested", () => resolve(), { once: true });
            }),
          };
        });
        await composer.fill("Keep this draft while I type.");
        await page.evaluate(() =>
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: "openclaw.control.chatComposer.v4:changed",
              storageArea: sessionStorage,
            }),
          ),
        );
        await hold.evaluate(({ requested }) => requested);
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()) {
          const artifacts = createControlUiE2eArtifactDir("recovery-refresh");
          await page.screenshot({ path: `${artifacts}/pending.png`, animations: "disabled" });
        }
        expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
        await page.evaluate(() => window.dispatchEvent(new Event("test:release-storage")));
        await alert.waitFor();
        expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
        await page.evaluate(() => window.dispatchEvent(new Event("test:recover-storage")));
        await page.evaluate(() =>
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: "openclaw.control.chatComposer.v4:changed",
              storageArea: sessionStorage,
            }),
          ),
        );
        await alert.waitFor({ state: "detached" });
        expect(await composer.inputValue()).toBe("Keep this draft while I type.");
        const failedWrite = await page.evaluateHandle(() => ({
          failed: new Promise<void>((resolve) => {
            window.addEventListener("test:storage-write-failed", () => resolve(), { once: true });
          }),
        }));
        await composer.fill("Draft while writes are unavailable.");
        await failedWrite.evaluate(({ failed }) => failed);
        await saveWarning.waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event("test:recover-writes")));
        await composer.fill("Draft after storage recovered.");
        expect(await composer.inputValue()).toBe("Draft after storage recovered.");
        await waitForCommittedComposerDraft(
          page,
          "chat:v3:agent:main:main\u0000agent:main",
          "Draft after storage recovered.",
          0,
        );
      },
    );
  });

  it("commits an independent offline split-pane draft after submit, remove and reorder", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 1000 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          historyMessages: [{ role: "assistant", content: "Split draft owner ready." }],
        });
        await page.goto(`${suite.server.baseUrl}chat/main`);
        await waitForControlUiGatewayReady(page);
        await page.getByText("Split draft owner ready.", { exact: true }).waitFor();
        await page.locator(".agent-chat__composer-combobox textarea").fill("split seed");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const seed = await gateway.waitForRequest("chat.send");
        await gateway.emitChatFinal({
          runId: String(requireRecord(seed.params).idempotencyKey),
          text: "Split seed completed.",
        });
        await page
          .locator(".chat-bubble")
          .getByText("Split seed completed.", { exact: true })
          .waitFor();
        await selectChatLayoutAction(page, "Open split view");
        const panes = page.locator("openclaw-chat-pane.chat-split-view__pane");
        await expect.poll(() => panes.count()).toBe(2);
        const left = panes.nth(0);
        const right = panes.nth(1);
        const composer = left.locator(".agent-chat__composer-combobox textarea");
        const attachmentBytes = Buffer.from("independent queued attachment bytes");
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        const messages = ["split tail", "split attachment", "split remove"];
        for (const [index, message] of messages.entries()) {
          await composer.fill(message);
          if (index === 1) {
            await left.locator(".agent-chat__file-input").setInputFiles({
              name: "split.txt",
              mimeType: "text/plain",
              buffer: attachmentBytes,
            });
            await expect.poll(() => left.locator(".chat-attachment-thumb").count()).toBe(1);
          }
          await left.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => composer.inputValue()).toBe("");
          await expect.poll(() => right.locator(".chat-queue__item").count()).toBe(index + 1);
        }
        await right
          .locator(".chat-queue__item", { hasText: "split remove" })
          .locator(".chat-queue__remove")
          .click();
        await expect.poll(() => left.locator(".chat-queue__item").count()).toBe(2);
        await right
          .locator(".chat-queue__item", { hasText: "split attachment" })
          .locator(".chat-queue__grip")
          .focus();
        await page.keyboard.press("ArrowUp");
        for (const pane of [left, right]) {
          await expect
            .poll(() => pane.locator(".chat-queue__item .chat-queue__text").allTextContents())
            .toEqual(["split attachment", "split tail"]);
        }
        const draft = "independent split composer draft";
        await composer.fill(draft);
        await waitForCommittedComposerDraft(
          page,
          "chat:v3:agent:main:main\u0000agent:main",
          draft,
          0,
        );
        expect(await composer.inputValue()).toBe(draft);
        await expectRequestCountStable(gateway, "chat.send", 1);
        const original = await page.evaluate(() =>
          Object.keys(sessionStorage)
            .filter((key) => key.startsWith("openclaw.control.chatComposer.v4:"))
            .flatMap((key) => {
              const store = JSON.parse(sessionStorage.getItem(key)!) as {
                sessions: Record<string, { queue?: ChatQueueItem[] }>;
              };
              return Object.values(store.sessions).flatMap((session) => session.queue ?? []);
            }),
        );
        expect(original).toHaveLength(2);
        for (const item of original) {
          expect(item.sendRunId).toEqual(expect.any(String));
        }
        const attachment = original.find((item) => item.text === "split attachment")!;
        const tail = original.find((item) => item.text === "split tail")!;
        expect(attachment.attachmentPayload).toBeDefined();
        const edited = left.locator(`[data-chat-queue-item="${attachment.id}"]`);
        await edited.dblclick();
        await edited.locator(".chat-queue__edit-input").fill("discard this replacement");
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expectRequestCountStable(gateway, "chat.send", 1);
        await right
          .locator(".chat-queue__item", { hasText: "split attachment" })
          .locator(".chat-queue__remove")
          .click();
        await right.getByText(/Finish or cancel that edit before removing it/).waitFor();
        expect(await left.locator(".chat-queue__item").count()).toBe(2);
        expect(await edited.locator(".chat-queue__edit-input").inputValue()).toBe(
          "discard this replacement",
        );
        await edited.locator(".chat-queue__edit-cancel").click();
        await expect.poll(() => left.locator(".chat-queue__edit-input").count()).toBe(0);
        await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(2);
        const first = (await gateway.getRequests("chat.send"))[1]!;
        expect(first.params).toMatchObject({
          message: attachment.text,
          sessionKey: "agent:main:main",
          idempotencyKey: attachment.sendRunId,
          attachments: [
            {
              fileName: "split.txt",
              mimeType: "text/plain",
              content: attachmentBytes.toString("base64"),
            },
          ],
        });
        await expectRequestCountStable(gateway, "chat.send", 2);
        await gateway.emitChatFinal({
          runId: String(requireRecord(first.params).idempotencyKey),
          text: "Original attachment completed.",
        });
        await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(3);
        const second = (await gateway.getRequests("chat.send"))[2]!;
        expect(second.params).toMatchObject({
          message: tail.text,
          sessionKey: "agent:main:main",
          idempotencyKey: tail.sendRunId,
        });
        await gateway.emitChatFinal({
          runId: String(requireRecord(second.params).idempotencyKey),
          text: "Original tail completed.",
        });
        for (const pane of [left, right]) {
          await expect.poll(() => pane.locator(".chat-queue__item").count()).toBe(0);
        }
        await expectRequestCountStable(gateway, "chat.send", 3);
        expect(await composer.inputValue()).toBe(draft);
        await waitForCommittedComposerDraft(
          page,
          "chat:v3:agent:main:main\u0000agent:main",
          draft,
          0,
        );
      },
    );
  });

  it.each(["incognito", "toggle-incognito", "replacement", "reconnect", "reply"])(
    "fences recovery confirmation after %s at the rendered owner boundary",
    async (change) => {
      await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        await installMockGateway(page);
        await page.goto(`${suite.server.baseUrl}settings`);
        const recoveryModule = await page.evaluateHandle<
          typeof import("../pages/chat/chat-outbox-recovery.tsx")
        >('import("/src/pages/chat/chat-outbox-recovery.tsx")');
        const solidModule = await page.evaluateHandle<
          typeof import("../test-helpers/solid-render.tsx")
        >('import("/src/test-helpers/solid-render.tsx")');
        const legacyKey = `openclaw.control.chatComposer.v2:${encodeURIComponent("ws://recovery-fence.test")}`;
        const legacyValue = JSON.stringify({
          version: 2,
          gatewayOwner: "ws://recovery-fence.test",
          sessions: {
            "global\u0000agent:main": {
              draft: "Retained confirmation draft",
              draftRevision: 1,
              updatedAt: 1,
            },
          },
        });
        const fixture = await page.evaluateHandle(
          ({ initialIncognito, key, value, recovery, solid }) => {
            const replyState: { chatReplyTarget: ChatReplyTarget | null } = {
              chatReplyTarget: null,
            };
            const host = {
              ...replyState,
              settings: { gatewayUrl: "ws://recovery-fence.test" },
              connected: true,
              client: { recoveryScopeReady: true, recoveryScope: "owner" },
              agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
              sessionKey: "agent:main:main",
              currentSessionId: "incarnation-a",
              connectionEpoch: 1,
              selectedChatSessionIncognito: initialIncognito,
              chatMessage: "",
              chatGoalDraftMode: undefined,
              chatAttachments: [],
              chatQueue: [],
              chatMessages: [],
            } satisfies Parameters<typeof recovery.PaneOutboxRecovery>[0]["state"];
            sessionStorage.setItem(key, value);
            const component = document.createElement("div");
            component.id = "recovery-fence-fixture";
            component.style.cssText =
              "position: fixed; inset: 24px; z-index: 100; background: white; color: black";
            document.body.append(component);
            const view = solid.mountSolid(
              recovery.PaneOutboxRecovery,
              {
                state: host,
                identity: "unchanged-route-and-owner",
                onRestored: () => {},
              },
              component,
            );
            return { host, view };
          },
          {
            initialIncognito: change === "incognito",
            key: legacyKey,
            value: legacyValue,
            recovery: recoveryModule,
            solid: solidModule,
          },
        );
        const hostHandle = await fixture.evaluateHandle(({ host }) => host);
        const notice = page.locator("#recovery-fence-fixture");
        const restore = notice.getByRole("button", { name: "Restore", exact: true });
        if (change === "incognito") {
          expect(await notice.locator(".chat-outbox-recovery-row").count()).toBe(0);
          expect(await restore.count()).toBe(0);
          expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
          expect(await page.evaluate((key) => sessionStorage.getItem(key), legacyKey)).toBe(
            legacyValue,
          );
          await fixture.evaluate(({ host, view }) => {
            host.selectedChatSessionIncognito = false;
            view.update({
              state: host,
              identity: "non-incognito-review-owner",
              onRestored: () => {},
            });
          });
        }
        await notice.locator(".chat-outbox-recovery-row").first().waitFor();
        if (change === "incognito") {
          expect(await restore.isDisabled()).toBe(false);
        } else {
          await restore.click();
          const dialog = page.locator("openclaw-modal-dialog");
          await dialog.getByText(/Add this saved copy to “Main/).waitFor();
          await page.evaluate(
            ({ host: currentHost, change: retirement }) => {
              if (retirement === "replacement") {
                currentHost.currentSessionId = "incarnation-b";
              } else if (retirement === "reconnect") {
                currentHost.connectionEpoch++;
              } else if (retirement === "reply") {
                currentHost.chatReplyTarget = { messageId: "newer-quote", text: "Keep this quote" };
              } else {
                currentHost.selectedChatSessionIncognito = true;
              }
            },
            { host: hostHandle, change },
          );
          await dialog.getByRole("button", { name: "Restore", exact: true }).click();
          await dialog.waitFor({ state: "detached" });
          await expect
            .poll(
              async () =>
                (await restore.count()) === 0 ||
                change === "toggle-incognito" ||
                !(await restore.isDisabled()),
            )
            .toBe(true);
        }
        const records = await page.evaluate(() => {
          const raw = sessionStorage.getItem(
            `openclaw.control.chatComposer.v4:${encodeURIComponent("ws://recovery-fence.test")}`,
          );
          if (!raw) {
            throw new Error("Missing migrated recovery state");
          }
          return JSON.parse(raw) as {
            sessions: Record<string, unknown>;
            recovery: Record<string, unknown>;
          };
        });
        expect(records.sessions).toEqual({});
        expect(Object.keys(records.recovery)).toHaveLength(1);
        expect(await hostHandle.evaluate((host) => host.chatMessage)).toBe("");
        expect(
          await page.evaluate(() => {
            const raw = sessionStorage.getItem(
              `openclaw.control.chatComposer.v4:${encodeURIComponent("ws://recovery-fence.test")}:account:owner`,
            );
            return raw ? JSON.parse(raw).sessions : {};
          }),
        ).toEqual({});
        if (change === "reply") {
          expect(await hostHandle.evaluate((host) => host.chatReplyTarget)).toEqual({
            messageId: "newer-quote",
            text: "Keep this quote",
          });
        }
        await notice
          .locator(".chat-outbox-recovery-row")
          .getByText("Retained confirmation draft", { exact: true })
          .waitFor();
      });
    },
  );

  it("migrates an identifiable draft by its captured key after the configured main key changes", async () => {
    await withStore(async ({ page, store: handle }) => {
      const result = await page.evaluate(async (store) => {
        const owner = { gatewayOwner: "main-key-change", recoveryScope: "credential" };
        const legacy = { ...owner, scopeKey: "agent:main:main\u0000agent:main" };
        await store.seed(legacy, "original main draft", 10, "original");
        await store.prepare(owner);
        return {
          original: await store.read({
            ...legacy,
            scopeKey: `chat:v3:${legacy.scopeKey}`,
          }),
          reinterpreted: await store.read({
            ...owner,
            scopeKey: "chat:v3:agent:main:workspace\u0000agent:main",
          }),
        };
      }, handle);
      expect(result.original).toMatchObject({
        status: "found",
        draft: { text: "original main draft", revision: 10, writeId: "original" },
      });
      expect(result.reinterpreted.status).toBe("not-found");
    });
  });

  it("honors newer exact-target draft tombstones without retiring ambiguous legacy data", async () => {
    await withStore(async ({ page, store: handle }) => {
      const result = await page.evaluate(async (store) => {
        const owner = { gatewayOwner: "tombstone-owner", recoveryScope: "credential" };
        const sources = ["agent:main:notes", "agent:main:newer", "global"].map((key) =>
          Object.assign({}, owner, { scopeKey: `${key}\u0000agent:main` }),
        );
        for (const [index, source] of sources.entries()) {
          await store.seed(source, `legacy ${index}`, 10, `legacy-${index}`);
          const destination = { ...source, scopeKey: `chat:v3:${source.scopeKey}` };
          await store.seed(destination, "", index === 1 ? 5 : 20, `clear-${index}`);
        }
        const recovery = await store.prepare(owner);
        return {
          entries: recovery.status === "ready" ? recovery.entries.map((entry) => entry.text) : null,
          sources: await Promise.all(sources.map((scope) => store.read(scope))),
        };
      }, handle);
      expect(result.entries).toEqual(["legacy 1", "legacy 2"]);
      expect(result.sources.map((row) => row.status)).toEqual(["not-found", "found", "found"]);
    });
  });
});
