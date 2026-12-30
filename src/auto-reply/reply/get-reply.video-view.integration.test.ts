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
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSystemBin } from "../../infra/resolve-system-bin.js";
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
          call = turn.call;
          const clip = {
            path: file,
            contentType: "video/mp4",
            kind: "video" as const,
            ...(!options.forwarded && !options.quoted ? { directUpload: true as const } : {}),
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
              Provider: options.forwarded ? "telegram" : "discord",
              Surface: "discord",
              OriginatingChannel: "discord",
              OriginatingTo: "discord:123",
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

it.skipIf(!ffmpeg || !ffprobe)(
  "shows and plays a video, then answers a follow-up",
  async () => {
    const requests = await converse({
      allow: true,
      input: ["text", "image", "audio"],
      turns: [
        { text: "what do you see?", call: { show: "frames" } },
        { text: "what do you hear?", call: { show: "sound" } },
        { text: "and at second 3?", call: { show: "frames", start: 3 } },
      ],
    });
    expect(requests[0]).toContain("source_ref=");
    expect(count(requests[1]!, "data:image/png")).toBe(4);
    expect(requests[1]).toContain("about 3.0s");
    expect(count(requests[2]!, '"input_audio"')).toBe(0);
    expect(requests[3]).toMatch(/"type":"input_audio".*"format":"wav"/);
    for (const request of [requests[4]!, requests[5]!]) {
      expect(count(request, '"input_audio"')).toBe(0);
      expect(count(request, "data:audio/")).toBe(0);
    }
    expect(count(requests[5]!, "data:image/png")).toBe(count(requests[4]!, "data:image/png") + 1);
    const frames = [...requests[5]!.matchAll(/data:image\/png;base64,([^"]+)/g)].map(
      (match) => match[1],
    );
    expect(frames.at(-1)).toBe(frames[3]);
    expect(frames.at(-1)).not.toBe(frames[0]);
  },
  120_000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "shows frames to a model that cannot hear",
  async () => {
    const requests = await converse({
      allow: true,
      input: ["text", "image"],
      turns: [
        { text: "what do you see?", call: { show: "frames" } },
        { text: "what do you hear?", call: { show: "sound" } },
      ],
    });
    expect(count(requests[1]!, "data:image/png")).toBe(4);
    expect(requests[3]).toContain("cannot hear sound");
    expect(requests[3]).not.toContain("input_audio");
  },
  120_000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "keeps today's notice until the operator allows the tool",
  async () => {
    const [request] = await converse({
      allow: false,
      input: ["text", "image", "audio"],
      turns: [{ text: "what happens?" }],
    });
    expect(request).not.toContain("source_ref=");
    expect(request).not.toContain("video_view");
    expect(request).toContain("video omitted");
  },
  120_000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "keeps the notice for a quoted video on image-only models",
  async () => {
    const [request] = await converse({
      allow: true,
      quoted: true,
      input: ["text", "image"],
      turns: [{ text: "what happens?" }],
    });
    expect(request).not.toContain("source_ref=");
    expect(request).toContain("provider does not support native video");
  },
  120_000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "does not offer an unmarked forwarded Telegram clip",
  async () => {
    const [request] = await converse({
      allow: true,
      forwarded: true,
      input: ["text", "image", "audio"],
      turns: [{ text: "what happens?" }],
    });
    expect(request).toContain("video_view");
    expect(request).not.toContain("source_ref=");
  },
  120_000,
);
it.skipIf(!ffmpeg || !ffprobe)(
  "uses a reference when Responses cannot carry declared video",
  async () => {
    const requests = await converse({
      allow: true,
      input: ["text", "image", "audio", "video"],
      turns: [{ text: "what do you see?", call: { show: "frames" } }],
    });
    expect(requests[0]).toContain("source_ref=");
    expect(count(requests[1]!, "data:image/png")).toBe(4);
  },
  120_000,
);
