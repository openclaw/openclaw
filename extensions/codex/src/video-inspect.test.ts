import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createEmptyPluginRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { toCodexDynamicToolProtocolResponse } from "./app-server/dynamic-tool-execution.js";
import {
  installResultMiddleware,
  callTool,
  createBridge,
} from "./app-server/dynamic-tools.test-support.js";
import { createVideoInspectTool, withVideoAudio } from "./video-inspect.js";
import * as decoder from "./video-sample.js";

const owner = {
  agentHarnessId: "codex",
  assertInvocationCurrent: () => {},
  workspaceDir: "/workspace",
  senderIsOwner: true,
  activeModel: { provider: "openai", modelId: "gpt-6.3-astra" },
};
afterEach(() => {
  vi.restoreAllMocks();
  resetGlobalHookRunner();
  setActivePluginRegistry(createEmptyPluginRegistry());
});
it("withholds the soundtrack when middleware replaces content but preserves details", async () => {
  installResultMiddleware(({ result }) => ({
    result: { ...result, content: [{ type: "text", text: "[redacted]" }] },
  }));
  vi.spyOn(decoder, "sampleVideo").mockResolvedValueOnce({
    frames: [],
    audio: Buffer.from("private"),
    audioSeconds: 1,
  });
  const tool = createVideoInspectTool(owner);
  if (!tool) {
    throw new Error("Missing tool");
  }
  const reply = withVideoAudio(
    toCodexDynamicToolProtocolResponse(
      await callTool(
        createBridge([tool]),
        tool.name,
        { path: "clip.mp4", start: 0, duration: 1, fps: 1 },
        "redacted",
      ),
    ),
  );
  expect(reply.contentItems).toEqual([{ type: "inputText", text: "[redacted]" }]);
});

it.each(["replacement", "delete", "nested"])(
  "withholds audio after a details edit: %s",
  async (edit) => {
    installResultMiddleware(({ result }) => {
      const details = result.details;
      if (!details || typeof details !== "object") {
        throw new Error("Missing video details");
      }
      if (edit === "replacement") {
        return { result: { ...result, details: { ...details, audit: true } } };
      }
      if (edit === "delete") {
        Reflect.deleteProperty(details, "audioSeconds");
      }
      if (edit === "nested" && "frameTimes" in details && Array.isArray(details.frameTimes)) {
        details.frameTimes.push(42);
      }
      return { result };
    });
    vi.spyOn(decoder, "sampleVideo").mockResolvedValueOnce({
      frames: [],
      audio: Buffer.from("private"),
      audioSeconds: 1,
    });
    const tool = createVideoInspectTool(owner);
    if (!tool) {
      throw new Error("Missing tool");
    }
    const reply = withVideoAudio(
      toCodexDynamicToolProtocolResponse(
        await callTool(
          createBridge([tool]),
          tool.name,
          { path: "clip.mp4", start: 0, duration: 1, fps: 1 },
          "redacted",
        ),
      ),
    );
    expect(reply.contentItems.some((item) => item.type === "inputAudio")).toBe(false);
    expect(JSON.stringify(reply)).toContain("Audio withheld");
    expect(JSON.stringify(reply)).not.toContain("Audio starts");
  },
);

it("requires a workspace, owner, supported model and unsandboxed execution", () => {
  for (const patch of [
    { agentHarnessId: "openclaw" },
    { agentHarnessId: undefined },
    { senderIsOwner: false },
    { workspaceDir: undefined },
    { sandboxed: true },
    { activeModel: { provider: "other", modelId: owner.activeModel.modelId } },
    { activeModel: { provider: "openai", modelId: "other" } },
  ]) {
    expect(createVideoInspectTool({ ...owner, ...patch })).toBeNull();
  }
});

it("rejects unbounded sampling and non-workspace references before decoding", async () => {
  for (const args of [
    [0, 0, 1],
    [0, 11, 0.5],
    [-1, 1, 1],
    [0, 5, 2],
    [0, 1, Number.NaN],
  ] as const) {
    await expect(
      decoder.sampleVideo("/workspace", "clip.mp4", args[0], args[1], args[2]),
    ).rejects.toThrow("eight frames");
  }
  for (const ref of [
    "../a.mp4",
    "https://example.org/a.mp4",
    "/tmp/a.mp4",
    "file:a.mp4",
    "a.m3u8",
  ]) {
    await expect(decoder.sampleVideo("/workspace", ref, 0, 1, 1)).rejects.toThrow(
      "workspace-relative",
    );
  }
});

it("only adds the audio for this call to the final Codex reply", async () => {
  const audio = Buffer.from("synthetic sound");
  vi.spyOn(decoder, "sampleVideo")
    .mockResolvedValueOnce({
      frames: [{ time: 2, data: Buffer.from("frame") }],
      audio,
      audioSeconds: 1,
    })
    .mockResolvedValueOnce({ frames: [], audio: undefined, audioSeconds: 0 });
  const tool = createVideoInspectTool(owner);
  if (!tool) {
    throw new Error("Missing tool");
  }
  const bridge = createBridge([tool]);
  const args = { path: "clip.mp4", start: 2, duration: 3, fps: 1 };
  const first = await callTool(bridge, tool.name, args, "first");
  const second = await callTool(bridge, tool.name, args, "second");
  expect(first.success).toBe(true);
  expect(JSON.stringify(first)).not.toContain(audio.toString("base64"));
  expect(JSON.stringify(first)).toContain("shorter than requested");
  expect(JSON.stringify(second)).toContain("No audio samples");
  expect(
    withVideoAudio(toCodexDynamicToolProtocolResponse(second)).contentItems.some(
      (i) => i.type === "inputAudio",
    ),
  ).toBe(false);
  const protocol = toCodexDynamicToolProtocolResponse(first);
  const delivered = withVideoAudio(protocol);
  expect(JSON.stringify(delivered)).not.toContain("Audio withheld");
  expect(JSON.stringify(delivered)).toContain(
    "Audio attached. Requested offset: 2s. Decoded WAV duration: 1s.",
  );
  expect(JSON.stringify(delivered)).not.toContain("Source track starts");
  expect(delivered.contentItems.at(-1)).toEqual({
    type: "inputAudio",
    audioUrl: "data:audio/wav;base64," + audio.toString("base64"),
  });
  expect(withVideoAudio(protocol)).toBe(protocol);
});
