import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { createVideoViewTool, prepareVideoView } from "../../agents/tools/video-view-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSystemBin } from "../../infra/resolve-system-bin.js";
import { readVideoPart } from "../../media/video-view.js";
import { waitForSessionRunIdle } from "../../sessions/session-controller.wait.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { getReplyFromConfig } from "./get-reply.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
});

const ffmpeg = resolveSystemBin("ffmpeg", { trust: "standard" });
const ffprobe = resolveSystemBin("ffprobe", { trust: "standard" });

/** Answers each request with the next scripted video_view call, then with text. */
async function converse(options: {
  allow: boolean;
  scopeProbe?: string;
  routed?: boolean;
  removeAfterFirst?: boolean;
  quoted?: boolean;
  forwarded?: boolean;
  input: ("text" | "image" | "audio" | "video")[];
  turns: { text: string; call?: Record<string, unknown> }[];
}): Promise<string[]> {
  return await withOpenClawTestState(
    {
      label: "video-view",
      env: { OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1", OPENCLAW_TEST_FAST: undefined },
    },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      const requests: string[] = [];
      let call: Record<string, unknown> | undefined;
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, reply) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              requests.push(body);
              const ref = /source_ref=([0-9a-f]+)/.exec(body)?.[1];
              const args = ref && call ? { source_ref: ref, ...call } : undefined;
              call = undefined;
              const { response } = providerResponse({
                api: "openai-responses",
                model: "viewer",
                id: `resp_${requests.length}`,
                messageId: `msg_${requests.length}`,
                text: args ? "" : "ok",
                calls: args ? [{ id: `call_${requests.length}`, name: "video_view" }] : [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              // The shared fixture always emits empty tool arguments.
              const input = JSON.stringify(JSON.stringify(args ?? {}));
              void response.text().then((text) => reply.end(text.replaceAll('"{}"', input)));
            });
          }),
      });
      try {
        const address = server.listener.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: { skipBootstrap: true, model: { primary: "local/viewer" } },
          },
          models: {
            providers: {
              local: {
                baseUrl: `http://${address.address}:${address.port}/v1`,
                apiKey: "synthetic-key",
                agentRuntime: { id: "openclaw" },
                api: "openai-responses",
                models: [
                  {
                    id: "viewer",
                    name: "viewer",
                    api: "openai-responses",
                    reasoning: false,
                    input: options.input,
                    contextWindow: 128_000,
                    maxTokens: 1024,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  },
                ],
              },
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: { profile: "minimal", ...(options.allow ? { alsoAllow: ["video_view"] } : {}) },
        };
        if (options.scopeProbe && options.scopeProbe !== "allowed") {
          cfg.tools = {
            ...cfg.tools,
            media: {
              audio: {
                scope:
                  options.scopeProbe === "other-channel"
                    ? { rules: [{ action: "deny", match: { channel: "telegram" } }] }
                    : { default: "deny" },
              },
            },
          };
        }
        const cases = {
          channel: { channel: options.routed ? "webchat" : "discord" },
          direct: { chatType: "direct" },
          key: { keyPrefix: "discord:123" },
        } as const;
        if (options.scopeProbe && Object.hasOwn(cases, options.scopeProbe)) {
          const match = cases[options.scopeProbe as keyof typeof cases];
          cfg.tools = {
            ...cfg.tools,
            media: { audio: { scope: { rules: [{ action: "deny", match }] } } },
          };
        }
        if (options.scopeProbe === "asr-off") {
          cfg.tools = { ...cfg.tools, media: { audio: { enabled: false } } };
        }
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const file = path.join(inbound, "clip.mp4");
        const args =
          "-v error -f lavfi -i color=red:s=96x64:d=2:r=8 -f lavfi -i color=blue:s=96x64:d=2:r=8 " +
          "-f lavfi -i sine=frequency=440:duration=4 -filter_complex [0:v][1:v]concat=n=2:v=1:a=0[v] " +
          "-map [v] -map 2:a -c:v mpeg4 -c:a aac";
        await promisify(execFile)(ffmpeg!, [...args.split(" "), file]);
        let total = 0;
        for (const [index, turn] of options.turns.entries()) {
          if (index === 1 && options.removeAfterFirst) {
            cfg.tools = { profile: "minimal", deny: ["video_view"] };
            await state.writeConfig(cfg);
            setRuntimeConfigSnapshot(cfg);
          }
          call = turn.call;
          const clip = {
            path: file,
            contentType: "video/mp4",
            kind: "video" as const,

            ...(options.quoted ? { source: "quote" as const } : {}),
          };
          await getReplyFromConfig(
            {
              Body: turn.text,
              RawBody: turn.text,
              CommandBody: turn.text,
              ...(options.forwarded
                ? { ForwardedFrom: "Fixture sender", ForwardedFromId: "456" }
                : {}),
              From: "discord:123",
              To: "discord:123",
              Provider: options.routed ? "webchat" : options.forwarded ? "telegram" : "discord",
              Surface: options.routed ? "webchat" : "discord",
              OriginatingChannel: options.routed ? "telegram" : "discord",
              OriginatingTo: options.routed ? "telegram:123" : "discord:123",
              SenderId: "123",
              ChatType: "direct",
              CommandAuthorized: true,
              MessageSid: String(index),
              SessionKey: "agent:main:discord:123",
              media: index === 0 ? [clip] : [],
            },
            {},
            cfg,
          );
          // A busy session queues the turn, so its requests can follow the returned reply.
          total += turn.call ? 2 : 1;
          await vi.waitFor(() => expect(requests).toHaveLength(total), 30_000);
          expect(await waitForSessionRunIdle("agent:main:discord:123", 30_000)).toBe(true);
        }
        return requests;
      } finally {
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );
}

