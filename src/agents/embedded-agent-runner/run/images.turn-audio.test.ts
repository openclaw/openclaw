import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { resolvePreferredOpenClawTmpDir } from "../../../infra/tmp-openclaw-dir.js";
import { attachRuntimePromptMediaFacts } from "../../../media/media-facts.js";
import type { AgentMessage } from "../../runtime/index.js";
import { convertToLlm } from "../../sessions/messages.js";
import { materializeProviderContext } from "./images.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const MiB = 1024 * 1024;

/** An Ogg Opus or PCM WAV file of the given size. */
async function recording(dir: string, name: string, size: number) {
  const data = Buffer.alloc(size);
  if (name.endsWith(".ogg")) {
    data.write("OggS");
    data[5] = 2;
    data[26] = 1;
    data[27] = 19;
    data.write("OpusHead", 28);
  } else {
    data.write("RIFF");
    data.writeUInt32LE(size - 8, 4);
    data.write("WAVEfmt ", 8);
  }
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return { path: file, contentType: name.endsWith(".ogg") ? "audio/ogg" : "audio/wav" };
}

it.each([
  { earlier: 4 * MiB, current: 9 * MiB, sent: [["audio/wav"], ["audio/ogg"]] },
  // The current original takes its share first; an older recording gets what is left.
  { earlier: 9 * MiB, current: 9 * MiB, sent: [[], ["audio/ogg"]] },
  // An original that cannot be delivered is replaced by its transcript.
  { earlier: 4 * MiB, current: 17 * MiB, sent: [["audio/wav"], ["late words"]] },
])(
  "shares the audio limit between $earlier earlier and $current current bytes",
  async ({ earlier, current, sent }) => {
    const dir = tempDirs.make("turn-audio-budget-", resolvePreferredOpenClawTmpDir());
    const history = await recording(dir, "earlier.wav", earlier);
    const note = await recording(dir, "note.ogg", current);
    const message = (text: string, fact: object, timestamp: number) =>
      ({
        role: "user",
        content: text,
        timestamp,
        __openclaw: { media: [fact] },
      }) as unknown as AgentMessage;
    const request = await materializeProviderContext({
      context: {
        messages: convertToLlm([
          message("earlier", { ...history, nativeAudio: true }, 1),
          message("now", note, 2),
        ]),
      },
      turnAudio: { send: [note], transcribe: [note] },
      transcribeTurnAudio: async () => ["late words"],
      supportsNativeAudio: true,
      workspaceDir: dir,
    });
    const received = request.messages.map((entry) =>
      (Array.isArray(entry.content) ? entry.content : []).flatMap((block) => {
        if (block.type === "audio") {
          return [block.mimeType];
        }
        return block.type === "text" && block.text.includes("late words") ? ["late words"] : [];
      }),
    );
    expect(received).toEqual(sent);
  },
);

it.each([
  { name: "the recording", size: MiB, sent: ["audio/ogg"] },
  { name: "a late transcript", size: 17 * MiB, sent: ["late words"] },
])("gives a workspace-relative upload $name", async ({ size, sent }) => {
  const dir = tempDirs.make("turn-audio-relative-", resolvePreferredOpenClawTmpDir());
  const stored = await recording(dir, "note.ogg", size);
  // Sandbox staging records the upload relative to its workspace.
  const note = { ...stored, path: "note.ogg", workspaceDir: dir };
  const [message] = convertToLlm([
    { role: "user", content: "now", timestamp: 1 } as unknown as AgentMessage,
  ]);
  const request = await materializeProviderContext({
    context: { messages: [attachRuntimePromptMediaFacts(message!, [note])] },
    turnAudio: { send: [note], transcribe: [note] },
    transcribeTurnAudio: async () => ["late words"],
    supportsNativeAudio: true,
    workspaceDir: dir,
  });
  const content = request.messages[0]!.content;
  expect(
    (Array.isArray(content) ? content : []).flatMap((block) => {
      if (block.type === "audio") {
        return [block.mimeType];
      }
      return block.type === "text" && block.text.includes("late words") ? ["late words"] : [];
    }),
  ).toEqual(sent);
});

it("gives the current original its share before retained audio history", async () => {
  const dir = tempDirs.make("turn-audio-history-", resolvePreferredOpenClawTmpDir());
  const history = await recording(dir, "earlier.wav", 9 * MiB);
  const note = await recording(dir, "note.ogg", 9 * MiB);
  const message = (text: string, fact: object, timestamp: number) =>
    ({
      role: "user",
      content: text,
      timestamp,
      __openclaw: { media: [fact] },
    }) as unknown as AgentMessage;
  const request = await materializeProviderContext({
    context: {
      messages: convertToLlm([
        message("earlier", { ...history, nativeAudio: true }, 1),
        message("now", note, 2),
      ]),
    },
    turnAudio: { send: [note], transcribe: [] },
    // Persistent thinking retains earlier recordings.
    preserveAudioHistory: true,
    supportsNativeAudio: true,
    workspaceDir: dir,
  });
  const received = request.messages.map((entry) =>
    (Array.isArray(entry.content) ? entry.content : []).flatMap((block) =>
      block.type === "audio" ? [block.mimeType] : [],
    ),
  );
  expect(received).toEqual([[], ["audio/ogg"]]);
});
