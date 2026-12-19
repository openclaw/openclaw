import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  approveTopicInput,
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchReplyWithBufferedBlockDispatcher,
  dispatchAndDrainNaming,
  generateTopicLabel,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import {
  getTopicLabelMetadata,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

function waitForNaming<T>(check: () => T | Promise<T>) {
  return vi.waitFor(check, { timeout: 20_000 });
}

describeTelegramDispatch("Telegram topic label ownership", () => {
  beforeEach(async () => {
    await captureRuntimeConfigAsyncReader()();
  });
  afterEach(() => vi.restoreAllMocks());
  it("does not schedule a title from metadata when the model turn is blocked", async () => {
    const base = createContext();
    mockDefaultSessionEntry({ sessionId: "new" });
    approveTopicInput.mockReturnValueOnce(undefined);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Blocked private text",
          ThreadLabel: "New Thread",
          MessageSid: "13",
        },
      }),
      bot,
      streamMode: "off",
    });
    expect(approveTopicInput).toHaveBeenCalledWith("Blocked private text");
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });
  it("preserves an explicit label that looks like a placeholder", async () => {
    const base = createContext();
    const target = {
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
    };
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "manual-placeholder", updatedAt: 1 },
      prepare: () => ({ label: "New Chat", topicName: "New Chat" }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({
      sessionId: "manual-placeholder",
      label: "New Chat",
      topicName: "New Chat",
    });
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Review invoice",
          ThreadLabel: "New Chat",
          MessageSid: "1",
        },
      }),
      bot,
      streamMode: "off",
    });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect((await sdk.getSessionEntryAsync(target))?.label).toBe("New Chat");
  });

  it("keeps an established legacy New Chat title with no edit provenance", async () => {
    const base = createContext();
    const name = "New Chat";
    const entry = {
      sessionId: "legacy-chat",
      systemSent: true,
      topicName: name,
      displayName: name,
    };
    const target = {
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
    };
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: entry.sessionId, updatedAt: 1 },
      prepare: () => ({ systemSent: true, topicName: name, displayName: name }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry(entry);
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name }, scope);
    expect((await getTopicLabelMetadata(123, 777, scope))?.isNameExplicit).toBeUndefined();
    generateTopicLabel.mockResolvedValueOnce("Unwanted replacement");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Review invoice",
          ThreadLabel: name,
          MessageSid: "3",
        },
      }),
      bot,
      streamMode: "off",
    });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({ name });
    expect(await sdk.getSessionEntryAsync(target)).toMatchObject({
      topicName: name,
      displayName: name,
    });
  });

  it.each(["New Chat", "New Thread"])(
    "does not treat an observed Telegram edit to %s as an implicit title",
    async (name) => {
      const base = createContext();
      const target = {
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
      };
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "explicit-topic", updatedAt: 1 },
        prepare: () => ({ topicName: name, displayName: name }),
        authority: { kind: "host", assertCurrent() {} },
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({ sessionId: "explicit-topic", topicName: name, displayName: name });
      const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
      await updateTopicName(
        123,
        777,
        {
          name,
          isNameImplicit: true,
          labelState: { sessionId: "explicit-topic", remainingMessages: 1 },
        },
        scope,
      );
      const { resolveTelegramForumTopicMetadata } = await import("./forum-topic-metadata.js");
      await resolveTelegramForumTopicMetadata({
        msg: {
          message_id: 1,
          date: 1,
          chat: { id: 123, type: "private", first_name: "Tester" },
          message_thread_id: 777,
          forum_topic_edited: { name },
        },
        threadId: 777,
        scope,
      });
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchAndDrainNaming({
        context: createContext({
          accountId: "default",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Review invoice",
            ThreadLabel: name,
            MessageSid: "2",
          },
        }),
        bot,
        streamMode: "off",
      });
      expect(generateTopicLabel).not.toHaveBeenCalled();
      expect(edit).not.toHaveBeenCalled();
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        name,
        isNameExplicit: true,
        labelState: { sessionId: "explicit-topic", remainingMessages: 6 },
      });
      expect(await sdk.getSessionEntryAsync(target)).toMatchObject({
        topicName: name,
        displayName: name,
      });
    },
  );

  it.each(["cached", "uncached"] as const)(
    "keeps a manual edit made while reset state is being read (%s)",
    async (cacheKind) => {
      const base = createContext();
      const target = {
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
      };
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "manual-planning", updatedAt: 1 },
        prepare: () => ({ topicName: "Email" }),
        authority: { kind: "host", assertCurrent() {} },
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({ sessionId: "manual-planning", topicName: "Email" });
      const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
      if (cacheKind === "cached") {
        await updateTopicName(123, 777, { name: "Email" }, scope);
      }
      const runtime = await import("openclaw/plugin-sdk/reply-dispatch-runtime");
      vi.spyOn(runtime, "readConversationLabelResetState").mockImplementationOnce(async () => {
        const { resolveTelegramForumTopicMetadata } = await import("./forum-topic-metadata.js");
        await resolveTelegramForumTopicMetadata({
          msg: {
            message_id: 1,
            date: 1,
            chat: { id: 123, type: "private", first_name: "Tester" },
            message_thread_id: 777,
            forum_topic_edited: { name: "New Chat" },
          },
          threadId: 777,
          scope,
        });
        return undefined;
      });
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchAndDrainNaming({
        context: createContext({
          accountId: "default",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Review invoice",
            ThreadLabel: "Email",
            MessageSid: "1",
          },
        }),
        bot,
        streamMode: "off",
      });
      expect(generateTopicLabel).not.toHaveBeenCalled();
      expect(edit).not.toHaveBeenCalled();
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        name: "New Chat",
        isNameExplicit: true,
        labelState: undefined,
      });
    },
  );

  it("retains a same-name explicit edit observed during the Telegram call", async () => {
    const base = createContext();
    const target = {
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
    };
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "same-name-edit", updatedAt: 1 },
      prepare: () => ({ topicName: "New Chat" }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "same-name-edit", topicName: "New Chat" });
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    generateTopicLabel.mockResolvedValueOnce("Invoice review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
      const { resolveTelegramForumTopicMetadata } = await import("./forum-topic-metadata.js");
      await resolveTelegramForumTopicMetadata({
        msg: {
          message_id: 1,
          date: 1,
          chat: { id: 123, type: "private", first_name: "Tester" },
          message_thread_id: 777,
          forum_topic_edited: { name: "Invoice review" },
        },
        threadId: 777,
        scope,
      });
      return true;
    });
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Review invoice",
          ThreadLabel: "New Chat",
          MessageSid: "1",
        },
      }),
      bot,
      streamMode: "off",
    });
    expect(edit).toHaveBeenCalledOnce();
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      name: "Invoice review",
      isNameExplicit: true,
      labelState: undefined,
    });
  });

  it("records the accepted native name but preserves a session rename during the Telegram call", async () => {
    const base = createContext();
    const target = {
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
    };
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    const authority = { kind: "host" as const, assertCurrent() {} };
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "session-edit-in-flight", updatedAt: 1 },
      prepare: () => ({ topicName: "New Chat" }),
      authority,
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "session-edit-in-flight", topicName: "New Chat" });
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    generateTopicLabel.mockResolvedValueOnce("Invoice review");
    const bot = createBot();
    vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
      await sdk.prepareSessionEntryPatch({
        ...target,
        prepare: () => ({ label: "Manual title" }),
        authority,
        requireWriteSuccess: true,
      });
      return true;
    });
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Review invoice",
          ThreadLabel: "New Chat",
          MessageSid: "1",
        },
      }),
      bot,
      streamMode: "off",
    });
    expect((await sdk.getSessionEntryAsync(target))?.label).toBe("Manual title");
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      name: "Invoice review",
      isNameImplicit: undefined,
      labelState: undefined,
    });
  });

  it.each([
    ["reset", false],
    ["reset", true],
    ["reset and native edit", false],
    ["reset and native edit", true],
  ] as const)(
    "settles a successful Telegram edit after %s (has label: %s) without restoring old ownership",
    async (change, hasLabel) => {
      const base = createContext();
      const target = {
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
      };
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const authority = { kind: "host" as const, assertCurrent() {} };
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "same-session", lifecycleRevision: "before", updatedAt: 1 },
        prepare: () => ({
          topicName: "QA Garden",
          displayName: "QA Garden",
          ...(hasLabel ? { label: "QA Garden" } : {}),
        }),
        authority,
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "same-session",
        lifecycleRevision: "before",
        topicName: "QA Garden",
        displayName: "QA Garden",
        ...(hasLabel ? { label: "QA Garden" } : {}),
        systemSent: true,
      });
      const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
      await updateTopicName(
        123,
        777,
        {
          name: "QA Garden",
          labelState: { sessionId: "older-session", remainingMessages: 0 },
        },
        scope,
      );
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      });
      generateTopicLabel.mockResolvedValueOnce("QA Astronomy");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
        await sdk.prepareSessionEntryPatch({
          ...target,
          prepare: () => ({ lifecycleRevision: "after" }),
          authority,
          requireWriteSuccess: true,
        });
        if (change === "reset and native edit") {
          await updateTopicName(123, 777, { name: "Manual name", isNameExplicit: true }, scope);
        }
        return true;
      });
      await dispatchAndDrainNaming(
        {
          context: createContext({
            accountId: "default",
            ctxPayload: {
              ...base.ctxPayload,
              RawBody: "Explore astronomy",
              ThreadLabel: "QA Garden",
              MessageSid: "1",
            },
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
      expect(edit).toHaveBeenCalledWith(123, 777, { name: "QA Astronomy" });
      const settled = await sdk.getSessionEntryAsync(target);
      expect(settled?.sessionId).toBe("same-session");
      expect(settled?.lifecycleRevision).toBe("after");
      expect(settled?.topicName).toBe("QA Astronomy");
      expect(settled?.label).toBe(hasLabel ? "QA Astronomy" : undefined);
      const observed = await getTopicLabelMetadata(123, 777, scope);
      expect(observed?.name).toBe(change === "reset" ? "QA Astronomy" : "Manual name");
      expect(observed?.isNameExplicit).toBe(change === "reset" ? undefined : true);
      expect(observed?.labelState).toBeUndefined();
    },
  );

  it("preserves a placeholder-looking manual label set during inference", async () => {
    const base = createContext();
    const target = {
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
    };
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "manual-race", updatedAt: 1 },
      prepare: () => ({ topicName: "New Chat" }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "manual-race", topicName: "New Chat" });
    const runtime = await import("openclaw/plugin-sdk/reply-dispatch-runtime");
    const resetReader = vi.spyOn(runtime, "readConversationLabelResetState");
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    let release!: (name: string) => void;
    const generated = new Promise<string>((resolve) => {
      release = resolve;
    });
    generateTopicLabel.mockImplementationOnce(async () => await generated);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const pending = dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Review invoice",
          ThreadLabel: "New Chat",
          MessageSid: "1",
        },
      }),
      bot,
      streamMode: "off",
    });
    try {
      await waitForNaming(() => expect(generateTopicLabel).toHaveBeenCalledOnce());
      expect(resetReader).not.toHaveBeenCalled();
      await sdk.prepareSessionEntryPatch({
        ...target,
        prepare: () => ({ label: "New Chat" }),
        authority: { kind: "host", assertCurrent() {} },
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "manual-race",
        topicName: "New Chat",
        label: "New Chat",
      });
      release("Invoice review");
      await pending;
      expect(edit).not.toHaveBeenCalled();
      expect((await sdk.getSessionEntryAsync(target))?.label).toBe("New Chat");
    } finally {
      release("Invoice review");
      await pending;
    }
  });

  it.each([true, false])(
    "claims the generated label only when available (occupied=%s)",
    async (occupied) => {
      const base = createContext();
      const sessionKey = base.ctxPayload.SessionKey!;
      const storePath = base.turn.storePath;
      const scope = resolveTelegramDirectTopicNameCacheScope(storePath, "default");
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const target = { agentId: "default", storePath, sessionKey };
      const authority = { kind: "host" as const, assertCurrent() {} };
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "new", updatedAt: 1 },
        prepare: () => ({ sessionId: "new", label: "Email", topicName: "Email" }),
        authority,
        requireWriteSuccess: true,
      });
      if (occupied) {
        await sdk.prepareSessionEntryPatch({
          ...target,
          sessionKey: "agent:default:other",
          fallbackEntry: { sessionId: "other", updatedAt: 1 },
          prepare: () => ({ label: "Lisbon trip" }),
          authority,
          requireWriteSuccess: true,
        });
      }
      mockDefaultSessionEntry({
        sessionId: "new",
        label: "Email",
        topicName: "Email",
        systemSent: true,
      });
      await updateTopicName(
        123,
        777,
        { name: "Email", labelState: { sessionId: "old", remainingMessages: 0 } },
        scope,
      );
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      });
      const log = vi.spyOn(runtimeEnv, "logVerbose");
      approveTopicInput.mockReturnValueOnce("Plan a Lisbon trip");
      generateTopicLabel.mockResolvedValueOnce("Lisbon trip");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchAndDrainNaming({
        context: createContext({
          accountId: "default",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "PRIVATE replaced by approval",
            ThreadLabel: "Email",
            MessageSid: "12",
          },
        }),
        bot,
        streamMode: "off",
      });
      await waitForNaming(() => expect(generateTopicLabel).toHaveBeenCalledOnce());
      expect(generateTopicLabel.mock.calls[0]![0].userMessage).not.toContain("PRIVATE");
      expect(generateTopicLabel.mock.calls[0]![0].userMessage).toContain("Plan a Lisbon trip");
      if (occupied) {
        await waitForNaming(() =>
          expect(
            log.mock.calls.some(([message]) => message.includes("label is already in use")) ||
              edit.mock.calls.length > 0,
          ).toBe(true),
        );
        expect(log).toHaveBeenCalledWith(expect.stringContaining("label is already in use"));
        expect(edit).not.toHaveBeenCalled();
        expect((await sdk.getSessionEntryAsync(target))?.label).toBe("Email");
      } else {
        await waitForNaming(() =>
          expect(edit).toHaveBeenCalledWith(123, 777, { name: "Lisbon trip" }),
        );
        expect((await sdk.getSessionEntryAsync(target))?.label).toBe("Lisbon trip");
      }
    },
  );

  it.each(["reset", "manual rename"] as const)(
    "rejects a %s after label claim but before the Telegram edit",
    async (change) => {
      const base = createContext();
      const sessionKey = base.ctxPayload.SessionKey!;
      const storePath = base.turn.storePath;
      const scope = resolveTelegramDirectTopicNameCacheScope(storePath, "default");
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const runtime = await import("openclaw/plugin-sdk/session-store-runtime");
      const target = { agentId: "default", storePath, sessionKey };
      const authority = { kind: "host" as const, assertCurrent() {} };
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "new", lifecycleRevision: "before", updatedAt: 1 },
        prepare: () => ({ label: "Email", topicName: "Email" }),
        authority,
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "new",
        lifecycleRevision: "before",
        label: "Email",
        topicName: "Email",
        systemSent: true,
      });
      await updateTopicName(
        123,
        777,
        { name: "Email", labelState: { sessionId: "old", remainingMessages: 0 } },
        scope,
      );
      vi.spyOn(runtime, "prepareSessionEntryLabelClaim").mockImplementationOnce(async (params) => {
        const claimed = await sdk.prepareSessionEntryLabelClaim(params);
        expect(claimed).toBe(true);
        await sdk.prepareSessionEntryPatch({
          ...target,
          prepare: () =>
            change === "reset"
              ? { lifecycleRevision: "after" }
              : { label: "Manual", topicName: "Manual" },
          authority,
          requireWriteSuccess: true,
        });
        return claimed;
      });
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      });
      const log = vi.spyOn(runtimeEnv, "logVerbose");
      generateTopicLabel.mockResolvedValueOnce("Lisbon trip");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchAndDrainNaming({
        context: createContext({
          accountId: "default",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Plan a trip",
            ThreadLabel: "Email",
            MessageSid: "12",
          },
        }),
        bot,
        streamMode: "off",
      });
      await waitForNaming(() =>
        expect(
          log.mock.calls.some(([message]) => message.includes("before Telegram edit")) ||
            edit.mock.calls.length > 0,
        ).toBe(true),
      );
      expect(edit).not.toHaveBeenCalled();
      const current = await sdk.getSessionEntryAsync(target);
      if (change === "reset") {
        expect(current?.lifecycleRevision).toBe("after");
        expect(current?.label).toBe("Email");
        expect(current?.topicName).toBe("Email");
        expect(current?.displayName).not.toBe("Lisbon trip");
      } else {
        expect(current?.label).toBe("Manual");
        expect(current?.topicName).toBe("Manual");
      }
    },
  );

  it.each(["reset", "manual", "manual-same"] as const)(
    "settles a rejected Telegram edit after %s without overwriting later names",
    async (change) => {
      const base = createContext();
      const target = {
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
      };
      const scope = resolveTelegramDirectTopicNameCacheScope(target.storePath, "default");
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const authority = { kind: "host" as const, assertCurrent() {} };
      await sdk.prepareSessionEntryPatch({
        ...target,
        fallbackEntry: { sessionId: "new", lifecycleRevision: "before", updatedAt: 1 },
        prepare: () => ({ label: "Email", displayName: "Email", topicName: "Email" }),
        authority,
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "new",
        lifecycleRevision: "before",
        label: "Email",
        displayName: "Email",
        topicName: "Email",
      });
      await updateTopicName(
        123,
        777,
        { name: "Email", labelState: { sessionId: "old", remainingMessages: 0 } },
        scope,
      );
      generateTopicLabel.mockResolvedValueOnce("Lisbon trip");
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      });
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
        const name = change === "manual-same" ? "Lisbon trip" : "Manual";
        await sdk.prepareSessionEntryPatch({
          ...target,
          prepare: () =>
            change === "reset"
              ? { lifecycleRevision: "after" }
              : { lifecycleRevision: "after", label: name, displayName: name, topicName: name },
          authority,
          requireWriteSuccess: true,
        });
        if (change !== "reset") {
          await updateTopicName(123, 777, { name }, scope);
        }
        throw new Error("Telegram rejected the edit");
      });
      await dispatchAndDrainNaming({
        context: createContext({
          accountId: "default",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Plan a trip",
            ThreadLabel: "Email",
            MessageSid: "12",
          },
        }),
        bot,
        streamMode: "off",
      });
      expect(edit).toHaveBeenCalledOnce();
      const entry = await sdk.getSessionEntryAsync(target);
      const expected =
        change === "reset" ? "Email" : change === "manual-same" ? "Lisbon trip" : "Manual";
      expect(entry).toMatchObject({
        lifecycleRevision: "after",
        label: expected,
        displayName: expected,
        topicName: expected,
      });
    },
  );

  it("preserves unique labels when Telegram rename fails and the old label is claimed", async () => {
    const base = createContext();
    const sessionKey = base.ctxPayload.SessionKey!;
    const storePath = base.turn.storePath;
    const scope = resolveTelegramDirectTopicNameCacheScope(storePath, "default");
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    const target = { agentId: "default", storePath, sessionKey };
    const authority = { kind: "host" as const, assertCurrent() {} };
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "new", updatedAt: 1 },
      prepare: () => ({ label: "Email", topicName: "Email" }),
      authority,
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({
      sessionId: "new",
      label: "Email",
      topicName: "Email",
      systemSent: true,
    });
    await updateTopicName(
      123,
      777,
      { name: "Email", labelState: { sessionId: "old", remainingMessages: 0 } },
      scope,
    );
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    generateTopicLabel.mockResolvedValueOnce("Lisbon trip");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    edit.mockImplementationOnce(async () => {
      await sdk.prepareSessionEntryPatch({
        ...target,
        sessionKey: "agent:default:other",
        fallbackEntry: { sessionId: "other", updatedAt: 1 },
        prepare: () => ({ label: "Email" }),
        authority,
        requireWriteSuccess: true,
      });
      throw new Error("edit unavailable");
    });
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Plan a trip",
          ThreadLabel: "Email",
          MessageSid: "12",
        },
      }),
      bot,
      streamMode: "off",
    });
    await waitForNaming(() =>
      expect(log).toHaveBeenCalledWith(expect.stringContaining("auto-topic-label: failed:")),
    );
    expect(edit).toHaveBeenCalledOnce();
    expect((await sdk.getSessionEntryAsync(target))?.label).toBe("Lisbon trip");
    expect(
      (await sdk.getSessionEntryAsync({ ...target, sessionKey: "agent:default:other" }))?.label,
    ).toBe("Email");
    expect((await getTopicLabelMetadata(123, 777, scope))?.name).toBe("Email");
  });

  it("preserves a manual label added after a non-claim title update", async () => {
    const base = createContext();
    const sessionKey = base.ctxPayload.SessionKey!;
    const storePath = base.turn.storePath;
    const scope = resolveTelegramDirectTopicNameCacheScope(storePath, "default");
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    const runtime = await import("openclaw/plugin-sdk/session-store-runtime");
    const target = { agentId: "default", storePath, sessionKey };
    const authority = { kind: "host" as const, assertCurrent() {} };
    await sdk.prepareSessionEntryPatch({
      ...target,
      fallbackEntry: { sessionId: "new", updatedAt: 1 },
      prepare: () => ({ topicName: "Email" }),
      authority,
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "new", topicName: "Email", systemSent: true });
    await updateTopicName(
      123,
      777,
      { name: "Email", labelState: { sessionId: "old", remainingMessages: 0 } },
      scope,
    );
    vi.spyOn(runtime, "prepareSessionEntryPatch").mockImplementationOnce(async (params) => {
      const result = await sdk.prepareSessionEntryPatch(params);
      await sdk.prepareSessionEntryPatch({
        ...target,
        prepare: () => ({ label: "Manual" }),
        authority,
        requireWriteSuccess: true,
      });
      return result;
    });
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    generateTopicLabel.mockResolvedValueOnce("Lisbon trip");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchAndDrainNaming({
      context: createContext({
        accountId: "default",
        ctxPayload: {
          ...base.ctxPayload,
          RawBody: "Plan a trip",
          ThreadLabel: "Email",
          MessageSid: "12",
        },
      }),
      bot,
      streamMode: "off",
    });
    await waitForNaming(() =>
      expect(
        log.mock.calls.some(([message]) => message.includes("before Telegram edit")) ||
          edit.mock.calls.length > 0,
      ).toBe(true),
    );
    expect(edit).not.toHaveBeenCalled();
    expect((await sdk.getSessionEntryAsync(target))?.label).toBe("Manual");
  });
});