const count = (request: string, part: string) => request.split(part).length - 1;

it.skipIf(!ffmpeg || !ffprobe).each([
  { quoted: false, allow: true },
  { quoted: true, allow: true },
  { quoted: true, allow: false },
  { quoted: false, allow: false },
])(
  "media contract: quoted=$quoted allowed=$allow",
  async ({ quoted, allow }) => {
    const requests = await converse({
      allow,
      quoted,
      input: ["text", "image", "audio"],
      turns: [{ text: "what happens?" }],
    });
    expect(requests).toHaveLength(1);
    const ref = requests[0]!.includes("source_ref=");

    expect(ref).toBe(allow);
  },
  120000,
);
it.skipIf(!ffmpeg || !ffprobe).each([false, true])(
  "history wire: quoted=%s",
  async (quoted) => {
    const requests = await converse({
      allow: true,
      quoted,
      input: ["text", "image", "audio"],
      turns: [
        { text: "What color is visible at second 3?", call: { show: "frames", start: 3 } },
        { text: "Repeat the answer in one word." },
        { text: "Now listen to the first second.", call: { show: "sound", start: 0, end: 1 } },
      ],
    });
    type Part = { type: string; input_audio?: { format: string; data: string } };
    const audio = requests.map((request) => {
      const body: { input: Array<{ content?: Part[] | string; output?: Part[] | string }> } =
        JSON.parse(request);
      return body.input
        .flatMap((item) =>
          Array.isArray(item.content)
            ? item.content
            : Array.isArray(item.output)
              ? item.output
              : [],
        )
        .filter((part) => part.type === "input_audio");
    });
    const frames = requests.map((r) => count(r, "data:image/png"));

    expect(requests).toHaveLength(5);
    expect(requests[0]).toContain("source_ref=");
    expect(requests[1]).toContain("about 3.0s");
    expect.soft(frames).toEqual([0, 1, 0, 0, 0]);
    expect(audio.map((a) => a.length)).toEqual([0, 0, 0, 0, 1]);
    expect(audio[4]![0]!.input_audio!.format).toBe("wav");
    expect(Buffer.from(audio[4]![0]!.input_audio!.data, "base64").subarray(0, 4).toString()).toBe(
      "RIFF",
    );
    expect(requests.every((r) => !r.includes("data:video/"))).toBe(true);
  },
  120000,
);
it("history isolation: only old video frames leave the outgoing request", async () => {
  const { materializeProviderContext } =
    await import("../../agents/embedded-agent-runner/run/images.js");
  const result = (toolName: string, id: string) => ({
    role: "toolResult" as const,
    toolName,
    toolCallId: id,
    isError: false,
    timestamp: 1,
    content: [
      { type: "text" as const, text: id },
      { type: "image" as const, mimeType: "image/png", data: "AA==" },
    ],
  });
  const old = result("video_view", "earlier");
  const other = result("read", "unrelated");
  const current = result("video_view", "now");
  const messages = [
    old,
    other,
    { role: "user" as const, content: "next question", timestamp: 2 },
    current,
  ];
  const before = structuredClone(messages);
  const out = await materializeProviderContext({
    context: { messages },
    workspaceDir: process.cwd(),
    supportsNativeAudio: true,
  });
  expect(out.messages).toEqual([
    { ...old, content: old.content.slice(0, 1) },
    other,
    messages[2],
    current,
  ]);
  expect(messages).toEqual(before);
});
it.skipIf(!ffmpeg || !ffprobe)(
  "image-only refuses sound explicitly",
  async () => {
    const requests = await converse({
      allow: true,
      input: ["text", "image"],
      turns: [{ text: "What do you hear?", call: { show: "sound" } }],
    });
    const last = requests.at(-1)!;
    expect(last).toContain("current model cannot hear sound");
    expect(last).not.toContain('"input_audio"');
  },
  120000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "removing video_view drops previous frames",
  async () => {
    const requests = await converse({
      allow: true,
      removeAfterFirst: true,
      input: ["text", "image"],
      turns: [{ text: "What color?", call: { show: "frames", start: 3 } }, { text: "Repeat it." }],
    });
    const frames = requests.map((r) => count(r, "data:image/png"));
    const tools = requests.map(
      (r) => JSON.parse(r).tools?.some((t: { name: string }) => t.name === "video_view") ?? false,
    );
    expect(tools).toEqual([true, true, false]);
    expect(frames).toEqual([0, 1, 0]);
  },
  120000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "forwarded video supplies frames only on request",
  async () => {
    const requests = await converse({
      allow: true,
      forwarded: true,
      input: ["text", "image"],
      turns: [{ text: "What color?", call: { show: "frames", start: 3 } }],
    });
    expect(requests.map((r) => count(r, "data:image/png"))).toEqual([0, 1]);
  },
  120000,
);
it
  .skipIf(!ffmpeg || !ffprobe)
  .each(["allowed", "audio-denied", "frames-only", "other-channel"] as const)(
  "video audio policy: %s",
  async (mode) => {
    const show = mode === "frames-only" ? "frames" : "sound";
    const requests = await converse({
      allow: true,
      scopeProbe: mode,
      input: ["text", "image", "audio"],
      turns: [
        {
          text: show === "frames" ? "What color?" : "What sound?",
          call: { show, start: 0, end: 1 },
        },
      ],
    });
    const last = requests.at(-1)!;
    const observed = {
      requests: requests.length,
      ref: requests[0]?.includes("source_ref="),
      audio: last.includes('"type":"input_audio"'),
      frame: last.includes("data:image/png"),
      result: last.includes("function_call_output"),
    };

    expect(observed.result).toBe(true);
    expect(observed.audio).toBe(mode === "allowed" || mode === "other-channel");
    expect(observed.frame).toBe(mode === "frames-only");
  },
  120000,
);
it.skipIf(!ffmpeg || !ffprobe).each(["channel", "direct", "key", "asr-off"])(
  "video audio rule: %s",
  async (mode) => {
    const requests = await converse({
      allow: true,
      scopeProbe: mode,
      input: ["text", "image", "audio"],
      turns: [{ text: "What sound?", call: { show: "sound", start: 0, end: 1 } }],
    });
    const last = requests.at(-1)!;
    const sent = last.includes('"type":"input_audio"');
    const denied = last.includes("Audio is disabled for this chat");
    expect(sent).toBe(mode === "asr-off");
    expect(denied).toBe(mode !== "asr-off");
  },
  120000,
);

