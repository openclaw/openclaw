import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { mediaModels } from "../../media-understanding/media-config.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { MsgContext } from "../templating.js";
import { withFastReplyConfig } from "./get-reply-fast-path.test-support.js";
import {
  buildGetReplyCtx,
  createGetReplySessionState,
  registerGetReplyBaselineBypass,
  registerGetReplyRuntimeOverrides,
} from "./get-reply.test-fixtures.js";
import { loadGetReplyModuleForTest } from "./get-reply.test-loader.js";
import "./get-reply.test-mocks.js";

const mocks = vi.hoisted(() => ({
  initSessionState: vi.fn(),
  resolveReplyDirectives: vi.fn(),
  resolveReplySessionPreprocessingState: vi.fn(),
  resolveScheduledSessionModelSelection: vi.fn(),
  transcribeAudio: vi.fn(),
}));

registerGetReplyBaselineBypass();
registerGetReplyRuntimeOverrides(mocks);

vi.mock("./session-event-model-selection.js", () => ({
  resolveScheduledSessionModelSelection: mocks.resolveScheduledSessionModelSelection,
}));

vi.mock("../../agents/model-auth.js", async () => {
  const { createAvailableModelAuthMockModule } =
    await import("../../media-understanding/runner.test-mocks.js");
  return createAvailableModelAuthMockModule();
});
vi.mock("../../plugins/capability-provider-runtime.js", async () => {
  const { createEmptyCapabilityProviderMockModule } =
    await import("../../media-understanding/runner.test-mocks.js");
  return createEmptyCapabilityProviderMockModule();
});
// Real media understanding; only the speech-to-text provider is a stand-in.
vi.mock("../../media-understanding/apply.runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../../media-understanding/apply.js")>(
    "../../media-understanding/apply.js",
  );
  return {
    applyMediaUnderstanding: (params: Parameters<typeof actual.applyMediaUnderstanding>[0]) =>
      actual.applyMediaUnderstanding({
        ...params,
        providers: {
          sttstub: {
            id: "sttstub",
            capabilities: ["audio"],
            autoPriority: { audio: 1 },
            defaultModels: { audio: "stt-1" },
            transcribeAudio: mocks.transcribeAudio,
          },
        },
      }),
  };
});

type Ref = { provider: string; model: string };
const oggRoute: Ref = { provider: "oggp", model: "voice" };
const wavRoute: Ref = { provider: "wavp", model: "voice" };
const sessionKey = "agent:main:telegram:123";

function routeModels() {
  const api = "openai-responses" as const;
  const ogg = mediaModels(oggRoute.provider, oggRoute.model, ["text", "audio"], { api });
  ogg.providers.oggp!.models[0]!.mediaInput = { audio: { ogg: true } };
  const wav = mediaModels(wavRoute.provider, wavRoute.model, ["text", "audio"], { api });
  return { providers: { ...ogg.providers, ...wav.providers } };
}

let getReplyFromConfig: typeof import("./get-reply.js").getReplyFromConfig;
let resolveDefaultModel: typeof import("./directive-handling.defaults.js").resolveDefaultModel;

beforeAll(async () => {
  ({ getReplyFromConfig } = await loadGetReplyModuleForTest({ cacheKey: import.meta.url }));
  ({ resolveDefaultModel } = await import("./directive-handling.defaults.js"));
  const actual = await vi.importActual<typeof import("../../agents/model-selection.js")>(
    "../../agents/model-selection.js",
  );
  const { resolveModelRefFromString } = await import("../../agents/model-selection.js");
  vi.mocked(resolveModelRefFromString).mockImplementation(actual.resolveModelRefFromString);
});

beforeEach(() => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  mocks.transcribeAudio.mockReset().mockResolvedValue({ text: "/help" });
});

