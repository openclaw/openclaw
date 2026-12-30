import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnershipForNative } from "../agents/auth-profiles/path-resolve.native.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  setRuntimeAuthProfileStoreSnapshot,
} from "../agents/auth-profiles/runtime-snapshots.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { formatAudioTranscriptForAgent } from "../plugin-sdk/media-understanding-runtime.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { applyMediaUnderstanding } from "./apply.js";
import { transcribeAudioAttachments, transcribeFirstAudio } from "./audio-preflight.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { createSafeAudioFixtureBuffer } from "./runner.test-utils.js";

type AudioConfig = NonNullable<NonNullable<NonNullable<OpenClawConfig["tools"]>["media"]>["audio"]>;
type SelectionOptions = {
  emptyFirst?: boolean;
  failFirst?: boolean;
  attachmentCount?: number;
  previousImageFailure?: boolean;
};
const runExecMock = vi.hoisted(() => vi.fn());
const caption = "typed caption";
const captionFields = { RawBody: caption, CommandBody: caption };
const allAttachments = { mode: "all", maxAttachments: 2 } as const;
const limitMarker = "[Audio attachment not processed: attachment limit reached]";
const failedMarker = "[Audio attachment could not be analyzed]";
const firstAudio = ["first.wav"];
const bothAudio = ["first.wav", "second.wav"];
const emptyTranscript = { emptyFirst: true };
const unsuccessfulMarkers = [failedMarker, limitMarker];

async function audioFiles(dir: string, names: string[]) {
  return Promise.all(
    names.map(async (name) => {
      const filePath = path.join(dir, name);
      await fs.writeFile(filePath, createSafeAudioFixtureBuffer());
      return { path: filePath, contentType: "audio/wav", workspaceDir: dir };
    }),
  );
}

function audioConfig(command: string, args: string[], audio: AudioConfig): OpenClawConfig {
  return {
    plugins: { enabled: false },
    tools: { media: { models: [{ type: "cli", command, args, capabilities: ["audio"] }], audio } },
  };
}
function enrichAudio(ctx: MsgContext, cfg: OpenClawConfig, workspaceDir: string) {
  return applyMediaUnderstanding({ ctx, cfg, workspaceDir, processingMode: "audio-only" });
}
vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runExec: (...args: Parameters<typeof actual.runExec>) =>
      args[0] === "fixture-transcriber" && runExecMock.getMockImplementation()
        ? runExecMock(...args)
        : actual.runExec(...args),
  };
});

