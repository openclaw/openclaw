import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { outboxComposerFor, outboxPaneFor } from "./chat-outbox-payloads.test-support.ts";
import { composerStore } from "./config-composer-fixtures.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import * as support from "./session-management.test-support.ts";

const suite = support.createSessionManagementE2eSuite(true);

suite.define(() => {
  it("restores at capacity and refreshes an inactive draft badge after legacy retirement", () =>
    ui.withSessionPage(
      suite,
      async (page) => {
        const keys = [
          "agent:main:recovery-a",
          "agent:main:recovery-b",
          "agent:main:recovery-c",
          "agent:main:recovery-d",
        ];
        const [a, b, c, d] = keys as [string, string, string, string];
        const rows = keys.map((key, index) =>
          createControlUiSessionRow(key, `Recovery ${index + 1}`, 4 - index),
        );
        await ui.installSessionRows(page, rows, { sessionKey: a, sessions: rows });
        await page.goto(`${suite.server.baseUrl}sessions`);
        await waitForControlUiGatewayReady(page);
        await expect
          .poll(() =>
            evaluateControlUiContext(
              page,
              ({ gateway }) => gateway.snapshot.client?.recoveryScopeReady,
            ),
          )
          .toBe(true);
        const owner = await evaluateControlUiContext(page, ({ gateway }) => {
          const client = gateway.snapshot.client;
          if (!client?.recoveryScopeReady || !client.recoveryScope) {
            throw new Error("Gateway recovery scope unavailable");
          }
          return {
            gatewayOwner: gateway.connection.gatewayUrl,
            recoveryScope: client.recoveryScope,
          };
        });
        const scope = (key: string) => `${key}\u0000agent:main`;
        const canonical = (key: string) => `chat:v3:${scope(key)}`;
        const store = await composerStore(page);
        await page.evaluate(
          async ({ store: drafts, owner: seedOwner, keys: sessionKeys }) => {
            const [, second, third, fourth] = sessionKeys;
            const draftScope = (key: string) => `chat:v3:${key}\u0000agent:main`;
            const active = [
              second!,
              third!,
              fourth!,
              ...Array.from({ length: 16 }, (_, index) => `agent:main:filler-${index}`),
            ];
            for (const key of active) {
              const saved = await drafts.seed(
                { ...seedOwner, scopeKey: draftScope(key) },
                `Saved ${key}`,
                1,
                "existing",
              );
              if (saved.status !== "persisted") {
                throw new Error("Active fixture draft was not saved");
              }
            }
            for (const [index, key] of sessionKeys.slice(0, 2).entries()) {
              const saved = await drafts.seed(
                { ...seedOwner, scopeKey: `${key}\u0000agent:main` },
                `Legacy ${key}`,
                10 + index,
                `legacy-${index}`,
                [
                  {
                    blob: new Blob(["retained attachment"], { type: "text/plain" }),
                    mimeType: "text/plain",
                    fileName: "recovered.txt",
                  },
                ],
              );
              if (saved.status !== "persisted") {
                throw new Error("Legacy fixture draft was not saved");
              }
            }
          },
          { store, owner, keys },
        );
        const session = (key: string) =>
          page.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
        const badge = session(b).getByRole("img", { name: "Unsent draft", exact: true });
        await session(b).waitFor({ state: "visible" });
        await expect.poll(() => badge.count()).toBe(1);
        await session(a).getByRole("link").click();
        const composer = outboxComposerFor(page);
        await expect.poll(() => composer.inputValue()).toBe(`Legacy ${a}`);
        await expect
          .poll(() => outboxPaneFor(page).locator(".chat-attachment-thumb").count())
          .toBe(1);
        await expect
          .poll(() =>
            outboxPaneFor(page)
              .locator(".chat-outbox-recovery-row")
              .getByText(`Legacy ${b}`, { exact: true })
              .count(),
          )
          .toBe(1);
        await support.captureUiProof(suite, page, "draft-recovery-capacity.png");
        // Leave the attachment pane before preparing the silent fixture.
        // The decisive C-to-D switch uses unchanged text-only drafts.
        await session(c).getByRole("link").click();
        await expect.poll(() => composer.inputValue()).toBe(`Saved ${c}`);
        await expect.poll(() => badge.count()).toBe(1);
        const database = await page.evaluateHandle<
          typeof import("../lib/chat/control-ui-database.runtime.ts")
        >('import("/src/lib/chat/control-ui-database.runtime.ts")');
        // This is already-persisted state, not the event being tested. Recovery
        // must publish the next change so the existing sidebar reader refreshes.
        await page.evaluate(
          async ({ database: databaseModule, owner: clearOwner, scopeKey }) => {
            const db = await databaseModule.openControlUiDatabase();
            const transaction = db.transaction("composerDrafts", "readwrite");
            const complete = databaseModule.transactionComplete(transaction);
            const draftStore = transaction.objectStore("composerDrafts");
            const key = JSON.stringify([
              clearOwner.gatewayOwner,
              clearOwner.recoveryScope,
              scopeKey,
            ]);
            const current = (await databaseModule.requestResult(draftStore.get(key))) as
              | Record<string, unknown>
              | undefined;
            if (!current) {
              throw new Error("Expected the existing canonical draft");
            }
            draftStore.put({
              ...current,
              text: "",
              attachments: [],
              revision: 100,
              writeId: "newer-clear",
              updatedAt: Date.now(),
            });
            await complete;
          },
          { database, owner, scopeKey: canonical(b) },
        );
        await database.dispose();
        await expect.poll(() => badge.count()).toBe(1);
        await support.captureUiProof(suite, page, "draft-recovery-stale-badge.png");
        await session(d).getByRole("link").click();
        await expect.poll(() => composer.inputValue()).toBe(`Saved ${d}`);
        await expect
          .poll(
            async () =>
              (
                await page.evaluate(
                  ({ store: drafts, owner: draftOwner, scopeKey }) =>
                    drafts.read({ ...draftOwner, scopeKey }),
                  { store, owner, scopeKey: scope(b) },
                )
              ).status,
          )
          .toBe("not-found");
        await session(b).waitFor({ state: "visible" });
        try {
          await expect
            .poll(() => badge.count(), {
              message: "Legacy retirement must refresh the inactive draft badge",
            })
            .toBe(0);
        } finally {
          await support.captureUiProof(suite, page, "draft-recovery-refreshed-badge.png");
        }
        await expect.poll(() => composer.inputValue()).toBe(`Saved ${d}`);
        await store.dispose();
      },
      { locale: "en-US", colorScheme: "dark", viewport: { width: 1440, height: 1000 } },
      "draft-recovery.webm",
    ));
});