type Case = {
  initial: Ref;
  reply: Ref;
  via:
    | "session"
    | "parent"
    | "channel"
    | "new-channel"
    | "default"
    | "producing-run"
    | "scheduled"
    | "primary-probe"
    | "locked-turn";
  file?: "note.ogg" | "note.wav";
  audio?: NonNullable<NonNullable<OpenClawConfig["tools"]>["media"]>["audio"];
  caption?: string;
  /** Byte size of each uploaded clip. */
  sizes?: number[];
};

/** Returns what command and directive handling sees for one inbound upload. */
async function atDirectiveEntry(testCase: Case) {
  const { initial, reply, via, file = "note.ogg", audio, caption = "", sizes = [4096] } = testCase;
  return await withOpenClawTestState({ label: "native-ogg-route" }, async (state) => {
    const { writeFile } = await import("node:fs/promises");
    const paths = await Promise.all(
      sizes.map(async (size, index) => {
        const path = `${state.root}/${index}-${file}`;
        await writeFile(path, Buffer.alloc(size, 1));
        return path;
      }),
    );
    vi.mocked(resolveDefaultModel).mockReturnValue({
      defaultProvider: initial.provider,
      defaultModel: initial.model,
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
    });
    const sessionEntry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: 1,
      chatType: "direct",
      ...(via === "session"
        ? {
            providerOverride: reply.provider,
            modelOverride: reply.model,
            modelOverrideSource: "user" as const,
          }
        : {}),
      ...(via === "primary-probe"
        ? {
            providerOverride: reply.provider,
            modelOverride: reply.model,
            modelOverrideSource: "auto" as const,
            modelOverrideFallbackOriginProvider: initial.provider,
            modelOverrideFallbackOriginModel: initial.model,
          }
        : {}),
      ...(via === "locked-turn" ? { modelSelectionLocked: true } : {}),
    };
    mocks.resolveScheduledSessionModelSelection.mockResolvedValue({
      ...reply,
      modelSource: "automation",
    });
    const options: Parameters<typeof getReplyFromConfig>[1] =
      via === "producing-run"
        ? {
            internalEventExecution: {
              producingRunModel: reply,
              onStarted: vi.fn(),
              onTerminal: vi.fn(),
            },
          }
        : via === "scheduled"
          ? { scheduledAutomation: {} as never }
          : via === "locked-turn"
            ? { modelOverride: `${oggRoute.provider}/${oggRoute.model}` }
            : undefined;
    const parentSessionKey = "agent:main:telegram:parent";
    const storePath = `${state.root}/sessions.json`;
    if (via === "parent") {
      sessionEntry.parentSessionKey = parentSessionKey;
      replaceSessionEntrySync(
        { agentId: "main", storePath, sessionKey: parentSessionKey },
        {
          sessionId: "parent-1",
          updatedAt: 1,
          providerOverride: reply.provider,
          modelOverride: reply.model,
          modelOverrideSource: "user",
        },
      );
    }
    mocks.resolveReplySessionPreprocessingState.mockResolvedValue({
      sessionEntry: via === "new-channel" ? undefined : sessionEntry,
      sessionKey,
      storePath,
    });
    const ctx = buildGetReplyCtx({
      Body: caption,
      BodyForAgent: caption,
      RawBody: caption,
      CommandBody: caption,
      media: paths.map((path) => ({
        path,
        contentType: file.endsWith(".ogg") ? "audio/ogg" : "audio/wav",
      })),
    });
    mocks.initSessionState.mockImplementation(async () => ({
      ...createGetReplySessionState(),
      sessionCtx: ctx,
      sessionEntry,
      sessionKey,
      sessionStore: {
        [sessionKey]: sessionEntry,
        ...(via === "parent"
          ? {
              [parentSessionKey]: loadSessionEntryReadOnly({
                storePath,
                sessionKey: parentSessionKey,
              })!,
            }
          : {}),
      },
    }));
    let seen: { ctx: MsgContext; model: string } | undefined;
    mocks.resolveReplyDirectives.mockReset().mockImplementation(async (params) => {
      const input = params as { ctx: MsgContext; provider: string; model: string };
      seen = { ctx: { ...input.ctx }, model: `${input.provider}/${input.model}` };
      return { kind: "reply", reply: { text: "stop" } };
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.root } },
      models: routeModels(),
      tools: { media: { audio } },
      ...(via === "channel" || via === "new-channel"
        ? { channels: { modelByChannel: { telegram: { "*": `${reply.provider}/voice` } } } }
        : {}),
    };
    await getReplyFromConfig(ctx, options, withFastReplyConfig(cfg));
    expect(seen?.model).toBe(`${reply.provider}/${reply.model}`);
    return {
      sttCalls: mocks.transcribeAudio.mock.calls.length,
      command: seen?.ctx.CommandBody,
      native: Boolean(seen?.ctx.media?.[0]?.nativeAudio && seen.ctx.media[0].audioUpload),
    };
  });
}

