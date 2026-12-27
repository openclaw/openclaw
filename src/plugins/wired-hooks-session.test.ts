import { assert, describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { createHookRunnerWithRegistry } from "./hooks.test-fixtures.js";
import { PluginInstanceDrainTimeoutError } from "./plugin-instance-error.js";
import { PluginInstance } from "./plugin-instance.js";
import {
  attachSessionEndTranscriptSource,
  type PluginHookEndedTranscriptReadResult as TranscriptReadResult,
  type PluginHookSessionContext,
} from "./session-end-transcript.js";
import type { PluginHookHandlerMap } from "./types.js";

describe("session hook runner methods", () => {
  const sessionCtx = { sessionId: "abc-123", sessionKey: "agent:main:abc", agentId: "main" };
  const event = { sessionId: sessionCtx.sessionId, messageCount: 1, reason: "reset" as const };
  const emptyTail = { messages: [], totalMessages: 0, truncated: false };
  const readOptions = { maxMessages: 1, maxBytes: 1_024 };
  const tail = {
    messages: [{ role: "user", content: "remember this" }],
    totalMessages: 1,
    truncated: false,
  };
  const readerHook = (handler: (...args: unknown[]) => unknown, pluginId = "reader") => ({
    hookName: "session_end",
    pluginId,
    handler,
    conversationAccessAllowed: true as const,
  });
  function requireTranscript(context: unknown) {
    const transcript = (context as PluginHookSessionContext).endedTranscript;
    assert(transcript?.available, "expected ended transcript reader");
    return transcript;
  }
  function transcriptContext(
    readTail: (options: typeof readOptions) => Promise<TranscriptReadResult>,
  ) {
    const context = { ...sessionCtx };
    attachSessionEndTranscriptSource(context, { available: true, readTail });
    return context;
  }

  it("projects compaction and reset messages per conversation grant", async () => {
    const admitted = vi.fn();
    const metadataOnly = vi.fn();
    const { runner } = createHookRunnerWithRegistry(
      ["before_compaction", "before_reset"].flatMap((hookName) => [
        {
          hookName,
          pluginId: "reader",
          handler: admitted,
          conversationAccessAllowed: true as const,
        },
        { hookName, pluginId: "observer", handler: metadataOnly },
      ]),
    );
    const messages = [{ role: "user", content: "synthetic" }];
    await runner.runBeforeCompaction({ messageCount: 1, tokenCount: 7, messages }, {});
    await runner.runBeforeReset({ reason: "new", messages }, {});
    expect(admitted.mock.calls.map(([projectedEvent]) => projectedEvent)).toStrictEqual([
      { messageCount: 1, tokenCount: 7, messages },
      { reason: "new", messages },
    ]);
    expect(metadataOnly.mock.calls.map(([projectedEvent]) => projectedEvent)).toStrictEqual([
      { messageCount: 1, tokenCount: 7 },
      { reason: "new" },
    ]);
    for (const [index, [projectedEvent, context]] of admitted.mock.calls.entries()) {
      expect(projectedEvent).not.toBe(metadataOnly.mock.calls[index]?.[0]);
      expect(context).not.toBe(metadataOnly.mock.calls[index]?.[1]);
    }
  });

  it("scopes ended transcript access to an admitted session_end handler", async () => {
    let retained: ReturnType<typeof requireTranscript> | undefined;
    const readTail = vi.fn(async () => tail);
    const admitted = async (_event: unknown, context: unknown) => {
      const transcript = requireTranscript(context);
      retained = transcript;
      await expect(transcript.readTail({ maxMessages: 10, maxBytes: 4_096 })).resolves.toEqual(
        tail,
      );
    };
    const metadataOnly = vi.fn();
    const { runner } = createHookRunnerWithRegistry([
      readerHook(admitted),
      { hookName: "session_end", pluginId: "metadata", handler: metadataOnly },
    ]);
    const context = transcriptContext(readTail);

    await runner.runSessionEnd(event, context);

    expect(metadataOnly).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        endedTranscript: {
          available: false,
          reason: "conversation-access-required",
        },
      }),
    );
    expect(readTail).toHaveBeenCalledOnce();
    assert(retained);
    await expect(retained.readTail(readOptions)).rejects.toThrow("no longer active");
  });

  it.each(["pending", "fulfilled"] as const)(
    "rejects a detached %s transcript read after its handler returns",
    async (mode) => {
      const read = createDeferredCore<TranscriptReadResult>();
      let inFlight: Promise<unknown> | undefined;
      const { runner } = createHookRunnerWithRegistry([
        readerHook((_event, context) => {
          inFlight = requireTranscript(context).readTail(readOptions);
          // Preserve both the async handler and synchronous immediately-fulfilled regression.
          return mode === "pending" ? Promise.resolve() : undefined;
        }),
      ]);
      const context = transcriptContext(() => read.promise);
      if (mode === "fulfilled") {
        read.resolve(tail);
      }
      await runner.runSessionEnd(event, context);
      read.resolve(emptyTail);
      await expect(inFlight).rejects.toThrow("no longer active");
    },
  );

  it("rejects transcript reads at forced plugin retirement", async () => {
    vi.useFakeTimers();
    const firstRead = createDeferredCore<TranscriptReadResult>();
    const readTail = vi
      .fn()
      .mockImplementationOnce(() => firstRead.promise)
      .mockResolvedValue(emptyTail);
    const entered = createDeferredCore();
    const handlerGate = createDeferredCore();
    let transcript: ReturnType<typeof requireTranscript> | undefined;
    let inFlight: Promise<unknown> | undefined;
    const { registry, runner } = createHookRunnerWithRegistry([
      readerHook(() => undefined, "retiring-reader"),
    ]);
    const instance = new PluginInstance("retiring-reader", {
      record: registry.plugins[0]!,
      registry,
    });
    const retiringHandler: PluginHookHandlerMap["session_end"] = async (_event, context) => {
      transcript = requireTranscript(context);
      inFlight = transcript.readTail(readOptions);
      inFlight.catch(() => {});
      entered.resolve();
      await handlerGate.promise;
    };
    registry.typedHooks[0]!.handler = instance.wrap(retiringHandler);
    const context = transcriptContext(readTail);
    const running = runner.runSessionEnd(event, context);
    let disposing: ReturnType<PluginInstance["dispose"]> | undefined;

    try {
      await entered.promise;
      assert(transcript);

      disposing = instance.dispose();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(instance.lifecycle.signal.aborted).toBe(false);
      await expect(transcript.readTail(readOptions)).resolves.toEqual(emptyTail);

      await vi.advanceTimersByTimeAsync(1);
      expect(instance.lifecycle.signal.aborted).toBe(true);
      const callsAtRetirement = readTail.mock.calls.length;
      await expect(transcript.readTail(readOptions)).rejects.toThrow("no longer active");
      expect(readTail).toHaveBeenCalledTimes(callsAtRetirement);

      firstRead.resolve(emptyTail);
      await expect(inFlight).rejects.toThrow("no longer active");
      handlerGate.resolve();
      await running;
      const disposal = await disposing!;
      const timeout = disposal.errors[0];
      assert(timeout instanceof PluginInstanceDrainTimeoutError);
      await timeout.settled;
    } finally {
      handlerGate.resolve();
      firstRead.resolve(emptyTail);
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.allSettled([running, disposing ?? instance.dispose()]);
      vi.useRealTimers();
    }
  });
});
