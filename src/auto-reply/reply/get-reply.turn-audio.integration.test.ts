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
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { getReplyFromConfig } from "./get-reply.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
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

type Turn = { text: string; notes?: number; padding?: number; model?: string };
type Options = {
  optIn?: boolean;
  otherOptIn?: boolean;
  /** The opted-in provider rejects requests, so the same turn falls back to the other one. */
  fallback?: boolean;
  transcriber?: boolean;
  audio?: NonNullable<NonNullable<OpenClawConfig["tools"]>["media"]>["audio"];
};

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
                api: "openai-responses",
                model: "voice",
                id: `resp_${bodies.length}`,
                messageId: `msg_${bodies.length}`,
                text: "ok",
                calls: [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              void response.text().then((body) => reply.end(body));
            });
          }),
      });
      try {
        const model = (id: string, ogg: boolean) => ({
          id,
          name: id,
          api: "openai-responses" as const,
          reasoning: false,
          input: ["text" as const, "audio" as const],
          contextWindow: 128_000,
          maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          ...(ogg ? { mediaInput: { audio: { ogg: true } } } : {}),
        });
        const provider = (id: string, ogg: boolean) => ({
          baseUrl: `http://127.0.0.1:${server.claim.port}/${id}/v1`,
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
              optin: provider("optin", options.optIn ?? true),
              other: provider("other", options.otherOptIn ?? false),
            },
          },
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
                        command: "printf",
                        args: ["spoken words"],
                        capabilities: ["audio" as const],
                      },
                    ],
                  }),
            },
          },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const sent: string[] = [];
        for (const [index, turn] of turns.entries()) {
          if (turn.model) {
            await getReplyFromConfig(
              buildContext(`/model ${turn.model}`, `${index}-model`),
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
          await getReplyFromConfig(
            { ...buildContext(turn.text, `${index}`), ...(media.length ? { media } : {}) },
            {},
            cfg,
          );
          expect(bodies.length).toBeGreaterThan(0);
          sent.push(bodies.at(-1) ?? "");
        }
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

describe("channel voice notes from the reply entry to the provider request", () => {
  it("sends the original with the transcript on the authorized turn only", async () => {
    const [voice, followUp] = await converse([
      { text: "listen to this", notes: 1 },
      { text: "and now?" },
    ]);
    expect(originals(voice!)).toEqual([clips[0]!.toString("base64")]);
    expect(voice).toContain("spoken words");
    expect(originals(followUp!)).toEqual([]);
  });

  it("does not replay the original from history when nothing transcribed it", async () => {
    const [voice, followUp] = await converse(
      [{ text: "listen to this", notes: 1 }, { text: "and now?" }],
      { transcriber: false },
    );
    expect(originals(voice!)).toEqual([clips[0]!.toString("base64")]);
    expect(originals(followUp!)).toEqual([]);
  });

  it("does not give an earlier note to another opted-in provider", async () => {
    const [, followUp] = await converse(
      [
        { text: "listen to this", notes: 1 },
        { text: "and now?", model: "other/voice" },
      ],
      { otherOptIn: true, transcriber: false },
    );
    expect(followUp).toMatch(/^\/other\//);
    expect(followUp).toContain("listen to this");
    expect(originals(followUp!)).toEqual([]);
  });

  it("keeps the original from a same-turn fallback to another provider", async () => {
    const [answered] = await converse([{ text: "listen to this", notes: 1 }], {
      otherOptIn: true,
      fallback: true,
    });
    expect(answered).toMatch(/^\/other\//);
    expect(answered).toContain("spoken words");
    expect(originals(answered!)).toEqual([]);
  });

  it.each([true, false])("forwards only the selected attachment (transcriber: %s)", async (on) => {
    const [voice] = await converse([{ text: "two notes", notes: 2 }], { transcriber: on });
    expect(originals(voice!)).toEqual([clips[0]!.toString("base64")]);
  });

  it("answers without the original when a clip exceeds the native audio limit", async () => {
    const [voice] = await converse([{ text: "a long one", notes: 1, padding: 17 * 1024 * 1024 }]);
    expect(voice).toContain("a long one");
    expect(originals(voice!)).toEqual([]);
  });

  it.each([
    { name: "a model without the operator opt-in", options: { optIn: false } },
    { name: "disabled audio understanding", options: { audio: { enabled: false } } },
    {
      name: "a denied audio scope",
      options: { audio: { scope: { default: "deny" as const } } },
    },
  ])("keeps the original private with $name", async ({ options }) => {
    const [voice] = await converse([{ text: "listen to this", notes: 1 }], options);
    expect(originals(voice!)).toEqual([]);
  });
});
