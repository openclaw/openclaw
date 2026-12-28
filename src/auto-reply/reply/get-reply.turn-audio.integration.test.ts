import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.state.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import * as preprocessing from "./get-reply-preprocessing.js";
import { getReplyFromConfig } from "./get-reply.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

// An Ogg page carrying an Opus header, above the minimum size that counts as a real recording.
const clips = ["one", "two"].map((name) => {
  const page = Buffer.alloc(27);
  page.write("OggS");
  page[5] = 2;
  page[26] = 1;
  return Buffer.concat([
    page,
    Buffer.from([19]),
    Buffer.from("OpusHead"),
    Buffer.from([1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]),
    Buffer.from(`synthetic note ${name} `.repeat(200)),
  ]);
});

type Turn = {
  text: string;
  notes?: number;
  padding?: number;
  model?: string;
  /** What a channel reports after it transcribed the turn itself. */
  preflight?: { marked?: number };
};
type Mode = "original" | "with-transcript";
type Options = {
  /** `null` leaves the reply model without the Ogg option. */
  mode?: Mode | null;
  otherMode?: Mode;
  channelModel?: boolean;
  /** The opted-in provider rejects requests, so the same turn falls back to the other one. */
  fallback?: boolean;
  /** The fallback provider accepts no audio input and speaks this API. */
  textOnly?: "openai-responses" | "openai-completions";
  transcriber?: boolean;
  /** A shell transcriber that receives the recording path as $1. */
  script?: string;
  /** Collects one entry per transcriber run. */
  runs?: string[];
  /** An earlier turn takes the session while the voice note is preprocessed. */
  busy?: "steer" | "collect";
  /** The operator changes the config while the voice note waits in the queue. */
  revoke?: (cfg: OpenClawConfig) => void;
  /** A before_model_resolve hook replaces the fallbacks with a CLI runtime; collects its input. */
  cliFallback?: string[];
  audio?: NonNullable<NonNullable<OpenClawConfig["tools"]>["media"]>["audio"];
};

// Queued work can outlive its test, so every run gets its own session.
let sessionSerial = 0;

