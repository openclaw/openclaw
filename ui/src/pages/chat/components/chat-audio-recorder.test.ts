// @vitest-environment jsdom
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApplicationConfigCapability } from "../../../app/config.ts";
import { getChatAttachmentDataUrl } from "../attachment-payload-store.ts";
import {
  createPcmAudioContext,
  type MockAudioProcessor,
  useRealtimeTalkMicrophoneFixture,
} from "../talk/input.test-support.ts";
import { chatAttachmentBatchBytes } from "./chat-attachment-admission.ts";
import { createAttachmentDraft } from "./chat-attachment-preparation.test-support.ts";
import { createComposerAudioRecorder } from "./chat-audio-recorder.ts";

useRealtimeTalkMicrophoneFixture();

it.each([
  [{ mimeType: "audio/wav" }, { mimeType: "audio/mpeg" }],
  [{ mimeType: "audio/x-wav" }, { mimeType: "audio/mp3" }],
  [
    { mimeType: "application/octet-stream", fileName: "sound.WAV" },
    { mimeType: "application/octet-stream", fileName: "sound.mp3" },
  ],
])("stops at the shared limit for a WAV drop and MP3 paste (%j, %j)", async (wav, mp3) => {
  const processors: MockAudioProcessor[] = [];
  class Context extends createPcmAudioContext(processors, [], []) {
    readonly sampleRate = 24000;
    async resume() {}
  }
  vi.stubGlobal("AudioContext", Context);
  const draft = createAttachmentDraft({
    maxBytes: MAX_AUDIO_BYTES,
    maxImageBytes: MAX_AUDIO_BYTES,
    maxBatchBytes: MAX_AUDIO_BYTES + 1024,
  });
  onTestFinished(draft.dispose);
  draft.props.onAttachmentsChange?.([
    { id: "drop", origin: "file", ...wav, sizeBytes: MAX_AUDIO_BYTES - 1024 },
    { id: "paste", origin: "paste", ...mp3, sizeBytes: 976 },
  ]);
  const config = createApplicationConfigCapability({ resourceBasePath: "" });
  const limit = vi.fn();
  const recorder = createComposerAudioRecorder(
    {
      ...draft.props,
      uploadConfig: { ...config, current: { ...config.current, audioRecordingsEnabled: true } },
    },
    { ready: vi.fn(), cancel: vi.fn(), limit },
  );
  onTestFinished(recorder.cancel);
  await recorder.start();
  processors[0]!.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array(256) },
  });
  expect(limit).toHaveBeenCalledOnce();
  expect(await recorder.finish(false)).toBe(true);
  expect(chatAttachmentBatchBytes(draft.attachments())).toBe(MAX_AUDIO_BYTES);
});

it("keeps a short final pulse when the mic is stopped between large audio packets", async () => {
  const processors: MockAudioProcessor[] = [];
  let size = 0;
  class Context extends createPcmAudioContext(processors, [], []) {
    readonly sampleRate = 24000;
    async resume() {}
    override createScriptProcessor(bufferSize = 4096) {
      size = bufferSize;
      return super.createScriptProcessor();
    }
  }
  vi.stubGlobal("AudioContext", Context);
  const draft = createAttachmentDraft({
    maxBytes: 65536,
    maxImageBytes: 65536,
    maxBatchBytes: 65536,
  });
  onTestFinished(draft.dispose);
  const config = createApplicationConfigCapability({ resourceBasePath: "" });
  const recorder = createComposerAudioRecorder(
    {
      ...draft.props,
      uploadConfig: { ...config, current: { ...config.current, audioRecordingsEnabled: true } },
    },
    { ready: vi.fn(), cancel: vi.fn(), limit: vi.fn() },
  );
  onTestFinished(recorder.cancel);
  await recorder.start();
  const samples = new Float32Array(4096 + 256);
  samples.fill(-0.5, 4096);
  expect(size).toBeGreaterThan(0);
  for (let start = 0; start + size <= samples.length; start += size) {
    processors[0]!.onaudioprocess?.({
      inputBuffer: { getChannelData: () => samples.subarray(start, start + size) },
    });
  }
  expect(await recorder.finish(false)).toBe(true);
  const url = getChatAttachmentDataUrl(draft.attachments()[0]!);
  const wav = Buffer.from(url!.split(",")[1]!, "base64");
  expect(wav.readUInt32LE(40)).toBe(samples.length * 2);
  expect(wav.readInt16LE(wav.length - 2)).toBe(-16384);
});
