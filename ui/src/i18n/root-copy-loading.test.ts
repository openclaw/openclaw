/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { useLazyEnglishTest } from "./lazy-english.test-support.ts";

const loadI18n = useLazyEnglishTest();

it("keeps uncertain admission guidance available before chat loads", async () => {
  const { manager } = await loadI18n();
  expect(manager.t("chat.queue.admissionUnverified")).toBe(
    "Couldn’t confirm whether this message was saved. Reload and review saved messages before trying again.",
  );
});

it("keeps provider-access recovery copy in startup English", async () => {
  const { manager } = await loadI18n();

  expect(manager.t("chat.providerAccessRemoved")).toBe(
    "This reply stopped because the provider was signed out. Sign in again or choose another model.",
  );
});

it("loads route subtitles with command-palette search", async () => {
  const { en, manager } = await loadI18n({ subtitles: { appearance: "Darstellung" } });
  const subtitles = en.subtitles;
  expect(manager.t("subtitles.appearance")).toBe("subtitles.appearance");
  await manager.setLocale("de");

  const catalog = await import("../components/command-palette-catalog-search.ts");
  expect(catalog.getStaticCommandPaletteCatalogItems(true)).toContainEqual(
    expect.objectContaining({
      id: "settings-appearance",
      description: "Theme and UI settings.",
    }),
  );
  expect(en.subtitles).toBe(subtitles);
  expect(manager.t("subtitles.appearance")).toBe("Darstellung");
  const connection = manager.t("subtitles.connection");
  expect(connection).toBe("Manage how this browser connects to the Gateway.");
});

it("loads executor-only copy when a slash command is executed", async () => {
  const { manager } = await loadI18n();
  expect(manager.t("chat.commandResults.unknownCommand")).toBe(
    "chat.commandResults.unknownCommand",
  );
  expect(manager.t("chat.commandResults.options")).toBe("chat.commandResults.options");
  expect(manager.t("chat.commandResults.sessionUnavailable")).toBe(
    "chat.commandResults.sessionUnavailable",
  );

  const { executeSlashCommand } = await import("../pages/chat/chat-command-executor.ts");
  const { createTestGatewayClient } = await import("../test-helpers/gateway-client.ts");
  const { createTestSessionCapability } =
    await import("../lib/sessions/session-capability.test-support.ts");
  const request = vi.fn();
  const client = createTestGatewayClient(request);
  const snapshot = { client, hello: null, phase: "connected" as const };
  const sessions = createTestSessionCapability({
    snapshot,
    subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined,
  });
  await expect(
    executeSlashCommand(client, "agent:main:main", "not-a-command", "", {
      sessions,
      sessionAccessSnapshot: snapshot,
    }),
  ).resolves.toEqual({
    content: "Couldn’t find `/not-a-command`. Type `/` to see available commands.",
  });
  expect(request).not.toHaveBeenCalled();
  expect(manager.t("chat.commandResults.options", { options: "brief, full" })).toBe(
    "Options: brief, full.",
  );
  expect(manager.t("chat.commandResults.sessionUnavailable")).toBe(
    "Couldn’t access this session. Open another session and try again.",
  );
});

it("keeps send-time provider copy eager and loads review copy with its controller", async () => {
  const { manager } = await loadI18n();
  const expectSendCopy = () => {
    expect(manager.t("chat.providerReview.pausedBody")).toBe(
      "The provider couldn’t confirm the agent understood your instructions. Review its findings before continuing.",
    );
    expect(manager.t("chat.providerReview.queuedInputHeld")).toBe(
      "Held when the provider paused this session. Review the findings before retrying this message.",
    );
  };
  expectSendCopy();
  await import("../pages/chat/chat-provider-review.ts");
  expectSendCopy();
  expect(manager.t("chat.providerReview.review")).toBe("chat.providerReview.review");

  await manager.setLocale("de");
  await import("../pages/chat/chat-provider-review-controller.tsx");
  const { registerChatProviderReviewEnglish } =
    await import("./locales/en-chat-provider-review.ts");
  for (const [key, value] of Object.entries(
    registerChatProviderReviewEnglish.catalog.chat.providerReview,
  )) {
    expect(manager.t(`chat.providerReview.${key}`)).toBe(value);
  }
  expect(manager.t("common.health")).toBe("Gesundheit");
});

it("loads recovery action copy only with its content and preserves active translations", async () => {
  const { en, manager } = await loadI18n({
    common: { health: "Gesundheit" },
    chat: { outboxRecoveryRestore: "Wiederherstellen" },
  });
  const chat = en.chat;
  await import("../pages/chat/chat-outbox-recovery.tsx");
  expect(manager.t("chat.outboxRecoveryStorageFailed")).toBe(
    "Couldn’t access your saved messages. Reload to try again. Do not clear browser site data if you want to keep them.",
  );
  expect(manager.t("chat.outboxRecoveryFull")).toBe(
    "Some messages are still saved but aren’t shown.",
  );
  expect(manager.t("chat.outboxRecoveryAttachmentMissing")).toBe(
    "An attachment could not be loaded. Review the message and reattach the file before sending.",
  );
  const { registerChatOutboxRecoveryEnglish } =
    await import("./locales/en-chat-outbox-recovery.ts");
  expect(Object.keys(registerChatOutboxRecoveryEnglish.catalog.chat).toSorted()).toEqual(
    [
      "outboxRecoveryReviewTitle",
      "outboxRecoveryConfirm",
      "outboxRecoveryRestore",
      "outboxRecoveryConflict",
      "outboxRecoveryDestinationMismatch",
      "outboxRecoveryDestinationUnavailable",
      "outboxRecoveryDraft",
      "outboxRecoveryQueued",
      "outboxRecoverySource",
      "outboxRecoveryUpdated",
      "outboxRecoveryGoal",
      "outboxRecoveryReply",
      "outboxRecoveryAttachments",
      "outboxRecoveryDelete",
      "outboxRecoveryDeleteTitle",
      "outboxRecoveryDeleteConfirm",
      "outboxRecoveryDeleteConflict",
    ].toSorted(),
  );
  for (const key of Object.keys(registerChatOutboxRecoveryEnglish.catalog.chat)) {
    expect(manager.t(`chat.${key}`)).toBe(`chat.${key}`);
  }
  await manager.setLocale("de");
  await import("../pages/chat/chat-outbox-recovery-content.tsx");
  const { registerChatComposerEnglish } = await import("./locales/en-chat-composer.ts");
  registerChatComposerEnglish();
  expect(manager.t("chat.queue.cleanupFailed")).toBe(
    "The Gateway accepted this message, but browser cleanup could not be confirmed. Reload, then review your saved messages.",
  );
  expect(en.chat).toBe(chat);
  expect(en.chat).toMatchObject(registerChatOutboxRecoveryEnglish.catalog.chat);
  for (const [key, value] of Object.entries(registerChatOutboxRecoveryEnglish.catalog.chat)) {
    expect(manager.t(`chat.${key}`)).toBe(
      key === "outboxRecoveryRestore" ? "Wiederherstellen" : value,
    );
  }
  expect(manager.t("common.health")).toBe("Gesundheit");
});
