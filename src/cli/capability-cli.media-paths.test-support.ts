import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, type Mock } from "vitest";
import type {
  describeVideoFile,
  runMediaFileWithModel,
  transcribeAudioFile,
} from "../media-understanding/runtime.js";
import { defaultRuntime } from "../runtime.js";
import { runCap } from "./capability-cli.test-harness.js";

export function registerMediaPathCapabilityCliTests({
  mocks,
  tempDirs,
  firstJsonOutput,
}: {
  mocks: {
    transcribeAudioFile: Mock<typeof transcribeAudioFile>;
    describeVideoFile: Mock<typeof describeVideoFile>;
    runMediaFileWithModel: Mock<typeof runMediaFileWithModel>;
  };
  tempDirs: { make: (prefix: string) => string };
  firstJsonOutput: () => Record<string, unknown> | undefined;
}): void {
  it.skipIf(process.platform === "win32").each([
    ["audio", "transcribe", "memo.wav"],
    ["video", "describe", "clip.mp4"],
  ] as const)("reads the selected %s through a symlink parent", async (kind, action, name) => {
    const root = await fs.realpath(tempDirs.make("infer-media-parent-"));
    const physical = path.join(root, "physical");
    const selected = path.join(physical, name);
    await fs.mkdir(path.join(physical, "nested"), { recursive: true });
    await fs.symlink(path.join(physical, "nested"), path.join(root, "link"), "dir");
    await fs.writeFile(path.join(physical, "payload.bin"), "selected input bytes");
    await fs.symlink("payload.bin", selected);
    await fs.writeFile(path.join(root, name), "lexical decoy bytes");
    const runtime = kind === "audio" ? mocks.transcribeAudioFile : mocks.describeVideoFile;
    runtime.mockImplementationOnce(async ({ filePath }) => ({
      text: await fs.readFile(filePath, "utf8"),
    }));
    await runCap("infer", kind, action, "--file", `${root}/link/../${name}`, "--json");
    expect(firstJsonOutput()).toMatchObject({
      outputs: [{ path: selected, text: "selected input bytes" }],
    });
  });

  it
    .skipIf(process.platform === "win32")
    .each(["missing/../memo.wav", "link/../memo.wav/", "link/../memo.wav/."])(
    "rejects %s before transcription, as the filesystem does",
    async (input) => {
      const root = await fs.realpath(tempDirs.make("infer-media-malformed-"));
      await fs.mkdir(path.join(root, "physical", "nested"), { recursive: true });
      await fs.symlink(path.join(root, "physical", "nested"), path.join(root, "link"), "dir");
      await fs.writeFile(path.join(root, "physical", "memo.wav"), "selected input bytes");
      await fs.writeFile(path.join(root, "memo.wav"), "lexical decoy bytes");
      await expect(
        runCap("infer", "audio", "transcribe", "--file", `${root}/${input}`, "--json"),
      ).rejects.toThrow("exit 1");
      expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["audio", "transcribe", "memo.wav", mocks.transcribeAudioFile],
    ["video", "describe", "clip.mp4", mocks.describeVideoFile],
  ] as const)("reports the recorded reason %s was skipped", async (kind, action, file, runtime) => {
    runtime.mockResolvedValueOnce({
      text: undefined,
      decision: {
        capability: kind,
        outcome: "skipped",
        attachments: [
          {
            attachmentIndex: 0,
            attempts: [
              { type: "cli", outcome: "skipped", reason: "maxBytes: Exceeds 4096 bytes." },
            ],
          },
        ],
      },
    });
    await expect(runCap("infer", kind, action, "--file", file)).rejects.toThrow("exit 1");
    expect(defaultRuntime.error).toHaveBeenCalledWith(
      expect.stringContaining(`Cannot ${action} ${path.resolve(file)}: Exceeds 4096 bytes.`),
    );
  });

  it.each([
    [
      "missing",
      { outcome: "skipped" as const, attachments: [{ attachmentIndex: 0, attempts: [] }] },
      "No video understanding provider is configured or ready. Configure a video-capable tools.media.models entry, or pass --model <provider/model> after configuring that provider's auth/API key.",
    ],
    [
      "disabled",
      { outcome: "disabled" as const, attachments: [] },
      "Video understanding is disabled (tools.media.video.enabled is false). Set tools.media.video.enabled to true, or ask the person who manages this installation to enable it.",
    ],
  ])("reports %s video provider guidance", async (_mode, decision, expected) => {
    mocks.describeVideoFile.mockResolvedValueOnce({
      text: undefined,
      decision: { capability: "video", ...decision },
    });
    await expect(runCap("infer", "video", "describe", "--file", "clip.mp4")).rejects.toThrow(
      "exit 1",
    );
    expect(defaultRuntime.error).toHaveBeenCalledWith(expect.stringContaining(expected));
  });

  it("pins --model, reports actual audio attribution and forwards request hints", async () => {
    const hints = { language: "en", prompt: "Focus on names" };
    mocks.runMediaFileWithModel.mockResolvedValueOnce({
      text: "meeting notes",
      provider: "fixture-asr",
      model: "fixture-actual-model",
    });
    const args = ["--model", "openai/whisper-1", "--language", "en", "--prompt", hints.prompt];
    await runCap("infer", "audio", "transcribe", "--file", "memo.m4a", ...args, "--json");
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
    expect(mocks.runMediaFileWithModel.mock.calls[0]?.[0]).toMatchObject({
      ...hints,
      capability: "audio",
      modelOverride: { provider: "openai", model: "whisper-1" },
    });
    expect(firstJsonOutput()).toMatchObject({
      provider: "fixture-asr",
      model: "fixture-actual-model",
      outputs: [{ path: path.resolve("memo.m4a"), text: "meeting notes" }],
    });
  });
}
