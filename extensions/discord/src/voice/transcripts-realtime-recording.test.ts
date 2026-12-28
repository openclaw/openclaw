import assert from "node:assert/strict";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { CommandInteraction } from "../internal/discord.js";
import { createDiscordVoiceCommand } from "./command.js";
import { createDiscordRecordingFixture } from "./transcripts-recording.test-support.js";
import {
  discordVoiceTranscriptsSourceProvider,
  setDiscordTranscriptsVoiceManager,
} from "./transcripts-source.js";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

const OWNER = "100000000000000001";
const unavailable = {
  text: undefined,
  decision: {
    capability: "audio",
    outcome: "skipped",
    attachments: [{ attachmentIndex: 0, attempts: [] }],
    attachmentDispositions: { 0: { kind: "no-model" } },
    attachmentProcessing: { 0: "omitted" },
  },
} satisfies Awaited<ReturnType<PluginRuntime["mediaUnderstanding"]["transcribeAudioFile"]>>;

defineDiscordVoiceTests((harness) => {
  const {
    expect,
    it,
    vi,
    startTranscripts,
    stopTranscripts,
    transcribeAudioFileMock,
    lastRealtimeBridgeParams,
    emitFinalRealtimeUserTranscript,
    agentCommandMock,
    realtimeSessionMock,
    resolveVoiceIngressWithParticipantsMock,
  } = harness;
  const fixture = createDiscordRecordingFixture(harness);

  it("records the assistant final separately from batch-transcribed participant speech", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("assistant", "Part", false);
    provider.onTranscript?.("assistant", " ", true);
    provider.onTranscript?.("assistant", "The answer.", true);
    await stopTranscripts();
    provider.onTranscript?.("assistant", "After stop.", true);
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([expect.any(String), "The answer."]);
    expect(f.sink).toHaveBeenLastCalledWith(
      expect.objectContaining({ speaker: { id: "assistant", label: "Assistant" }, final: true }),
    );
  });

  it("writes the batch question before an assistant final received while transcription is pending", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "The question?" };
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
    await receiving;
    try {
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
      lastRealtimeBridgeParams().onTranscript?.("assistant", "The answer.", true);
      expect(f.sink).not.toHaveBeenCalled();
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["The question?", "The answer."]),
    );
  });

  it("records an answer after an earlier chunk was transcribed during the same input", async () => {
    const f = await fixture("bidi", false, {
      tools: { media: { audio: { maxBytes: 192_044 } } },
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    const stream = f.streams.get(OWNER)!;
    try {
      stream.write(Buffer.alloc(192_000, 1));
      await vi.waitFor(() => expect(f.sink).toHaveBeenCalledOnce());
      stream.end(Buffer.alloc(192_000, 2));
      await receiving;
      await f.entry.processingQueue;
      lastRealtimeBridgeParams().onTranscript?.("assistant", "The answer.", true);
      await vi.waitFor(() =>
        expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
          "audio-1-192000",
          "audio-2-192000",
          "The answer.",
        ]),
      );
    } finally {
      stream.end();
      await receiving;
    }
  });

  it("records an assistant final flushed by the provider during leave", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    realtimeSessionMock.close.mockImplementationOnce(() => {
      provider.onTranscript?.("assistant", "Closing answer.", true);
    });
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([expect.any(String), "Closing answer."]);
    expect(f.sink).toHaveBeenLastCalledWith(
      expect.objectContaining({ speaker: { id: "assistant", label: "Assistant" } }),
    );
  });

  it.each([
    "unresolved batch",
    "queued participant final",
    "retired speaker",
    "leave in progress",
  ] as const)("saves the accepted answer once on explicit stop (%s)", async (mode) => {
    const queued = mode === "queued participant final";
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    if (queued) {
      transcribeAudioFileMock.mockResolvedValue(unavailable);
    }
    const events: string[] = [];
    const sink = vi.fn((utterance: { text: string }) => {
      events.push(utterance.text);
    });
    await startTranscripts(f.manager, sink);
    if (queued) {
      await f.audio(OWNER, 1);
    }
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    const answers = () => events.filter((text) => text === "Answer.").length;
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(queued ? 2 : 1));
      const provider = lastRealtimeBridgeParams();
      if (queued) {
        provider.onTranscript?.("user", "Question?", true);
      }
      provider.onTranscript?.("assistant", "Answer.", true);
      if (mode === "retired speaker") {
        const retired = harness.lastRealtimeBridge();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
        try {
          harness.beginSpeakerTurn(f.entry, { userId: "guest", senderIsOwner: false }).close();
          expect(retired.session.close).toHaveBeenCalledOnce();
        } finally {
          clock.mockRestore();
        }
      }
      expect(answers()).toBe(0);
      const leaving = mode === "leave in progress" ? f.manager.leave({ guildId: "g1" }) : undefined;
      expect(await stopTranscripts()).toMatchObject({ ok: true });
      events.push("stopped");
      await leaving;
      provider.onTranscript?.("assistant", "After stop.", true);
      expect(answers()).toBe(1);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await f.manager.leave({ guildId: "g1" });
    expect(events.slice(-2)).toEqual(["Answer.", "stopped"]);
    expect(answers()).toBe(1);
    expect(events).not.toContain("After stop.");
  });

  it.each(["stop", "replacement during stop", "repeated stop"] as const)(
    "bounds the stop drain to answers already received (%s)",
    async (mode) => {
      const f = await fixture("bidi");
      const write = createDeferred<void>();
      const texts: string[] = [];
      const statuses: string[] = [];
      const sink = vi.fn(async (utterance: { text: string }) => {
        texts.push(utterance.text);
        if (utterance.text === "First.") {
          await write.promise;
        }
      });
      const replacement = vi.fn();
      setDiscordTranscriptsVoiceManager({ accountId: "default", manager: f.manager });
      const source = {
        providerId: "discord-voice",
        accountId: "default",
        guildId: "g1",
        channelId: "1001",
      };
      await discordVoiceTranscriptsSourceProvider.start!({
        session: { sessionId: "notes-1", source, startedAt: new Date().toISOString() },
        onUtterance: sink,
        onStatus: () => {
          statuses.push(texts.at(-1) ?? "");
        },
      });
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      provider.onTranscript?.("assistant", "First.", true);
      provider.onTranscript?.("assistant", "Second.", true);
      await vi.waitFor(() => expect(texts).toContain("First."));
      const stopping = stopTranscripts();
      provider.onTranscript?.("assistant", "After stop.", true);
      const repeated = mode === "repeated stop" ? stopTranscripts() : undefined;
      if (mode === "replacement during stop") {
        await startTranscripts(f.manager, replacement, "notes-2");
      }
      write.resolve();
      expect(await stopping).toMatchObject({ ok: true });
      await repeated;
      const replaced = mode === "replacement during stop";
      expect(texts.filter((text) => text !== "audio-1-96000")).toEqual(
        replaced ? ["First."] : ["First.", "Second."],
      );
      expect(statuses).toEqual([replaced ? "First." : "Second."]);
      expect(replacement).not.toHaveBeenCalled();
      if (replaced) {
        expect(await stopTranscripts("notes-2")).toMatchObject({ ok: true });
      }
    },
  );

  it.each(["batch participant", "realtime participant"] as const)(
    "accepts no late %s text while the stop drain is writing",
    async (kind) => {
      const realtime = kind === "realtime participant";
      const f = await fixture("bidi");
      const write = createDeferred<void>();
      const batch = createDeferred<void>();
      const texts: string[] = [];
      const held = realtime ? "Question?" : "Answer.";
      if (realtime) {
        transcribeAudioFileMock.mockResolvedValue(unavailable);
      }
      await startTranscripts(f.manager, async ({ text }) => {
        texts.push(text);
        if (text === held) {
          await write.promise;
        }
      });
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      try {
        if (realtime) {
          provider.onTranscript?.("user", "Question?", true);
          await vi.waitFor(() => expect(texts).toContain("Question?"));
        } else {
          transcribeAudioFileMock.mockImplementationOnce(async () => {
            await batch.promise;
            return { text: "Late batch." };
          });
          const previous = f.streams.get(OWNER);
          const receiving = f.begin(OWNER);
          await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
          f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
          await receiving;
          await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        }
        provider.onTranscript?.("assistant", "Answer.", true);
        const stopping = stopTranscripts();
        if (realtime) {
          provider.onTranscript?.("user", "After stop?", true);
        } else {
          await vi.waitFor(() => expect(texts).toContain("Answer."));
          batch.resolve();
          await f.entry.processingQueue;
        }
        write.resolve();
        await stopping;
      } finally {
        write.resolve();
        batch.resolve();
        await f.entry.processingQueue;
      }
      expect(texts).toEqual(realtime ? ["Question?", "Answer."] : ["audio-1-96000", "Answer."]);
    },
  );

  it("stops a replacement without waiting for the previous capture's write", async () => {
    const f = await fixture("bidi");
    const write = createDeferred<void>();
    const sink = vi.fn(async ({ text }: { text: string }) => {
      if (text === "First.") {
        await write.promise;
      }
    });
    await startTranscripts(f.manager, sink);
    await f.audio(OWNER, 1);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "First.", true);
    await vi.waitFor(() =>
      expect(sink).toHaveBeenCalledWith(expect.objectContaining({ text: "First." })),
    );
    const stopping = stopTranscripts();
    try {
      await startTranscripts(f.manager, vi.fn(), "notes-2");
      const stopped = vi.fn();
      const next = stopTranscripts("notes-2").then(stopped);
      await vi.waitFor(() =>
        expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ ok: true })),
      );
      await next;
    } finally {
      write.resolve();
      await stopping;
    }
  });

  it("keeps recording the next capture after a stop drain", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Old answer.", true);
      await stopTranscripts();
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Old answer."]);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    const next = vi.fn();
    await startTranscripts(f.manager, next, "notes-2");
    await f.audio(OWNER, 2);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "New answer.", true);
    await vi.waitFor(() =>
      expect(next.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", "New answer."]),
    );
    expect(f.sink).toHaveBeenCalledOnce();
  });

  it("keeps question order when the warm connection outlives a stop", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await stopTranscripts();
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "Question?" };
    });
    const next = vi.fn();
    await startTranscripts(f.manager, next, "notes-2");
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Answer.", true);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(next).not.toHaveBeenCalled();
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(next.mock.calls.map(([u]) => u.text)).toEqual(["Question?", "Answer."]),
    );
  });

  it("does not release a pending answer into a replacement capture", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    const replacement = vi.fn();
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Old answer.", true);
      await startTranscripts(f.manager, replacement, "notes-2");
      await stopTranscripts("notes-2");
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });

  it("saves audio-only provider replies without waiting for leave", async () => {
    const f = await fixture("bidi");
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "No user final.", true);
    await vi.waitFor(
      () => expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["No user final."]),
      { timeout: 2000 },
    );
  });

  it.each(["queued", "unanswered", "ignored"] as const)(
    "orders a reply with a %s previous input",
    async (kind) => {
      const f = await fixture(kind === "ignored" ? "agent-proxy" : "bidi");
      const batch = createDeferred<void>();
      if (kind === "queued") {
        transcribeAudioFileMock.mockResolvedValue(unavailable);
      }
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      if (kind !== "queued") {
        provider.onTranscript?.("user", "An unrelated remark.", true);
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return kind === "queued" ? unavailable : { text: "Second question?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      const first = kind === "queued" ? "First question?" : "audio-1-96000";
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        if (kind !== "ignored") {
          provider.onTranscript?.(
            "user",
            kind === "queued" ? "First question?" : "OpenClaw, second question?",
            true,
          );
        }
        provider.onTranscript?.("assistant", "Answer.", true);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
        expect(texts()).toEqual(kind === "queued" ? [] : [first]);
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      const expected = {
        queued: [first, "Answer."],
        unanswered: [first, "Second question?", "Answer."],
        ignored: [first, "Second question?", "Answer."],
      };
      await vi.waitFor(() => expect(texts()).toEqual(expected[kind]));
    },
  );

  it("keeps a confirmed response independent of later writes after a missing user final", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    provider.onTranscript?.("assistant", "Opening.", true);
    await vi.waitFor(() => expect(texts()).toEqual(["Opening."]));
    await f.audio(OWNER, 2);
    provider.onTranscript?.("user", "First?", true);
    await vi.waitFor(() => expect(texts()).toEqual(["Opening.", "First?"]));
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 3));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(3));
      provider.onTranscript?.("user", "Next?", true);
      provider.onTranscript?.("assistant", "First answer.", true);
      await vi.waitFor(() => expect(texts()).toEqual(["Opening.", "First?", "First answer."]));
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(texts()).toEqual(["Opening.", "First?", "First answer.", "Next?"]),
    );
  });

  it("does not attach a later batch to an already received response", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockResolvedValueOnce(unavailable).mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    provider.onTranscript?.("assistant", "First answer.", true);
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onTranscript?.("user", "Next?", true);
      await vi.waitFor(() => expect(texts()).toEqual(["First answer."]));
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() => expect(texts()).toEqual(["First answer.", "Next?"]));
  });

  it("discards an old connection's delayed answer after new capture audio", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const old = lastRealtimeBridgeParams();
    const next = vi.fn();
    await startTranscripts(f.manager, next, "notes-2");
    await f.audio(OWNER, 2);
    const current = lastRealtimeBridgeParams();
    expect(current).not.toBe(old);
    old.onTranscript?.("assistant", "Old answer.", true);
    current.onTranscript?.("assistant", "New answer.", true);
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-1-96000"]);
    expect(next.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", "New answer."]);
  });

  it("saves an earlier answer without waiting on a later queued participant final", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("user", "First question?", true);
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledOnce());
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onTranscript?.("user", "Second question?", true);
      provider.onTranscript?.("assistant", "First answer.", true);
      await vi.waitFor(() =>
        expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
          "First question?",
          "First answer.",
        ]),
      );
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
        "First question?",
        "First answer.",
        "Second question?",
      ]),
    );
  });

  it.each(["fallback", "batch", "delayed", "addressed"])(
    "orders the first %s reply against the batch windows its question can cover",
    async (kind) => {
      const f = await fixture("bidi");
      const fallback = kind === "fallback" || kind === "delayed";
      const first = createDeferred<void>();
      const second = createDeferred<void>();
      transcribeAudioFileMock
        .mockImplementationOnce(async () => {
          await first.promise;
          return fallback ? unavailable : { text: "First question?" };
        })
        .mockImplementationOnce(async () => {
          await second.promise;
          return fallback ? unavailable : { text: "Second question?" };
        });
      await startTranscripts(f.manager, f.sink);
      const send = async (marker: number) => {
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, marker));
        await receiving;
      };
      try {
        await send(1);
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
        const provider = lastRealtimeBridgeParams();
        if (!fallback) {
          first.resolve();
          await vi.waitFor(() => expect(f.sink).toHaveBeenCalledOnce());
        }
        if (kind !== "delayed") {
          provider.onTranscript?.("user", "First question?", true);
        }
        provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
        await send(2);
        first.resolve();
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        if (kind === "delayed") {
          provider.onTranscript?.("user", "First question?", true);
        }
        provider.onTranscript?.(
          "user",
          kind === "addressed" ? "OpenClaw, second question?" : "Second question?",
          true,
        );
        provider.onTranscript?.("assistant", "First answer.", true);
        const texts = () => f.sink.mock.calls.map(([u]) => u.text);
        if (kind === "delayed") {
          await Promise.resolve();
          expect(texts()).toEqual([]);
          second.resolve();
          await vi.waitFor(() =>
            expect(texts()).toEqual(["First question?", "Second question?", "First answer."]),
          );
        } else {
          await vi.waitFor(() => expect(texts()).toEqual(["First question?", "First answer."]));
        }
      } finally {
        first.resolve();
        second.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it("orders a late realtime question before the answer", async () => {
    const f = await fixture("bidi");
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("assistant", "Answer.", true);
    provider.onTranscript?.("user", "Question?", true);
    await vi.waitFor(() =>
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Question?", "Answer."]),
    );
  });

  it("waits for the realtime question write before saving the answer", async () => {
    const f = await fixture("bidi");
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const stored = createDeferred<void>();
    f.sink.mockImplementationOnce(() => stored.promise);
    const provider = lastRealtimeBridgeParams();
    try {
      provider.onTranscript?.("user", "Realtime question?", true);
      provider.onTranscript?.("assistant", "Realtime answer.", true);
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Realtime question?"]);
    } finally {
      stored.resolve();
    }
    await vi.waitFor(() =>
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
        "Realtime question?",
        "Realtime answer.",
      ]),
    );
  });

  it.each(["release", "leave", "missing"] as const)(
    "holds a combined question behind an earlier write on %s",
    async (mode) => {
      const f = await fixture("bidi", false, { tools: { media: { audio: { enabled: false } } } });
      const gate = createDeferred<void>();
      await startTranscripts(f.manager, f.sink);
      const send = async (marker: number) => {
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, marker));
        await receiving;
        await f.entry.processingQueue;
      };
      await send(1);
      const provider = lastRealtimeBridgeParams();
      f.sink.mockImplementationOnce(() => gate.promise);
      provider.onTranscript?.("user", "Earlier.", true);
      const texts = () => f.sink.mock.calls.map(([row]) => row.text);
      try {
        await send(2);
        await send(3);
        if (mode === "missing") {
          provider.onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "third",
          });
          await send(4);
        }
        provider.onTranscript?.("user", "Combined?", true);
        provider.onTranscript?.("assistant", "Reply.", true);
        if (mode === "leave") {
          const leaving = f.manager.leave({ guildId: "g1" });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 30);
          });
          gate.resolve();
          await leaving;
        } else {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 550);
          });
          expect(texts()).toEqual(["Earlier."]);
          gate.resolve();
        }
        await vi.waitFor(() => expect(texts()).toEqual(["Earlier.", "Combined?", "Reply."]));
      } finally {
        gate.resolve();
      }
    },
  );

  it("waits for a second realtime question even if the first final covered both windows", async () => {
    const f = await fixture("bidi", false, { tools: { media: { audio: { enabled: false } } } });
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
    await receiving;
    await f.entry.processingQueue;
    const texts = () => f.sink.mock.calls.map(([row]) => row.text);
    provider.onTranscript?.("user", "First?", true);
    provider.onTranscript?.("assistant", "First answer.", true);
    await vi.waitFor(() => expect(texts()).toEqual(["First?", "First answer."]));
    provider.onResponseDone?.({ status: "completed", responseId: "first" });
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "second" });
    provider.onTranscript?.("assistant", "Second answer.", true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(texts()).toEqual(["First?", "First answer."]);
    provider.onTranscript?.("user", "Second?", true);
    await vi.waitFor(() =>
      expect(texts()).toEqual(["First?", "First answer.", "Second?", "Second answer."]),
    );
  });

  it("saves an eligible answer after a realtime participant append rejects", async () => {
    const f = await fixture("bidi", false, { tools: { media: { audio: { enabled: false } } } });
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    f.sink.mockRejectedValueOnce(new Error("participant append failed"));
    provider.onTranscript?.("user", "Question?", true);
    provider.onTranscript?.("assistant", "Answer.", true);
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(2));
    expect(f.sink.mock.calls[1]![0]).toMatchObject({
      text: "Answer.",
      speaker: { id: "assistant" },
    });
    expect(transcribeAudioFileMock).not.toHaveBeenCalled();
  });

  it("keeps the observed response start rather than the final arrival time", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "one" });
      clock.mockReturnValue(start + 3000);
      provider.onTranscript?.("assistant", "Reply.", true);
    } finally {
      clock.mockRestore();
    }
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(2));
    expect(f.sink.mock.calls[1]![0].startedAt).toBe(new Date(start).toISOString());
  });

  it("keeps an untimed answer after a batch sink rejection", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    f.sink.mockRejectedValueOnce(new Error("one failed append"));
    await f.audio(OWNER, 1);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "Reply.", true);
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(2));
    expect(f.sink.mock.calls[1]![0]).toMatchObject({
      text: "Reply.",
      speaker: { id: "assistant" },
    });
    expect(f.sink.mock.calls[1]![0]).not.toHaveProperty("startedAt");
  });

  it.each(["current", "replaced", "overlap", "flush", "before-switch"] as const)(
    "binds transferred speech to its original capture (%s)",
    async (mode) => {
      const replace = mode === "replaced";
      const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
      const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
      const f = await fixture("bidi");
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 1);
        const source = begin.mock.contexts[0]!;
        assert(source instanceof DiscordRealtimeSpeakerSession);
        lastRealtimeBridgeParams().onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "source",
        });
        source.notify("Carried reply.");
        if (mode === "before-switch") {
          const { DiscordRealtimeRecordingInput } = await import("./realtime-recording.js");
          const input = new DiscordRealtimeRecordingInput(false);
          const next = source.beginSpeakerTurn(
            { senderIsOwner: true, speakerLabel: "Owner" },
            OWNER,
            input,
          );
          input.observeBatch(new Promise(() => {}));
          next.sendInputAudio(Buffer.alloc(3840), {
            capture: f.entry.transcripts,
            startedAt: Date.now(),
            recordingEpoch: 1n,
          });
          next.close();
          input.seal("batch");
          lastRealtimeBridgeParams().onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "next",
          });
        }
        harness
          .beginSpeakerTurn(f.entry, {
            userId: "replacement",
            senderIsOwner: false,
            initialAudio: null,
          })
          .close();
        const target = begin.mock.contexts.at(-1)!;
        assert(target instanceof DiscordRealtimeSpeakerSession);
        expect(target).not.toBe(source);
        const replacement = vi.fn();
        if (replace) {
          await startTranscripts(f.manager, replacement, "new-capture");
        }
        source.transferPendingSpeechTo(target);
        const bridge = harness.lastRealtimeBridge();
        await vi.waitFor(() =>
          expect(
            harness
              .sentUserMessages(bridge.session)
              .some((text) => text.includes("Carried reply.")),
          ).toBe(true),
        );
        if (mode === "overlap" || mode === "flush") {
          const { DiscordRealtimeRecordingInput } = await import("./realtime-recording.js");
          const input = new DiscordRealtimeRecordingInput(false);
          const next = target.beginSpeakerTurn(
            { senderIsOwner: false, speakerLabel: "Guest" },
            "replacement",
            input,
          );
          input.observeBatch(new Promise(() => {}));
          next.sendInputAudio(Buffer.alloc(3840), {
            capture: f.entry.transcripts,
            startedAt: Date.now(),
            recordingEpoch: 1n,
          });
          next.close();
          input.seal("batch");
        }
        const flush = () => bridge.bridgeParams.onTranscript?.("assistant", "Carried reply.", true);
        if (mode === "flush") {
          bridge.session.close.mockImplementationOnce(flush);
        } else {
          flush();
        }
        await f.manager.leave({ guildId: "g1" });
        expect(f.sink.mock.calls.map(([row]) => row.text)).toEqual(
          replace ? ["audio-1-96000"] : ["audio-1-96000", "Carried reply."],
        );
        expect(replacement).not.toHaveBeenCalled();
      } finally {
        begin.mockRestore();
      }
    },
  );

  it("does not attribute an untagged participant final to an earlier active response", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockResolvedValueOnce(unavailable).mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "Second question?" };
    });
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onTranscript?.("user", "Second question?", true);
      await Promise.resolve();
      expect(f.sink).not.toHaveBeenCalled();
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Second question?"]);
  });

  it.each(["success", "rejection", "empty", "transcription failure"] as const)(
    "keeps an earlier reply after a later batch append: %s",
    async (outcome) => {
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      transcribeAudioFileMock
        .mockResolvedValueOnce(unavailable)
        .mockImplementationOnce(async () => {
          await batch.promise;
          if (outcome === "transcription failure") {
            throw new Error("batch failed");
          }
          return { text: outcome === "empty" ? "" : "Second question?" };
        });
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        provider.onTranscript?.("user", "Delayed question?", true);
        provider.onTranscript?.("assistant", "Earlier reply.", true);
        await Promise.resolve();
        expect(f.sink).not.toHaveBeenCalled();
        if (outcome === "rejection") {
          f.sink.mockRejectedValueOnce(new Error("one failed batch append"));
        }
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      await vi.waitFor(() =>
        expect(f.sink).toHaveBeenCalledTimes(
          outcome === "empty" || outcome === "transcription failure" ? 1 : 2,
        ),
      );
      await f.manager.leave({ guildId: "g1" });
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(
        outcome === "empty" || outcome === "transcription failure"
          ? ["Earlier reply."]
          : ["Second question?", "Earlier reply."],
      );
    },
  );

  it.each(["combined", "failed", "idle", "replaced", "owned", "ambiguous"] as const)(
    "preserves capture ordering for %s input",
    async (kind) => {
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      await startTranscripts(f.manager, f.sink);
      const idle = kind === "idle" || kind === "replaced";
      const replacement = vi.fn();
      if (!idle) {
        transcribeAudioFileMock.mockResolvedValueOnce(
          kind === "combined" ? unavailable : { text: "First?" },
        );
        await f.audio(OWNER, 1);
        if (kind !== "combined") {
          const provider = lastRealtimeBridgeParams();
          provider.onTranscript?.("user", "First?", true);
          if (kind !== "ambiguous") {
            provider.onEvent?.({
              direction: "server",
              type: "response.created",
              responseId: "first",
            });
          }
          if (kind === "failed") {
            provider.onResponseDone?.({
              status: "failed",
              responseId: "first",
              message: "No answer",
            });
          }
        }
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Next?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(idle ? 1 : 2));
        const provider = lastRealtimeBridgeParams();
        provider.onTranscript?.("user", kind === "combined" ? "First? Next?" : "Next?", true);
        provider.onTranscript?.("assistant", "Answer.", true);
        if (idle) {
          const retired = harness.lastRealtimeBridge();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 30);
          });
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
          try {
            harness.beginSpeakerTurn(f.entry, { userId: "guest", senderIsOwner: false }).close();
            expect(retired.session.close).toHaveBeenCalledOnce();
          } finally {
            clock.mockRestore();
          }
          if (kind === "replaced") {
            await startTranscripts(f.manager, replacement, "new-capture");
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
        expect(texts()).toEqual(
          kind === "owned"
            ? ["First?", "Answer."]
            : kind === "failed" || kind === "ambiguous"
              ? ["First?"]
              : [],
        );
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      await vi.waitFor(() =>
        expect(texts()).toEqual(
          kind === "owned"
            ? ["First?", "Answer.", "Next?"]
            : kind === "replaced"
              ? []
              : kind === "failed" || kind === "ambiguous"
                ? ["First?", "Next?", "Answer."]
                : ["Next?", "Answer."],
        ),
      );
      expect(replacement).not.toHaveBeenCalled();
    },
  );

  it("does not write a pending answer after the meeting capture is replaced", async () => {
    const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
    const beginTurn = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "Old question?" };
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
    await receiving;
    const replacement = vi.fn();
    try {
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Old answer.", true);
      await startTranscripts(f.manager, replacement, "notes-2");
      const speaker = beginTurn.mock.contexts[0]!;
      assert(speaker instanceof DiscordRealtimeSpeakerSession);
      expect(speaker.releaseReasonBefore(Date.now() + 120_000)).toBeDefined();
    } finally {
      beginTurn.mockRestore();
      batch.resolve();
      await f.entry.processingQueue;
    }
    await Promise.resolve();
    expect(f.sink).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });

  it("saves the accepted answer on leave without waiting for the unresolved batch", async () => {
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "Question?" };
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
    await receiving;
    try {
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Answer.", true);
      await f.manager.leave({ guildId: "g1" });
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Answer."]);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Answer.", "Question?"]);
  });

  it.each([
    "two direct replies",
    "delayed talkback",
    "forced consult",
    "idle before final",
  ] as const)("keeps the original answer for %s", async (mode) => {
    const direct = mode === "two direct replies" || mode === "idle before final";
    const { once } = await import("node:events");
    const answer = createDeferred<{ payloads: { text: string }[] }>();
    const batch = createDeferred<void>();
    let output:
      | import("openclaw/plugin-sdk/realtime-voice").RealtimeVoiceAudioOutputPort
      | undefined;
    if (direct) {
      harness.createRealtimeVoiceBridgeSessionMock.mockImplementation(() => {
        const session = harness.createRealtimeSessionMock("continuous");
        Object.assign(session, {
          setAudioOutputPort: (port: NonNullable<typeof output>) => {
            output = port;
          },
        });
        return session;
      });
    } else {
      agentCommandMock.mockReturnValueOnce(answer.promise);
    }
    const f = await fixture(
      direct ? "bidi" : "agent-proxy",
      false,
      {},
      false,
      mode === "delayed talkback",
    );
    await startTranscripts(f.manager, f.sink);
    const send = async (marker: number) => {
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96000, marker));
      await receiving;
    };
    const queueAudio = async () => {
      const port = output!.port;
      const ack = once(port, "message");
      port.postMessage({ type: "audio", audio: Buffer.alloc(9600, 32) });
      await ack;
    };
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    try {
      if (direct) {
        f.entry.audio.send({ type: "output-hold", hold: true });
        await queueAudio();
        provider.onTranscript?.("assistant", "First answer.", true);
        await vi.waitFor(() => expect(texts()).toContain("First answer."));
        await send(2);
        await f.entry.processingQueue;
        await queueAudio();
        if (mode === "idle before final") {
          const idle = vi.fn();
          f.entry.audio.on("event", (event) => {
            if (event.type === "continuous-idle") {
              idle();
            }
          });
          f.entry.audio.send({ type: "output-hold", hold: false });
          await vi.waitFor(() => expect(harness.getLastAudioPlayer().play).toHaveBeenCalled());
          harness.getLastAudioPlayer().emit("idle");
          await vi.waitFor(() => expect(idle).toHaveBeenCalled(), { timeout: 3000 });
        }
      } else {
        provider.onTranscript?.("user", "OpenClaw, question?", true);
        await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Later?" };
      });
      await send(3);
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(direct ? 3 : 2));
      if (!direct) {
        answer.resolve({ payloads: [{ text: "Pending answer." }] });
        await vi.waitFor(() =>
          expect(
            harness
              .sentUserMessages(harness.lastRealtimeBridge().session)
              .some((text) => text.includes("Pending answer.")),
          ).toBe(true),
        );
      }
      provider.onTranscript?.("assistant", "Pending answer.", true);
      await f.manager.leave({ guildId: "g1" });
      expect(texts()).toEqual(
        direct
          ? ["audio-1-96000", "First answer.", "audio-2-96000", "Pending answer."]
          : ["audio-1-96000", "Pending answer."],
      );
    } finally {
      answer.resolve({ payloads: [] });
      batch.resolve();
      await f.entry.processingQueue;
    }
  });

  it.each(["missing final", "coalesced fragments"] as const)(
    "preserves talkback for %s",
    async (mode) => {
      const f = await fixture("agent-proxy", false, {}, false, true);
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      const batch = createDeferred<void>();
      agentCommandMock.mockResolvedValue({ payloads: [{ text: "Answer." }] });
      try {
        if (mode === "missing final") {
          transcribeAudioFileMock.mockImplementationOnce(async () => {
            await batch.promise;
            return { text: "Later?" };
          });
          const old = f.streams.get(OWNER);
          const receiving = f.begin(OWNER);
          await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(old));
          f.streams.get(OWNER)!.end(Buffer.alloc(96000, 2));
          await receiving;
          await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        } else {
          provider.onTranscript?.("user", "OpenClaw, first part", true);
        }
        provider.onTranscript?.("user", "OpenClaw, later question?", true);
        await vi.waitFor(() =>
          expect(
            harness
              .sentUserMessages(harness.lastRealtimeBridge().session)
              .some((t) => t.includes("Answer.")),
          ).toBe(true),
        );
        if (mode === "coalesced fragments") {
          expect(agentCommandMock).toHaveBeenCalledOnce();
          expect(agentCommandMock.mock.calls[0]![0]).toMatchObject({
            message: expect.stringMatching(/first part[\s\S]*later question/),
          });
        }
        provider.onTranscript?.("assistant", "Answer.", true);
        if (mode === "missing final") {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 30);
          });
          expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-1-96000"]);
        }
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      await vi.waitFor(() =>
        expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(
          mode === "missing final"
            ? ["audio-1-96000", "Later?", "Answer."]
            : ["audio-1-96000", "Answer."],
        ),
      );
    },
  );

  it.each(["event", "audio", "worker", "delayed-worker"])(
    "orders the answer using only confirmed response boundaries (%s)",
    async (kind) => {
      const { once } = await import("node:events");
      let output:
        | import("openclaw/plugin-sdk/realtime-voice").RealtimeVoiceAudioOutputPort
        | undefined;
      if (kind === "worker" || kind === "delayed-worker") {
        harness.createRealtimeVoiceBridgeSessionMock.mockImplementation(() => {
          const session = harness.createRealtimeSessionMock("continuous");
          Object.assign(session, {
            setAudioOutputPort: (port: NonNullable<typeof output>) => {
              output = port;
            },
          });
          return session;
        });
      }
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      if (kind === "worker" || kind === "delayed-worker") {
        expect(output).toBeDefined();
        f.entry.audio.send({ type: "output-hold", hold: true });
        const port = output!.port;
        const admitted = once(port, "message");
        port.postMessage({ type: "audio", audio: Buffer.alloc(9600, 32) });
        await admitted;
      } else if (kind === "audio") {
        lastRealtimeBridgeParams().audioSink.sendAudio(Buffer.alloc(3840, 32));
      } else {
        lastRealtimeBridgeParams().onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "first",
        });
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Next question?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        if (kind === "audio") {
          lastRealtimeBridgeParams().audioSink.sendAudio(Buffer.alloc(3840, 32));
        }
        if (kind === "worker" || kind === "delayed-worker") {
          if (kind === "delayed-worker") {
            lastRealtimeBridgeParams().onTranscript?.("assistant", "Previous answer.", true);
            batch.resolve();
            await f.entry.processingQueue;
          }
          f.entry.audio.send({ type: "output-hold", hold: false });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 50);
          });
        }
        if (kind === "delayed-worker") {
          const third = createDeferred<void>();
          transcribeAudioFileMock.mockImplementationOnce(async () => {
            await third.promise;
            return { text: "Third?" };
          });
          const old = f.streams.get(OWNER);
          const receivingThird = f.begin(OWNER);
          try {
            await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(old));
            f.streams.get(OWNER)!.end(Buffer.alloc(96000, 3));
            await receivingThird;
            await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(3));
            lastRealtimeBridgeParams().onTranscript?.("assistant", "Third answer.", true);
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 30);
            });
            expect(f.sink.mock.calls.map(([u]) => u.text)).not.toContain("Third answer.");
          } finally {
            third.resolve();
            await f.entry.processingQueue;
          }
          await vi.waitFor(() =>
            expect(f.sink.mock.calls.map(([u]) => u.text).slice(-2)).toEqual([
              "Third?",
              "Third answer.",
            ]),
          );
        } else {
          lastRealtimeBridgeParams().onTranscript?.("assistant", "Previous answer.", true);
        }

        if (kind === "worker") {
          // Worker admission alone cannot identify the response that produced the audio.
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-1-96000"]);
          batch.resolve();
          await f.entry.processingQueue;
          await vi.waitFor(() =>
            expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
              "audio-1-96000",
              "Next question?",
              "Previous answer.",
            ]),
          );
        } else {
          await vi.waitFor(() =>
            expect(f.sink.mock.calls.map(([u]) => u.text)).toContain("Previous answer."),
          );
        }
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it("settles an in-flight answer on leave without waiting for a later unresolved input", async () => {
    const f = await fixture("bidi");
    const stored = createDeferred<void>();
    const batch = createDeferred<void>();
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    f.sink.mockImplementationOnce(() => stored.promise);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "First answer.", true);
    await f.audio(OWNER, 2);
    lastRealtimeBridgeParams().onTranscript?.("assistant", "Ready answer.", true);
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "Second question?" };
    });
    const previousStream = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previousStream));
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
    await receiving;
    let leave: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(3));
      lastRealtimeBridgeParams().onTranscript?.("assistant", "Second answer.", true);
      leave = f.manager.leave({ guildId: "g1" });
      const finished = vi.fn();
      void leave.then(finished);
      await Promise.resolve();
      expect(finished).not.toHaveBeenCalled();
      stored.resolve();
      await leave;
      expect(finished).toHaveBeenCalledOnce();
      expect(
        f.sink.mock.calls.map(([u]) => u.text).filter((text) => text.endsWith("answer.")),
      ).toEqual(["First answer.", "Ready answer.", "Second answer."]);
    } finally {
      stored.resolve();
      batch.resolve();
      await f.entry.processingQueue;
      await leave;
    }
    expect(
      f.sink.mock.calls.map(([u]) => u.text).filter((text) => text.endsWith("answer.")),
    ).toEqual(["First answer.", "Ready answer.", "Second answer."]);
  });

  it.each(["resolve", "reject", "synchronous"] as const)(
    "retains final recording through provider close (%s) before completing leave",
    async (completion) => {
      const f = await fixture();
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      const closed = createDeferred<void>();
      const stored = createDeferred<void>();
      f.sink.mockImplementationOnce(() => stored.promise);
      realtimeSessionMock.close.mockImplementationOnce(() => {
        if (completion === "synchronous") {
          provider.onTranscript?.("user", "Final meeting note.", true);
          provider.onTranscript?.("user", "Second final note.", true);
          return undefined;
        }
        return closed.promise;
      });
      const closeConversation = vi.spyOn(f.entry.conversations, "close");
      const stopPlayback = harness.getLastAudioPlayer().stop;
      const leave = f.manager.leave({ guildId: "g1" });
      const finished = vi.fn();
      void leave.then(finished);
      try {
        expect(f.manager.status()).toEqual([]);
        expect(f.entry.sessionLifecycle.status).toBe("stopped");
        expect(stopPlayback).toHaveBeenCalledWith(true);
        expect(closeConversation).not.toHaveBeenCalled();
        void f.entry.stop();
        expect(realtimeSessionMock.close).toHaveBeenCalledOnce();
        if (completion !== "synchronous") {
          provider.onTranscript?.("user", "Final meeting note.", true);
          provider.onTranscript?.("user", "Second final note.", true);
        }
        expect(f.sink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: "Final meeting note." }),
        );
        expect(agentCommandMock).not.toHaveBeenCalled();
        if (completion === "reject") {
          closed.reject(new Error("Provider close failed"));
        } else {
          closed.resolve();
        }
        await Promise.resolve();
        expect(finished).not.toHaveBeenCalled();
        expect(closeConversation).not.toHaveBeenCalled();
      } finally {
        closed.resolve();
        stored.resolve();
        await leave;
      }
      expect(f.sink.mock.calls.map(([utterance]) => utterance.text)).toEqual([
        "Final meeting note.",
        "Second final note.",
      ]);
      expect(closeConversation).toHaveBeenCalledOnce();
      provider.onTranscript?.("user", "After close.", true);
      expect(f.sink).toHaveBeenCalledTimes(2);
      await f.manager.destroy();
    },
  );

  it("does not hold shutdown for realtime finals whose batch eligibility is unresolved", async () => {
    const f = await fixture();
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    await startTranscripts(f.manager, f.sink);
    let leaving: ReturnType<typeof f.manager.leave> | undefined;
    try {
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Unproven final.");
      expect(f.sink).not.toHaveBeenCalled();
      const conversationClosed = vi.spyOn(f.entry.conversations, "close");
      leaving = f.manager.leave({ guildId: "g1" });
      await leaving;
      expect(conversationClosed).toHaveBeenCalledOnce();
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
      await leaving;
      await f.manager.destroy();
    }
    expect(f.sink).not.toHaveBeenCalled();
  });

  it("waits for a detached room's provider when the manager is destroyed", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    const closed = createDeferred<void>();
    realtimeSessionMock.close.mockReturnValueOnce(closed.promise);
    const stopped = f.entry.stop();
    const destroyed = f.manager.destroy();
    const finished = vi.fn();
    void destroyed.then(finished);
    try {
      await Promise.resolve();
      expect(finished).not.toHaveBeenCalled();
      provider.onTranscript?.("user", "Detached room final.", true);
      expect(f.sink).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "Detached room final." }),
      );
    } finally {
      closed.resolve();
      await stopped;
      await destroyed;
    }
    expect(realtimeSessionMock.close).toHaveBeenCalledOnce();
  });

  it.each(["agent-proxy", "bidi"] as const)(
    "retains fully bound %s recording and exposes limited coverage through vc status",
    async (mode) => {
      const f = await fixture(mode);
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      expect(await startTranscripts(f.manager, f.sink)).toMatchObject({ ok: true });
      await f.audio(OWNER, 1);
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Keep the meeting note.");
      expect(f.sink).toHaveBeenCalledExactlyOnceWith({
        sessionId: "notes-1",
        startedAt: expect.any(String),
        final: true,
        speaker: { id: OWNER, label: "Owner" },
        text: "Keep the meeting note.",
        metadata: {
          channel: "discord",
          guildId: "g1",
          channelId: "1001",
          voiceSessionKey: f.entry.voiceSessionKey,
        },
      });
      expect(agentCommandMock).not.toHaveBeenCalled();
      const reply = vi.fn();
      const command = createDiscordVoiceCommand({
        cfg: {},
        discordConfig: { allowFrom: [OWNER] },
        accountId: "default",
        groupPolicy: "open",
        getManager: () => f.manager,
        ephemeralDefault: true,
      });
      await command.run({
        guild: { id: "g1", name: "Guild" },
        user: { id: OWNER, username: "owner" },
        rawData: { data: { options: [{ name: "status", type: 1 }] }, member: { roles: [] } },
        defer: vi.fn(),
        reply,
      } as unknown as CommandInteraction);
      expect(reply).toHaveBeenCalledWith({
        content: expect.stringContaining("only safely bound realtime finals can be recorded"),
        ephemeral: true,
      });
    },
  );

  it("preserves realtime-only capture when batch audio is explicitly disabled", async () => {
    const cfg = {
      channels: { discord: { token: "test-token", voice: { enabled: true } } },
      tools: { media: { audio: { enabled: false } } },
    };
    const f = await fixture("agent-proxy", false, cfg);
    await startTranscripts(f.manager, f.sink);
    expect(
      await discordVoiceTranscriptsSourceProvider.start!({
        cfg,
        onUtterance: f.sink,
        session: {
          sessionId: "notes-1",
          startedAt: new Date().toISOString(),
          source: {
            providerId: "discord-voice",
            accountId: "default",
            guildId: "g1",
            channelId: "1001",
          },
        },
      }),
    ).toMatchObject({ ok: true });
    await f.audio(OWNER, 1);
    await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Realtime-only note.");
    expect(f.sink).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "Realtime-only note." }),
    );
    expect(transcribeAudioFileMock).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "silent", "transcribed"] as const)(
    "holds an early realtime final until the batch result settles as %s",
    async (outcome) => {
      const f = await fixture();
      const pending = createDeferred<void>();
      transcribeAudioFileMock.mockImplementation(async () => {
        await pending.promise;
        return outcome === "unavailable"
          ? unavailable
          : outcome === "silent"
            ? {
                ...unavailable,
                decision: {
                  ...unavailable.decision,
                  attachmentDispositions: { 0: { kind: "failed" } },
                  attachmentProcessing: { 0: "completed" },
                },
              }
            : { text: "Batch note." };
      });
      await startTranscripts(f.manager, f.sink);
      const receiving = f.begin(OWNER);
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      try {
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
        await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Realtime note.");
        expect(f.sink).not.toHaveBeenCalled();
      } finally {
        pending.resolve();
        await f.entry.processingQueue;
        await Promise.all(f.conversations.mock.results.map((result) => result.value));
      }
      await vi.waitFor(() =>
        expect(f.sink.mock.calls.map(([utterance]) => utterance.text)).toEqual(
          outcome === "unavailable"
            ? ["Realtime note."]
            : outcome === "transcribed"
              ? ["Batch note."]
              : [],
        ),
      );
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Late duplicate.");
      expect(f.sink).toHaveBeenCalledTimes(
        outcome === "unavailable" ? 2 : outcome === "transcribed" ? 1 : 0,
      );
    },
  );

  it.each(["failure", "oversized", "unknown-omitted"] as const)(
    "does not reinterpret %s batch input as unavailable",
    async (outcome) => {
      const f = await fixture();
      if (outcome === "failure") {
        transcribeAudioFileMock.mockRejectedValue(new Error("Transcription failed"));
      } else {
        transcribeAudioFileMock.mockResolvedValue({
          text: undefined,
          decision: {
            ...unavailable.decision,
            attachments:
              outcome === "oversized"
                ? [
                    {
                      attachmentIndex: 0,
                      attempts: [
                        { type: "provider", outcome: "skipped", reason: "maxBytes exceeded" },
                      ],
                    },
                  ]
                : unavailable.decision.attachments,
            attachmentDispositions:
              outcome === "oversized"
                ? { 0: { kind: "failed", reason: "maxBytes exceeded" } }
                : undefined,
          },
        });
      }
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Unproven note.");
      expect(f.sink).not.toHaveBeenCalled();
    },
  );

  it.each(["same", "replaced"] as const)(
    "keeps %s capture receipts across delayed conversation authorization",
    async (captureState) => {
      const f = await fixture();
      const pending = createDeferred<void>();
      const finishedInputs = vi.spyOn(f.entry.conversations, "finishAudio");
      const { resolveDiscordVoiceIngressContextWithParticipants: original } = await vi.importActual<
        typeof import("./participant-context.js")
      >("./participant-context.js");
      resolveVoiceIngressWithParticipantsMock.mockImplementation(
        async (...args: Parameters<typeof original>) => {
          await pending.promise;
          return await original(...args);
        },
      );
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      await startTranscripts(f.manager, f.sink);
      const receiving = f.begin(OWNER);
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
      await receiving;
      const replacement = vi.fn();
      try {
        await f.entry.processingQueue;
        expect(realtimeSessionMock.sendAudio).not.toHaveBeenCalled();
        if (captureState === "replaced") {
          await startTranscripts(f.manager, replacement, "notes-2");
        }
      } finally {
        pending.resolve();
        await Promise.all(finishedInputs.mock.results.map((result) => result.value));
      }
      expect(realtimeSessionMock.sendAudio).toHaveBeenCalled();
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "Old capture note.");
      expect(f.sink).toHaveBeenCalledTimes(captureState === "same" ? 1 : 0);
      expect(replacement).not.toHaveBeenCalled();
      await f.audio(OWNER, 2);
      await emitFinalRealtimeUserTranscript(lastRealtimeBridgeParams(), "New capture note.");
      const currentSink = captureState === "same" ? f.sink : replacement;
      expect(currentSink).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "New capture note." }),
      );
      if (captureState === "same") {
        expect(currentSink.mock.lastCall?.[0]).not.toHaveProperty("startedAt");
      }
    },
  );

  it.each(["start", "replace", "continuity reset"] as const)(
    "rejects ambiguous input spanning capture %s and recovers on a fresh connection",
    async (transition) => {
      const f = await fixture();
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      if (transition !== "start") {
        await startTranscripts(f.manager, f.sink);
      }
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      const stream = f.streams.get(OWNER)!;
      stream.write(Buffer.alloc(96_000, 1));
      await vi.waitFor(() => expect(realtimeSessionMock.sendAudio).toHaveBeenCalled());
      const oldBridge = lastRealtimeBridgeParams();
      const replacement = vi.fn();
      if (transition === "continuity reset") {
        oldBridge.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      } else {
        await startTranscripts(f.manager, replacement, "notes-2");
      }
      stream.end(Buffer.alloc(96_000, 2));
      await receiving;
      await f.entry.processingQueue;
      await Promise.all(f.conversations.mock.results.map((result) => result.value));
      await emitFinalRealtimeUserTranscript(oldBridge, "Mixed note.");
      expect(f.sink).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
      if (transition === "continuity reset") {
        await stopTranscripts();
        await startTranscripts(f.manager, replacement, "notes-2");
      }
      await f.audio(OWNER, 3);
      const nextBridge = lastRealtimeBridgeParams();
      expect(nextBridge).not.toBe(oldBridge);
      await emitFinalRealtimeUserTranscript(oldBridge, "Late old note.");
      await emitFinalRealtimeUserTranscript(nextBridge, "Fresh note.");
      expect(replacement).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "Fresh note." }),
      );
    },
  );

  it.each(["count", "bytes"] as const)(
    "bounds pending realtime final %s including a blocked publication",
    async (bound) => {
      const f = await fixture();
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const pending = createDeferred<void>();
      f.sink.mockImplementationOnce(() => pending.promise);
      const bridge = lastRealtimeBridgeParams();
      try {
        bridge.onTranscript?.("user", "first", true);
        expect(f.sink).toHaveBeenCalledOnce();
        if (bound === "count") {
          for (let i = 0; i < 1_000; i++) {
            bridge.onTranscript?.("user", "queued", true);
          }
        } else {
          bridge.onTranscript?.("user", "x".repeat(1024 * 1024 - 4), true);
        }
      } finally {
        pending.resolve();
      }
      await emitFinalRealtimeUserTranscript(bridge, "After overflow.");
      expect(f.sink).toHaveBeenCalledOnce();
    },
  );

  it.each(["batch-disabled question", "no question", "provider closed"] as const)(
    "saves an accepted answer when a later input is unresolved (%s)",
    async (mode) => {
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      if (mode === "batch-disabled question") {
        transcribeAudioFileMock.mockResolvedValue(unavailable);
      }
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return unavailable;
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        if (mode === "batch-disabled question") {
          provider.onTranscript?.("user", "Question?", true);
        }
        provider.onTranscript?.("assistant", "Late answer.", true);
        if (mode === "provider closed") {
          provider.onClose?.("error");
        }
        await f.manager.leave({ guildId: "g1" });
        expect(f.sink.mock.calls.map(([u]) => u.text)).toContain("Late answer.");
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it.each(["earlier final missing", "audio tail after final"] as const)(
    "keeps a later answer behind its own unresolved question (%s)",
    async (mode) => {
      const { once } = await import("node:events");
      let output:
        | import("openclaw/plugin-sdk/realtime-voice").RealtimeVoiceAudioOutputPort
        | undefined;
      harness.createRealtimeVoiceBridgeSessionMock.mockImplementation(() => {
        const session = harness.createRealtimeSessionMock("continuous");
        Object.assign(session, {
          setAudioOutputPort: (port: NonNullable<typeof output>) => {
            output = port;
          },
        });
        return session;
      });
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      if (mode === "audio tail after final") {
        f.entry.audio.send({ type: "output-hold", hold: true });
        provider.onTranscript?.("assistant", "First answer.", true);
        const port = output!.port;
        const admitted = once(port, "message");
        port.postMessage({ type: "audio", audio: Buffer.alloc(9600, 32) });
        await admitted;
        await f.audio(OWNER, 2);
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Last question?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 3));
        await receiving;
        await vi.waitFor(() =>
          expect(transcribeAudioFileMock).toHaveBeenCalledTimes(
            mode === "audio tail after final" ? 3 : 2,
          ),
        );
        provider.onTranscript?.("assistant", "Last answer.", true);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
        expect(texts()).not.toContain("Last answer.");
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      await vi.waitFor(() => expect(texts().slice(-2)).toEqual(["Last question?", "Last answer."]));
    },
  );

  it("never records an answer from a connection whose input spans two recordings", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    const stream = f.streams.get(OWNER)!;
    stream.write(Buffer.alloc(96_000, 1));
    await vi.waitFor(() => expect(realtimeSessionMock.sendAudio).toHaveBeenCalled());
    const provider = lastRealtimeBridgeParams();
    const replacement = vi.fn();
    await startTranscripts(f.manager, replacement, "notes-2");
    stream.end(Buffer.alloc(96_000, 2));
    await receiving;
    await f.entry.processingQueue;
    provider.onTranscript?.("assistant", "Unknown origin.", true);
    await f.manager.leave({ guildId: "g1" });
    for (const sink of [f.sink, replacement]) {
      expect(sink.mock.calls.map(([u]) => u.text)).not.toContain("Unknown origin.");
    }
  });

  it.each(["unresolved batch", "queued participant final", "provider closing"] as const)(
    "saves the accepted answer once on leave after idle retirement (%s)",
    async (mode) => {
      const queued = mode === "queued participant final";
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      const closed = createDeferred<void>();
      if (queued) {
        transcribeAudioFileMock.mockResolvedValue(unavailable);
      }
      await startTranscripts(f.manager, f.sink);
      if (queued) {
        await f.audio(OWNER, 1);
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return unavailable;
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      const answers = () => f.sink.mock.calls.filter(([u]) => u.text === "Answer.").length;
      try {
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() =>
          expect(transcribeAudioFileMock).toHaveBeenCalledTimes(queued ? 2 : 1),
        );
        const provider = lastRealtimeBridgeParams();
        if (queued) {
          provider.onTranscript?.("user", "Question?", true);
        }
        provider.onTranscript?.("assistant", "Answer.", true);
        const retired = harness.lastRealtimeBridge();
        if (mode === "provider closing") {
          realtimeSessionMock.close.mockReturnValueOnce(closed.promise);
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
        try {
          harness.beginSpeakerTurn(f.entry, { userId: "guest", senderIsOwner: false }).close();
          expect(retired.session.close).toHaveBeenCalledOnce();
        } finally {
          clock.mockRestore();
        }
        expect(answers()).toBe(0);
        const leaving = f.manager.leave({ guildId: "g1" });
        closed.resolve();
        await leaving;
        expect(answers()).toBe(1);
      } finally {
        closed.resolve();
        batch.resolve();
        await f.entry.processingQueue;
      }
      expect(answers()).toBe(1);
    },
  );

  it("does not hold a transferred reply behind input that began after its response", async () => {
    const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
    const { DiscordRealtimeRecordingInput } = await import("./realtime-recording.js");
    const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    try {
      await f.audio(OWNER, 1);
      const source = begin.mock.contexts[0]!;
      assert(source instanceof DiscordRealtimeSpeakerSession);
      lastRealtimeBridgeParams().onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "source",
      });
      source.notify("Carried reply.");
      harness
        .beginSpeakerTurn(f.entry, {
          userId: "replacement",
          senderIsOwner: false,
          initialAudio: null,
        })
        .close();
      const target = begin.mock.contexts.at(-1)!;
      assert(target instanceof DiscordRealtimeSpeakerSession);
      expect(target).not.toBe(source);
      source.transferPendingSpeechTo(target);
      const bridge = harness.lastRealtimeBridge();
      await vi.waitFor(() =>
        expect(
          harness.sentUserMessages(bridge.session).some((text) => text.includes("Carried reply.")),
        ).toBe(true),
      );
      bridge.bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "carried",
      });
      const input = new DiscordRealtimeRecordingInput(false);
      const next = target.beginSpeakerTurn(
        { senderIsOwner: false, speakerLabel: "Guest" },
        "replacement",
        input,
      );
      input.observeBatch(new Promise(() => {}));
      next.sendInputAudio(Buffer.alloc(3840), {
        capture: f.entry.transcripts,
        startedAt: Date.now(),
        recordingEpoch: 1n,
      });
      next.close();
      input.seal("batch");
      bridge.bridgeParams.onTranscript?.("assistant", "Carried reply.", true);
      await vi.waitFor(() =>
        expect(f.sink.mock.calls.map(([u]) => u.text)).toContain("Carried reply."),
      );
    } finally {
      begin.mockRestore();
    }
  });

  it.each(["talkback", "forced consult", "voice switch", "detached consult"] as const)(
    "saves the accepted answer before a later batch settles (%s)",
    async (mode) => {
      const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
      const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
      const answer = createDeferred<{ payloads: { text: string }[] }>();
      const batch = createDeferred<void>();
      if (mode !== "voice switch") {
        agentCommandMock.mockReturnValueOnce(answer.promise);
      }
      const f = await fixture(
        mode === "voice switch" ? "bidi" : "agent-proxy",
        false,
        {},
        false,
        mode === "talkback",
      );
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      const spoken = (session: ReturnType<typeof harness.lastRealtimeBridge>["session"]) =>
        vi.waitFor(() =>
          expect(
            harness.sentUserMessages(session).some((text) => text.includes("Spoken answer.")),
          ).toBe(true),
        );
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 1);
        const source = begin.mock.contexts[0]!;
        assert(source instanceof DiscordRealtimeSpeakerSession);
        let bridge = harness.lastRealtimeBridge();
        if (mode === "voice switch") {
          bridge.bridgeParams.onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "source",
          });
          source.notify("Spoken answer.");
        } else {
          bridge.bridgeParams.onTranscript?.("user", "OpenClaw, question?", true);
          await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
        }
        let target = source;
        const switchVoice = () => {
          harness
            .beginSpeakerTurn(f.entry, {
              userId: "replacement",
              senderIsOwner: false,
              initialAudio: null,
            })
            .close();
          const next = begin.mock.contexts.at(-1)!;
          assert(next instanceof DiscordRealtimeSpeakerSession);
          expect(next).not.toBe(source);
          target = next;
          if (mode === "detached consult") {
            void source.close("detach");
          }
          source.transferPendingSpeechTo(target);
          bridge = harness.lastRealtimeBridge();
        };
        if (mode === "voice switch" || mode === "detached consult") {
          switchVoice();
        }
        transcribeAudioFileMock.mockImplementationOnce(async () => {
          await batch.promise;
          return { text: "Later?" };
        });
        if (mode === "voice switch" || mode === "detached consult") {
          const { DiscordRealtimeRecordingInput } = await import("./realtime-recording.js");
          const input = new DiscordRealtimeRecordingInput(false);
          const next = target.beginSpeakerTurn(
            { senderIsOwner: false, speakerLabel: "Guest" },
            "replacement",
            input,
          );
          input.observeBatch(new Promise(() => {}));
          next.sendInputAudio(Buffer.alloc(3840), {
            capture: f.entry.transcripts,
            startedAt: Date.now(),
            recordingEpoch: 1n,
          });
          next.close();
          input.seal("batch");
        } else {
          const previous = f.streams.get(OWNER);
          const receiving = f.begin(OWNER);
          await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
          f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
          await receiving;
          await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        }
        answer.resolve({ payloads: [{ text: "Spoken answer." }] });
        await spoken(bridge.session);
        bridge.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "spoken",
        });
        bridge.bridgeParams.onTranscript?.("assistant", "Spoken answer.", true);
        await vi.waitFor(() => expect(texts()).toContain("Spoken answer."));
        await stopTranscripts();
        expect(texts().filter((text) => text === "Spoken answer.")).toHaveLength(1);
      } finally {
        begin.mockRestore();
        answer.resolve({ payloads: [] });
        batch.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it("reuses a silent warm connection when recording starts", async () => {
    const f = await fixture("bidi");
    const warm = lastRealtimeBridgeParams();
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    expect(lastRealtimeBridgeParams()).toBe(warm);
    warm.onTranscript?.("assistant", "First answer.", true);
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-1-96000", "First answer."]);
  });

  it("does not let an unfinished notice on an active speaker bypass a new question", async () => {
    const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
    const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
    const f = await fixture("bidi");
    const batch = createDeferred<void>();
    await startTranscripts(f.manager, f.sink);
    try {
      await f.audio(OWNER, 1);
      const speaker = begin.mock.contexts[0];
      assert(speaker instanceof DiscordRealtimeSpeakerSession);
      speaker.notify("Notice.");
      const provider = lastRealtimeBridgeParams();
      await vi.waitFor(() =>
        expect(
          harness
            .sentUserMessages(harness.lastRealtimeBridge().session)
            .some((text) => text.includes("Notice.")),
        ).toBe(true),
      );
      provider.onResponseDone?.({ status: "completed", responseId: "notice" });
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Next?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "next" });
      provider.onTranscript?.("assistant", "Next answer.", true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-1-96000"]);
    } finally {
      begin.mockRestore();
      batch.resolve();
      await f.entry.processingQueue;
    }
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual([
      "audio-1-96000",
      "Next?",
      "Next answer.",
    ]);
  });

  it("keeps a question queued before the next input ahead of its answer", async () => {
    const f = await fixture("bidi");
    const gate = createDeferred<void>();
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    f.sink.mockImplementationOnce(() => gate.promise);
    provider.onTranscript?.("user", "Earlier.", true);
    await vi.waitFor(() => expect(texts()).toEqual(["Earlier."]));
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return unavailable;
    });
    const send = async (marker: number) => {
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, marker));
      await receiving;
    };
    try {
      await send(2);
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onTranscript?.("assistant", "Reply.", true);
      provider.onTranscript?.("user", "Question?", true);
      await send(3);
      batch.resolve();
      await f.entry.processingQueue;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(texts()).toEqual(["Earlier."]);
    } finally {
      gate.resolve();
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() => expect(texts()).toEqual(["Earlier.", "Question?", "Reply."]));
  });

  it("reuses a warm connection that spoke in the same recording", async () => {
    const f = await fixture("bidi");
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const failed = lastRealtimeBridgeParams();
    failed.onClose?.("error");
    await vi.waitFor(() => expect(lastRealtimeBridgeParams()).not.toBe(failed));
    const warm = harness.lastRealtimeBridge();
    await vi.waitFor(() =>
      expect(
        harness.sentUserMessages(warm.session).some((text) => text.includes("lost a speaker")),
      ).toBe(true),
    );
    warm.bridgeParams.onResponseDone?.({ status: "completed", responseId: "notice" });
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementationOnce(async () => {
      await batch.promise;
      return { text: "New question?" };
    });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    try {
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      expect(lastRealtimeBridgeParams()).toBe(warm.bridgeParams);
      warm.bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "new",
      });
      warm.bridgeParams.onTranscript?.("assistant", "New answer.", true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(texts()).toEqual(["audio-1-96000"]);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await f.manager.leave({ guildId: "g1" });
    expect(texts()).toEqual(["audio-1-96000", "New question?", "New answer."]);
  });

  it.each([
    "exact",
    "missing final",
    "replayed without final",
    "paraphrased",
    "after response done",
    "recording replaced",
    "paraphrased after done",
    "paraphrased without start",
    "paraphrased then same text",
  ] as const)("keeps a notice started before the recording out of it (%s)", async (mode) => {
    const notice = "I lost a speaker's voice connection. Please try speaking again.";
    const f = await fixture("bidi");
    const earlier = vi.fn();
    if (mode === "recording replaced") {
      await startTranscripts(f.manager, earlier, "notes-0");
    }
    await f.audio(OWNER, 1);
    const failed = harness.lastRealtimeBridge();
    failed.bridgeParams.onClose?.("error");
    await vi.waitFor(() => expect(lastRealtimeBridgeParams()).not.toBe(failed.bridgeParams));
    const warm = harness.lastRealtimeBridge();
    await vi.waitFor(() =>
      expect(harness.sentUserMessages(warm.session).some((text) => text.includes(notice))).toBe(
        true,
      ),
    );
    if (mode === "replayed without final") {
      warm.bridgeParams.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      warm.bridgeParams.onEvent?.({ direction: "client", type: "session.reconnect.ready" });
      await vi.waitFor(() =>
        expect(
          harness.sentUserMessages(warm.session).filter((text) => text.includes(notice)),
        ).toHaveLength(2),
      );
    }
    if (mode !== "paraphrased without start") {
      warm.bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "notice",
      });
    }
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 2);
    const current = lastRealtimeBridgeParams();
    expect(current).not.toBe(warm.bridgeParams);
    expect(warm.session.close).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(
        harness
          .sentUserMessages(harness.lastRealtimeBridge().session)
          .some((text) => text.includes(notice)),
      ).toBe(true),
    );
    current.onEvent?.({ direction: "server", type: "response.created", responseId: "resent" });
    current.onResponseDone?.({ status: "completed", responseId: "resent" });
    const doneFirst =
      mode === "after response done" ||
      mode === "paraphrased after done" ||
      mode === "paraphrased without start";
    if (doneFirst) {
      warm.bridgeParams.onResponseDone?.({ status: "completed", responseId: "notice" });
    }
    if (mode !== "missing final" && mode !== "replayed without final") {
      warm.bridgeParams.onTranscript?.(
        "assistant",
        mode.startsWith("paraphrased") ? "I lost the speaker connection." : notice,
        true,
      );
    }
    if (!doneFirst) {
      warm.bridgeParams.onResponseDone?.({ status: "completed", responseId: "notice" });
    }
    current.onEvent?.({
      direction: "server",
      type: "response.created",
      responseId: "answer",
    });
    const answer = mode === "paraphrased then same text" ? notice : "Real answer.";
    current.onTranscript?.("assistant", answer, true);
    await f.manager.leave({ guildId: "g1" });
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", answer]);
    expect(earlier.mock.calls.map(([u]) => u.text)).not.toContain(notice);
  });

  it.each([
    "talkback punctuation",
    "forced consult reworded",
    "voice switch reworded",
    "audio start without response events",
  ] as const)("keeps the accepted source when the final wording differs (%s)", async (mode) => {
    const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
    const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
    const voiceSwitch = mode === "voice switch reworded";
    const answer = createDeferred<{ payloads: { text: string }[] }>();
    const batch = createDeferred<void>();
    if (!voiceSwitch) {
      agentCommandMock.mockReturnValueOnce(answer.promise);
    }
    const f = await fixture(
      voiceSwitch ? "bidi" : "agent-proxy",
      false,
      {},
      false,
      mode === "talkback punctuation" || mode === "audio start without response events",
    );
    const final = mode === "talkback punctuation" ? "Thursday at two" : "It is on Thursday.";
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    await startTranscripts(f.manager, f.sink);
    try {
      await f.audio(OWNER, 1);
      const source = begin.mock.contexts[0]!;
      assert(source instanceof DiscordRealtimeSpeakerSession);
      let bridge = harness.lastRealtimeBridge();
      let target = source;
      if (voiceSwitch) {
        bridge.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "source",
        });
        source.notify("Thursday at two.");
        harness
          .beginSpeakerTurn(f.entry, {
            userId: "replacement",
            senderIsOwner: false,
            initialAudio: null,
          })
          .close();
        const next = begin.mock.contexts.at(-1)!;
        assert(next instanceof DiscordRealtimeSpeakerSession);
        target = next;
        source.transferPendingSpeechTo(target);
        bridge = harness.lastRealtimeBridge();
      } else {
        bridge.bridgeParams.onTranscript?.("user", "OpenClaw, when?", true);
        await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
      }
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Later?" };
      });
      if (voiceSwitch) {
        const { DiscordRealtimeRecordingInput } = await import("./realtime-recording.js");
        const input = new DiscordRealtimeRecordingInput(false);
        const next = target.beginSpeakerTurn(
          { senderIsOwner: false, speakerLabel: "Guest" },
          "replacement",
          input,
        );
        input.observeBatch(new Promise(() => {}));
        next.sendInputAudio(Buffer.alloc(3840), {
          capture: f.entry.transcripts,
          startedAt: Date.now(),
          recordingEpoch: 1n,
        });
        next.close();
        input.seal("batch");
      } else {
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      }
      answer.resolve({ payloads: [{ text: "Thursday at two." }] });
      await vi.waitFor(() =>
        expect(
          harness
            .sentUserMessages(bridge.session)
            .some((text) => text.includes("Thursday at two.")),
        ).toBe(true),
      );
      if (mode === "audio start without response events") {
        bridge.bridgeParams.audioSink.sendAudio(Buffer.alloc(3840, 32), { itemId: "spoken" });
      } else {
        bridge.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "spoken",
        });
      }
      bridge.bridgeParams.onTranscript?.("assistant", final, true);
      await vi.waitFor(() => expect(texts()).toContain(final));
      await stopTranscripts();
      expect(texts().filter((text) => text === final)).toHaveLength(1);
    } finally {
      begin.mockRestore();
      answer.resolve({ payloads: [] });
      batch.resolve();
      await f.entry.processingQueue;
    }
  });

  it.each(["notice started", "notice done unstarted", "audio items"] as const)(
    "does not let a same-text answer inherit an unfinished notice (%s)",
    async (mode) => {
      const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
      const begin = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
      const f = await fixture("bidi");
      const batch = createDeferred<void>();
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 1);
        const speaker = begin.mock.contexts[0]!;
        assert(speaker instanceof DiscordRealtimeSpeakerSession);
        speaker.notify("Notice.");
        const bridge = harness.lastRealtimeBridge();
        const provider = bridge.bridgeParams;
        await vi.waitFor(() =>
          expect(
            harness.sentUserMessages(bridge.session).some((text) => text.includes("Notice.")),
          ).toBe(true),
        );
        if (mode === "audio items") {
          provider.audioSink.sendAudio(Buffer.alloc(3840, 32), { itemId: "notice" });
        } else {
          if (mode === "notice started") {
            provider.onEvent?.({
              direction: "server",
              type: "response.created",
              responseId: "notice",
            });
          }
          provider.onResponseDone?.({ status: "completed", responseId: "notice" });
        }
        transcribeAudioFileMock.mockImplementationOnce(async () => {
          await batch.promise;
          return { text: "Next?" };
        });
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        if (mode === "audio items") {
          provider.audioSink.sendAudio(Buffer.alloc(3840, 32), { itemId: "next" });
        } else {
          provider.onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "next",
          });
        }
        provider.onTranscript?.("assistant", "Notice.", true);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(texts()).toEqual(["audio-1-96000"]);
      } finally {
        begin.mockRestore();
        batch.resolve();
        await f.entry.processingQueue;
      }
      await f.manager.leave({ guildId: "g1" });
      expect(texts()).toEqual(["audio-1-96000", "Next?", "Notice."]);
    },
  );

  it.each(["recording starts", "recording replaced"] as const)(
    "keeps a queued recovery notice off the new recording when the warm bridge changes (%s)",
    async (mode) => {
      const notice = "I lost a speaker's voice connection. Please try speaking again.";
      const f = await fixture("bidi");
      const earlier = vi.fn();
      if (mode === "recording replaced") {
        await startTranscripts(f.manager, earlier, "notes-0");
      }
      await f.audio(OWNER, 1);
      const failed = lastRealtimeBridgeParams();
      const connecting = createDeferred<void>();
      harness.createRealtimeVoiceBridgeSessionMock.mockImplementationOnce(() => {
        const session = harness.createRealtimeSessionMock();
        session.connect.mockReturnValue(connecting.promise);
        return session;
      });
      failed.onClose?.("error");
      await vi.waitFor(() => expect(lastRealtimeBridgeParams()).not.toBe(failed));
      const warm = harness.lastRealtimeBridge();
      const spoken = () => harness.sentUserMessages().filter((text) => text.includes(notice));
      expect(spoken()).toHaveLength(0);
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 2);
        const current = harness.lastRealtimeBridge();
        expect(current.bridgeParams).not.toBe(warm.bridgeParams);
        await vi.waitFor(() => expect(spoken()).toHaveLength(1));
        connecting.resolve();
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(spoken()).toHaveLength(1);
        expect(harness.sentUserMessages(warm.session)).toEqual([]);
        current.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "notice",
        });
        current.bridgeParams.onTranscript?.("assistant", "I lost the speaker connection.", true);
        current.bridgeParams.onResponseDone?.({ status: "completed", responseId: "notice" });
        current.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "answer",
        });
        current.bridgeParams.onTranscript?.("assistant", "Real answer.", true);
        await f.manager.leave({ guildId: "g1" });
        expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", "Real answer."]);
        expect(earlier.mock.calls.map(([u]) => u.text)).not.toContain(
          "I lost the speaker connection.",
        );
      } finally {
        connecting.resolve();
      }
    },
  );

  it.each(["response event", "older response active", "final before audio"] as const)(
    "keeps the accepted source on a native consult reply (%s)",
    async (mode) => {
      const answer = createDeferred<{ payloads: { text: string }[] }>();
      const batch = createDeferred<void>();
      agentCommandMock.mockReturnValueOnce(answer.promise);
      const f = await fixture("bidi");
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 1);
        const bridge = harness.lastRealtimeBridge();
        const provider = bridge.bridgeParams;
        const consult = provider.onToolCall?.(
          {
            itemId: "item-1",
            callId: "call-1",
            name: "openclaw_agent_consult",
            args: { question: "When?" },
          },
          bridge.session,
        );
        await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
        transcribeAudioFileMock.mockImplementationOnce(async () => {
          await batch.promise;
          return { text: "Later?" };
        });
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        const respond = (responseId: string) =>
          provider.onEvent?.({ direction: "server", type: "response.created", responseId });
        if (mode === "older response active") {
          respond("filler");
        }
        answer.resolve({ payloads: [{ text: "Thursday." }] });
        await consult;
        if (mode === "older response active") {
          provider.onResponseDone?.({ status: "completed", responseId: "filler" });
        }
        if (mode !== "final before audio") {
          respond("tool");
        }
        provider.onTranscript?.("assistant", "It is Thursday.", true);
        await vi.waitFor(() => expect(texts()).toContain("It is Thursday."));
        await stopTranscripts();
        expect(texts().filter((text) => text === "It is Thursday.")).toHaveLength(1);
      } finally {
        answer.resolve({ payloads: [] });
        batch.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it("does not let a cancelled native consult lend its source to the next reply", async () => {
    const answer = createDeferred<{ payloads: { text: string }[] }>();
    const batch = createDeferred<void>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    const f = await fixture("bidi");
    const texts = () => f.sink.mock.calls.map(([u]) => u.text);
    await startTranscripts(f.manager, f.sink);
    try {
      await f.audio(OWNER, 1);
      const bridge = harness.lastRealtimeBridge();
      const provider = bridge.bridgeParams;
      const consult = provider.onToolCall?.(
        {
          itemId: "item-1",
          callId: "call-1",
          name: "openclaw_agent_consult",
          args: { question: "When?" },
        },
        bridge.session,
      );
      await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
      transcribeAudioFileMock.mockImplementationOnce(async () => {
        await batch.promise;
        return { text: "Later?" };
      });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
      await receiving;
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      provider.onEvent?.({ direction: "server", type: "tool.call.cancelled", itemId: "call-1" });
      answer.resolve({ payloads: [{ text: "Thursday." }] });
      await consult;
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "next" });
      provider.onTranscript?.("assistant", "Next answer.", true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(texts()).toEqual(["audio-1-96000"]);
    } finally {
      answer.resolve({ payloads: [] });
      batch.resolve();
      await f.entry.processingQueue;
    }
  });

  it.each(["talkback", "forced consult"] as const)(
    "uses the accepted input when the spoken final arrives before its audio (%s)",
    async (mode) => {
      const answer = createDeferred<{ payloads: { text: string }[] }>();
      const batch = createDeferred<void>();
      agentCommandMock.mockReturnValueOnce(answer.promise);
      const f = await fixture("agent-proxy", false, {}, false, mode === "talkback");
      const texts = () => f.sink.mock.calls.map(([u]) => u.text);
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 1);
        const bridge = harness.lastRealtimeBridge();
        bridge.bridgeParams.onTranscript?.("user", "OpenClaw, when?", true);
        await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalledOnce());
        transcribeAudioFileMock.mockImplementationOnce(async () => {
          await batch.promise;
          return { text: "Later?" };
        });
        const previous = f.streams.get(OWNER);
        const receiving = f.begin(OWNER);
        await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
        f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 2));
        await receiving;
        await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
        answer.resolve({ payloads: [{ text: "Thursday." }] });
        await vi.waitFor(() =>
          expect(
            harness.sentUserMessages(bridge.session).some((text) => text.includes("Thursday.")),
          ).toBe(true),
        );
        bridge.bridgeParams.onTranscript?.("assistant", "It is Thursday.", true);
        bridge.bridgeParams.audioSink.sendAudio(Buffer.alloc(3840, 32));
        bridge.bridgeParams.onResponseDone?.({ status: "completed" });
        await vi.waitFor(() => expect(texts()).toContain("It is Thursday."));
        await stopTranscripts();
        expect(texts().filter((text) => text === "It is Thursday.")).toHaveLength(1);
      } finally {
        answer.resolve({ payloads: [] });
        batch.resolve();
        await f.entry.processingQueue;
      }
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "drops a %s notice source before the next final",
    async (status) => {
      const notice = "I lost a speaker's voice connection. Please try speaking again.";
      const f = await fixture("bidi");
      await f.audio(OWNER, 1);
      const failed = lastRealtimeBridgeParams();
      const connecting = createDeferred<void>();
      harness.createRealtimeVoiceBridgeSessionMock.mockImplementationOnce(() => {
        const session = harness.createRealtimeSessionMock();
        session.connect.mockReturnValue(connecting.promise);
        return session;
      });
      failed.onClose?.("error");
      await vi.waitFor(() => expect(lastRealtimeBridgeParams()).not.toBe(failed));
      await startTranscripts(f.manager, f.sink);
      try {
        await f.audio(OWNER, 2);
        const current = harness.lastRealtimeBridge();
        await vi.waitFor(() =>
          expect(
            harness.sentUserMessages(current.session).some((text) => text.includes(notice)),
          ).toBe(true),
        );
        current.bridgeParams.audioSink.sendAudio(Buffer.alloc(3840, 32));
        current.bridgeParams.onResponseDone?.({ status });
        current.bridgeParams.onTranscript?.("assistant", "Real answer.", true);
        await f.manager.leave({ guildId: "g1" });
        expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", "Real answer."]);
      } finally {
        connecting.resolve();
      }
    },
  );

  it.each(["unplayed", "playing"] as const)(
    "hands a submitted notice to the new connection only while %s",
    async (mode) => {
      const notice = "I lost a speaker's voice connection. Please try speaking again.";
      const f = await fixture("bidi");
      await f.audio(OWNER, 1);
      const failed = lastRealtimeBridgeParams();
      failed.onClose?.("error");
      await vi.waitFor(() => expect(lastRealtimeBridgeParams()).not.toBe(failed));
      const warm = harness.lastRealtimeBridge();
      const spokenBy = (session: typeof warm.session) =>
        harness.sentUserMessages(session).filter((text) => text.includes(notice));
      await vi.waitFor(() => expect(spokenBy(warm.session)).toHaveLength(1));
      if (mode === "playing") {
        const player = harness.getLastAudioPlayer();
        const plays = player.play.mock.calls.length;
        warm.bridgeParams.audioSink.sendAudio(Buffer.alloc(96_000, 32));
        await vi.waitFor(() => expect(player.play.mock.calls.length).toBeGreaterThan(plays));
      }
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 2);
      const current = harness.lastRealtimeBridge();
      expect(current.bridgeParams).not.toBe(warm.bridgeParams);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(spokenBy(current.session)).toHaveLength(mode === "unplayed" ? 1 : 0);
      expect(warm.bridgeParams.audioSink.isOpen?.()).toBe(false);
      if (mode === "unplayed") {
        current.bridgeParams.onEvent?.({
          direction: "server",
          type: "response.created",
          responseId: "notice",
        });
        current.bridgeParams.onTranscript?.("assistant", "I lost the speaker connection.", true);
        current.bridgeParams.onResponseDone?.({ status: "completed", responseId: "notice" });
      }
      current.bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "answer",
      });
      current.bridgeParams.onTranscript?.("assistant", "Real answer.", true);
      await f.manager.leave({ guildId: "g1" });
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["audio-2-96000", "Real answer."]);
      expect(warm.session.close).toHaveBeenCalledOnce();
    },
  );
});
