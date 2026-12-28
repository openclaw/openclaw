import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import { DiscordRealtimeRecording, DiscordRealtimeRecordingInput } from "./realtime-recording.js";
import type { DiscordVoiceTranscriptCapture } from "./recording-types.js";

function meeting() {
  const saved: string[] = [];
  const storage = createDeferred<void>();
  let active = true;
  const save = async ({ text }: { text: string }) => {
    await storage.promise;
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
    storage.resolve();
    await drains;
  };
  return { saved, session, speak, stop };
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

it("saves a replayed answer once and a new answer with the same words", async () => {
  const { saved, session, speak, stop } = meeting();
  const before = session();
  speak(before);
  before.reply("Thursday at two.");
  const after = session();
  after.carryRepliesFrom(before, ["Thursday at two."]);
  after.reply("Thursday at two.");
  speak(after);
  after.reply("Thursday at two.");
  await stop();
  expect(saved).toEqual(["Thursday at two.", "Thursday at two."]);
});

it("saves a new answer that repeats one the voice change did not move", async () => {
  const { saved, session, speak, stop } = meeting();
  const before = session();
  speak(before);
  before.reply("On it.");
  const after = session();
  after.carryRepliesFrom(before, ["Thursday at two."]);
  after.reply("On it.");
  after.reply("Thursday at two.");
  await stop();
  expect(saved).toEqual(["On it.", "On it.", "Thursday at two."]);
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
