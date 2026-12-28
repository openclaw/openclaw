import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { createOAuthRefreshCredential } from "../../agents/auth-profiles/credential-fixtures.test-support.js";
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

// A short PCM WAV recording; tests store it under an .ogg name with an audio/ogg label.
const wav = (() => {
  const samples = Buffer.from("synthetic wav samples ".repeat(200));
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8_000, 24);
  header.writeUInt32LE(16_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
})();

type Turn = {
  text: string;
  notes?: number;
  padding?: number;
  model?: string;
  /** What a channel reports after it transcribed the turn itself. */
  preflight?: { marked?: number };
  /** The turn is a command, so it is answered without a model request. */
  command?: boolean;
};
type Mode = "original" | "with-transcript";
type Options = {
  /** `null` leaves the reply model without the Ogg option. */
  mode?: Mode | null;
  otherMode?: Mode;
  /** The operator stores the reply provider's key as an environment SecretRef. */
  envKey?: boolean;
  /** The reply provider also has a usable OAuth sign-in. */
  oauth?: boolean;
  /** The reply provider has no key of its own; the model reference names this `work` account. */
  account?: "api_key" | "oauth";
  /** The account is named by a model override for the turn instead of the configured model. */
  turnModel?: boolean;
  /** The uploads carry these bytes under their Ogg name and label. */
  bytes?: Buffer;
  /** Collects the answers to command turns. */
  replies?: unknown[];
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
  /** Collects the Authorization header of every provider request. */
  authorizations?: string[];
  /** An earlier turn takes the session while the voice note is preprocessed. */
  busy?: "steer" | "collect";
  /** The operator changes the config while the voice note waits in the queue. */
  revoke?: (cfg: OpenClawConfig) => void;
  /** A before_model_resolve hook replaces the fallbacks with a CLI runtime; collects its input. */
  cliFallback?: string[];
  /** Registers a CLI runtime that the queued note can be moved to. */
  queuedCli?: boolean;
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
        TURN_AUDIO_KEY: "synthetic-env-key",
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
              options.authorizations?.push(request.headers.authorization ?? "");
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
                primary: options.account && !options.turnModel ? "optin/voice@work" : "optin/voice",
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
              optin: {
                ...provider("optin", options.mode === undefined ? "original" : options.mode),
                ...(options.envKey
                  ? {
                      apiKey: { source: "env" as const, provider: "default", id: "TURN_AUDIO_KEY" },
                    }
                  : {}),
                ...(options.account ? { apiKey: undefined } : {}),
              },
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
        if (options.queuedCli) {
          const registry = createEmptyPluginRegistry();
          registry.cliBackends.push({
            pluginId: "test-runtime",
            source: "test",
            backend: {
              id: "test-cli",
              modelProvider: "optin",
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
        }
        if (options.oauth) {
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              "optin:default": createOAuthRefreshCredential({
                provider: "optin",
                expires: Date.now() + 3_600_000,
              }),
            },
          });
        }
        if (options.account) {
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              work:
                options.account === "api_key"
                  ? { type: "api_key", provider: "optin", key: "synthetic-work-key" }
                  : createOAuthRefreshCredential({
                      provider: "optin",
                      expires: Date.now() + 3_600_000,
                    }),
            },
          });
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
              const bytes = options.bytes ?? clip;
              await fs.writeFile(file, Buffer.concat([bytes, Buffer.alloc(turn.padding ?? 0)]));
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
            let latest = cfg;
            if (options.revoke) {
              const next = structuredClone(cfg);
              options.revoke(next);
              setRuntimeConfigSnapshot(next);
              // A merged batch runs on its latest sender's config.
              latest = options.queuedCli ? next : cfg;
            }
            // A second queued input gives "collect" something to merge.
            await getReplyFromConfig(turnContext("one more thing", "extra"), {}, latest);
            clearTimeout(unblock);
            release();
            await running;
            const received = async () => {
              const log = await fs.readFile(cliLog, "utf8").catch(() => "");
              return log ? [...bodies, log] : bodies;
            };
            await vi.waitFor(async () => {
              const all = await received();
              expect(
                [text, "one more thing"].every((words) => all.some((body) => body.includes(words))),
              ).toBe(true);
            }, 30_000);
            sent.push((await received()).find((body) => body.includes(text)) ?? "");
            continue;
          }
          const reply = await getReplyFromConfig(
            context,
            options.turnModel ? { modelOverride: "optin/voice@work" } : {},
            cfg,
          );
          if (turn.command) {
            options.replies?.push(reply);
            sent.push(bodies.at(-1) ?? "");
            continue;
          }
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

  it.each([null, "original", "with-transcript"] as const)(
    "keeps unidentified bytes with an Ogg filename off the wire (%s)",
    async (mode) => {
      const bytes = Buffer.alloc(4096, 0x7f);
      const [voice] = await converse(note.slice(0, 1), { mode, bytes });
      expect(voice).not.toContain(bytes.toString("base64"));
      expect(voice).not.toContain("input_audio");
      expect(voice!.split("spoken words")).toHaveLength(2);
    },
  );

  it.each([null, "original", "with-transcript"] as const)(
    "keeps WAV bytes labelled Ogg off the Ogg permission and keeps the words (%s)",
    async (mode) => {
      const runs: string[] = [];
      const [voice] = await converse(note.slice(0, 1), { mode, bytes: wav, runs });
      expect(voice).not.toContain(wav.toString("base64"));
      expect(voice).not.toContain("input_audio");
      expect(voice!.split("spoken words")).toHaveLength(2);
      expect(runs).toHaveLength(1);
    },
  );

  it.each([
    { named: "the configured model", turnModel: false, mode: "original" as const, stt: 0 },
    { named: "the configured model", turnModel: false, mode: "with-transcript" as const, stt: 1 },
    { named: "a turn model override", turnModel: true, mode: "original" as const, stt: 0 },
  ])(
    "uses the API-key account named by $named on the first turn ($mode)",
    async ({ turnModel, mode, stt }) => {
      const runs: string[] = [];
      const authorizations: string[] = [];
      const [voice] = await converse(note.slice(0, 1), {
        mode,
        account: "api_key",
        turnModel,
        runs,
        authorizations,
      });
      expect(authorizations).toContain("Bearer synthetic-work-key");
      expect(originals(voice!)).toEqual([original(0)]);
      expect(voice!.includes("spoken words")).toBe(mode === "with-transcript");
      expect(runs).toHaveLength(stt);
    },
  );

  it("keeps the transcript when the named account signs in with OAuth", async () => {
    const runs: string[] = [];
    const [voice] = await converse(note.slice(0, 1), { account: "oauth", runs });
    expect(voice).toContain("spoken words");
    expect(originals(voice!)).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  it.each(["original", "with-transcript"] as const)(
    "sends the original in %s mode when the operator's key is an environment reference",
    async (mode) => {
      const authorizations: string[] = [];
      const [voice] = await converse(note, { mode, envKey: true, authorizations });
      expect(originals(voice!)).toEqual([original(0)]);
      expect(authorizations).toContain("Bearer synthetic-env-key");
    },
  );

  it("runs a spoken command when the session signs in with OAuth", async () => {
    const replies: unknown[] = [];
    const runs: string[] = [];
    const [, command] = await converse([{ text: "hello" }, { text: "", notes: 1, command: true }], {
      oauth: true,
      script: 'printf "/status"',
      replies,
      runs,
    });
    expect(runs).toHaveLength(1);
    expect(command).toBe("");
    expect(JSON.stringify(replies)).toContain("optin/voice");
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

  it.each(["original", "with-transcript"] as const)(
    "keeps a queued %s note away from a replaced endpoint",
    async (mode) => {
      const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], {
        busy: "steer",
        mode,
        revoke: (cfg) => {
          const provider = cfg.models!.providers!.optin!;
          provider.baseUrl = provider.baseUrl!.replace("/optin/", "/moved/");
        },
      });
      expect(voice).toMatch(/^\/moved\//);
      expect(originals(voice!)).toEqual([]);
      const queued = voice!.slice(voice!.lastIndexOf("listen to this"));
      expect(queued.split("spoken words")).toHaveLength(2);
    },
  );

  it.each(["original", "with-transcript"] as const)(
    "keeps a queued %s note away from a replaced credential on the same endpoint",
    async (mode) => {
      const authorizations: string[] = [];
      const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], {
        busy: "steer",
        mode,
        authorizations,
        revoke: (cfg) => {
          cfg.models!.providers!.optin!.apiKey = "synthetic-replacement";
        },
      });
      expect(voice).toMatch(/^\/optin\//);
      // The queued note went out under the replacement identity.
      expect(authorizations.at(-1)).toBe("Bearer synthetic-replacement");
      expect(originals(voice!)).toEqual([]);
      const queued = voice!.slice(voice!.lastIndexOf("listen to this"));
      expect(queued.split("spoken words")).toHaveLength(2);
    },
  );

  it.each([
    // Without the opt-in a steered note joins the running turn, so queue it instead.
    { mode: null, busy: "collect" as const },
    { mode: "original" as const, busy: "steer" as const },
    { mode: "with-transcript" as const, busy: "steer" as const },
  ])("keeps the words when a queued note moves to a CLI runtime ($mode)", async (options) => {
    const [, voice] = await converse([{ text: "hello" }, ...note.slice(0, 1)], {
      ...options,
      queuedCli: true,
      revoke: (cfg) => {
        cfg.agents!.defaults!.models!["optin/voice"] = { agentRuntime: { id: "test-cli" } };
        cfg.models!.providers!.optin!.agentRuntime = { id: "test-cli" };
      },
    });
    // The note reached the new runtime, not the built-in provider request.
    expect(voice).not.toMatch(/^\//);
    expect(voice).toContain("listen to this");
    expect(voice!.split("spoken words")).toHaveLength(2);
    expect(originals(voice!)).toEqual([]);
  });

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
