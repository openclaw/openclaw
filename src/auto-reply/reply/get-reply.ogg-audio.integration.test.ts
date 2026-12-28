import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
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
});

const page = Buffer.alloc(27);
page.write("OggS");
page[5] = 2;
page[26] = 1;
const ogg = Buffer.concat([
  page,
  Buffer.from([19]),
  Buffer.from("OpusHead"),
  Buffer.from([1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]),
  Buffer.from("synthetic note ".repeat(200)),
]);
const recording = `data:audio/ogg;base64,${ogg.toString("base64")}`;

type Mode = "original" | "with-transcript";
type Options = {
  mode?: Mode;
  /** The first model rejects the request, so the turn falls back to this input. */
  fallbackInput?: ("text" | "audio")[];
  /** Sends a second, text-only turn to the model without the setting. */
  followUp?: boolean;
  bytes?: Buffer;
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
              const { response } = providerResponse({
                api: "openai-responses",
                model: "voice",
                id: `resp_${requests.length}`,
                messageId: `msg_${requests.length}`,
                text: "ok",
                calls: [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              void response.text().then((body) => reply.end(body));
            });
          }),
      });
      try {
        const address = server.listener.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        const provider = (id: string, input: ("text" | "audio")[], mode?: Mode) => ({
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
              ...(mode ? { mediaInput: { audio: { ogg: mode } } } : {}),
            },
          ],
        });
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: {
                primary: "hears/voice",
                ...(options.fallbackInput ? { fallbacks: ["other/voice"] } : {}),
              },
              models: { "hears/voice": {}, "other/voice": {} },
            },
          },
          models: {
            providers: {
              hears: provider("hears", ["text", "audio"], options.mode),
              other: provider("other", options.fallbackInput ?? ["text", "audio"]),
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: {
            deny: ["*"],
            media: {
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
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const file = path.join(inbound, "note.ogg");
        await fs.writeFile(file, options.bytes ?? ogg);
        const send = async (text: string, id: string, media: object[] = []) =>
          await getReplyFromConfig(
            {
              Body: text,
              RawBody: text,
              CommandBody: text,
              From: "telegram:123",
              To: "telegram:123",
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
        await send("listen to this", "1", [
          { path: file, contentType: "audio/ogg", kind: "audio" },
        ]);
        if (options.followUp) {
          await send("/model other/voice", "2");
          await send("thanks", "3");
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

it.each([
  { mode: undefined, heard: false, read: true },
  { mode: "original", heard: true, read: false },
  { mode: "with-transcript", heard: true, read: true },
] as const)("sends what $mode asks for", async ({ mode, heard, read }) => {
  const [request] = await requestsFor({ mode });
  expect(request!.split(recording)).toHaveLength(heard ? 2 : 1);
  expect(request!.split("spoken words")).toHaveLength(read ? 2 : 1);
});

it.each(["original", "with-transcript"] as const)(
  "sends only the words when %s falls back to a model without the setting",
  async (mode) => {
    for (const fallbackInput of [["text"], ["text", "audio"]] as const) {
      const requests = await requestsFor({ mode, fallbackInput: [...fallbackInput] });
      const fallback = requests.findLast((request) => request.startsWith("/other/"));
      expect(fallback).not.toContain("audio/ogg;base64");
      expect(fallback!.split("spoken words")).toHaveLength(2);
    }
  },
);

it("keeps an earlier recording from a model without the setting", async () => {
  const requests = await requestsFor({ mode: "original", followUp: true });
  const last = requests.at(-1)!;
  expect(last.startsWith("/other/")).toBe(true);
  expect(last).toContain("thanks");
  expect(last).not.toContain("audio/ogg;base64");
});

it.each(["original", "with-transcript"] as const)(
  "transcribes a file that is only labelled Ogg (%s)",
  async (mode) => {
    const bytes = Buffer.alloc(4096, 0x7f);
    const [request] = await requestsFor({ mode, bytes });
    expect(request).not.toContain(bytes.toString("base64").slice(0, 200));
    expect(request!.split("spoken words")).toHaveLength(2);
  },
);
