import { expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as hooks from "../../plugins/hook-runner-global.js";
import type { MsgContext } from "../templating.js";
import { resolvePreprocessingReplyModels } from "./get-reply-turn-model.js";

const gemini = { provider: "google", model: "gemini-3.5-flash" };

function resolve(options: {
  cfg?: OpenClawConfig;
  entry?: Partial<SessionEntry>;
  body?: string;
  producingRunModel?: typeof gemini;
  allowed?: string;
  media?: MsgContext["media"];
  images?: boolean;
  channel?: string;
  sessionKey?: string;
}) {
  return resolvePreprocessingReplyModels({
    cfg: options.cfg ?? {},
    agentId: "main",
    producingRunModel: options.producingRunModel,
    sessionKey: options.sessionKey,
    ...(options.entry
      ? { sessionEntry: { sessionId: "s", updatedAt: 1, ...options.entry } as SessionEntry }
      : {}),
    ctx: {
      Provider: options.channel,
      CommandBody: options.body ?? "what is this?",
      commandText: options.body,
      rawText: options.body,
      media: options.media,
    },
    hasInlineImages: options.images,
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    defaultProvider: gemini.provider,
    defaultModel: gemini.model,
    ...(options.allowed
      ? {
          operatorModelPolicy: {
            models: [],
            allows: ({ model }: { model: string }) => model === options.allowed,
          },
        }
      : {}),
  });
}

it("lists the reply model with every configured fallback", () => {
  expect(resolve({})).toEqual([gemini]);
  const cfg = {
    agents: {
      defaults: { model: { primary: "google/gemini-3.5-flash", fallbacks: ["openai/gpt-4.1"] } },
    },
  };
  expect(resolve({ cfg })).toEqual([gemini, { provider: "openai", model: "gpt-4.1" }]);
});

it("uses the model saved for the session", () => {
  const entry = {
    providerOverride: "openai",
    modelOverride: "gpt-4.1",
    modelOverrideSource: "user" as const,
  };
  expect(resolve({ entry })?.[0]).toEqual({ provider: "openai", model: "gpt-4.1" });
});

it.each([
  { name: "a channel model mapping", cfg: { channels: { modelByChannel: {} } } },
  { name: "a command in the message", body: "/model openai/gpt-4.1 look" },
  { name: "a thread that may inherit its model", entry: { parentSessionKey: "agent:main:main" } },
])("does not guess with $name", (options) => {
  expect(resolve(options)).toBeUndefined();
});

it("keeps configured fallbacks for a model the user selected in chat", () => {
  const cfg = {
    agents: {
      defaults: { model: { primary: "google/gemini-3.5-flash", fallbacks: ["openai/gpt-4.1"] } },
    },
  };
  const entry = {
    providerOverride: "google",
    modelOverride: "gemini-3.5-pro",
    modelOverrideSource: "user" as const,
  };
  expect(resolve({ cfg, entry })).toContainEqual({ provider: "openai", model: "gpt-4.1" });
});

it("preserves video descriptions for a configured model-changing reset", () => {
  const cfg = { session: { resetTriggers: ["fresh"] } };
  const media = [{ path: "/tmp/clip.mp4", contentType: "video/mp4" }];
  expect(resolve({ cfg, media, body: "freshly uploaded video" })).toEqual([gemini]);
  expect(resolve({ cfg, media, body: "fresh openai/gpt-4.1 describe this" })).toBeUndefined();
});

it("preserves video descriptions when a request hook can replace video slots", () => {
  const spy = vi
    .spyOn(hooks, "hasGlobalHooks")
    .mockImplementation((name) => name === "before_model_request");
  try {
    expect(
      resolve({ media: [{ path: "/tmp/clip.mp4", contentType: "video/mp4" }] }),
    ).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it("does not guess when a hook can still change the reply model", () => {
  const spy = vi
    .spyOn(hooks, "hasGlobalHooks")
    .mockImplementation((name) => name === "before_model_resolve");
  try {
    expect(resolve({})).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it("does not guess when the sender's role forbids the reply model", () => {
  expect(resolve({ allowed: gemini.model })).toEqual([gemini]);
  expect(resolve({ allowed: "gpt-4.1" })).toBeUndefined();
});

it("does not guess when the model policy no longer allows the saved model", () => {
  const entry = {
    providerOverride: "google",
    modelOverride: "gemini-3.5-pro",
    modelOverrideSource: "user" as const,
  };
  const cfg = (allow: string[]): OpenClawConfig => ({
    agents: { defaults: { modelPolicy: { allow } } },
  });
  expect(resolve({ cfg: cfg(["google/gemini-3.5-pro"]), entry })?.[0]?.model).toBe(
    "gemini-3.5-pro",
  );
  expect(resolve({ cfg: cfg(["openai/gpt-4.1"]), entry })).toBeUndefined();
});

it("settles only messages that contain nothing but video", () => {
  const video = { path: "/tmp/clip.mp4", contentType: "video/mp4" };
  const recording = { path: "/tmp/a.wav", contentType: "audio/wav", nativeAudio: true as const };
  expect(resolve({ media: [video] })).toEqual([gemini]);
  expect(resolve({ media: [video, recording] })).toBeUndefined();
  expect(resolve({ media: [video], images: true })).toBeUndefined();
});

it("does not guess when the session uses another runtime", () => {
  expect(resolve({ entry: { agentRuntimeOverride: "google-gemini-cli" } })).toBeUndefined();
});

it("does not guess for a recovered fallback without a saved source", () => {
  const entry = {
    providerOverride: "google",
    modelOverride: "gemini-3.5-flash",
    modelOverrideFallbackOriginProvider: "openai",
    modelOverrideFallbackOriginModel: "gpt-4.1",
  };
  expect(resolve({ entry })).toBeUndefined();
});

it("ignores model mappings for another channel", () => {
  const cfg = { channels: { modelByChannel: { discord: { "*": "openai/gpt-4.1" } } } };
  expect(resolve({ cfg, channel: "telegram", entry: {} })).toEqual([gemini]);
});

it("keeps the description when a producing run model competes with a channel mapping", () => {
  const cfg = { channels: { modelByChannel: { telegram: { "*": "openai/gpt-4.1" } } } };
  expect(
    resolve({ cfg, channel: "telegram", entry: {}, producingRunModel: gemini }),
  ).toBeUndefined();
});

it("uses the applicable channel mapping unless the session overrides it", () => {
  const cfg = { channels: { modelByChannel: { telegram: { "*": "google/gemini-3.5-pro" } } } };
  const options = { cfg, channel: "telegram", entry: {} };
  expect(resolve(options)).toEqual([{ provider: "google", model: "gemini-3.5-pro" }]);
  expect(
    resolve({
      ...options,
      entry: { providerOverride: "openai", modelOverride: "gpt-4.1", modelOverrideSource: "user" },
    }),
  ).toEqual([{ provider: "openai", model: "gpt-4.1" }]);
});

it("uses the mapped non-video model even on the first turn unless selection is locked", () => {
  const cfg = { channels: { modelByChannel: { telegram: { "*": "openai/gpt-4.1" } } } };
  const first = { cfg, channel: "telegram", sessionKey: "agent:main:main" };
  expect(resolve(first)).toEqual([{ provider: "openai", model: "gpt-4.1" }]);
  expect(resolve({ ...first, entry: { modelSelectionLocked: true } })).toEqual([gemini]);
});

it("includes the inherited text primary after a mapped video model", () => {
  const cfg = {
    agents: { defaults: { model: { primary: "openai/gpt-4.1" } } },
    channels: { modelByChannel: { telegram: { "*": "google/gemini-3.5-flash" } } },
  };
  expect(resolve({ cfg, channel: "telegram", sessionKey: "agent:main:main" })).toEqual([
    gemini,
    { provider: "openai", model: "gpt-4.1" },
  ]);
});

it("does not guess when the thread key supplies a parent session", () => {
  expect(resolve({ sessionKey: "agent:main:main" })).toEqual([gemini]);
  expect(resolve({ sessionKey: "agent:main:slack:channel:c1:thread:123" })).toBeUndefined();
});
