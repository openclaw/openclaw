import type { AgentMessage } from "@openclaw/agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readCompactionTranscriptBytes } from "./compaction-transcript-bytes.js";

const state = vi.hoisted(() => ({
  rawBytes: 20_000,
  messages: [] as AgentMessage[],
  model: {
    id: "claude-opus-4-8",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  },
}));

vi.mock("../gateway/session-transcript-readers.js", () => ({
  readSessionTranscriptAccountingAsync: async () => ({ byteSize: state.rawBytes }),
}));
vi.mock("./auth-profiles.js", () => ({
  getPreparedRuntimeAuthProfileStoreSnapshot: () => ({}),
}));
vi.mock("./embedded-agent-runner/model.configured-overrides.js", () => ({
  applyConfiguredProviderOverrides: () => state.model,
  resolveConfiguredProviderConfig: () => undefined,
}));
vi.mock("./embedded-agent-runner/model.static-catalog.js", () => ({
  resolveBundledStaticCatalogModel: () => state.model,
}));
vi.mock("./embedded-agent-runner/run/session-context-limits.js", () => ({
  resolveEmbeddedSessionContextLimits: () => ({}),
}));
vi.mock("./runtime-plan/prepare-auth.js", () => ({
  prepareAgentRuntimeAuth: () => {
    throw new Error("The prepared auth plan must remain the accounting authority");
  },
}));
vi.mock("./sessions/session-manager.js", () => ({
  SessionManager: {
    openModelContextAsync: async () => ({
      buildSessionContext: () => ({ messages: state.messages }),
    }),
  },
}));

const content = "legacy runtime fact ".repeat(600);
const target = {
  agentId: "main",
  sessionId: "legacy-byte-accounting",
  sessionKey: "agent:main:legacy-byte-accounting",
  storePath: "/unused/agent.sqlite",
};

function pressure(selectedAuthMode: string | undefined) {
  return readCompactionTranscriptBytes({
    target,
    rawBytes: undefined,
    maxBytes: 10_000,
    runtime: {
      provider: "anthropic",
      model: state.model.id,
      workspaceDir: "/unused/workspace",
      runtimeAuthPlan: {
        providerForAuth: "anthropic",
        authProfileProviderForAuth: "anthropic",
        selectedAuthMode,
      },
    },
  });
}

beforeEach(() => {
  state.model.api = "anthropic-messages";
  state.model.baseUrl = "https://api.anthropic.com";
  state.messages = [
    { role: "user", content: "original request", timestamp: 1 },
    {
      role: "custom",
      customType: "openclaw.system-update",
      content,
      display: false,
      details: { kind: "runtime-context", turnScoped: true, replay: "append" },
      timestamp: 2,
    },
    { role: "user", content: "next request", timestamp: 3 },
  ];
});

describe("legacy native clear-at compaction pressure", () => {
  it("does not compact early for a cleared legacy body, without changing saved replay or raw bytes", async () => {
    const saved = JSON.stringify(state.messages);
    const clearedBytes = Buffer.byteLength(JSON.stringify(content), "utf8") - 2;
    const effective = await pressure("api-key");
    expect(effective).toBe(state.rawBytes - clearedBytes);
    expect(effective).toBeLessThan(10_000);
    expect(state.rawBytes).toBe(20_000);
    expect(JSON.stringify(state.messages)).toBe(saved);
  });

  it.each(["oauth", "token", undefined])(
    "keeps the full legacy body charged when native auth is not proven (%s)",
    async (mode) => {
      expect(await pressure(mode)).toBe(state.rawBytes);
    },
  );

  it.each([
    { api: "anthropic-messages", baseUrl: "https://proxy.example/anthropic" },
    { api: "openai-responses", baseUrl: "https://api.anthropic.com" },
  ])("charges a legacy body on a nonnative wire route: $api $baseUrl", async (route) => {
    Object.assign(state.model, route);
    expect(await pressure("api-key")).toBe(state.rawBytes);
  });

  it.each([
    { customType: "openclaw.system-update", turnScoped: false, kind: "runtime-context" },
    { customType: "openclaw.runtime-context", turnScoped: true, kind: "runtime-context" },
    { customType: "openclaw.system-update", turnScoped: true, kind: "prompt-update" },
  ])("fully charges current or nonruntime rows: $customType $turnScoped $kind", async (row) => {
    state.messages[1] = {
      ...state.messages[1]!,
      role: "custom",
      customType: row.customType,
      content,
      display: false,
      details: { kind: row.kind, turnScoped: row.turnScoped },
      timestamp: 2,
    };
    expect(await pressure("api-key")).toBe(state.rawBytes);
  });

  it("charges the latest legacy body until a later user-role boundary actually clears it", async () => {
    state.messages.pop();
    expect(await pressure("api-key")).toBe(state.rawBytes);
  });
});
