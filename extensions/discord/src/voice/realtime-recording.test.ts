import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import type { RetainedSpeech } from "./realtime-playback.js";
import { DiscordRealtimeRecording, DiscordRealtimeRecordingInput } from "./realtime-recording.js";
import type { DiscordVoiceTranscriptCapture } from "./recording-types.js";

function meeting() {
  const saved: string[] = [];
  const roomDrains = new Set<() => Promise<void> | undefined>();
  let gate = createDeferred<void>();
  const storage = {
    attempts: 0,
    failures: 0,
    fail: () => {
      gate.reject(new Error("storage failed"));
      gate = createDeferred<void>();
    },
  };
  let active = true;
  const save = async ({ text }: { text: string }) => {
    storage.attempts += 1;
    try {
      await gate.promise;
    } catch (error) {
      storage.failures += 1;
      throw error;
    }
    saved.push(text);
  };
  const capture: DiscordVoiceTranscriptCapture = {
    sessionId: "notes-1",
    isCurrent: () => active,
    onUtterance: save,
    onAcceptedUtterance: save,
    recordingDrains: new Set(),
  };
  const session = () =>
    new DiscordRealtimeRecording({
      entry: { guildId: "g1", channelId: "1001", voiceSessionKey: "voice" },
      isCurrent: () => true,
      warn: vi.fn(),
      roomDrains,
    });
  const speak = (recording: DiscordRealtimeRecording, finish = true) => {
    const input = new DiscordRealtimeRecordingInput(true);
    recording.attach(input, { id: "owner", label: "Owner" });
    input.submit({ capture, recordingEpoch: 1n, startedAt: 0 });
    const end = () => {
      input.seal("audio");
      input.seal("batch");
    };
    if (finish) {
      end();
    }
    return end;
  };
  const stop = async () => {
    active = false;
    const drains = Promise.all([...capture.recordingDrains].map((drain) => drain()));
    gate.resolve();
    await drains;
  };
  const replace = () => {
    active = false;
  };
  return { saved, capture, replace, session, speak, stop, storage, roomDrains };
}

it("saves questions and replies accepted before stop in order", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  recording.transcript("First question?");
  await Promise.resolve();
  recording.reply("First answer.");
  recording.transcript("Second question?");
  await stop();
  expect(saved).toEqual(["First question?", "First answer.", "Second question?"]);
});

it("saves a question accepted before stop when someone is speaking again", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  recording.reply("Welcome.");
  await Promise.resolve();
  await Promise.resolve();
  recording.transcript("First question?");
  speak(recording, false);
  await stop();
  expect(saved).toEqual(["Welcome.", "First question?"]);
});

it("saves a replayed answer once", async () => {
  const { saved, capture, session, speak, stop } = meeting();
  const before = session();
  speak(before);
  const first: RetainedSpeech = { text: "Thursday at two." };
  before.reply("Thursday at two.", first);
  const after = session();
  after.reply("Thursday at two.", { ...first, recordable: true, capture });
  await stop();
  expect(saved).toEqual(["Thursday at two."]);
});

it("saves the replay when storing the first answer failed", async () => {
  const { saved, capture, session, speak, stop, storage } = meeting();
  const before = session();
  speak(before);
  const first: RetainedSpeech = { text: "Thursday at two." };
  before.reply("Thursday at two.", first);
  await vi.waitFor(() => expect(storage.attempts).toBe(1));
  storage.fail();
  await vi.waitFor(() => expect(storage.failures).toBe(1));
  const after = session();
  after.reply("Thursday at two.", { ...first, recordable: true, capture });
  await stop();
  expect(saved).toEqual(["Thursday at two."]);
});

it("keeps questions within the shared limit by giving up the newest replies", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  for (let index = 0; index < 600; index += 1) {
    recording.transcript(`Question ${index}?`);
  }
  for (let index = 0; index < 600; index += 1) {
    recording.reply(`Reply ${index}.`);
  }
  recording.transcript("Last question?");
  await stop();
  expect(saved).toHaveLength(1_000);
  expect(saved.filter((text) => text.includes("uestion"))).toHaveLength(601);
  expect(saved.at(-1)).toBe("Last question?");
});

