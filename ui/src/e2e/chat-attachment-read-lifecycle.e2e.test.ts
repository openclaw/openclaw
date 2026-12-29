import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { storedChatDraftScopeKey } from "../lib/chat/outbox-store-scope.ts";
import {
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../lib/sessions/session-key.ts";
import { waitForControlUiProofSurface } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft, waitForCommittedState } from "./settle.test-support.ts";
import { openHomeFullPage } from "./sidebar-navigation.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat attachment read lifecycle",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const captureUiProofEnabled = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

async function captureProof(
  page: Page,
  filePath: string,
  options: { fullPage?: boolean; pane?: Locator } = {},
): Promise<void> {
  await waitForControlUiProofSurface(options.pane ?? page.locator("body"), []);
  if (captureUiProofEnabled) {
    if (options.pane) {
      await options.pane.screenshot({ path: filePath });
    } else {
      await page.screenshot({ path: filePath, fullPage: options.fullPage });
    }
  }
}

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";

type DeferredAttachmentProof = {
  aborts: number;
  finish: (() => Promise<void>) | undefined;
};

async function installDeferredAttachmentReader(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const proof = { aborts: 0, finish: undefined as (() => Promise<void>) | undefined };
    (globalThis as unknown as { attachmentReadProof: typeof proof }).attachmentReadProof = proof;
    const readAsDataURL = Reflect.get(FileReader.prototype, "readAsDataURL") as (
      this: FileReader,
      blob: Blob,
    ) => void;
    const abort = Reflect.get(FileReader.prototype, "abort") as (this: FileReader) => void;
    FileReader.prototype.readAsDataURL = function (blob: Blob) {
      proof.finish = () => {
        FileReader.prototype.readAsDataURL = readAsDataURL;
        proof.finish = undefined;
        return new Promise<void>((resolve) => {
          this.addEventListener("loadend", () => resolve(), { once: true });
          readAsDataURL.call(this, blob);
        });
      };
    };
    FileReader.prototype.abort = function () {
      proof.aborts += 1;
      return abort.call(this);
    };
  });
}

async function pastePng(composer: Locator): Promise<void> {
  await composer.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
    );
  }, ONE_PIXEL_PNG_B64);
}

async function waitForCommittedAttachmentDraft(
  page: Page,
  sessionKey: string,
  text: string,
): Promise<void> {
  const defaults = await page
    .locator('openclaw-chat-pane[aria-hidden="false"]')
    .evaluate((element) => {
      const { state } = element as HTMLElement & { state: UiSessionDefaultsHost };
      return {
        assistantAgentId: state.assistantAgentId,
        agentsList: state.agentsList,
        hello: state.hello,
      };
    });
  const storedScope = resolveUiConversationIdentity(defaults, sessionKey);
  await waitForCommittedComposerDraft(
    page,
    `chat:v3:${storedChatDraftScopeKey(storedScope)}`,
    text,
    1,
  );
}