describe("audio preflight attachment handoff", () => {
  beforeEach(() => {
    runExecMock.mockReset();
  });
  it("preserves prepared text when there is no media enrichment", async () => {
    const ctx: MsgContext = {
      Body: "transport envelope",
      agentText: "",
      BodyForAgent: "stale alias",
      ...captionFields,
    };
    const before = { ...ctx };
    await applyMediaUnderstanding({ ctx, cfg: { plugins: { enabled: false } } });

    expect(ctx.MediaUnderstanding).toBeUndefined();
    expect(ctx).toMatchObject(before);
    expect(ctx.rawText).toBeUndefined();
    expect(ctx.commandText).toBeUndefined();
  });

  it("forwards the selected workspace through preflight to the provider request", async () => {
    await withTestDir({ prefix: "openclaw-audio-preflight-workspace-" }, async (dir) => {
      const media = await audioFiles(dir, ["voice.wav"]);
      const providers: Record<string, MediaUnderstandingProvider> = {
        fixture: {
          id: "fixture",
          capabilities: ["audio"],
          defaultModels: { audio: "fixture-audio" },
          transcribeAudioWithContext: async (request) => {
            expect(request.workspaceDir).toBe("/workspaces/support");
            return { ok: true, value: { text: "The meeting starts at nine." } };
          },
        },
      };
      const cfg: OpenClawConfig = { plugins: { enabled: false }, tools: { media: { audio: {} } } };
      const ctx: MsgContext = { Body: "<media:audio>", media };

      const transcript = await transcribeFirstAudio({
        ctx,
        cfg,
        agentDir: "/state/agents/support/agent",
        workspaceDir: "/workspaces/support",
        providers,
        activeModel: { provider: "fixture", model: "chat-model" },
      });
      expect(transcript).toBe("The meeting starts at nine.");
    });
  });

  afterEach(clearRuntimeAuthProfileStoreSnapshots);

  it.each([
    { name: "no login", expected: undefined },
    { name: "only another service's login", login: "other", expected: undefined },
    { name: "its own login", login: "fixture", expected: "analyst" },
    {
      name: "a pinned login it lacks",
      login: "fixture",
      profile: "fixture:ops",
      expected: undefined,
    },
    { name: "no login and a chosen sharing owner", owner: "main", expected: "analyst" },
    {
      name: "only a replacement login that isn't active yet",
      login: "fixture",
      setup: { replacement: true, modelRef: "fixture/audio", configJson: "{}" },
      expected: undefined,
    },
    {
      name: "only a login its provider can't transcribe with",
      login: "fixture",
      configured: false,
      expected: undefined,
    },
    {
      name: "a login its provider accepts only when pinned",
      login: "fixture",
      configured: "pinned",
      expected: undefined,
    },
    {
      name: "a subscription login its provider accepts",
      provider: "openai",
      login: "openai",
      subscription: true,
      configured: true,
      expected: "analyst",
    },
    { name: "no login and no default agent", systemAgent: null, expected: "analyst" },
  ])(
    "picks the login folder once for an agent with $name",
    async ({
      provider = "fixture",
      login,
      subscription,
      setup,
      configured,
      profile,
      owner,
      systemAgent = "ops",
      expected,
    }) => {
      await withTestDir({ prefix: "openclaw-audio-preflight-login-" }, async (dir) => {
        const agentDir = path.join(dir, "agents", "analyst", "agent");
        const media = await audioFiles(dir, ["voice.wav"]);
        const loginDirs: Array<string | undefined> = [];
        await withEnvAsync({ OPENCLAW_STATE_DIR: dir }, async () => {
          prepareSharedAuthStoreOwnershipForNative();
          if (login) {
            setRuntimeAuthProfileStoreSnapshot(
              createAuthProfileStoreFixture({
                [`${login}:own`]: subscription
                  ? { type: "token", provider: login, token: "own-token" }
                  : { ...createApiKeyCredential(login, "own-key"), setup },
              }),
              agentDir,
            );
          }
          await transcribeFirstAudio({
            ctx: { Body: "<media:audio>", SessionKey: "agent:analyst:telegram:direct:42", media },
            cfg: {
              plugins: { enabled: false },
              agents: {
                ownership: "explicit",
                defaults: {
                  ...(systemAgent ? { systemAgent: { agentId: systemAgent } } : {}),
                  ...(owner ? { authInheritance: { agentId: owner } } : {}),
                },
                entries: { main: {}, ops: {}, analyst: {} },
              },
              tools: {
                media: {
                  models: [{ provider, model: "audio", profile, capabilities: ["audio"] }],
                },
              },
            },
            providers: {
              [provider]: {
                id: provider,
                capabilities: ["audio"],
                isAudioConfigured:
                  configured === undefined
                    ? undefined
                    : (request) => (configured === "pinned" ? !!request.profile : !!configured),
                transcribeAudioWithContext: async (request) => {
                  loginDirs.push(request.agentDir);
                  return { ok: false, error: new Error("login rejected") };
                },
              },
            },
          });
        });
        expect(loginDirs).toEqual([expected && agentDir]);
      });
    },
  );

  it.each<[string, AudioConfig["attachments"], boolean, string]>([
    ["default selection", undefined, false, "Body"],
    ["last preference", { prefer: "last" }, false, "agentText"],
    ["all attachments", allAttachments, false, "BodyForAgent"],
    ["empty first transcript", allAttachments, true, "agentText"],
  ])(
    "keeps first-only preflight separate from %s",
    async (_name, attachments, emptyFirst, textField) => {
      await withTestDir({ prefix: "openclaw-audio-preflight-" }, async (dir) => {
        const callsPath = path.join(dir, "calls.txt");
        const media = await audioFiles(dir, ["previous.wav", "first.wav", "second.wav"]);
        const cfg = audioConfig(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
const name = require("node:path").basename(process.argv[1]);
fs.appendFileSync(process.argv[2], name + "\\n");
process.stdout.write(process.argv[3] === "empty" && name === "first.wav" ? "  \\n" : "heard " + name);`,
            "{{AttachmentPath}}",
            callsPath,
            emptyFirst ? "empty" : "text",
          ],
          { attachments },
        );
        const ctx: MsgContext = {
          Body: "",
          CommandAuthorized: false,
          media: [{}, { ...media[0], transcribed: true }, ...media.slice(1)],
        };
        const transcript = await transcribeFirstAudio({ ctx, cfg });
        expect(transcript).toBe(emptyFirst ? undefined : "heard first.wav");
        const transcribed = ctx.media?.map((fact) => fact.transcribed === true);
        expect(transcribed).toEqual([false, true, !emptyFirst, false]);
        expect(await fs.readFile(callsPath, "utf8")).toBe("first.wav\n");

        ctx.Body = "transport envelope <media:audio>";
        ctx.BodyForAgent = "stale alias";
        const preparedText = transcript ? formatAudioTranscriptForAgent(transcript) : "";
        if (textField === "Body") {
          ctx.Body = preparedText;
          delete ctx.BodyForAgent;
        } else if (textField === "BodyForAgent") {
          ctx.BodyForAgent = preparedText;
        } else {
          ctx.agentText = preparedText;
        }
        Object.assign(ctx, captionFields);
        await enrichAudio(ctx, cfg, dir);

        expect(await fs.readFile(callsPath, "utf8")).toBe(
          emptyFirst ? "first.wav\nfirst.wav\nsecond.wav\n" : "first.wav\nsecond.wav\n",
        );
        expect(ctx.MediaUnderstanding).toMatchObject([
          { kind: "audio.transcription", attachmentIndex: 3, text: "heard second.wav" },
        ]);
        expect(ctx.MediaUnderstandingTranscriptText).toBe(
          emptyFirst
            ? "Transcript:\nheard second.wav\n\ntyped caption"
            : "Transcript:\nheard first.wav\n\nheard second.wav\n\ntyped caption",
        );
        expect(ctx.Body).toContain("heard second.wav");
        expect(ctx.agentText).toContain("heard second.wav");
        expect(ctx.BodyForAgent).toBe(ctx.agentText);
        expect(ctx.agentText).not.toContain("stale alias");
        expect(ctx).toMatchObject({ ...captionFields, rawText: caption, commandText: caption });
        expect(ctx.CommandAuthorized).toBe(false);
        if (textField !== "Body") {
          expect(ctx.Body).toContain("transport envelope");
          expect(ctx.agentText).not.toContain("transport envelope");
        }
        if (!emptyFirst) {
          expect(ctx.agentText).toContain(preparedText);
        }
      });
    },
  );
  it.each<[string, AudioConfig["attachments"], string[], string[], SelectionOptions?]>([
    ["default limit", undefined, firstAudio, [limitMarker]],
    ["last preference", { prefer: "last" }, ["second.wav"], [limitMarker]],
    ["all attachments", allAttachments, bothAudio, []],
    ["partial success", allAttachments, bothAudio, [failedMarker], emptyTranscript],
    ["empty selected attachment", undefined, firstAudio, unsuccessfulMarkers, emptyTranscript],
    [
      "failed selected attachment",
      undefined,
      firstAudio,
      unsuccessfulMarkers,
      { emptyFirst: true, failFirst: true },
    ],
    [
      "bounded dropped-attachment warnings",
      undefined,
      firstAudio,
      [...Array.from({ length: 5 }, () => limitMarker), "[2 more attachments skipped]"],
      { attachmentCount: 8 },
    ],
    ["audio-only capability scope", allAttachments, bothAudio, [], { previousImageFailure: true }],
  ])(
    "preserves configured %s through internal preflight and later enrichment",
    async (_name, attachments, expected, markers, options = {}) => {
      const { emptyFirst, failFirst, attachmentCount, previousImageFailure } = options;
      await withTestDir({ prefix: "openclaw-audio-selection-" }, async (dir) => {
        const calls: string[] = [];
        runExecMock.mockImplementation(async (_command, args: string[]) => {
          const attachmentPath = args[0];
          if (attachmentPath === undefined) {
            throw new Error("Expected the selected audio attachment path");
          }
          const name = path.basename(attachmentPath);
          calls.push(name);
          if (failFirst && name === "first.wav") {
            throw new Error("fixture transcription unavailable");
          }
          return {
            stdout: emptyFirst && name === "first.wav" ? "  \n" : "heard " + name,
            stderr: "",
          };
        });
        const media = await audioFiles(
          dir,
          Array.from({ length: attachmentCount ?? 2 }, (_, index) =>
            index === 0 ? "first.wav" : index === 1 ? "second.wav" : `note-${index}.wav`,
          ),
        );
        const cfg = audioConfig("fixture-transcriber", ["{{AttachmentPath}}"], {
          attachments,
          echoTranscript: true,
        });
        const ctx: MsgContext = {
          Body: caption,
          ...captionFields,
          Surface: "webchat",
          From: "fixture-user",
          media: [{}, ...media],
        };
        if (previousImageFailure) {
          ctx.media = [
            { url: "https://example.test/photo.jpg", contentType: "image/jpeg" },
            ...media,
          ];
          ctx.MediaUnderstandingDecisions = [
            {
              capability: "image",
              outcome: "failed",
              attachments: [],
              attachmentDispositions: { 0: { kind: "failed" } },
              nativeVisionActive: false,
            },
          ];
        }
        const transcript = await transcribeAudioAttachments({ ctx, cfg });
        const canonicalTranscript = ctx.MediaUnderstandingTranscriptText;
        if (transcript) {
          expect(canonicalTranscript).toBe(`Transcript:\n${transcript}\n\n${caption}`);
        } else {
          expect(canonicalTranscript).toBeUndefined();
        }
        expect(ctx.media?.map((fact) => fact.transcribed === true)).toEqual([
          false,
          ...media.map(
            (fact) =>
              (!emptyFirst || path.basename(fact.path) !== "first.wav") &&
              expected.includes(path.basename(fact.path)),
          ),
        ]);
        const preparedText = transcript ? formatAudioTranscriptForAgent(transcript) : caption;
        Object.assign(ctx, { agentText: preparedText, BodyForAgent: preparedText });
        await enrichAudio(ctx, cfg, dir);
        expect(calls).toEqual(expected);
        const agentText = [preparedText, ...markers].join("\n\n");
        expect(ctx).toMatchObject({ ...captionFields, agentText, BodyForAgent: agentText });
        expect(ctx.MediaUnderstanding).toBeUndefined();
        if (transcript) {
          expect(ctx.MediaUnderstandingTranscriptText).toBe(canonicalTranscript);
        }
      });
    },
  );
});
