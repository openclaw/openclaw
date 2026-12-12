import "./system-agent.mocks.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import type { SystemAgentChatResult } from "../../../packages/gateway-protocol/src/index.js";
import type { SystemAgentChatSession } from "./system-agent.js";
import {
  callChat,
  defaultClient,
  inferenceFallbackMocks,
  makeContext,
  transcriptStoreMocks,
  useSystemAgentGatewayTestFixture,
} from "./system-agent.test-support.js";

const { systemAgentTempDirs } = useSystemAgentGatewayTestFixture();

function writeConfig(config: unknown) {
  const dir = systemAgentTempDirs.make("openclaw-inference-down-");
  const configPath = path.join(dir, "openclaw.json");
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  const raw = JSON.stringify(config);
  fs.writeFileSync(configPath, raw);
  return { configPath, raw };
}

describe("model-free Gateway welcome", () => {
  it.each([
    ["auth", "sign-in"],
    ["rate_limit", "rate limit"],
    ["billing", "billing"],
    ["timeout", "timed out"],
    ["format", "response"],
    ["unavailable", "unavailable"],
    ["unknown", "working model"],
  ])(
    "explains %s without exposing the provider error or loading the logbook",
    async (status, reason) => {
      writeConfig({});
      inferenceFallbackMocks.verify.mockResolvedValue({
        ok: false,
        status,
        error: "Bearer fixture-secret-token at /private/fixture-home/openclaw.json",
      });
      const sessions = new Map<string, SystemAgentChatSession>();
      const result = await callChat(makeContext(sessions), { sessionId: "welcome" });
      expect(result).toMatchObject({
        ok: true,
        payload: {
          action: "none",
          optionalWelcome: false,
          reply: expect.stringContaining(reason),
          question: { options: expect.any(Array) },
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/fixture-secret|fixture-home|Bearer/);
      expect(sessions.size).toBe(0);
      expect(transcriptStoreMocks.readTranscriptTailAsync).not.toHaveBeenCalled();
      expect(transcriptStoreMocks.appendTurn).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "runs both offered buttons without a model or config changes (invalid=%s)",
    async (invalid) => {
      const { configPath, raw } = writeConfig({
        agents: { defaults: { model: "openai/synthetic-model" } },
        ...(invalid ? { gateway: { port: "invalid-port" } } : {}),
      });
      inferenceFallbackMocks.verify.mockResolvedValue({
        ok: false,
        status: "auth",
        error: "Bearer fixture-secret-token",
      });
      const sessions = new Map<string, SystemAgentChatSession>();
      const context = makeContext(sessions);
      try {
        const welcome = await callChat(context, { sessionId: "recovery" });
        expect(welcome.ok).toBe(true);
        const payload = welcome.payload as SystemAgentChatResult;
        if (invalid) {
          expect(payload.reply).toContain("configuration is invalid");
          expect(payload.reply).not.toContain("sign-in");
        }
        const question = expectDefined(payload.question, "recovery question");
        expect(question.skipAction).toBe("exit");
        const options = question.options;
        expect(options.map((option) => option.reply)).toEqual([
          "config validate",
          "config get agents.defaults.model",
        ]);
        for (const [index, option] of options.entries()) {
          const result = await callChat(context, { sessionId: "recovery", message: option.reply });
          expect(result).toMatchObject({
            ok: true,
            payload: {
              action: "none",
              reply: expect.stringContaining(
                index === 0
                  ? invalid
                    ? "Config invalid:"
                    : "Config valid:"
                  : "openai/synthetic-model",
              ),
            },
          });
        }
        expect(inferenceFallbackMocks.verify).toHaveBeenCalledOnce();
        expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
        expect(sessions.get("recovery")?.engine.getPendingOperatorProposal()).toBeNull();
        const foreign = await callChat(
          context,
          { sessionId: "recovery" },
          {
            ...defaultClient,
            authenticatedUserProfile: {
              profileId: "other-owner",
              displayName: "Other owner",
              hasAvatar: false,
              updatedAt: 1,
            },
          },
        );
        expect(foreign).toMatchObject({
          ok: false,
          error: { details: { code: "system_agent_session_invalidated" } },
        });
      } finally {
        await Promise.all([...sessions.values()].map((session) => session.engine.dispose()));
      }
    },
  );

  it("keeps an unverified caller outside the no-model welcome", async () => {
    const sessions = new Map<string, SystemAgentChatSession>();
    const result = await callChat(
      makeContext(sessions),
      { sessionId: "welcome" },
      {
        ...defaultClient,
        authenticatedGitHubIdentitySync: vi.fn(),
      },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { details: { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" } },
    });
    expect(inferenceFallbackMocks.verify).not.toHaveBeenCalled();
    expect(sessions.size).toBe(0);
  });
});
