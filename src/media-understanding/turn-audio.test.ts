import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createOAuthRefreshCredential } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { loadPersistedAuthProfileStore } from "../agents/auth-profiles/persisted.js";
import { deferTranscriptionForOriginalAudio } from "../auto-reply/reply/get-reply-turn-audio.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { attachProviderRequestAuth } from "../plugins/provider-auth-authority.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { mediaModels } from "./media-config.test-support.js";
import { grantTurnAudio, resolveApprovedTurnAudio, resolveTurnAudio } from "./turn-audio.js";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("../agents/auth-profiles/oauth-provider-operations.js", async (importActual) => ({
  ...(await importActual<typeof import("../agents/auth-profiles/oauth-provider-operations.js")>()),
  canRefreshOAuthCredential: async () => true,
  refreshOAuthCredential: refresh,
}));

const clip = { path: "/inbound/note.ogg", contentType: "audio/ogg; codecs=opus" };

function config(ogg: "original" | "with-transcript" = "with-transcript"): OpenClawConfig {
  const models = mediaModels("optin", "voice", ["text", "audio"], { api: "openai-responses" });
  models.providers.optin!.models[0]!.mediaInput = { audio: { ogg } };
  return { models };
}

function createRecorder() {
  return createUserTurnTranscriptRecorder({
    input: { text: "listen", timestamp: 1 },
    target: () => undefined,
  });
}

function grant(ctx: MsgContext, cfg = config()) {
  const recorder = createRecorder();
  grantTurnAudio(recorder, {
    cfg,
    ctx,
    agentId: "main",
    agentDir: "/agent",
    provider: "optin",
    model: "voice",
  });
  return (overrides: Partial<Parameters<typeof resolveTurnAudio>[0]> = {}) =>
    resolveTurnAudio({
      userTurnTranscriptRecorder: recorder,
      provider: "optin",
      modelId: "voice",
      authProfileId: "optin:first",
      model: { api: "openai-responses" },
      ...overrides,
    });
}

it("keeps a permission to its turn, reply model, and first account", () => {
  const resolve = grant({ media: [clip] });
  expect(resolve()).toMatchObject({ send: [{ path: clip.path }], transcribe: [] });
  expect(resolve({ authProfileId: "optin:second" })).toBeUndefined();
  expect(resolve({ provider: "other" })).toBeUndefined();
  expect(resolve({ modelId: "other" })).toBeUndefined();
  expect(resolve({ model: { api: "openai-completions" } })).toBeUndefined();
  expect(resolve({ userTurnTranscriptRecorder: createRecorder() })).toBeUndefined();
});

it("asks for a transcript wherever a skipped one cannot be replaced by the recording", () => {
  const resolve = grant({ media: [clip] }, config("original"));
  const transcribe = [{ path: clip.path }];
  expect(resolve()).toMatchObject({ send: [{ path: clip.path }], transcribe });
  expect(resolve({ authProfileId: "optin:second" })).toMatchObject({ send: [], transcribe });
  expect(resolve({ modelId: "other" })).toMatchObject({ send: [], transcribe });
});

it.each([
  { name: "a quoted note", media: [{ ...clip, source: "quote" as const }] },
  { name: "an existing recording or upload", media: [{ ...clip, nativeAudio: true as const }] },
  { name: "a suppressed attachment", media: [{ ...clip, hydrationSuppressed: true }] },
  { name: "another audio format", media: [{ path: "/inbound/a.wav", contentType: "audio/wav" }] },
])("grants nothing for $name", ({ media }) => {
  expect(grant({ media })()).toBeUndefined();
});

it.each([
  { name: "marks the attachment", ctx: { media: [{ ...clip, transcribed: true }] } },
  { name: "names no attachment", ctx: { media: [clip], Transcript: "spoken words" } },
])("adds no recording in original mode when a transcript $name", ({ ctx }) => {
  expect(grant(ctx, config("original"))()).toBeUndefined();
});

it("grants nothing without the operator's model opt-in", () => {
  const cfg = config();
  delete cfg.models!.providers!.optin!.models[0]!.mediaInput;
  expect(grant({ media: [clip] }, cfg)()).toBeUndefined();
});

const approved = "https://approved.example/v1";

function approvedConfig(apiKey = "synthetic-first") {
  const cfg = config("original");
  Object.assign(cfg.models!.providers!.optin!, { baseUrl: approved, apiKey });
  return cfg;
}

type Attempt = Parameters<typeof resolveApprovedTurnAudio>[0];

const attemptModel: Attempt["model"] = {
  id: "voice",
  name: "voice",
  api: "openai-responses",
  provider: "optin",
  baseUrl: approved,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 1024,
};

/** The built-in attempt that would carry a note granted under `cfg`. */
function grantAttempt(
  cfg: OpenClawConfig,
  options: { agentDir?: string; profileId?: string } = {},
) {
  const recorder = createRecorder();
  const agentDir = options.agentDir ?? "/agent";
  grantTurnAudio(recorder, {
    cfg,
    ctx: { media: [clip] },
    agentId: "main",
    agentDir,
    provider: "optin",
    model: "voice",
    authProfileId: options.profileId,
  });
  return {
    userTurnTranscriptRecorder: recorder,
    provider: "optin",
    modelId: "voice",
    authProfileId: options.profileId,
    model: attemptModel,
    config: cfg,
    agentDir,
    resolvedApiKey: "synthetic-first",
  } satisfies Attempt;
}

async function expectOriginals(attempt: Attempt, sent: number) {
  const audio = await resolveApprovedTurnAudio(attempt, "main");
  expect(audio?.send).toHaveLength(sent);
  // A withheld original never drops the words.
  expect(audio?.transcribe).toHaveLength(1);
}

