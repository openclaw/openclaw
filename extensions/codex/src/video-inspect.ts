import { isDeepStrictEqual } from "node:util";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";
import type { CodexDynamicToolCallResponse } from "./app-server/protocol.js";

const withheld = "Audio withheld.";
const samples = new WeakMap<
  object,
  { audio: Buffer; original: unknown; details: unknown; snapshot: unknown }
>();
const pendingAudio = new WeakMap<object, Buffer>();
// Keep samples out of tool details, progress, trajectory events and OpenClaw history.
export function bindVideoAudio(content: object, details: unknown, contentItems: object) {
  const sample = samples.get(content);
  samples.delete(content);
  if (
    sample &&
    sample.details === details &&
    isDeepStrictEqual(sample.snapshot, details) &&
    isDeepStrictEqual(sample.original, content)
  ) {
    pendingAudio.set(contentItems, sample.audio);
  }
}
export function withVideoAudio(
  response: CodexDynamicToolCallResponse,
): CodexDynamicToolCallResponse {
  const audio = pendingAudio.get(response.contentItems);
  if (!audio || !response.success) {
    return response;
  }
  pendingAudio.delete(response.contentItems);
  return {
    ...response,
    contentItems: [
      ...response.contentItems.map((item, index) =>
        index === 0 && item.type === "inputText" && typeof item.text === "string"
          ? { ...item, text: item.text.replace(withheld, "Audio attached.") }
          : item,
      ),
      { type: "inputAudio", audioUrl: "data:audio/wav;base64," + audio.toString("base64") },
    ],
  };
}

export function createVideoInspectTool(context: OpenClawPluginToolContext<2>): AnyAgentTool | null {
  const root = context.fsPolicy?.root ?? context.workspaceDir;
  const model = context.activeModel;
  if (
    context.agentHarnessId !== "codex" ||
    !root ||
    context.sandboxed ||
    context.sandbox ||
    context.senderIsOwner !== true ||
    !["openai", "openai-codex"].includes(model?.provider ?? "") ||
    model?.modelId !== "gpt-6.3-astra"
  ) {
    return null;
  }
  return {
    name: "codex_video_inspect",
    label: "Inspect video",
    description:
      "Inspect a workspace MP4 in Codex. Request at most 10 seconds and 8 frames. In Code Mode the result is newline-separated. For each line s use image(s) for data:image/, audio(s) for data:audio/, text(s) for labels. Never print data URLs.",
    parameters: Type.Object(
      {
        path: Type.String({ minLength: 1 }),
        start: Type.Number({ minimum: 0, maximum: 86400 }),
        duration: Type.Number({ exclusiveMinimum: 0, maximum: 10 }),
        fps: Type.Number({ minimum: 0.1, maximum: 4 }),
      },
      { additionalProperties: false },
    ),
    async execute(_id, args, signal) {
      context.assertInvocationCurrent();
      const { sampleVideo } = await import("./video-sample.js");
      const { path, start, duration, fps } = args as {
        path: string;
        start: number;
        duration: number;
        fps: number;
      };
      const { frames, audio, audioSeconds } = await sampleVideo(
        root,
        path,
        start,
        duration,
        fps,
        signal,
      );
      context.assertInvocationCurrent();
      const details = { start, duration, audioSeconds, frameTimes: frames.map((f) => f.time) };
      const coverage = [`Requested ${start}-${start + duration}s.`];
      if (audio) {
        coverage.push(
          withheld,
          `Requested offset: ${start}s. Decoded WAV duration: ${audioSeconds}s.`,
        );
        if (audioSeconds < duration - 0.01) {
          coverage.push("Decoded audio is shorter than requested.");
        }
      } else {
        coverage.push("No audio samples available.");
      }
      if (frames.length < Math.ceil(duration * fps)) {
        coverage.push("Frame coverage incomplete.");
      }
      const content = [
        { type: "text" as const, text: coverage.join(" ") },
        ...frames.flatMap(({ time, data }) => [
          { type: "text" as const, text: "Frame requested at " + time + "s" },
          { type: "image" as const, mimeType: "image/jpeg", data: data.toString("base64") },
        ]),
      ];
      if (audio) {
        samples.set(content, {
          audio,
          details,
          snapshot: structuredClone(details),
          original: content.map((block) => ({ ...block })),
        });
      }
      return { content, details };
    },
  };
}