/** Runs channel turns in one session and returns each turn's last request as URL plus body. */
async function converse(turns: Turn[], options: Options = {}): Promise<string[]> {
  return await withOpenClawTestState(
    {
      label: "turn-audio",
      // The fast reply path skips media understanding, which this entry must exercise.
      env: {
        OPENAI_API_KEY: undefined,
        OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1",
        OPENCLAW_TEST_FAST: undefined,
      },
    },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      let bodies: string[] = [];
      const sessionKey = `agent:main:telegram:${(sessionSerial += 1)}`;
      const turnContext = (text: string, messageId: string) => ({
        ...buildContext(text, messageId),
        SessionKey: sessionKey,
      });
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, reply) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              bodies.push(`${request.url}\n${Buffer.concat(chunks).toString("utf8")}`);
              if (options.fallback && request.url?.startsWith("/optin/")) {
                reply.writeHead(401, { "content-type": "application/json" });
                reply.end(JSON.stringify({ error: { message: "invalid api key" } }));
                return;
              }
              const { response } = providerResponse({
                api: request.url?.endsWith("/chat/completions")
                  ? "openai-completions"
                  : "openai-responses",
                model: "voice",
                id: `resp_${bodies.length}`,
                messageId: `msg_${bodies.length}`,
                text: "ok",
                calls: [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              const held = options.busy && bodies.at(-1)?.includes("keep working");
              void Promise.resolve(held ? released : undefined)
                .then(() => response.text())
                .then((body) => reply.end(body));
            });
          }),
      });
      try {
        const model = (id: string, ogg: Mode | null) => ({
          id,
          name: id,
          api: "openai-responses" as const,
          reasoning: false,
          input: ["text" as const, "audio" as const] as ("text" | "audio")[],
          contextWindow: 128_000,
          maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          ...(ogg ? { mediaInput: { audio: { ogg } } } : {}),
        });
        const sttLog = path.join(state.root, "stt-runs");
        const script = `echo run >> '${sttLog}'; ${options.script ?? 'printf "spoken words"'}`;
        const address = server.listener.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        const provider = (id: string, ogg: Mode | null) => ({
          baseUrl: `http://${address.address}:${address.port}/${id}/v1`,
          apiKey: "synthetic-key",
          agentRuntime: { id: "openclaw" },
          api: "openai-responses" as const,
          models: [model("voice", ogg)],
        });
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: {
                primary: "optin/voice",
                ...(options.fallback ? { fallbacks: ["other/voice"] } : {}),
              },
              models: {
                "optin/voice": { agentRuntime: { id: "openclaw" } },
                "other/voice": { agentRuntime: { id: "openclaw" } },
              },
            },
          },
          models: {
            providers: {
              optin: provider("optin", options.mode === undefined ? "original" : options.mode),
              other: options.textOnly
                ? {
                    ...provider("other", null),
                    api: options.textOnly,
                    models: [{ ...model("voice", null), api: options.textOnly, input: ["text"] }],
                  }
                : provider("other", options.otherMode ?? null),
            },
          },
          ...(options.busy ? { messages: { queue: { mode: options.busy } } } : {}),
          ...(options.channelModel
            ? { channels: { modelByChannel: { telegram: { "123": "optin/voice" } } } }
            : {}),
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: {
            deny: ["*"],
            media: {
              ...(options.audio ? { audio: options.audio } : {}),
              ...(options.transcriber === false
                ? {}
                : {
                    models: [
                      {
                        type: "cli" as const,
                        command: "sh",
                        args: ["-c", script, "sh", "{{MediaPath}}"],
                        capabilities: ["audio" as const],
                      },
                    ],
                  }),
            },
          },
        };
        const cliLog = path.join(state.root, "cli-input");
        if (options.cliFallback) {
          cfg.agents!.defaults!.models!["testcli/voice"] = { agentRuntime: { id: "test-cli" } };
          const registry = createEmptyPluginRegistry();
          registry.typedHooks.push({
            pluginId: "test-routing",
            hookName: "before_model_resolve",
            source: "test",
            handler: () => ({ fallbacksOverride: ["testcli/voice"] }),
          });
          registry.cliBackends.push({
            pluginId: "test-routing",
            source: "test",
            backend: {
              id: "test-cli",
              modelProvider: "testcli",
              bundleMcp: false,
              config: {
                command: "sh",
                args: ["-c", `cat >> '${cliLog}'; printf ok`],
                input: "stdin",
                output: "text",
                serialize: true,
              },
            },
          });
          setActivePluginRegistry(registry);
          initializeGlobalHookRunner(registry);
        }
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const sent: string[] = [];
        for (const [index, turn] of turns.entries()) {
          // A reply returns before its session is released; a turn sent then counts as busy.
          await vi.waitFor(
            () => expect(getSessionControllerOperation(sessionKey)).toBeUndefined(),
            30_000,
          );
          if (turn.model) {
            await getReplyFromConfig(
              turnContext(`/model ${turn.model}`, `${index}-model`),
              {},
              cfg,
            );
          }
          const media = await Promise.all(
            clips.slice(0, turn.notes ?? 0).map(async (clip, clipIndex) => {
              const file = path.join(inbound, `note-${index}-${clipIndex}.ogg`);
              await fs.writeFile(file, Buffer.concat([clip, Buffer.alloc(turn.padding ?? 0)]));
              return { path: file, contentType: "audio/ogg", kind: "audio" as const };
            }),
          );
          bodies = [];
          const marked = turn.preflight?.marked;
          if (marked !== undefined) {
            Object.assign(media[marked]!, { transcribed: true });
          }
          // Channels put their own transcript in the message body.
          const text = turn.preflight ? `${turn.text}\nchannel words` : turn.text;
          const context = {
            ...turnContext(text, `${index}`),
            ...(media.length ? { media } : {}),
            ...(turn.preflight ? { Transcript: "channel words" } : {}),
          };
          if (options.busy && media.length) {
            const apply = preprocessing.applyMediaUnderstandingIfNeeded;
            const spy = vi.spyOn(preprocessing, "applyMediaUnderstandingIfNeeded");
            const hold = () => {
              const reached = Promise.withResolvers<void>();
              const resume = Promise.withResolvers<void>();
              spy.mockImplementationOnce(async (params) => {
                reached.resolve();
                await resume.promise;
                return await apply(params);
              });
              return { reached: reached.promise, resume: resume.resolve };
            };
            // An earlier note is still being prepared, so the session is not busy yet.
            const earlier = path.join(inbound, "earlier.ogg");
            await fs.writeFile(earlier, clips[1]!);
            const first = hold();
            const running = getReplyFromConfig(
              {
                ...turnContext("keep working", "busy"),
                media: [{ path: earlier, contentType: "audio/ogg", kind: "audio" as const }],
              },
              {},
              cfg,
            );
            await first.reached;
            const second = hold();
            const late = getReplyFromConfig(context, {}, cfg);
            await second.reached;
            // Transcription was already skipped; now the earlier turn takes the session.
            const before = bodies.length;
            first.resume();
            await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(before), 30_000);
            const { resume } = second;
            resume();
            // A steered input settles only after the running turn reaches its next model call.
            const unblock = setTimeout(release, 8_000);
            await late;
            if (options.revoke) {
              const next = structuredClone(cfg);
              options.revoke(next);
              setRuntimeConfigSnapshot(next);
            }
            // A second queued input gives "collect" something to merge.
            await getReplyFromConfig(turnContext("one more thing", "extra"), {}, cfg);
            clearTimeout(unblock);
            release();
            await running;
            await vi.waitFor(
              () =>
                expect(
                  [text, "one more thing"].every((words) =>
                    bodies.some((body) => body.includes(words)),
                  ),
                ).toBe(true),
              30_000,
            );
            sent.push(bodies.find((body) => body.includes(text)) ?? "");
            continue;
          }
          await getReplyFromConfig(context, {}, cfg);
          // A turn can still be queued behind the previous one and run after the call returns.
          await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0), 30_000);
          if (options.cliFallback) {
            await vi.waitFor(() => fs.stat(cliLog), 30_000);
            options.cliFallback.push(await fs.readFile(cliLog, "utf8"));
          }
          expect(bodies.length).toBeGreaterThan(0);
          sent.push(bodies.at(-1) ?? "");
        }
        const log = await fs.readFile(sttLog, "utf8").catch(() => "");
        options.runs?.push(...log.split("\n").filter(Boolean));
        return sent;
      } finally {
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );
}