it.each<{ name: string; sent: number; change: (attempt: Attempt) => Partial<Attempt> }>([
  { name: "the accepted destination", sent: 1, change: () => ({}) },
  {
    name: "another endpoint",
    sent: 0,
    change: ({ model }) => ({ model: { ...model, baseUrl: "https://moved.example/v1" } }),
  },
  { name: "another account profile", sent: 0, change: () => ({ authProfileId: "optin:second" }) },
  {
    name: "a replaced key under the same provider name",
    sent: 0,
    change: () => ({
      config: approvedConfig("synthetic-second"),
      resolvedApiKey: "synthetic-second",
    }),
  },
  { name: "a key the attempt cannot name", sent: 0, change: () => ({ resolvedApiKey: undefined }) },
  {
    name: "a token exchanged at send time",
    sent: 0,
    change: ({ model }) => ({
      model: attachProviderRequestAuth(model, {
        version: 1,
        resolve: async () => ({ apiKey: "synthetic-first", assertCurrent: () => {} }),
      }),
    }),
  },
  {
    name: "a refreshed transport with a replacement authorization header",
    sent: 0,
    change: ({ model }) => {
      const transportConfig = approvedConfig();
      const headers = { Authorization: "Bearer synthetic-other" };
      transportConfig.models!.providers!.optin!.headers = headers;
      return { transportConfig, model: { ...model, headers } };
    },
  },
  {
    name: "a replaced authorization header",
    sent: 0,
    change: () => {
      const next = approvedConfig();
      next.models!.providers!.optin!.headers = { Authorization: "Bearer synthetic-other" };
      return { config: next };
    },
  },
])("decides whether the original leaves for $name", async ({ sent, change }) => {
  const attempt = grantAttempt(approvedConfig());
  await expectOriginals({ ...attempt, ...change(attempt) }, sent);
});

it("withholds the original when config never named the endpoint", async () => {
  const cfg = approvedConfig();
  cfg.models!.providers!.optin!.baseUrl = "";
  await expectOriginals(grantAttempt(cfg), 0);
});

it("withholds the original after a profile keeps its name and changes its key", async () => {
  await withOpenClawTestState({ label: "turn-audio-profile" }, async (state) => {
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "optin:default": { type: "api_key", provider: "optin", key: "synthetic-first" },
      },
    });
    const attempt = grantAttempt(approvedConfig(), {
      agentDir: state.agentDir(),
      profileId: "optin:default",
    });
    await expectOriginals(attempt, 1);
    await expectOriginals({ ...attempt, resolvedApiKey: "synthetic-second" }, 0);
  });
});

it.each([
  { name: "a named endpoint and key", baseUrl: approved, apiKey: "synthetic-first", skip: true },
  { name: "no configured endpoint", baseUrl: "", apiKey: "synthetic-first", skip: false },
  { name: "no resolvable credential", baseUrl: approved, apiKey: "", skip: false },
])("skips early transcription only with $name", async ({ baseUrl, apiKey, skip }) => {
  await withOpenClawTestState({ label: "turn-audio-defer" }, async (state) => {
    const file = path.join(state.root, "note.ogg");
    await fs.writeFile(file, "OggS");
    const cfg = approvedConfig(apiKey);
    Object.assign(cfg.models!.providers!.optin!, { baseUrl, agentRuntime: { id: "openclaw" } });
    await expect(
      deferTranscriptionForOriginalAudio({
        cfg,
        ctx: { media: [{ ...clip, path: file, workspaceDir: state.root }] },
        agentId: "main",
        agentDir: state.agentDir(),
        sessionKey: "agent:main:main",
        sessionEntry: undefined,
        provider: "optin",
        model: "voice",
        defaultProvider: "optin",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        opts: undefined,
      }),
    ).resolves.toBe(skip);
  });
});

// Preprocessing and queue intake run before the reply is admitted, so neither may spend a credential.
it.each([
  { name: "an expired selected", expires: -60_000, selected: true },
  { name: "an expired unselected", expires: -60_000, selected: false },
  { name: "a usable selected", expires: 3_600_000, selected: true },
])("keeps early transcription and refreshes nothing for $name OAuth profile", async (scenario) => {
  refresh.mockReset().mockImplementation(async (credential: object) => ({
    ...credential,
    expires: Date.now() + 3_600_000,
  }));
  await withOpenClawTestState({ label: "turn-audio-oauth" }, async (state) => {
    const stored = createOAuthRefreshCredential({
      provider: "optin",
      expires: Date.now() + scenario.expires,
    });
    await state.writeAuthProfiles({ version: 1, profiles: { "optin:default": stored } });
    const file = path.join(state.root, "note.ogg");
    await fs.writeFile(file, "OggS");
    const cfg = approvedConfig();
    Object.assign(cfg.models!.providers!.optin!, { agentRuntime: { id: "openclaw" } });
    const profileId = scenario.selected ? "optin:default" : undefined;
    await expect(
      deferTranscriptionForOriginalAudio({
        cfg,
        ctx: { media: [{ ...clip, path: file, workspaceDir: state.root }] },
        agentId: "main",
        agentDir: state.agentDir(),
        sessionKey: "agent:main:main",
        sessionEntry: profileId
          ? { sessionId: "s", updatedAt: 1, authProfileOverride: profileId }
          : undefined,
        provider: "optin",
        model: "voice",
        defaultProvider: "optin",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        opts: undefined,
      }),
    ).resolves.toBe(false);
    const attempt = grantAttempt(cfg, { agentDir: state.agentDir(), profileId });
    await expectOriginals({ ...attempt, resolvedApiKey: stored.access }, 0);
    expect(refresh).not.toHaveBeenCalled();
    expect(loadPersistedAuthProfileStore(state.agentDir())?.profiles["optin:default"]).toEqual(
      stored,
    );
  });
});
