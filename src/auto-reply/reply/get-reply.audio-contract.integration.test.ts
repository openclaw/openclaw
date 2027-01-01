import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSystemBin } from "../../infra/resolve-system-bin.js";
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
let voiceNote: Buffer;
function tone(format: "ogg" | "wav") {
  return execFileSync(ffmpeg!, [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=540:duration=1",
    "-ar",
    "48000",
    "-ac",
    "1",
    "-c:a",
    format === "ogg" ? "libopus" : "pcm_s16le",
    "-f",
    format,
    "pipe:1",
  ]);
}
beforeAll(() => {
  if (ffmpeg) {
    voiceNote = tone("ogg");
  }
});

type Options = {
  catalog?: "allowed" | "denied";
  ordinaryTool?: boolean;
  replaceCopy?: boolean;
  stageCase?: "workspace" | "expired" | "control";
  knownAddress?: boolean;
  disableRead?: boolean;
  relisten?: boolean;
  hidden?: boolean;
  forwarded?: boolean;

  ogg?: boolean;
  /** The chat's default model; a different one is then chosen with /model. */
  start?: "other";
  turns?: string[];
  /** The first model rejects the request, so the turn falls back to this input. */
  fallbackInput?: ("text" | "audio")[];
  bytes?: Buffer;
  source?: "quote";

  audio?: {
    enabled?: boolean;
    scope?: {
      default?: "deny";
      rules?: Array<{ action: "deny"; match: { channel: string } }>;
    };
  };
  clip?: Buffer;
  clipFirst?: boolean;
};