async function shortAudioVideo() {
  const { stdout } = await promisify(execFile)(
    ffmpeg!,
    [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=96x64:d=40:r=5",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=5",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  return stdout;
}
it.skipIf(!ffmpeg || !ffprobe)(
  "keeps extracted frames out of serializable tool receipts",
  async () => {
    const owner = new AbortController().signal;
    const tool = createVideoViewTool({ owner });
    const block = prepareVideoView(owner)!("synthetic", shortAudioVideo);
    const ref = block.text.match(/source_ref=([0-9a-f]+)/)![1];
    const result = await tool.execute("frames", {
      source_ref: ref,
      show: "frames",
      start: 1,
      end: 2,
    });
    const serialized = JSON.stringify(result);
    const receipt = JSON.parse(serialized);
    expect(receipt.content.some((x: { type: string }) => x.type === "image")).toBe(false);
    expect(receipt.content.some((x: { type: string }) => x.type === "text")).toBe(true);
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "reports decoded sound duration rather than the requested interval",
  async () => {
    const result = await readVideoPart(
      await shortAudioVideo(),
      { show: "sound", start: 0, end: 30, fps: 1 },
      new AbortController().signal,
    );
    const wav = result.sound!;
    const seconds = (wav.length - 44) / 32000;
    expect(seconds).toBeCloseTo(5, 1);
    expect(result.summary).toMatch(/to 5(?:\.0)?s/);
    expect(result.summary).not.toContain("to 30s");
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "attaches a frame only to the live receipt in the producing attempt",
  async () => {
    const { materializeProviderContext } =
      await import("../../agents/embedded-agent-runner/run/images.js");
    const controller = new AbortController();
    const owner = controller.signal;
    const tool = createVideoViewTool({ owner });
    const block = prepareVideoView(owner)!("synthetic", shortAudioVideo);
    const ref = block.text.match(/source_ref=([0-9a-f]+)/)![1];
    const result = await tool.execute("frames", {
      source_ref: ref,
      show: "frames",
      start: 1,
      end: 2,
    });
    const receipt = {
      role: "toolResult" as const,
      toolName: "video_view",
      toolCallId: "frames",
      timestamp: 1,
      isError: false,
      content: result.content,
    };
    const countFrames = async (signal: AbortSignal, message: typeof receipt) => {
      const projected = await materializeProviderContext({
        context: {
          messages: [{ role: "user", content: "inspect", timestamp: 0 }, message],
          tools: [tool],
        },
        workspaceDir: process.cwd(),
        videoViewOwner: signal,
      });
      return JSON.stringify(projected.messages).match(/image\/png/g)?.length ?? 0;
    };
    expect(await countFrames(owner, receipt)).toBe(1);
    const stored = JSON.stringify(receipt);
    expect(await countFrames(owner, JSON.parse(stored))).toBe(0);
    const other = new AbortController().signal;
    createVideoViewTool({ owner: other });
    expect(await countFrames(other, receipt)).toBe(0);
    controller.abort();
    expect(await countFrames(owner, receipt)).toBe(0);
    expect(JSON.stringify(receipt)).not.toContain("image/png");
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe).each(["frames", "sound"] as const)(
  "steering contract %s",
  async (show) => {
    const { materializeProviderContext } =
      await import("../../agents/embedded-agent-runner/run/images.js");
    const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
    const owner = new AbortController().signal;
    const tool = createVideoViewTool({
      owner,
      onAudio: createReadAudioReceiver(owner, true, true),
    });
    const ref = prepareVideoView(owner)!("synthetic", shortAudioVideo).text.match(
      /source_ref=([0-9a-f]+)/,
    )![1];
    const result = await tool.execute("inspect", { source_ref: ref, show, start: 1, end: 2 });
    const receipt = {
      role: "toolResult" as const,
      toolName: "video_view",
      toolCallId: "inspect",
      timestamp: 1,
      isError: false,
      content: result.content,
    };
    const project = async (steer: boolean) => {
      const messages = [{ role: "user" as const, content: "inspect", timestamp: 0 }, receipt];
      if (steer) {
        messages.push({ role: "user", content: "repeat the explanation", timestamp: 2 });
      }
      const out = await materializeProviderContext({
        context: { messages, tools: [tool] },
        workspaceDir: process.cwd(),
        supportsNativeAudio: true,
        videoViewOwner: owner,
      });
      expect(JSON.stringify(out.messages)).toContain("video_view");
      return out.messages.reduce(
        (total, m) =>
          total +
          (Array.isArray(m.content)
            ? m.content.filter((x) => x.type === "audio" || x.type === "image").length
            : 0),
        0,
      );
    };
    const before = await project(false);
    const after = await project(true);
    expect([before, after]).toEqual([1, 0]);
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "distinguishes a delayed soundtrack from the requested interval",
  async () => {
    await withOpenClawTestState({ label: "delayed-sound" }, async (state) => {
      const file = path.join(state.root, "delayed.mp4");
      await promisify(execFile)(ffmpeg!, [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=96x64:d=20:r=5",
        "-itsoffset",
        "4",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=540:duration=5",
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        file,
      ]);
      const { stdout } = await promisify(execFile)(ffprobe!, [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=start_time",
        "-of",
        "csv=p=0",
        file,
      ]);
      expect(Number(stdout.trim())).toBeCloseTo(4, 1);
      const data = await fs.readFile(file);
      const part = await readVideoPart(
        data,
        { show: "sound", start: 0, end: 15, fps: 1 },
        new AbortController().signal,
      );
      const duration = (part.sound!.length - 44) / 32000;
      expect(duration).toBeCloseTo(5, 1);
      expect(part.summary).not.toMatch(/This is 0s to 5/);
      expect(part.summary).toContain("Requested from 0s through 15s");
      expect(part.summary).toMatch(/5(?:\.0)?s of audio/);
    });
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe).each(["batch", "allowance"] as const)(
  "steered video accounting %s",
  async (mode) => {
    const { createReadAudioReceiver, projectReadAudio, fitsReadAudioTurn } =
      await import("../../agents/read-audio.js");
    const { MAX_AUDIO_BYTES } = await import("@openclaw/media-core/constants");
    const owner = new AbortController().signal;
    const read = createReadAudioReceiver(owner, true, true)!;
    const tool = createVideoViewTool({
      owner,
      onAudio: createReadAudioReceiver(owner, true, true),
    });
    const ref = prepareVideoView(owner)!("synthetic", shortAudioVideo).text.match(
      /source_ref=([0-9a-f]+)/,
    )![1];
    const wav = Buffer.from("ordinary-read");
    const normal = read({ data: wav, mimeType: "audio/wav" });
    const video = await tool.execute("video", { source_ref: ref, show: "sound", start: 0, end: 5 });
    const receipt = (toolName: string, content: typeof video.content) => ({
      role: "toolResult" as const,
      toolName,
      toolCallId: toolName,
      timestamp: 1,
      isError: false,
      content,
    });
    const messages = [
      { role: "user" as const, content: "inspect", timestamp: 0 },
      receipt("read", [normal]),
      receipt("video_view", video.content),
      { role: "user" as const, content: "continue", timestamp: 2 },
    ];
    const limit = MAX_AUDIO_BYTES - wav.length;
    const admitted = fitsReadAudioTurn(owner, [
      {
        nativeAudio: true,
        sizeBytes: limit,
        path: "/workspace/clip.wav",
        contentType: "audio/wav",
      },
    ]);
    const result = projectReadAudio(
      { messages },
      owner,
      { remaining: MAX_AUDIO_BYTES },
      undefined,
      true,
    );
    const serialized = JSON.stringify(Array.from(result?.values() ?? []));

    if (mode === "batch") {
      expect(serialized).toContain(wav.toString("base64"));
      expect(serialized.match(/"type":"audio"/g)).toHaveLength(1);
    } else {
      expect(admitted).toBe(true);
      expect(read.remainingBytes!()).toBe(limit);
    }
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "capped sound window preserves request",
  async () => {
    const { stdout } = await promisify(execFile)(
      ffmpeg!,
      [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=96x64:d=90:r=5",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=90",
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        "-movflags",
        "frag_keyframe+empty_moov",
        "-f",
        "mp4",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 4000000 },
    );
    const part = await readVideoPart(
      stdout,
      { show: "sound", start: 0, end: 60, fps: 1 },
      new AbortController().signal,
    );
    expect((part.sound!.length - 44) / 32000).toBeCloseTo(30, 1);
    expect(part.summary).toContain("through 60s");
    expect(part.summary).toContain("Inspected 0s through 30s");
    expect(part.summary).toContain("start=30");
  },
  60000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "limits video frames to the configured image dimension",
  async () => {
    const { materializeProviderContext } =
      await import("../../agents/embedded-agent-runner/run/images.js");
    const owner = new AbortController().signal;
    const tool = createVideoViewTool({ owner });
    const ref = prepareVideoView(owner)!("synthetic", shortAudioVideo).text.match(
      /source_ref=([0-9a-f]+)/,
    )![1];
    const result = await tool.execute("view", {
      source_ref: ref,
      show: "frames",
      start: 1,
      end: 2,
    });
    const receipt = {
      role: "toolResult" as const,
      toolName: "video_view",
      toolCallId: "view",
      timestamp: 1,
      isError: false,
      content: result.content,
    };
    const { messages } = await materializeProviderContext({
      context: {
        messages: [{ role: "user", content: "inspect", timestamp: 0 }, receipt],
        tools: [tool],
      },
      workspaceDir: process.cwd(),
      videoViewOwner: owner,
      maxDimensionPx: 128,
    });
    const content = messages[1]?.content;
    const frame = Array.isArray(content) ? content.find((b) => b.type === "image") : undefined;
    if (frame?.type !== "image") {
      throw new Error("missing frame");
    }
    const { readImageMetadataFromHeader } = await import("../../media/image-header-metadata.js");
    const meta = readImageMetadataFromHeader(Buffer.from(frame.data, "base64"));
    if (!meta) {
      throw new Error("missing dimensions");
    }
    const { width, height } = meta;
    expect(Math.max(width, height)).toBeLessThanOrEqual(128);
  },
  60000,
);
it("video unavailable when both modes disabled", async () => {
  const owner = new AbortController().signal;
  createVideoViewTool({ owner });
  const block = prepareVideoView(owner, true)!("synthetic", shortAudioVideo);

  expect(block.text).not.toContain("source_ref=");
  expect(block.text).toMatch(/unavailable|omitted/i);
});

it.skipIf(!ffmpeg || !ffprobe).each(["allowed", "channel"] as const)(
  "ingress audio policy %s",
  async (mode) => {
    const requests = await converse({
      allow: true,
      routed: true,
      scopeProbe: mode,
      input: ["text", "image", "audio"],
      turns: [{ text: "What sound?", call: { show: "sound", start: 0, end: 1 } }],
    });
    const last = requests.at(-1)!;
    expect(last).toContain("function_call_output");
    expect(last.includes('"type":"input_audio"')).toBe(mode === "allowed");
  },
  180000,
);
