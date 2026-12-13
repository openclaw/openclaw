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