function buildContext(text: string, messageId: string) {
  return {
    Body: text,
    RawBody: text,
    CommandBody: text,
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:123",
    From: "telegram:123",
    To: "telegram:123",
    ChatType: "direct",
    SenderId: "123",
    MessageSid: messageId,
    SessionKey: "agent:main:telegram:123",
    CommandAuthorized: true,
  };
}

/** Base64 payloads of original audio data URLs in one provider request. */
function originals(body: string): string[] {
  return [...body.matchAll(/data:audio\/ogg;base64,([A-Za-z0-9+/=]+)/g)].map(
    (match) => match[1] ?? "",
  );
}

const note = [{ text: "listen to this", notes: 1 }, { text: "and now?" }];
const original = (index: number) => clips[index]!.toString("base64");

describe("channel voice notes from the reply entry to the provider request", () => {
  it.each([
    { mode: null, audio: false, text: true, stt: 1 },
    { mode: "original" as const, audio: true, text: false, stt: 0 },
    { mode: "with-transcript" as const, audio: true, text: true, stt: 1 },
  ])("gives the reply model what mode $mode asks for", async ({ mode, audio, text, stt }) => {
    const runs: string[] = [];
    const [voice, followUp] = await converse(note, { mode, runs });
    expect(originals(voice!)).toEqual(audio ? [original(0)] : []);
    expect(voice!.includes("spoken words")).toBe(text);
    // The recording is never extracted into the prompt as file text.
    expect(voice).not.toContain("synthetic note");
    expect(runs).toHaveLength(stt);
    expect(originals(followUp!)).toEqual([]);
  });

  it("sends the original of a note without a caption", async () => {
    const [voice] = await converse([{ text: "", notes: 1 }]);
    expect(originals(voice!)).toEqual([original(0)]);
    expect(voice).not.toContain("spoken words");
  });

  it.each([
    { name: "the channel marked the attachment", preflight: { marked: 0 } },
    { name: "the channel transcript names no attachment", preflight: {} },
  ])("keeps the transcript without the recording when $name", async ({ preflight }) => {
    const [voice] = await converse([{ text: "listen to this", notes: 1, preflight }], {
      script: "exit 1",
    });
    expect(voice).toContain("channel words");
    expect(originals(voice!)).toEqual([]);
  });

  it("adds the recording to a channel transcript in with-transcript mode", async () => {
    const [voice] = await converse(
      [{ text: "listen to this", notes: 1, preflight: { marked: 0 } }],
      { mode: "with-transcript", transcriber: false },
    );
    expect(voice).toContain("channel words");
    expect(originals(voice!)).toEqual([original(0)]);
  });

  it.each(["original", "with-transcript"] as const)(
    "sends the recording in %s mode when transcription yields nothing",
    async (mode) => {
      const [voice, followUp] = await converse(note, { mode, script: "exit 1" });
      expect(originals(voice!)).toEqual([original(0)]);
      expect(originals(followUp!)).toEqual([]);
    },
  );

  it.each(["steer", "collect"] as const)(
    "keeps the recording when the session turns busy after transcription was skipped (%s)",
    async (busy) => {
      const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], { busy });
      expect(originals(voice!)).toEqual([original(0)]);
    },
  );

  it("keeps the recording when transcription fails and a dual-input turn becomes busy", async () => {
    const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], {
      busy: "steer",
      mode: "with-transcript",
      script: "exit 1",
    });
    expect(originals(voice!)).toEqual([original(0)]);
  });

  it.each([
    {
      name: "audio scope",
      mode: "original" as const,
      revoke: (cfg: OpenClawConfig) => {
        cfg.tools!.media!.audio = { scope: { default: "deny" } };
      },
    },
    {
      name: "audio scope",
      mode: "with-transcript" as const,
      revoke: (cfg: OpenClawConfig) => {
        cfg.tools!.media!.audio = { scope: { default: "deny" } };
      },
    },
    {
      name: "model opt-in",
      mode: "original" as const,
      revoke: (cfg: OpenClawConfig) => {
        delete cfg.models!.providers!.optin!.models[0]!.mediaInput;
      },
    },
  ])(
    "applies the current $name when a queued $mode note starts",
    async ({ name, mode, revoke }) => {
      const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], {
        busy: "steer",
        mode,
        revoke,
      });
      expect(voice).toContain("listen to this");
      expect(originals(voice!)).toEqual([]);
      // Audio understanding stays allowed, so the skipped transcript comes back.
      if (name === "model opt-in") {
        expect(voice).toContain("spoken words");
      }
    },
  );

  it("keeps the words when a model hook moves the fallback to a CLI runtime", async () => {
    const cli: string[] = [];
    await converse(note.slice(0, 1), { fallback: true, cliFallback: cli });
    expect(cli[0]).toContain("listen to this");
    expect(cli[0]).toContain("spoken words");
  });

  it("transcribes as usual when a channel model override could move the turn", async () => {
    const [voice] = await converse(note.slice(0, 1), { channelModel: true });
    expect(voice).toContain("spoken words");
    expect(originals(voice!)).toEqual([]);
  });

  it.each(["original", "with-transcript"] as const)(
    "gives a same-turn fallback the transcript and no recording (%s)",
    async (mode) => {
      const runs: string[] = [];
      const [answered] = await converse(note.slice(0, 1), {
        mode,
        otherMode: "original",
        fallback: true,
        runs,
      });
      expect(answered).toMatch(/^\/other\//);
      expect(answered).toContain("spoken words");
      expect(originals(answered!)).toEqual([]);
      expect(runs.length).toBeGreaterThan(0);
    },
  );

  it.each([
    { mode: "original" as const, textOnly: "openai-responses" as const },
    { mode: "with-transcript" as const, textOnly: "openai-responses" as const },
    { mode: "original" as const, textOnly: "openai-completions" as const },
  ])("gives a text-only $textOnly fallback the words once ($mode)", async ({ mode, textOnly }) => {
    const [answered] = await converse(note.slice(0, 1), { mode, textOnly, fallback: true });
    expect(answered).toMatch(/^\/other\//);
    expect(answered).toContain("listen to this");
    expect(answered!.split("spoken words")).toHaveLength(2);
    expect(answered).not.toContain("input_audio");
  });

  it.each(["original", "with-transcript"] as const)(
    "does not give an earlier %s note to another opted-in provider",
    async (mode) => {
      const [, followUp] = await converse(
        [
          { text: "listen to this", notes: 1 },
          { text: "and now?", model: "other/voice" },
        ],
        { mode, otherMode: mode },
      );
      expect(followUp).toMatch(/^\/other\//);
      expect(followUp).toContain("listen to this");
      expect(originals(followUp!)).toEqual([]);
    },
  );

  it.each(["original", "with-transcript"] as const)(
    "forwards only the selected attachment (%s)",
    async (mode) => {
      const [voice] = await converse([{ text: "two notes", notes: 2 }], { mode });
      expect(originals(voice!)).toEqual([original(0)]);
    },
  );

  it.each([
    { mode: "original" as const, sent: [1] },
    { mode: "with-transcript" as const, sent: [0, 1] },
  ])("follows the attachment policy after a channel transcript ($mode)", async ({ mode, sent }) => {
    const [voice] = await converse([{ text: "two notes", notes: 2, preflight: { marked: 0 } }], {
      mode,
      transcriber: false,
      audio: { attachments: { mode: "all", maxAttachments: 2 } },
    });
    expect(originals(voice!)).toEqual(sent.map(original));
  });

  it("does not move on to an unselected clip when the selected one has a transcript", async () => {
    const [voice] = await converse([{ text: "two notes", notes: 2, preflight: { marked: 0 } }], {
      transcriber: false,
    });
    expect(originals(voice!)).toEqual([]);
  });

  it("transcribes a clip that exceeds the native audio limit", async () => {
    const [voice] = await converse([{ text: "a long one", notes: 1, padding: 17 * 1024 * 1024 }]);
    expect(voice).toContain("a long one");
    expect(voice).toContain("spoken words");
    expect(originals(voice!)).toEqual([]);
  });

  it.each([
    { name: "a model without the operator opt-in", options: { mode: null } },
    { name: "disabled audio understanding", options: { audio: { enabled: false } } },
    {
      name: "a denied audio scope",
      options: { audio: { scope: { default: "deny" as const } } },
    },
  ])("keeps the original private with $name", async ({ options }) => {
    // Without a transcript, only the permission decides whether the original leaves.
    const [voice] = await converse(note.slice(0, 1), { ...options, transcriber: false });
    expect(originals(voice!)).toEqual([]);
  });
});