it("does not treat unfinished speech as settled when Stop precedes a provider reset", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  recording.transcript("Saved");
  await Promise.resolve();
  speak(recording, false);
  recording.reply("Pending");
  const done = stop();
  recording.resetContinuity();
  await done;
  expect(saved).toEqual(["Saved"]);
});

it("drops a waiting reply when a provider reset interrupts its speech", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  const end = speak(recording, false);
  recording.reply("Unproven answer.");
  recording.resetContinuity();
  end();
  recording.reply("Also unproven.");
  await stop();
  expect(saved).toEqual([]);
});

it("saves the replay when the first save fails after it", async () => {
  const { saved, capture, session, speak, stop, storage } = meeting();
  const before = session();
  speak(before);
  const first: RetainedSpeech = { text: "Thursday at two." };
  before.reply("Thursday at two.", first);
  await vi.waitFor(() => expect(storage.attempts).toBe(1));
  const after = session();
  after.reply("Thursday at two.", { ...first, recordable: true, capture });
  speak(after);
  after.reply("One moment.");
  storage.fail();
  await vi.waitFor(() => expect(storage.failures).toBeGreaterThan(0));
  await stop();
  expect(saved.toSorted()).toEqual(["One moment.", "Thursday at two."]);
});

it("saves a replayed answer once when someone speaks before its final", async () => {
  const { saved, capture, session, speak, stop } = meeting();
  const before = session();
  speak(before);
  const first: RetainedSpeech = { text: "On it." };
  before.reply("On it.", first);
  const after = session();
  speak(after);
  after.reply("On it.", { ...first, recordable: true, capture });
  after.reply("On it.");
  await stop();
  expect(saved).toEqual(["On it.", "On it."]);
});

it("drops a waiting reply when its speech is rejected", async () => {
  const { saved, capture, session, stop } = meeting();
  const recording = session();
  const input = new DiscordRealtimeRecordingInput(true);
  recording.attach(input, { id: "owner", label: "Owner" });
  input.submit({ capture, recordingEpoch: 1n, startedAt: 0 });
  recording.reply("Thursday at two.");
  input.reject();
  await stop();
  expect(saved).toEqual([]);
});

it("saves a reply when transcribing its question failed", async () => {
  const { saved, capture, session, stop } = meeting();
  const recording = session();
  const input = new DiscordRealtimeRecordingInput(true);
  recording.attach(input, { id: "owner", label: "Owner" });
  input.submit({ capture, recordingEpoch: 1n, startedAt: 0 });
  recording.reply("Thursday at two.");
  input.exclude();
  await stop();
  expect(saved).toEqual(["Thursday at two."]);
});

it("drops a waiting reply when another recording replaces its own", async () => {
  const { saved, replace, session, speak, stop } = meeting();
  const recording = session();
  const end = speak(recording, false);
  recording.reply("Thursday at two.");
  replace();
  end();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  await stop();
  expect(saved).toEqual([]);
});

it("drops a waiting reply when leaving after another recording replaced its own", async () => {
  const { saved, replace, session, speak, stop } = meeting();
  const recording = session();
  speak(recording, false);
  recording.reply("Thursday at two.");
  replace();
  recording.finish();
  await stop();
  expect(saved).toEqual([]);
});

it("records an answer that a voice change moved, whatever is said meanwhile", async () => {
  const { saved, capture, session, stop } = meeting();
  const after = session();
  const input = new DiscordRealtimeRecordingInput(true);
  after.attach(input, { id: "owner", label: "Owner" });
  input.submit({ capture, recordingEpoch: 1n, startedAt: 0 });
  input.reject();
  after.reply("Thursday at two.", { text: "Thursday at two.", recordable: true, capture });
  after.reply("Not recorded.", { text: "Not recorded.", recordable: false });
  await stop();
  expect(saved).toEqual(["Thursday at two."]);
});

