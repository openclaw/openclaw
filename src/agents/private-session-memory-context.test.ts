import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
import { fakeSessionOwner } from "../plugins/memory-audience.test-support.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { buildAgentHookContext } from "./harness/hook-context.js";
import { resolveOpenClawPluginToolInputs } from "./openclaw-tools.plugin-context.js";

// mock-isolation: the fake session owner replaces SQLite generation facts.
vi.mock("../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } =
    await import("../plugins/memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});

async function ownerAudience(sessionKey: string, privateSession: boolean) {
  const sessionId = randomUUID();
  const entry = {
    sessionId,
    updatedAt: 1,
    chatType: "direct" as const,
    ...(privateSession ? { privateSession: true as const } : {}),
  };
  fakeSessionOwner.rows.set(sessionKey, entry);
  onTestFinished(() => {
    fakeSessionOwner.rows.delete(sessionKey);
  });
  const resolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: "main",
      sessionKey,
      sessionId,
      senderIsOwner: true,
      storePath: "/tmp/openclaw-private-context/main.sqlite",
    },
    entry,
  );
  if (resolution.status !== "granted") {
    throw new Error(resolution.reason);
  }
  onTestFinished(resolution.release);
  return resolution.audience;
}

function toolContext(memoryAudience: MemoryAudience, sessionKey: string) {
  return resolveOpenClawPluginToolInputs({
    options: { config: {}, memoryAudience, agentSessionKey: sessionKey },
    resolvedConfig: {},
  }).context;
}

it.each([
  [true, true],
  [false, undefined],
] as const)(
  "tells plugin tools and hooks a private session is private (%s)",
  async (isPrivate, expected) => {
    const sessionKey = `agent:main:direct:owner-${String(isPrivate)}`;
    const memoryAudience = await ownerAudience(sessionKey, isPrivate);
    expect(toolContext(memoryAudience, sessionKey).privateSession).toBe(expected);
    expect(buildAgentHookContext({ sessionKey, memoryAudience }).privateSession).toBe(expected);
  },
);