async function requestsFor(options: Options): Promise<string[]> {
  return await withOpenClawTestState(
    {
      label: "ogg-audio",
      env: { OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1", OPENCLAW_TEST_FAST: undefined },
    },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      const requests: string[] = [];
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, reply) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              requests.push(`${request.url}\n${Buffer.concat(chunks).toString("utf8")}`);
              if (options.fallbackInput && request.url?.startsWith("/hears/")) {
                reply.writeHead(401, { "content-type": "application/json" });
                reply.end(JSON.stringify({ error: { message: "invalid api key" } }));
                return;
              }
              const bodyText = Buffer.concat(chunks).toString("utf8");
              const envelope = JSON.parse(bodyText);
              const visible = JSON.stringify(envelope.input);
              const observed = visible.match(/media:\/\/inbound\/[a-zA-Z0-9._%-]+\.ogg/i)?.[0];
              const ref = options.hidden
                ? "media://inbound/hidden.ogg"
                : (observed ?? (options.knownAddress ? "media://inbound/note.ogg" : undefined));
              const call =
                options.relisten &&
                requests.length === (options.ordinaryTool ? 1 : 3) &&
                ref &&
                JSON.parse(bodyText).tools?.some(
                  (tool: { name?: string }) => tool.name === (options.catalog ? "exec" : "read"),
                );
              const { response } = providerResponse({
                api: "openai-responses",
                model: "voice",
                id: `resp_${requests.length}`,
                messageId: `msg_${requests.length}`,
                text: call ? "" : "ok",
                calls: call
                  ? [{ id: "call_relisten", name: options.catalog ? "exec" : "read" }]
                  : [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              const args = options.catalog
                ? JSON.stringify(
                    JSON.stringify({ code: `json(await read({path:${JSON.stringify(ref)}}));` }),
                  )
                : JSON.stringify(
                    JSON.stringify({ path: options.ordinaryTool ? "context.txt" : ref }),
                  );
              void response
                .text()
                .then((body) => reply.end(call ? body.replaceAll('"{}"', args) : body));
            });
          }),
      });
      try {
        const address = server.listener.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        const provider = (id: string, input: ("text" | "audio" | "image")[], ogg?: boolean) => ({
          baseUrl: `http://${address.address}:${address.port}/${id}/v1`,
          apiKey: "synthetic-key",
          agentRuntime: { id: "openclaw" },
          api: "openai-responses" as const,
          models: [
            {
              id: "voice",
              name: id,
              api: "openai-responses" as const,
              reasoning: false,
              input,
              contextWindow: 128_000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              ...(ogg ? { mediaInput: { audio: { ogg } } } : {}),
            },
          ],
        });
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: {
                primary: `${options.start ?? "hears"}/voice`,
                ...(options.fallbackInput ? { fallbacks: ["other/voice"] } : {}),
              },
              models: { "hears/voice": {}, "other/voice": {} },
            },
          },
          models: {
            providers: {
              hears: provider("hears", ["text", "audio"], options.ogg),
              other: provider("other", options.fallbackInput ?? ["text", "audio"]),
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          gateway: {
            controlUi: {
              experimental: { audioRecordings: Boolean(options.relisten && !options.disableRead) },
            },
          },
          tools: {
            ...(options.catalog ? { codeMode: true } : {}),
            fs: { workspaceOnly: options.stageCase === "workspace" },
            ...(options.relisten
              ? {
                  profile: "minimal" as const,
                  alsoAllow: options.catalog === "denied" ? ["session_status"] : ["read"],
                }
              : { deny: ["*"] }),
            media: {
              ...(options.audio ? { audio: options.audio } : {}),
              models: [
                {
                  type: "cli",
                  command: "sh",
                  args: ["-c", 'printf "spoken words"'],
                  capabilities: ["audio"],
                },
              ],
            },
          },
        };
        await state.writeConfig(cfg);
        if (options.ordinaryTool) {
          await fs.writeFile(path.join(state.workspaceDir, "context.txt"), "ordinary tool proof");
        }
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const file = path.join(inbound, "note.ogg");
        await fs.writeFile(file, options.bytes ?? voiceNote);
        if (options.hidden) {
          await fs.writeFile(path.join(inbound, "hidden.ogg"), voiceNote);
        }
        const send = async (text: string, id: string, media: object[] = []) =>
          await getReplyFromConfig(
            {
              Body: text,
              RawBody: text,
              CommandBody: text,
              From: "telegram:123",
              To: "telegram:123",
              ...(options.forwarded
                ? { ForwardedFrom: "Fixture sender", ForwardedFromId: "456" }
                : {}),
              Provider: "telegram",
              Surface: "telegram",
              OriginatingChannel: "telegram",
              OriginatingTo: "telegram:123",
              SenderId: "123",
              ChatType: "direct",
              CommandAuthorized: true,
              MessageSid: id,
              SessionKey: "agent:main:telegram:123",
              media,
            },
            {},
            cfg,
          );
        if (options.start) {
          await send("/model hears/voice", "model");
        }
        const note = {
          path: file,
          contentType: "audio/ogg",
          kind: "audio",
          source: options.source,

          // The Gateway marks stored uploads like this for image handling.
          hydrationSuppressed: true,
        };
        const clips: object[] = [];
        if (options.clip) {
          const clip = path.join(inbound, "clip.wav");
          await fs.writeFile(clip, options.clip);
          clips.push({ path: clip, contentType: "audio/wav", kind: "audio", nativeAudio: true });
        }
        for (const [index, text] of (options.turns ?? ["listen to this"]).entries()) {
          const early = options.clipFirst ? [clips, [note]] : [[note, ...clips]];
          await send(text, String(index), early[index] ?? []);
          await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index), 30_000);
          expect(await waitForSessionRunIdle("agent:main:telegram:123", 30_000)).toBe(true);
          if (index === 0 && options.stageCase) {
            const root =
              options.stageCase === "workspace" ? state.workspaceDir : path.dirname(inbound);
            const dirs = async (dir: string, prefix: string) =>
              (await fs.readdir(dir, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
                .map((entry) => entry.name);
            const roots =
              options.stageCase === "workspace" ? [""] : await dirs(root, "turn-input-");
            const copies: string[] = [];
            for (const name of roots) {
              const inboundDir = path.join(name, "media", "inbound");
              for (const stage of await dirs(path.join(root, inboundDir), "openclaw-staged-")) {
                const rel = path.join(inboundDir, stage);
                for (const entry of await fs.readdir(path.join(root, rel), {
                  withFileTypes: true,
                })) {
                  if (entry.isFile() && entry.name.endsWith(".ogg")) {
                    copies.push(path.join(rel, entry.name));
                  }
                }
              }
            }
            expect(copies).toHaveLength(1);
            const copy = path.join(root, copies[0]!);
            expect(await fs.readFile(copy)).toEqual(voiceNote);
            if (options.replaceCopy) {
              await fs.writeFile(copy, Buffer.concat([voiceNote, Buffer.from("changed")]));
            }
            if (options.stageCase === "expired") {
              await fs.rename(copy, copy + ".expired");
            }
            expect(await fs.readFile(file)).toEqual(voiceNote);
          }
        }
        if (
          options.relisten &&
          !options.ordinaryTool &&
          (options.knownAddress || requests[2]?.includes("media://inbound/note.ogg"))
        ) {
          await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(4), 30_000);
        }
        if (options.stageCase === "workspace" && !options.replaceCopy) {
          const systemPaths = (request: string) => {
            const body = JSON.parse(request.split("\n").slice(1).join("\n"));
            const paths: string[] = [];
            body.input = body.input.filter((item: { role?: string }) => {
              if (item.role !== "system") {
                return true;
              }
              for (const suffix of JSON.stringify(item).split(state.workspaceDir).slice(1)) {
                paths.push(suffix.split(/[\s"'`\\]/u, 1)[0] ?? "");
              }
              return false;
            });
            expect(JSON.stringify(body)).not.toContain(state.workspaceDir);
            expect(request).not.toContain("openclaw-staged-");
            return paths.toSorted();
          };
          expect(systemPaths(requests[3]!)).toEqual(systemPaths(requests[2]!));
          expect(requests[3]).toContain("Recording from tool result");
          expect(requests[3]).toContain("media://inbound/note.ogg");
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

const heard = (request: string) =>
  request.split(`data:audio/ogg;base64,${voiceNote.toString("base64")}`).length - 1;
const read = (request: string) => request.split("spoken words").length - 1;

it.skipIf(!ffmpeg).each([true, false])(
  "media contract: quoted Ogg allowed=%s",
  async (ogg) => {
    const requests = await requestsFor({
      ogg,
      source: "quote",
      turns: ["listen to that note", "thanks"],
    });
    const copies = requests.map(heard);

    expect(copies).toEqual([ogg ? 1 : 0, 0]);
  },
  120000,
);
it.skipIf(!ffmpeg)(
  "media contract: direct Ogg control",
  async () => {
    const requests = await requestsFor({ ogg: true, turns: ["listen to this", "thanks"] });
    expect(requests.map(heard)).toEqual([1, 0]);
  },
  120000,
);

it.skipIf(!ffmpeg)(
  "media contract: direct setting absent preserves transcription",
  async () => {
    const [request] = await requestsFor({});
    expect([heard(request!), read(request!)]).toEqual([0, 1]);
  },
  120000,
);
it.skipIf(!ffmpeg).each([["text"], ["text", "audio"]] as const)(
  "sends only the words when the turn falls back to a model without the setting (case %#)",
  async (...input) => {
    const requests = await requestsFor({ ogg: true, fallbackInput: [...input] });
    const fallback = requests.findLast((request) => request.startsWith("/other/"))!;
    expect(fallback).not.toContain("audio/ogg;base64");
    expect(read(fallback)).toBe(1);
  },
);

it.skipIf(!ffmpeg).each([
  { reason: "the file is not Ogg", bytes: Buffer.alloc(4096, 0x7f) },

  { reason: "audio is denied for the chat", audio: { scope: { default: "deny" as const } } },
  {
    reason: "audio is denied for another channel",
    audio: { scope: { rules: [{ action: "deny" as const, match: { channel: "webchat" } }] } },
  },
])("does not send the recording when $reason", async ({ reason: _reason, ...options }) => {
  const [request] = await requestsFor({ ogg: true, ...options });
  expect(request).not.toContain("audio/ogg;base64");
});

it.skipIf(!ffmpeg).each([false, true])(
  "leaves the size limit to recordings the model already accepts (earlier turn: %s)",
  async (clipFirst) => {
    const megabytes = (count: number, header: Buffer) =>
      Buffer.concat([header, Buffer.alloc(count * 1024 * 1024 - header.length)]);
    const wavHeader = Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1");
    const requests = await requestsFor({
      ogg: true,
      bytes: megabytes(8, voiceNote),
      clip: megabytes(9, wavHeader),
      clipFirst,
      ...(clipFirst ? { turns: ["keep this", "and this"] } : {}),
    });
    const request = requests.at(-1);
    expect(request).toContain(wavHeader.toString("base64").slice(0, 20));
    expect(request).not.toContain("audio/ogg;base64");
  },
);
it.skipIf(!ffmpeg).each([true, false])(
  "scope refuses original audio, quoted=%s",
  async (quoted) => {
    const [request] = await requestsFor({
      ogg: true,
      source: quoted ? "quote" : undefined,
      audio: { scope: { default: "deny" } },
    });
    expect(request).not.toContain("audio/ogg;base64");
  },
);
it.skipIf(!ffmpeg)("rejects WAV disguised as Ogg", async () => {
  const [request] = await requestsFor({ ogg: true, bytes: tone("wav") });
  expect(request).not.toContain("audio/ogg;base64");
});
it.skipIf(!ffmpeg).each([false, true])(
  "keeps a note with its message when another message reaches the model with it (shared URI: %s)",
  async (shared) => {
    await withOpenClawTestState({ label: "ogg-batch" }, async (state) => {
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
      const note = (text: string) => ({
        role: "user" as const,
        content: text,
        timestamp: 1,
        __openclaw: {
          media: [{ url: "media://inbound/note.ogg", contentType: "audio/ogg", kind: "audio" }],
        },
      });
      const current = note("new");
      const correction = shared
        ? note("another input sharing this URI")
        : { role: "user" as const, content: "and a correction", timestamp: 2 };
      const admitted = { runtimeMessage: current, transcriptMessage: current };
      const { messages } = await materializeProviderContext({
        context: {
          messages: [
            note("answered"),
            makeAssistantMessageFixture({ content: [{ type: "text", text: "Done." }] }),
            current,
            correction,
          ],
        },
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        admittedInputs: [admitted],
      });
      const audio = messages.map(
        ({ content }) =>
          Array.isArray(content) &&
          content.some((block: { type: string }) => block.type === "audio"),
      );
      expect(audio).toEqual([false, false, true, false]);
    });
  },
);

it.skipIf(!ffmpeg).each(["visible", "known", "off", "read-disabled", "hidden"] as const)(
  "reads only an authorized recording on demand: %s",
  async (mode) => {
    const requests = await requestsFor({
      relisten: true,
      ogg: mode !== "off",
      knownAddress: mode !== "visible",
      disableRead: mode === "read-disabled",
      hidden: mode === "hidden",
      turns: ["Listen to this.", "Repeat the conclusion.", "Listen again for background noise."],
    });
    const body = JSON.parse(requests[2]!.split("\n").slice(1).join("\n"));
    expect(body.tools.some((tool: { name: string }) => tool.name === "read")).toBe(true);
    expect(JSON.stringify(body.input).includes("media://inbound/note.ogg")).toBe(
      mode !== "off" && mode !== "read-disabled",
    );
    expect(requests[3]).toContain("function_call_output");
    expect(requests.map(heard)).toEqual([
      mode === "off" ? 0 : 1,
      0,
      0,
      mode === "visible" || mode === "known" ? 1 : 0,
    ]);
  },
  120000,
);
it
  .skipIf(!ffmpeg)
  .each(["opus", "header", "vorbis", "forwarded", "no-transcript", "switch", "budget"] as const)(
  "Ogg voice note: %s",
  async (mode) => {
    const invalid = mode === "header" || mode === "vorbis";
    const bytes =
      mode === "header"
        ? voiceNote.subarray(0, voiceNote.indexOf("OpusTags"))
        : mode === "vorbis"
          ? execFileSync(ffmpeg!, [
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              "sine=duration=1",
              "-c:a",
              "libvorbis",
              "-f",
              "ogg",
              "pipe:1",
            ])
          : mode === "budget"
            ? Buffer.concat([voiceNote, Buffer.alloc(8 * 1024 * 1024 - voiceNote.length)])
            : voiceNote;
    const requests = await requestsFor({
      ogg: true,
      bytes,
      forwarded: mode === "forwarded",
      ...(mode === "no-transcript" ? { audio: { enabled: false } } : {}),
      ...(mode === "switch" ? { start: "other" as const } : {}),
    });
    const last = requests.at(-1)!;
    const sent = last.includes("data:audio/ogg;base64," + bytes.toString("base64"));
    expect(sent).toBe(!invalid);
    if (mode === "no-transcript") {
      expect(read(last)).toBe(0);
    }
  },
  120000,
);
it.skipIf(!ffmpeg).each(["workspace", "expired", "control"] as const)(
  "staging contract %s",
  async (stageCase) => {
    const requests = await requestsFor({
      ogg: true,
      stageCase,
      relisten: true,
      turns: ["Listen to this.", "Repeat the conclusion.", "Listen again for background noise."],
    });

    expect(requests.map(heard)).toEqual([1, 0, 0, 1]);
  },
  120000,
);
it.skipIf(!ffmpeg)(
  "refuses replaced workspace recording",
  async () => {
    const requests = await requestsFor({
      ogg: true,
      stageCase: "workspace",
      replaceCopy: true,
      knownAddress: true,
      relisten: true,
      turns: ["Listen to this.", "Repeat the conclusion.", "Listen again."],
    });
    expect(requests[3]).toContain("function_call_output");
    expect(requests[3]).not.toContain("data:audio/ogg;base64,");
  },
  120000,
);
it("text follow-up does not verify historical recordings", async () => {
  const identity = await import("../../media/inbound-media-identity.js");
  const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
  const owner = new AbortController().signal;
  const reader = createReadAudioReceiver(owner, true, true)!;
  const watch = vi.spyOn(identity, "identifyInboundMedia");
  try {
    await withOpenClawTestState({ label: "history-lookup" }, async (state) => {
      const history = [1, 2, 3].map((i) => ({
        role: "user" as const,
        content: "voice note",
        timestamp: i,
        __openclaw: {
          media: [
            {
              kind: "audio",
              contentType: "audio/ogg",
              workspaceDir: state.workspaceDir,
              path: path.join(state.workspaceDir, "media", "inbound", `note${i}.ogg`),
              url: `media://inbound/note${i}.ogg`,
            },
          ],
        },
      }));
      const context: Parameters<typeof materializeProviderContext>[0]["context"] = {
        messages: [
          ...history,
          { role: "user" as const, content: "repeat the answer", timestamp: 4 },
        ],
        tools: [
          { name: "read", description: "read", parameters: { type: "object", properties: {} } },
        ],
      };
      watch.mockClear();
      const result = await materializeProviderContext({
        context,
        workspaceDir: state.workspaceDir,
        workspaceOnly: true,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        readAudioOwner: owner,
      });
      expect(watch).not.toHaveBeenCalled();
      const text = JSON.stringify(result.messages);
      for (const index of [1, 2, 3]) {
        expect(text).toContain(`listen again. media://inbound/note${index}.ogg`);
      }
      await expect(reader.resolveOgg!("media://inbound/note2.ogg")).rejects.toThrow(
        "Recording is no longer available",
      );
      expect(watch).toHaveBeenCalledTimes(1);
      expect(watch.mock.calls[0]?.[0]).toMatchObject([{ url: "media://inbound/note2.ogg" }]);
      expect(
        reader.allowsOgg!(path.join(state.workspaceDir, "media", "inbound", "note2.ogg")),
      ).toBe(false);
    });
  } finally {
    watch.mockRestore();
  }
});

it("limits workspace verification to the read that requested it", async () => {
  const { createReadAudioReceiver, projectReadAudio } = await import("../../agents/read-audio.js");
  const owner = new AbortController().signal;
  const reader = createReadAudioReceiver(owner, true, true)!;
  const uri = "media://inbound/note.ogg";
  const copy = path.join(process.cwd(), "media", "inbound", "note.ogg");
  const verify = vi.fn(async () => copy);
  projectReadAudio(
    { messages: [] },
    owner,
    { remaining: 10000 },
    undefined,
    false,
    new Map([[uri, verify]]),
  );
  const first = await reader.resolveOgg!(uri);
  expect(first?.path).toBe(copy);
  const pending = first!.run(async () => {
    await Promise.resolve();
    expect(reader.allowsOgg!(copy)).toBe(true);
    reader({ path: copy, mimeType: "audio/ogg", data: Buffer.from("synthetic") });
  });
  expect(reader.allowsOgg!(copy)).toBe(false);
  await pending;
  expect(reader.allowsOgg!(copy)).toBe(false);
  const second = await reader.resolveOgg!(uri);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(() =>
    second!.run(() => {
      throw new Error("read failed");
    }),
  ).toThrow("read failed");
  expect(reader.allowsOgg!(copy)).toBe(false);
});
it
  .skipIf(!ffmpeg)
  .each(["whole", "repeated", "missing", "changed", "control", "directory"] as const)(
  "workspace replay contract %s",
  async (mode) => {
    const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
    const { ensureStagedInputDirectory, stagedInputDirectory } =
      await import("../../media/staged-inputs.js");
    const { createReadTool, optionalReadMissing } =
      await import("../../agents/sessions/tools/read.js");
    const { wrapToolWorkspaceRootGuardWithOptions } =
      await import("../../agents/agent-tools.read.js");
    await withOpenClawTestState({ label: "workspace-replay" }, async (state) => {
      const owner = new AbortController().signal;
      const reader = createReadAudioReceiver(owner, true, true)!;
      const before = reader.remainingBytes!();
      const uri = "media://inbound/note.ogg";
      const bytes =
        mode === "whole"
          ? execFileSync(
              ffmpeg!,
              [
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=135",
                "-c:a",
                "libopus",
                "-b:a",
                "128k",
                "-vbr",
                "off",
                "-f",
                "ogg",
                "pipe:1",
              ],
              { maxBuffer: 4000000 },
            )
          : voiceNote;
      if (mode === "whole") {
        expect(bytes.length).toBeGreaterThan(2 * 1024 * 1024);
      }
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), bytes);
      const workspaceDir = state.workspaceDir;
      const note = async (index: number, kind: string) => {
        const dir = stagedInputDirectory(String(index).repeat(64));
        if (kind !== "directory") {
          await ensureStagedInputDirectory(workspaceDir, dir);
        }
        const file = path.join(workspaceDir, dir, "note.ogg");
        if (kind !== "missing" && kind !== "directory") {
          await fs.writeFile(file, kind === "changed" ? Buffer.from("changed") : bytes);
        }
        return {
          role: "user" as const,
          content: "note",
          timestamp: index,
          __openclaw: {
            media: [
              { kind: "audio", contentType: "audio/ogg", path: file, workspaceDir, url: uri },
            ],
          },
        };
      };
      const history =
        mode === "repeated"
          ? [await note(1, "ok"), await note(2, "missing")]
          : [await note(1, mode)];
      await materializeProviderContext({
        context: {
          messages: [...history, { role: "user", content: "listen again", timestamp: 3 }],
          tools: [
            { name: "read", description: "read", parameters: { type: "object", properties: {} } },
          ],
        },
        workspaceDir,
        workspaceOnly: true,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        readAudioOwner: owner,
      });
      const tool = wrapToolWorkspaceRootGuardWithOptions(
        createReadTool(workspaceDir, { onReadAudio: reader }),
        workspaceDir,
        {
          optionalMissing: optionalReadMissing,
          resolveOgg: reader.resolveOgg,
          normalizeGuardedPathParams: true,
        },
      );
      const call = tool.execute("listen", {
        path: uri,
        optional: mode === "missing" || mode === "changed" || mode === "directory",
      });
      if (mode === "changed") {
        await expect(call).rejects.toThrow("Recording is no longer available");
        return;
      }
      const result = await call;
      if (mode === "missing" || mode === "directory") {
        expect(result.details).toMatchObject({
          kind: "not_found",
          status: "not_found",
          optional: true,
          path: uri,
        });
        return;
      }
      expect(before - reader.remainingBytes!()).toBe(bytes.length);
    });
  },
  60000,
);

it.skipIf(!ffmpeg)(
  "ordinary tool continuation does not upload the original twice",
  async () => {
    const requests = await requestsFor({
      ogg: true,
      relisten: true,
      knownAddress: true,
      ordinaryTool: true,
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("function_call_output");
    expect(requests[1]).toContain("ordinary tool proof");
    expect(requests.map(heard)).toEqual([1, 0]);
  },
  180000,
);

it.skipIf(!ffmpeg).each(["allowed", "denied"] as const)(
  "catalog voice note %s",
  async (catalog) => {
    const requests = await requestsFor({
      ogg: true,
      relisten: true,
      knownAddress: true,
      catalog,
      turns: ["Listen.", "Repeat.", "Listen again."],
    });
    const body = JSON.parse(requests[2]!.split("\n").slice(1).join("\n"));
    const tools = body.tools.map((t: { name: string }) => t.name);
    const visible = JSON.stringify(body.input).includes("media://inbound/note.ogg");
    expect(tools).toContain("exec");
    expect(tools).not.toContain("read");
    expect(visible).toBe(catalog === "allowed");
    expect(requests[3]).toContain("function_call_output");
    expect(requests.map(heard)).toEqual([1, 0, 0, catalog === "allowed" ? 1 : 0]);
  },
  180000,
);
it.skipIf(!ffmpeg).each([0, 1])(
  "persistent original stays within budget excess=%i",
  async (excess) => {
    const { MAX_AUDIO_BYTES } = await import("@openclaw/media-core/constants");
    const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
    await withOpenClawTestState({ label: "ogg-persistent" }, async (state) => {
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
      const current = {
        role: "user" as const,
        content: "note",
        timestamp: 1,
        __openclaw: {
          media: [{ url: "media://inbound/note.ogg", contentType: "audio/ogg", kind: "audio" }],
        },
      };
      const owner = new AbortController().signal;
      const reader = createReadAudioReceiver(owner, true, true)!;
      const params = {
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        preserveAudioHistory: true,
        readAudioOwner: owner,
        admittedInputs: [{ runtimeMessage: current, transcriptMessage: current }],
      };
      const first = await materializeProviderContext({
        ...params,
        context: { messages: [current] },
      });
      const original = JSON.stringify(first.messages[0]);
      expect(original.includes(voiceNote.toString("base64"))).toBe(true);
      const receipt = reader({
        data: Buffer.alloc(MAX_AUDIO_BYTES - voiceNote.length + excess),
        mimeType: "audio/wav",
      });
      const next = await materializeProviderContext({
        ...params,
        context: {
          messages: [
            current,
            {
              role: "toolResult",
              toolCallId: "read-2",
              toolName: "read",
              content: [receipt],
              isError: false,
              timestamp: 2,
            },
          ],
        },
      });
      expect(JSON.stringify(next.messages[0]) === original).toBe(true);
      expect(JSON.stringify(next.messages).includes("audio/wav")).toBe(excess === 0);
    });
  },
);

it.skipIf(!ffmpeg).each([false, true])(
  "persistent steering preserves original note read=%s",
  async (allow) => {
    const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
    await withOpenClawTestState({ label: "ogg-persistent" }, async (state) => {
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
      const current = {
        role: "user" as const,
        content: "note",
        timestamp: 1,
        __openclaw: {
          media: [{ url: "media://inbound/note.ogg", contentType: "audio/ogg", kind: "audio" }],
        },
      };
      const owner = new AbortController().signal;
      createReadAudioReceiver(owner, true, true);
      const params = {
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        preserveAudioHistory: true,
        readAudioOwner: owner,
        admittedInputs: [{ runtimeMessage: current, transcriptMessage: current }],
      };

      const tools = allow
        ? [
            {
              name: "read",
              description: "read",
              parameters: { type: "object" as const, properties: {} },
            },
          ]
        : [];
      const first = await materializeProviderContext({
        ...params,
        context: { messages: [current], tools },
      });
      const original = JSON.stringify(first.messages[0]);
      expect(original.includes(voiceNote.toString("base64"))).toBe(true);
      const follow = { role: "user" as const, content: "continue", timestamp: 2 };
      const next = await materializeProviderContext({
        ...params,
        admittedInputs: [
          ...params.admittedInputs,
          { runtimeMessage: follow, transcriptMessage: follow },
        ],
        context: { messages: [current, follow], tools },
      });
      const after = JSON.stringify(next.messages[0]);
      expect(after.includes(voiceNote.toString("base64"))).toBe(true);
      expect(after.includes("Voice note:")).toBe(original.includes("Voice note:"));
      expect(after === original).toBe(true);
      const laterOwner = new AbortController().signal;
      createReadAudioReceiver(laterOwner, true, true);
      const later = await materializeProviderContext({
        ...params,
        readAudioOwner: laterOwner,
        admittedInputs: [{ runtimeMessage: follow, transcriptMessage: follow }],
        context: { messages: [current, follow], tools },
      });
      const history = JSON.stringify(later.messages[0]);
      expect(history.includes("Voice note:")).toBe(allow);
      expect(history.includes(voiceNote.toString("base64"))).toBe(false);
    });
  },
);

it.skipIf(!ffmpeg).each([0, 1])("persistent WAV steering budget excess=%i", async (excess) => {
  const allow = true;
  const { MAX_AUDIO_BYTES } = await import("@openclaw/media-core/constants");
  const { fitsReadAudioTurn } = await import("../../agents/read-audio.js");
  const { createReadAudioReceiver } = await import("../../agents/read-audio.js");
  await withOpenClawTestState({ label: "ogg-persistent" }, async (state) => {
    const inbound = path.join(state.stateDir, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
    const current = {
      role: "user" as const,
      content: "note",
      timestamp: 1,
      __openclaw: {
        media: [{ url: "media://inbound/note.ogg", contentType: "audio/ogg", kind: "audio" }],
      },
    };
    const owner = new AbortController().signal;
    createReadAudioReceiver(owner, true, true);
    const params = {
      workspaceDir: state.stateDir,
      supportsNativeAudio: true,
      sendOggVoiceNotes: true,
      preserveAudioHistory: true,
      readAudioOwner: owner,
      admittedInputs: [{ runtimeMessage: current, transcriptMessage: current }],
    };

    const tools = allow
      ? [
          {
            name: "read",
            description: "read",
            parameters: { type: "object" as const, properties: {} },
          },
        ]
      : [];
    const first = await materializeProviderContext({
      ...params,
      context: { messages: [current], tools },
    });
    const original = JSON.stringify(first.messages[0]);
    expect(original.includes(voiceNote.toString("base64"))).toBe(true);

    const bytes = MAX_AUDIO_BYTES - voiceNote.length + excess;
    const wav = Buffer.alloc(bytes);
    wav.write("RIFF");
    wav.writeUInt32LE(bytes - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes - 44, 40);
    await fs.writeFile(path.join(inbound, "later.wav"), wav);
    const media = [
      {
        url: "media://inbound/later.wav",
        kind: "audio" as const,
        contentType: "audio/wav",
        sizeBytes: bytes,
        nativeAudio: true as const,
      },
    ];
    const fits = fitsReadAudioTurn(owner, media);
    if (fits) {
      const follow = {
        role: "user" as const,
        content: "continue",
        timestamp: 2,
        __openclaw: { media },
      };
      const next = await materializeProviderContext({
        ...params,
        admittedInputs: [
          ...params.admittedInputs,
          { runtimeMessage: follow, transcriptMessage: follow },
        ],
        context: { messages: [current, follow], tools },
      });
      const kept = JSON.stringify(next.messages[0]) === original;
      const hasWav = JSON.stringify(next.messages[1]).includes("audio/wav");
      expect(hasWav).toBe(true);
      expect(kept).toBe(true);
    }
    expect(fits).toBe(excess === 0);
  });
});