suite.define(() => {
  it("keeps a preparing Home attachment through the page and dock route", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installDeferredAttachmentReader(page);
      const homeKey = "agent:main:main";
      const draft = "QA attachment handoff: keep this file with my Home draft.";
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "chat.history", "chat.send"],
        sessionKey: homeKey,
        sessions: [{ key: homeKey, kind: "direct", label: "Main", updatedAt: 1 }],
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const proofDir = path.join(suite.artifactDir, "home-handoff");
      await mkdir(proofDir, { recursive: true });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, homeKey));
      const home = page.locator("openclaw-chat-page");
      const composer = home.locator(".agent-chat__composer-combobox textarea");
      await composer.fill(draft);
      await home.locator(".agent-chat__file-input").setInputFiles({
        name: "handoff.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Synthetic attachment payload survives Home handoff."),
      });
      await home.locator('.chat-attachment-thumb[aria-busy="true"]').waitFor();
      await page.evaluate(() => window.openclawControlUi?.navigate("sessions"));
      await page.waitForURL((url) => url.pathname.endsWith("/sessions"));
      await page.locator("openclaw-sessions-page").waitFor();
      await page.locator(".sidebar-footer-bar__home").click();
      const dock = page.locator("openclaw-assistant-panel");
      const dockComposer = dock.locator(".agent-chat__composer-combobox textarea");
      await dockComposer.waitFor({ state: "visible" });
      await expect.poll(() => dockComposer.inputValue()).toBe(draft);
      const pending = {
        files: await dock.locator('.chat-attachment-thumb[aria-busy="true"]').count(),
        sendDisabled: await dock
          .getByRole("button", { name: "Send message", exact: true })
          .isDisabled(),
      };
      await captureProof(page, path.join(proofDir, "dock-pending.png"), { fullPage: true });
      await page.evaluate(async () => {
        const proof = (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
          .attachmentReadProof;
        if (!proof.finish) {
          throw new Error("Selected file read was not held");
        }
        await proof.finish();
      });
      await openHomeFullPage(page);
      await composer.waitFor({ state: "visible" });
      await expect.poll(() => dockComposer.isVisible()).toBe(false);
      const receipt = {
        pending,
        returnedDraft: await composer.inputValue(),
        returnedFiles: await home.locator('.chat-attachment-thumb[aria-busy="false"]').count(),
        removeAvailable: await home
          .getByRole("button", { name: "Remove handoff.txt", exact: true })
          .count(),
        pageErrors,
        requests: await gateway.getRequests("chat.send"),
      };
      await writeFile(path.join(proofDir, "handoff.json"), JSON.stringify(receipt, null, 2));
      await captureProof(page, path.join(proofDir, "returned-home.png"), { fullPage: true });
      console.log(JSON.stringify({ artifactDir: proofDir, ...receipt }));
      expect(receipt.pending).toEqual({ files: 1, sendDisabled: true });
      expect(receipt.returnedDraft).toBe(draft);
      expect(receipt.returnedFiles).toBe(1);
      expect(receipt.removeAvailable).toBe(1);
      expect(receipt.pageErrors).toEqual([]);
      expect(receipt.requests).toEqual([]);
    });
  });

  it.each([
    "same-draft",
    "rewind-completed",
    "rewind-pending",
    "rewind-failed",
    "rewind-newer-draft",
    "rewind-newer-file",
  ] as const)("rewind draft attachment custody: %s", async (scenario) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installDeferredAttachmentReader(page);
      const earlierText = "Restore this earlier synthetic prompt.";
      const currentText = "Current synthetic draft with a selected file.";
      const newerText = "Newer synthetic draft while rewind is pending.";
      const retainsFile = !["rewind-completed", "rewind-pending"].includes(scenario);
      const expectedText =
        scenario === "rewind-newer-draft" ? newerText : retainsFile ? currentText : earlierText;
      const prefix = {
        role: "assistant",
        content: "Synthetic conversation before the selected turn.",
        __openclaw: { id: "rewind-prefix", seq: 1 },
      };
      const gateway = await installMockGateway(page, {
        historyMessages: [
          prefix,
          { role: "user", content: earlierText, __openclaw: { id: "rewind-user", seq: 2 } },
          {
            role: "assistant",
            content: "Synthetic answer after the selected turn.",
            __openclaw: { id: "rewind-answer", seq: 3 },
          },
        ],
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const proofDir = path.join(suite.artifactDir, scenario);
      await mkdir(proofDir, { recursive: true });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const send = page.getByRole("button", { name: "Send message", exact: true });
      await composer.fill(currentText);
      const selectFile = () =>
        page.locator(".agent-chat__file-input").setInputFiles({
          name: "late-selection.png",
          mimeType: "image/png",
          buffer: Buffer.from(ONE_PIXEL_PNG_B64, "base64"),
        });
      if (scenario !== "rewind-newer-file") {
        await selectFile();
        await expect.poll(() => send.isDisabled()).toBe(true);
      }
      const finishRead = () =>
        page.evaluate(() => {
          const proof = (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
            .attachmentReadProof;
          if (!proof.finish) {
            throw new Error("Selected file read was not held");
          }
          return proof.finish();
        });
      if (scenario === "same-draft" || scenario === "rewind-completed") {
        await finishRead();
        await page.getByRole("img", { name: "late-selection.png", exact: true }).waitFor();
        await expect.poll(() => send.isEnabled()).toBe(true);
      }
      if (scenario !== "same-draft") {
        await gateway.deferNext("sessions.rewind");
        await page
          .locator(".chat-bubble")
          .filter({ hasText: earlierText })
          .click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rewind to here", exact: true }).click();
        await page
          .locator(".chat-confirm-popover")
          .getByRole("button", { name: "Rewind", exact: true })
          .click();
        const rewind = await gateway.waitForRequest("sessions.rewind");
        expect(rewind.params).toMatchObject({ entryId: "rewind-user" });
        if (scenario === "rewind-failed") {
          await gateway.rejectDeferred("sessions.rewind", {
            code: "UNAVAILABLE",
            message: "Synthetic rewind failed; draft retained.",
          });
          await page
            .getByText("Synthetic rewind failed; draft retained.", { exact: false })
            .first()
            .waitFor();
        } else {
          if (scenario === "rewind-newer-draft") {
            await composer.fill(newerText);
          } else if (scenario === "rewind-newer-file") {
            await selectFile();
            await expect.poll(() => send.isDisabled()).toBe(true);
          }
          await gateway.setHistoryMessages([prefix]);
          await gateway.resolveDeferred("sessions.rewind", {
            editorText: earlierText,
            editorAttachments: [],
          });
          if (scenario === "rewind-newer-draft" || scenario === "rewind-newer-file") {
            await expect
              .poll(() => page.locator(".chat-bubble").filter({ hasText: earlierText }).count())
              .toBe(0);
          }
        }
        if (scenario !== "rewind-newer-file") {
          await expect.poll(() => composer.inputValue()).toBe(expectedText);
        }
        await captureProof(page, path.join(proofDir, "restored-before-release.png"));
      }
      if (scenario !== "same-draft" && scenario !== "rewind-completed") {
        await finishRead();
      }
      await expect.poll(() => send.isEnabled()).toBe(true);
      const observed = {
        scenario,
        composerText: await composer.inputValue(),
        composerFiles: await page
          .locator(".chat-attachment-thumb img")
          .evaluateAll((images) => images.map((image) => image.getAttribute("alt"))),
        readAborts: await page.evaluate(
          () =>
            (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
              .attachmentReadProof.aborts,
        ),
        pageErrors,
      };
      await captureProof(page, path.join(proofDir, "settled-before-send.png"));
      await send.click();
      const request = await gateway.waitForRequest("chat.send");
      const sent = request.params as {
        message: string;
        attachments?: { fileName: string; mimeType: string; content: string }[];
      };
      await writeFile(
        path.join(proofDir, "result.json"),
        JSON.stringify({ ...observed, sent }, null, 2),
      );
      expect(pageErrors).toEqual([]);
      expect(sent.message).toBe(expectedText);
      expect(observed.composerFiles).toEqual(retainsFile ? ["late-selection.png"] : []);
      expect(sent.attachments ?? []).toEqual(
        retainsFile
          ? [
              {
                type: "image",
                fileName: "late-selection.png",
                origin: "file",
                mimeType: "image/png",
                content: ONE_PIXEL_PNG_B64,
              },
            ]
          : [],
      );
    });
  });

  it.each([
    { attachment: false, gesture: "held Enter", expectedTurns: 1 },
    { attachment: true, gesture: "held Enter", expectedTurns: 1 },
    { attachment: false, gesture: "released and repressed Enter", expectedTurns: 2 },
    { attachment: true, gesture: "released and repressed Enter", expectedTurns: 2 },
  ])(
    "admits $expectedTurns turn(s) from $gesture during terminal history (attachment=$attachment)",
    async ({ attachment, gesture, expectedTurns }) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const held = gesture === "held Enter";
        const capture = held && attachment;
        const proofDir = path.resolve(
          process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR?.trim() || ".artifacts/control-ui-e2e",
          "held-enter",
        );
        if (capture) {
          await mkdir(proofDir, { recursive: true });
          await Promise.all(
            ["held-enter-before.png", "held-enter-after.png"].map((name) =>
              rm(path.join(proofDir, name), { force: true }),
            ),
          );
        }
        const ready = {
          content: [{ text: "Ready for the held Enter check.", type: "text" }],
          role: "assistant",
          __openclaw: { id: "held-enter-ready", seq: 1 },
        };
        const gateway = await installMockGateway(page, { historyMessages: [ready] });
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "main"));
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        await pane.getByText("Ready for the held Enter check.", { exact: true }).waitFor();
        await gateway.waitForRequest("sessions.messages.subscribe");
        const initialText = "Finish the initial synthetic turn.";
        await composer.fill(initialText);
        await composer.press("Enter");
        const initial = await gateway.waitForRequest("chat.send");
        expect(initial.params).toMatchObject({
          idempotencyKey: expect.any(String),
          message: initialText,
          sessionKey: "agent:main:main",
        });
        const initialRunId = (initial.params as { idempotencyKey: string }).idempotencyKey;
        expect(initialRunId).not.toBe("");
        await pane.getByRole("button", { name: "Stop", exact: true }).waitFor();

        const followUpText = attachment ? "" : "Submit this follow-up once per key press.";
        const fileName = "held-enter.txt";
        const fileContents = "Synthetic held Enter attachment contents.";
        await composer.fill(followUpText);
        if (attachment) {
          await pane.locator(".agent-chat__file-input").setInputFiles({
            name: fileName,
            mimeType: "text/plain",
            buffer: Buffer.from(fileContents),
          });
          await pane.locator(".chat-attachment-thumb", { hasText: fileName }).waitFor();
        }
        const terminalText = "The initial synthetic turn completed.";
        const terminalMessage = {
          content: [{ text: terminalText, type: "text" }],
          role: "assistant",
          __openclaw: { id: "held-enter-terminal", seq: 3 },
        };
        const historyMessages = [
          ready,
          {
            content: [{ text: initialText, type: "text" }],
            role: "user",
            __openclaw: {
              id: "held-enter-initial-user",
              idempotencyKey: `${initialRunId}:user`,
              seq: 2,
            },
          },
          terminalMessage,
        ];
        await gateway.setHistoryMessages(historyMessages);
        const historyBefore = (await gateway.getRequests("chat.history")).length;
        await gateway.deferNext("chat.history");
        await gateway.emitChatFinal({ runId: initialRunId, text: terminalText });
        await pane
          .locator(".chat-group.assistant .chat-bubble")
          .getByText(terminalText, { exact: true })
          .waitFor();
        await gateway.emitGatewayEvent("session.message", {
          activeRunIds: [],
          clientRunId: initialRunId,
          hasActiveRun: false,
          message: terminalMessage,
          messageId: "held-enter-terminal",
          messageSeq: 3,
          session: {
            activeRunIds: [],
            hasActiveRun: false,
            key: "agent:main:main",
            status: "done",
          },
          sessionKey: "agent:main:main",
        });
        await gateway.waitForRequest("chat.history", { after: historyBefore });
        await expect
          .poll(() => pane.getByRole("button", { name: "Send message" }).isEnabled())
          .toBe(true);
        expect(await composer.inputValue()).toBe(followUpText);
        expect(await pane.locator(".chat-attachment-thumb").count()).toBe(attachment ? 1 : 0);
        expect(await pane.locator(".chat-queue__item").count()).toBe(0);
        await composer.click();
        expect(
          await composer.evaluate((element) => ({
            focused: document.hasFocus() && document.activeElement === element,
            visibility: document.visibilityState,
          })),
        ).toEqual({ focused: true, visibility: "visible" });
        if (capture) {
          await captureProof(page, path.join(proofDir, "held-enter-before.png"), { pane });
        }

        const keyProof = await composer.evaluateHandle((element) => {
          const textarea = element as HTMLTextAreaElement;
          const events: Array<{ isTrusted: boolean; repeat: boolean }> = [];
          const record = (event: KeyboardEvent) => {
            if (event.key === "Enter" && events.length < 4) {
              events.push({ isTrusted: event.isTrusted, repeat: event.repeat });
            }
          };
          textarea.addEventListener("keydown", record, true);
          return {
            events,
            dispose: () => textarea.removeEventListener("keydown", record, true),
          };
        });
        try {
          try {
            await page.keyboard.down("Enter");
            if (!held) {
              await page.keyboard.up("Enter");
              await expect.poll(() => composer.inputValue()).toBe("");
              await expect.poll(() => pane.locator(".chat-attachment-thumb").count()).toBe(0);
              await composer.fill(followUpText);
              if (attachment) {
                await pane.locator(".agent-chat__file-input").setInputFiles({
                  name: fileName,
                  mimeType: "text/plain",
                  buffer: Buffer.from(fileContents),
                });
                await pane.locator(".chat-attachment-thumb", { hasText: fileName }).waitFor();
                await expect
                  .poll(() => pane.getByRole("button", { name: "Send message" }).isEnabled())
                  .toBe(true);
              }
            }
            await page.keyboard.down("Enter");
          } finally {
            await page.keyboard.up("Enter");
          }
          const keys = await keyProof.evaluate((proof) => proof.events);
          expect(keys).toEqual([
            { isTrusted: true, repeat: false },
            { isTrusted: true, repeat: held },
          ]);
          expect(await gateway.getRequests("chat.history")).toHaveLength(historyBefore + 1);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await expect.poll(() => composer.inputValue()).toBe("");
          await expect.poll(() => pane.locator(".chat-attachment-thumb").count()).toBe(0);
          await expect.poll(() => pane.locator(".chat-queue__item").count()).toBe(expectedTurns);

          const sendsBefore = (await gateway.getRequests("chat.send")).length;
          await gateway.deferNext("chat.send");
          await gateway.resolveDeferred("chat.history", {
            messages: historyMessages,
            sessionId: "session:agent:main:main",
            sessionInfo: {
              activeLeafEntryId: "held-enter-terminal",
              activeRunIds: [],
              hasActiveRun: false,
              key: "agent:main:main",
              status: "done",
            },
            thinkingLevel: null,
          });
          const followUp = await gateway.waitForRequest("chat.send", { after: sendsBefore });
          expect(followUp.params).toMatchObject({
            expectedLeafEntryId: "held-enter-terminal",
            idempotencyKey: expect.any(String),
            message: followUpText,
            sessionKey: "agent:main:main",
            ...(attachment
              ? {
                  attachments: [
                    {
                      content: Buffer.from(fileContents).toString("base64"),
                      fileName,
                      origin: "file",
                      mimeType: "text/plain",
                      type: "file",
                    },
                  ],
                }
              : {}),
          });
          const followUpRunId = (followUp.params as { idempotencyKey: string }).idempotencyKey;
          expect(followUpRunId).not.toBe("");
          expect(followUpRunId).not.toBe(initialRunId);
          if (!attachment) {
            expect(followUp.params).not.toHaveProperty("attachments");
          }

          await waitForCommittedState(
            page,
            ({ messageId, followUpContent, queuedTurns }) => {
              const active = document.querySelector('openclaw-chat-pane[aria-hidden="false"]');
              const input = active?.querySelector(".agent-chat__composer-combobox textarea");
              return (
                input instanceof HTMLTextAreaElement &&
                input.value === "" &&
                active?.querySelectorAll(".chat-attachment-thumb").length === 0 &&
                active
                  .querySelector(`.chat-group.user .chat-bubble[data-message-id="${messageId}"]`)
                  ?.textContent?.includes(followUpContent) === true &&
                active.querySelectorAll(".agent-chat__composer-shell .chat-queue__item").length ===
                  queuedTurns
              );
            },
            {
              messageId: `msg:send:${followUpRunId}:0`,
              followUpContent: attachment ? fileName : followUpText,
              queuedTurns: expectedTurns - 1,
            },
          );
          const observed = await pane.evaluate(
            (active, followUpContent) => {
              const readRow = (row: Element, idAttribute: string) => {
                const rect = row.getBoundingClientRect();
                return {
                  id: row.getAttribute(idAttribute),
                  visible:
                    rect.height > 0 && rect.width > 0 && rect.bottom > 0 && rect.top < innerHeight,
                };
              };
              return {
                bubbles: [...active.querySelectorAll(".chat-group.user .chat-bubble")]
                  .filter((bubble) => bubble.textContent?.includes(followUpContent))
                  .map((bubble) => readRow(bubble, "data-message-id")),
                queued: [
                  ...active.querySelectorAll(".agent-chat__composer-shell .chat-queue__item"),
                ].map((row) => {
                  const { id, visible } = readRow(row, "data-chat-queue-item");
                  return {
                    id,
                    visible,
                    text: row.querySelector(".chat-queue__text")?.textContent?.trim(),
                  };
                }),
              };
            },
            attachment ? fileName : followUpText,
          );
          console.info("held-enter admission proof", {
            attachment,
            gesture,
            keys,
            followUpRequestId: followUp.id,
            followUpRunId,
            observed,
          });
          expect(pageErrors).toEqual([]);
          if (capture) {
            await captureProof(page, path.join(proofDir, "held-enter-after.png"), { pane });
          }
          expect(observed.bubbles.map((row) => row.id)).toEqual([`msg:send:${followUpRunId}:0`]);
          for (const rows of [observed.bubbles, observed.queued]) {
            expect(rows.every((row) => row.visible && row.id)).toBe(true);
            expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
          }
          expect(
            observed.queued.every((row) => row.text === (attachment ? fileName : followUpText)),
          ).toBe(true);
          expect(observed.bubbles.length + observed.queued.length).toBe(expectedTurns);
          expect(await gateway.getRequests("chat.send")).toHaveLength(sendsBefore + 1);
        } finally {
          try {
            await keyProof.evaluate((proof) => proof.dispose());
          } finally {
            await keyProof.dispose();
          }
        }
      });
    },
  );

  it("restores an attachment staged offline after reload and reconnect", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page);
      const sessionKey = "agent:main:main";
      const text = "offline attachment draft";
      const contents = "offline attachment contents";
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor();

      await gateway.setOnline(false);
      await page.locator(".agent-chat__input--offline").waitFor();
      await composer.fill(text);
      await page.locator(".agent-chat__file-input").setInputFiles({
        name: "offline.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(contents),
      });
      await expect.poll(() => page.locator(".chat-attachment-thumb").count()).toBe(1);
      await waitForCommittedAttachmentDraft(page, sessionKey, text);

      await page.reload();
      await gateway.setOnline(true);
      await expect.poll(() => composer.inputValue()).toBe(text);
      await expect.poll(() => page.locator(".chat-attachment-thumb").count()).toBe(1);
      const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
      if (artifactDir) {
        await mkdir(artifactDir, { recursive: true });
        await captureProof(page, path.join(artifactDir, "offline-draft-restored.png"));
      }
      await composer.press("Enter");

      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({
        attachments: [
          {
            content: Buffer.from(contents).toString("base64"),
            fileName: "offline.txt",
            origin: "file",
            mimeType: "text/plain",
          },
        ],
        message: text,
        sessionKey,
      });
    });
  });

  it("keeps an unsent Matrix file out of a sibling thread's send", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const lower = "agent:main:matrix:direct:@alice:example.org:thread:$ab";
      const upper = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
      const gateway = await installMockGateway(page, {
        sessionKey: lower,
        sessions: [lower, upper].map((key) => ({ key, kind: "direct", updatedAt: 1 })),
      });
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const composer = pane.locator(".agent-chat__composer-combobox textarea");
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, lower));
      await pastePng(composer);
      await waitForCommittedAttachmentDraft(page, lower, "");

      await navigateToControlUiSession(page, upper);
      await composer.fill("Only here");
      await composer.press("Enter");
      const send = await gateway.waitForRequest("chat.send");
      expect(send.params).toMatchObject({ sessionKey: upper, message: "Only here" });
      expect(send.params).not.toHaveProperty("attachments");

      await navigateToControlUiSession(page, lower);
      await page.reload();
      await pane.locator(".chat-attachment-thumb").waitFor();
      await composer.press("Enter");
      const original = await gateway.waitForRequest("chat.send", { match: { sessionKey: lower } });
      expect(original.params).toMatchObject({
        sessionKey: lower,
        attachments: [{ fileName: "pixel.png", content: ONE_PIXEL_PNG_B64 }],
      });
    });
  });

  it("restores isolated session drafts across fresh pages and retires sent or removed attachments", async () => {
    const firstSession = "agent:main:restart-session-a";
    const secondSession = "agent:main:restart-session-b";
    const sessionsList = {
      count: 2,
      defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
      path: "",
      sessions: [
        { key: firstSession, kind: "direct", updatedAt: 2 },
        { key: secondSession, kind: "direct", updatedAt: 1 },
      ],
      ts: Date.now(),
    };
    const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
    if (artifactDir) {
      await mkdir(artifactDir, { recursive: true });
    }
    const context = await suite.browser.newContext({
      locale: "en-US",
      ...(artifactDir
        ? { recordVideo: { dir: artifactDir, size: { height: 900, width: 1280 } } }
        : {}),
      serviceWorkers: "block",
      viewport: { height: 900, width: 1280 },
    });
    const activeComposer = (page: Page) =>
      page.locator(
        'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
      );
    const activeAttachments = (page: Page) =>
      page.locator('openclaw-chat-pane[aria-hidden="false"] .chat-attachment-thumb');
    try {
      const firstPage = await context.newPage();
      await installMockGateway(firstPage, {
        methodResponses: { "sessions.list": sessionsList },
        sessionKey: firstSession,
      });
      await firstPage.goto(controlUiSessionUrl(suite.server.baseUrl, firstSession));
      await activeComposer(firstPage).fill("restart draft A with image");
      await pastePng(activeComposer(firstPage));
      await expect.poll(() => activeAttachments(firstPage).count()).toBe(1);
      await waitForCommittedAttachmentDraft(firstPage, firstSession, "restart draft A with image");

      await navigateToControlUiSession(firstPage, secondSession);
      await activeComposer(firstPage).fill("restart draft B with removable file");
      await firstPage
        .locator('openclaw-chat-pane[aria-hidden="false"] .agent-chat__file-input')
        .setInputFiles({
          name: "remove-me.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("remove this attachment"),
        });
      await expect.poll(() => activeAttachments(firstPage).count()).toBe(1);
      await waitForCommittedAttachmentDraft(
        firstPage,
        secondSession,
        "restart draft B with removable file",
      );
      await firstPage.close();

      const restoredPage = await context.newPage();
      const restoredGateway = await installMockGateway(restoredPage, {
        methodResponses: { "sessions.list": sessionsList },
        sessionKey: firstSession,
      });
      await restoredPage.goto(controlUiSessionUrl(suite.server.baseUrl, firstSession));
      await expect
        .poll(() => activeComposer(restoredPage).inputValue())
        .toBe("restart draft A with image");
      await activeAttachments(restoredPage).first().waitFor();
      expect(await activeAttachments(restoredPage).count()).toBe(1);
      if (artifactDir) {
        await captureProof(
          restoredPage,
          path.join(artifactDir, "existing-session-restart-draft-restored.png"),
        );
      }

      await navigateToControlUiSession(restoredPage, secondSession);
      await expect
        .poll(() => activeComposer(restoredPage).inputValue())
        .toBe("restart draft B with removable file");
      await activeAttachments(restoredPage).first().waitFor();
      expect(await activeAttachments(restoredPage).count()).toBe(1);
      await restoredPage
        .locator('openclaw-chat-pane[aria-hidden="false"] .chat-attachment-remove')
        .click();
      await expect.poll(() => activeAttachments(restoredPage).count()).toBe(0);

      await navigateToControlUiSession(restoredPage, firstSession);
      await activeComposer(restoredPage).press("Enter");
      const send = await restoredGateway.waitForRequest("chat.send");
      expect(send.params).toMatchObject({
        sessionKey: firstSession,
        message: "restart draft A with image",
        attachments: [
          {
            content: ONE_PIXEL_PNG_B64,
            fileName: "pixel.png",
            mimeType: "image/png",
            origin: "file",
          },
        ],
      });
      await expect.poll(() => activeComposer(restoredPage).inputValue()).toBe("");
      await expect.poll(() => activeAttachments(restoredPage).count()).toBe(0);
      await restoredPage.close();

      const clearedPage = await context.newPage();
      await installMockGateway(clearedPage, {
        methodResponses: { "sessions.list": sessionsList },
        sessionKey: firstSession,
      });
      await clearedPage.goto(controlUiSessionUrl(suite.server.baseUrl, firstSession));
      await expect.poll(() => activeComposer(clearedPage).inputValue()).toBe("");
      await expect.poll(() => activeAttachments(clearedPage).count()).toBe(0);
      await navigateToControlUiSession(clearedPage, secondSession);
      await expect
        .poll(() => activeComposer(clearedPage).inputValue())
        .toBe("restart draft B with removable file");
      await expect.poll(() => activeAttachments(clearedPage).count()).toBe(0);
      if (artifactDir) {
        await captureProof(
          clearedPage,
          path.join(artifactDir, "existing-session-restart-drafts-cleaned.png"),
        );
      }
    } finally {
      await context.close();
    }
  });

  it("rejects the file that would overflow one send's frame at intake", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        attachmentMaxBytes: 256,
        maxPayload: 256 * 1024 + 400,
      });

      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.fill("Send both files");
      await page.locator(".agent-chat__file-input").setInputFiles([
        { name: "first.txt", mimeType: "text/plain", buffer: Buffer.alloc(200, 0x61) },
        { name: "second.txt", mimeType: "text/plain", buffer: Buffer.alloc(200, 0x62) },
      ]);

      await page.locator(".app-toast").getByText("Over the size limit.", { exact: true }).waitFor();
      await expect
        .poll(() => page.locator('.chat-attachment-thumb[aria-busy="false"]').count())
        .toBe(1);
      expect(
        await page.getByRole("button", { name: "Remove second.txt", exact: true }).count(),
      ).toBe(0);

      const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
      if (artifactDir) {
        await mkdir(artifactDir, { recursive: true });
        await captureProof(page, path.join(artifactDir, "attachment-frame-rejected.png"));
      }

      await composer.press("Enter");
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({
        attachments: [{ fileName: "first.txt", mimeType: "text/plain", origin: "file" }],
        message: "Send both files",
      });
    });
  });

  it("waits for a pasted image before sending its complete gateway payload", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installDeferredAttachmentReader(page);
      const gateway = await installMockGateway(page);

      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const send = page.getByRole("button", { name: "Send message" });
      await composer.fill("Include the image that is still loading");
      await pastePng(composer);

      await expect.poll(() => send.isDisabled()).toBe(true);
      await composer.press("Enter");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);

      await page.evaluate(() => {
        const proof = (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
          .attachmentReadProof;
        if (!proof.finish) {
          throw new Error("Pasted image read was not started");
        }
        return proof.finish();
      });
      await page.getByRole("img", { name: "pixel.png" }).waitFor();
      await expect.poll(() => send.isEnabled()).toBe(true);
      await send.click();

      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({
        attachments: [
          {
            content: ONE_PIXEL_PNG_B64,
            fileName: "pixel.png",
            mimeType: "image/png",
            origin: "file",
          },
        ],
        message: "Include the image that is still loading",
      });
    });
  });

  it("keeps a session's pending image isolated while another session is active", async () => {
    const firstSession = "agent:main:attachment-session-a";
    const secondSession = "agent:main:attachment-session-b";
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installDeferredAttachmentReader(page);
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "sessions.list": {
            count: 2,
            defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
            path: "",
            sessions: [
              { key: firstSession, kind: "direct", updatedAt: 2 },
              { key: secondSession, kind: "direct", updatedAt: 1 },
            ],
            ts: Date.now(),
          },
        },
        sessionKey: firstSession,
      });

      await page.goto(controlUiSessionUrl(suite.server.baseUrl, firstSession));
      const activeComposer = () =>
        page.locator(
          'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
        );
      await activeComposer().fill("Private session A attachment");
      await pastePng(activeComposer());
      await expect
        .poll(() => page.getByRole("button", { name: "Send message" }).isDisabled())
        .toBe(true);

      await navigateToControlUiSession(page, secondSession);

      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
                .attachmentReadProof.aborts,
          ),
        )
        .toBe(0);
      await expect
        .poll(() =>
          page.locator('openclaw-chat-pane[aria-hidden="false"] .chat-attachment-thumb').count(),
        )
        .toBe(0);

      await activeComposer().fill("Safe session B message");
      await activeComposer().press("Enter");
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({
        message: "Safe session B message",
        sessionKey: secondSession,
      });
      expect((request.params as { attachments?: unknown }).attachments).toBeUndefined();

      await navigateToControlUiSession(page, firstSession);
      await page.evaluate(() => {
        const proof = (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
          .attachmentReadProof;
        if (!proof.finish) {
          throw new Error("Pasted image read was not retained");
        }
        return proof.finish();
      });
      await page
        .locator('openclaw-chat-pane[aria-hidden="false"]')
        .getByRole("img", { name: "pixel.png" })
        .waitFor();
    });
  });

  it("settles an eventless stalled attachment read through failure, preserves draft, and releases send", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installDeferredAttachmentReader(page);
      const gateway = await installMockGateway(page);

      const proofDir = path.join(suite.artifactDir, "stalled-attachment-read");
      await mkdir(proofDir, { recursive: true });

      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const send = page.getByRole("button", { name: "Send message" });
      const draftText = "Draft message while attachment read stalls";
      await composer.fill(draftText);

      await page.clock.install();
      await pastePng(composer);

      await expect.poll(() => send.isDisabled()).toBe(true);
      await page.locator(".chat-attachment-loading").waitFor();
      await captureProof(
        page,
        path.join(proofDir, "screenshot-1-attachment-stalled-preparing.png"),
      );

      await page.clock.fastForward(15_001);

      await page
        .locator(".app-toast")
        .getByText("Couldn’t attach this file.", { exact: true })
        .waitFor();
      await expect.poll(() => send.isEnabled()).toBe(true);
      await captureProof(
        page,
        path.join(proofDir, "screenshot-2-attachment-stalled-settled-error.png"),
      );

      await expect.poll(() => page.locator(".chat-attachment-thumb").count()).toBe(0);
      expect(await composer.inputValue()).toBe(draftText);

      await send.click();
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({
        message: draftText,
      });
      expect((request.params as { attachments?: unknown }).attachments).toBeUndefined();
      await expect.poll(() => composer.inputValue()).toBe("");
      await captureProof(page, path.join(proofDir, "screenshot-4-attachment-draft-sent.png"));

      const aborts = await page.evaluate(
        () =>
          (globalThis as unknown as { attachmentReadProof: DeferredAttachmentProof })
            .attachmentReadProof.aborts,
      );
      expect(aborts).toBe(1);
    });
  });
});
