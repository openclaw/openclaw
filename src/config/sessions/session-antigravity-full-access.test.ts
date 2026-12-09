import { expect, it } from "vitest";
import { hasAntigravitySessionFullAccess } from "./session-antigravity-full-access.js";
import type { InternalSessionEntry } from "./types.js";

const chat: InternalSessionEntry = {
  sessionId: "chat-1",
  lifecycleRevision: "lifecycle-1",
  updatedAt: 1,
  agentRuntimeOverride: "antigravity-native",
  providerOverride: "antigravity-native",
  modelOverride: "fixture-model",
  permissionMode: "full",
  antigravityFullAccessModel: "gateway-host:fixture-model",
};
const attempt = {
  target: { sessionId: chat.sessionId, expectedLifecycleRevision: chat.lifecycleRevision },
  provider: "antigravity-native",
  modelId: "fixture-model",
};

it("does not grant host Full Access from an offline runner approval", () => {
  expect(
    hasAntigravitySessionFullAccess(
      { ...chat, antigravityFullAccessModel: "fixture-model" },
      attempt,
    ),
  ).toBe(false);
});

it("accepts only the approved chat and exact Antigravity model route", () => {
  expect(hasAntigravitySessionFullAccess(chat, attempt)).toBe(true);
  for (const candidate of [
    undefined,
    { ...chat, antigravityFullAccessModel: undefined },
    { ...chat, sessionId: "fork" },
    { ...chat, lifecycleRevision: "after-reset" },
    { ...chat, agentRuntimeOverride: "codex" },
    { ...chat, providerOverride: "anthropic" },
    { ...chat, modelOverride: "another-model" },
    { ...chat, modelOverrideSource: "auto" as const },
    { ...chat, incognito: true as const },
    { ...chat, permissionMode: "guarded" as const },
  ]) {
    expect(hasAntigravitySessionFullAccess(candidate, attempt)).toBe(false);
  }
  expect(hasAntigravitySessionFullAccess(chat, { ...attempt, provider: "openai" })).toBe(false);
  expect(hasAntigravitySessionFullAccess(chat, { ...attempt, modelId: "another-model" })).toBe(
    false,
  );
});