const transcribed = { sttCalls: 1, command: "/help", native: false };
const original = { sttCalls: 0, command: "", native: true };

describe.each(["session", "parent", "channel", "new-channel"] as const)(
  "Ogg upload with a %s model override",
  (via) => {
    it("transcribes before command handling when the reply route lacks Ogg", async () => {
      expect(await atDirectiveEntry({ initial: oggRoute, reply: wavRoute, via })).toEqual(
        transcribed,
      );
    });

    it("keeps the original when only the reply route accepts Ogg", async () => {
      expect(await atDirectiveEntry({ initial: wavRoute, reply: oggRoute, via })).toEqual(original);
    });

    it("honors explicit transcription on an Ogg reply route", async () => {
      expect(
        await atDirectiveEntry({
          initial: wavRoute,
          reply: oggRoute,
          via,
          audio: { enabled: true },
        }),
      ).toEqual(transcribed);
    });
  },
);

it.each([
  { file: "note.wav" as const, expected: transcribed },
  { file: "note.ogg" as const, expected: original },
])("routes $file on an Ogg default model", async ({ file, expected }) => {
  expect(
    await atDirectiveEntry({ initial: oggRoute, reply: oggRoute, via: "default", file }),
  ).toEqual(expected);
});

describe("Ogg upload with a model chosen outside channel and session overrides", () => {
  it.each([
    { via: "producing-run" as const, initial: oggRoute, reply: wavRoute, expected: transcribed },
    { via: "producing-run" as const, initial: wavRoute, reply: oggRoute, expected: original },
    { via: "scheduled" as const, initial: oggRoute, reply: wavRoute, expected: transcribed },
    { via: "scheduled" as const, initial: wavRoute, reply: oggRoute, expected: transcribed },
    // The session holds the Ogg fallback, but the non-Ogg primary is about to be retried.
    { via: "primary-probe" as const, initial: wavRoute, reply: oggRoute, expected: transcribed },
    // A locked session drops the Ogg turn override after this point. `audio: {}` keeps media running.
    {
      via: "locked-turn" as const,
      initial: wavRoute,
      reply: wavRoute,
      audio: {},
      expected: transcribed,
    },
  ])("$via: $initial.provider to $reply.provider", async ({ expected, ...input }) => {
    expect(await atDirectiveEntry(input)).toEqual(expected);
  });
});

const MiB = 1024 * 1024;

it.each([
  { name: "one 17 MiB clip", sizes: [17 * MiB], native: false },
  { name: "two 9 MiB clips", sizes: [9 * MiB, 9 * MiB], native: false },
  { name: "two small clips", sizes: [4096, 4096], native: true },
])("keeps $name with a caption within the native audio limit", async ({ sizes, native }) => {
  const seen = await atDirectiveEntry({
    initial: oggRoute,
    reply: oggRoute,
    via: "default",
    caption: "look",
    sizes,
  });
  expect(seen).toMatchObject({ command: "look", native });
  expect(seen.sttCalls > 0).toBe(!native);
});
