import fs from "node:fs/promises";
import path from "node:path";
import type { Message, Update } from "grammy/types";
import type * as MediaRuntime from "openclaw/plugin-sdk/media-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { writeWhisperFixture } from "../../../test/helpers/whisper-cli.test-support.js";
import { makeDirectTelegramConfig } from "./bot.config.test-support.js";
import {
  commandMessage,
  createBot,
  deliverTelegramUpdate,
  groupChat,
  harness,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform === "win32")(
  "shares auto-local voice computation without sharing account mention admission",
  async () => {
    const dir = harness.state.path("shared-audio");
    const inbound = harness.state.statePath("media", "inbound");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(inbound, { recursive: true });
    const calls = path.join(dir, "calls.txt");
    const model = path.join(dir, "model.bin");
    await fs.writeFile(model, "fixture model");
    await writeWhisperFixture(dir, calls, "@Alice @Bob please respond");
    const downloads = await Promise.all(
      ["alice", "bob", "dave"].map(async (name) => {
        const audioPath = path.join(inbound, name + ".wav");
        await fs.writeFile(audioPath, Buffer.alloc(2048, 0xab));
        return { id: name, path: audioPath, size: 2048, contentType: "audio/wav" };
      }),
    );
    harness.saveRemoteMedia.mockRejectedValue(new Error("Unexpected additional media download"));
    for (const saved of downloads) {
      harness.saveRemoteMedia.mockResolvedValueOnce(saved);
    }
    const actual = await vi.importActual<typeof MediaRuntime>("openclaw/plugin-sdk/media-runtime");
    harness.transcribeFirstAudio.mockImplementation(actual.transcribeFirstAudio);
    vi.stubEnv("PATH", dir + path.delimiter + (process.env.PATH ?? ""));
    vi.stubEnv("WHISPER_CPP_MODEL", model);
    vi.stubEnv("SHERPA_ONNX_MODEL_DIR", undefined);

    const cfg = makeDirectTelegramConfig(path.join(dir, "sessions.json"), {
      groupPolicy: "open",
      autoTopicLabel: false,
      streaming: { mode: "off" },
      accounts: {
        alice: {},
        bob: {},
        dave: {},
        carol: { groups: { "*": { requireMention: true, allowFrom: ["999"] } } },
      },
      groups: { "*": { requireMention: true } },
    });
    cfg.commands = { native: false };
    cfg.agents = {
      entries: {
        main: {},
        alice: { identity: { name: "Alice" } },
        bob: { identity: { name: "Bob" } },
        carol: { identity: { name: "Carol" } },
        dave: { identity: { name: "Dave" } },
      },
    };
    const accounts = ["alice", "bob", "carol", "dave"];
    cfg.bindings = accounts.map((id) => ({
      agentId: id,
      match: { channel: "telegram", accountId: id },
    }));
    cfg.tools = { media: { audio: { enabled: true, echoTranscript: false } } };
    const bots = [];
    for (const id of accounts) {
      bots.push(await createBot(false, true, cfg, false, id));
    }
    const { text: _text, entities: _entities, ...message } = commandMessage("");
    const voice = {
      ...message,
      chat: groupChat,
      message_id: 9001,
      message_thread_id: 99,
      is_topic_message: true,
      voice: {
        file_id: "voice",
        file_unique_id: "one-shared-voice",
        duration: 1,
        mime_type: "audio/wav",
      },
    } satisfies Message.VoiceMessage & Update.NonChannel;
    await Promise.all(
      bots.map((bot, i) => deliverTelegramUpdate(bot, { update_id: 9001 + i, message: voice })),
    );
    const byAccount = (a = "", b = "") => a.localeCompare(b);
    const preflights = harness.transcribeFirstAudio.mock.calls.map(
      ([request]) => request.ctx.AccountId,
    );
    expect(preflights.toSorted(byAccount)).toEqual(["alice", "bob", "dave"]);
    expect(await fs.readFile(calls, "utf8")).toBe("transcribed\n");
    const replies = harness.replySpy.mock.calls.map(([ctx]) => ctx.AccountId);
    expect(replies.toSorted(byAccount)).toEqual(["alice", "bob"]);
    for (const [ctx] of harness.replySpy.mock.calls) {
      expect(ctx.BodyForAgent).toContain("@Alice @Bob please respond");
      expect(ctx.media?.some((fact) => fact.transcribed)).toBe(true);
    }
  },
);