it("does not let a reply being saved push out waiting questions", async () => {
  const { saved, session, speak, stop, storage } = meeting();
  const recording = session();
  speak(recording);
  recording.reply("Welcome.");
  await vi.waitFor(() => expect(storage.attempts).toBe(1));
  for (let index = 0; index < 1_000; index += 1) {
    recording.transcript(`Question ${index}?`);
  }
  await stop();
  expect(saved).toHaveLength(1_001);
});

it("lets the room wait for a save until it settles", async () => {
  const { session, speak, stop, roomDrains } = meeting();
  const recording = session();
  speak(recording);
  recording.reply("Thursday at two.");
  expect(roomDrains.size).toBe(1);
  await stop();
  expect(roomDrains.size).toBe(0);
});
it("keeps the answer already in progress when the next input is rejected", async () => {
  const { saved, capture, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  recording.beginReply();
  const next = new DiscordRealtimeRecordingInput(true);
  recording.attach(next, { id: "owner", label: "Owner" });
  next.submit({ capture, recordingEpoch: 1n, startedAt: 2 });
  recording.reply("First answer.");
  next.reject();
  next.seal("audio");
  next.seal("batch");
  await stop();
  expect(saved).toEqual(["First answer."]);
});
it("keeps a settled answer across a reset of later speech", async () => {
  const { saved, session, speak, stop } = meeting();
  const r = session();
  speak(r);
  r.beginReply();
  const end = speak(r, false);
  r.reply("Earlier answer.");
  r.resetContinuity();
  end();
  await stop();
  expect(saved).toEqual(["Earlier answer."]);
});
it("keeps a carried reply across a reset of later speech", async () => {
  const { saved, capture, session, speak, stop } = meeting();
  const r = session();
  const end = speak(r, false);
  r.reply("Carried.", { text: "Carried.", recordable: true, capture });
  r.resetContinuity();
  end();
  await stop();
  expect(saved).toEqual(["Carried."]);
});
it("records both sides of a fresh turn after provider continuity resets", async () => {
  const { saved, session, speak, stop } = meeting();
  const recording = session();
  speak(recording);
  recording.resetContinuity();
  recording.transcript("Stale question");
  recording.reply("Stale answer");
  speak(recording);
  recording.transcript("New question");
  recording.reply("New answer");
  await stop();
  expect(saved).toEqual(["New question", "New answer"]);
});
it.each([true, false])(
  "checks live audio acceptance before Stop publishes a reply (reject: %s)",
  async (reject) => {
    const { saved, session, capture, stop, storage } = meeting();
    const r = session();
    const input = new DiscordRealtimeRecordingInput(false);
    const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
    input.noteReceipt(receipt);
    r.attach(input, { id: "owner", label: "Owner" });
    input.submit(receipt);
    r.reply("Answer");
    const stopping = stop();
    await Promise.resolve();
    const attempts = storage.attempts;
    if (reject) {
      input.reject();
    }
    input.seal("audio");
    await stopping;
    expect(attempts).toBe(0);
    expect(saved).toEqual(reject ? [] : ["Answer"]);
    input.seal("batch");
  },
);

it.each([true, false])(
  "preserves a pre-Stop final across uncaptured trailing frames only for accepted audio (rejected: %s)",
  async (rejected) => {
    const { saved, session, capture, stop, storage } = meeting();
    const recording = session();
    const input = new DiscordRealtimeRecordingInput(false);
    const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
    input.noteReceipt(receipt);
    recording.attach(input, { id: "owner", label: "Owner" });
    input.submit(receipt);
    recording.reply("Received before Stop");
    const stopping = stop();
    await Promise.resolve();
    expect(storage.attempts).toBe(0);
    input.submit(undefined);
    recording.reply("Late reply");
    if (rejected) {
      input.reject();
    }
    input.seal("audio");
    await stopping;
    expect(saved).toEqual(rejected ? [] : ["Received before Stop"]);
    input.seal("batch");
  },
);

it("does not reuse the previous reply's save result for a different carried answer", async () => {
  const { saved, session, capture, speak, stop } = meeting();
  const original = session();
  const next = session();
  speak(original);
  original.beginReply({ text: "A", saved: Promise.resolve(true) });
  original.finish(true);
  next.reply("B", { text: "B", capture, recordable: true, recording: original });
  await stop();
  expect(saved).toEqual(["B"]);
});
it("lets a provider reset revoke a reply while Stop awaits receive completion", async () => {
  const { saved, session, capture, stop } = meeting();
  const r = session();
  const input = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
  input.noteReceipt(receipt);
  r.attach(input, { id: "owner", label: "Owner" });
  input.submit(receipt);
  r.reply("Invalid");
  const stopping = stop();
  await Promise.resolve();
  r.resetContinuity();
  input.seal("audio");
  await stopping;
  input.seal("batch");
  expect(saved).toEqual([]);
});

it.each(["reject", "reset"] as const)(
  "only a %s before explicit Stop can revoke a queued reply",
  async (fault) => {
    for (const before of [true, false]) {
      const { saved, session, capture, replace, stop } = meeting();
      const r = session();
      const input = new DiscordRealtimeRecordingInput(true);
      const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
      input.noteReceipt(receipt);
      r.attach(input, { id: "owner", label: "Owner" });
      input.submit(receipt);
      r.transcript("Question?");
      r.reply("Answer.");
      const interrupt = () => (fault === "reset" ? r.resetContinuity() : input.reject());
      if (before) {
        interrupt();
      }
      replace();
      const draining = [...capture.recordingDrains].map((drain) => drain("stop"));
      if (!before) {
        interrupt();
      }
      await stop();
      await Promise.all(draining);
      expect(saved).toEqual(before ? [] : ["Question?", "Answer."]);
    }
  },
);
it("keeps the answer behind batch work when one speaker retires", async () => {
  const { saved, capture, session, stop, storage } = meeting();
  const recording = session();
  const input = new DiscordRealtimeRecordingInput(false);
  recording.attach(input, { id: "owner", label: "Owner" });
  input.submit({ capture, recordingEpoch: 1n, startedAt: 0 });
  input.seal("audio");
  recording.reply("Answer.");
  recording.finish();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(storage.attempts).toBe(0);
  saved.push("Question?");
  input.seal("batch");
  await stop();
  expect(saved).toEqual(["Question?", "Answer."]);
});
it("keeps both finals at explicit stop after realtime fallback is known", async () => {
  const { session, speak, capture, stop, saved } = meeting();
  const r = session();
  speak(r);
  const input = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
  input.noteReceipt(receipt);
  r.attach(input, { id: "owner", label: "Owner" });
  input.submit(receipt);
  r.transcript("Question?");
  r.reply("Answer.");
  const drains = [...capture.recordingDrains].map((drain) => drain("stop"));
  await stop();
  await Promise.all(drains);
  input.seal("audio");
  input.seal("batch");
  expect(saved).toEqual(["Question?", "Answer."]);
});
it("does not wait for later speech after the bound input settles", async () => {
  const { session, speak, storage, stop, saved } = meeting();
  const r = session();
  const endA = speak(r, false);
  r.beginReply();
  const endB = speak(r, false);
  r.reply("Answer A.");
  endA();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const attempts = storage.attempts;
  endB();
  await stop();
  expect(attempts).toBe(1);
  expect(saved).toEqual(["Answer A."]);
});
it("retains known fallback when Stop follows audio closure but precedes batch", async () => {
  const { session, speak, capture, stop, saved } = meeting();
  const r = session();
  speak(r);
  const input = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
  input.noteReceipt(receipt);
  r.attach(input, { id: "owner", label: "Owner" });
  input.submit(receipt);
  r.transcript("Q?");
  r.reply("A.");
  input.seal("audio");
  const drains = [...capture.recordingDrains].map((d) => d("stop"));
  await stop();
  await Promise.all(drains);
  input.seal("batch");
  expect(saved).toEqual(["Q?", "A."]);
});
it("publishes fallback question before unrelated later batch success", async () => {
  const { session, speak, capture, stop, saved, storage } = meeting();
  const r = session();
  const endA = speak(r, false);
  r.transcript("QA?");
  r.reply("AA.");
  const b = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 2 };
  b.noteReceipt(receipt);
  r.attach(b, { id: "owner", label: "Owner" });
  b.submit(receipt);
  endA();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const attempts = storage.attempts;
  b.seal("audio");
  b.seal("batch");
  await stop();
  expect.soft(attempts).toBe(1);
  expect(saved).toEqual(["QA?", "AA."]);
});
it("keeps carried answer independent from later original input", async () => {
  const { session, speak, capture, stop, saved, storage } = meeting();
  const original = session();
  const next = session();
  speak(original);
  const speech = { text: "AA.", capture, recordable: true, recording: original };
  original.beginReply(speech);
  const endB = speak(original, false);
  next.reply("AA.", speech);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const attempts = storage.attempts;
  endB();
  await stop();
  expect(attempts).toBe(1);
  expect(saved).toEqual(["AA."]);
});
it("retains known fallback when reset follows audio closure but precedes batch", async () => {
  const { session, speak, capture, stop, saved } = meeting();
  const r = session();
  speak(r);
  const input = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
  input.noteReceipt(receipt);
  r.attach(input, { id: "owner", label: "Owner" });
  input.submit(receipt);
  r.transcript("Q?");
  r.reply("A.");
  input.seal("audio");
  r.resetContinuity();
  const drains = [...capture.recordingDrains].map((d) => d("stop"));
  await stop();
  await Promise.all(drains);
  input.seal("batch");
  expect(saved).toEqual(["Q?", "A."]);
});
it.each([true, false])(
  "waits for closed speech across reset (batch success: %s)",
  async (success) => {
    const { session, speak, capture, stop, saved } = meeting();
    const r = session();
    speak(r);
    const input = new DiscordRealtimeRecordingInput(false);
    const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
    input.noteReceipt(receipt);
    r.attach(input, { id: "owner", label: "Owner" });
    input.submit(receipt);
    r.transcript("Realtime?");
    r.reply("Answer.");
    input.seal("audio");
    const batch = Promise.withResolvers<void>();
    input.observeBatch(
      batch.promise.then(() => {
        if (!success) {
          return { status: "unavailable" as const };
        }
        saved.push("Batch?");
        return {
          status: "transcribed" as const,
          text: "Batch?",
          conversationAuthorized: Promise.resolve(true),
        };
      }),
    );
    input.seal("batch");
    r.resetContinuity();
    batch.resolve();
    await input.settled.promise;
    await stop();
    expect(saved).toEqual([success ? "Batch?" : "Realtime?", "Answer."]);
  },
);
it.each([true, false])("first input across reset (batch success: %s)", async (success) => {
  const { session, capture, stop, saved } = meeting();
  const r = session();

  const input = new DiscordRealtimeRecordingInput(false);
  const receipt = { capture, recordingEpoch: 1n, startedAt: 1 };
  input.noteReceipt(receipt);
  r.attach(input, { id: "owner", label: "Owner" });
  input.submit(receipt);
  r.transcript("Realtime?");
  r.reply("Answer.");
  input.seal("audio");
  const batch = Promise.withResolvers<void>();
  input.observeBatch(
    batch.promise.then(() => {
      if (!success) {
        return { status: "unavailable" as const };
      }
      saved.push("Batch?");
      return {
        status: "transcribed" as const,
        text: "Batch?",
        conversationAuthorized: Promise.resolve(true),
      };
    }),
  );
  input.seal("batch");
  r.resetContinuity();
  batch.resolve();
  await input.settled.promise;
  await stop();
  expect(saved).toEqual([success ? "Batch?" : "Realtime?", "Answer."]);
});
