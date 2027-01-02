import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { RealtimeVoiceSelectionHandle } from "openclaw/plugin-sdk/realtime-voice";
import { beforeEach, describe, expect, it, vi } from "vitest";

type MockIngressInput = {
  accountId?: string;
  message?: string;
  sessionKey?: string;
  runId?: string;
  runContext?: {
    channelContext?: { chat?: { voiceChannelId?: string } };
    senderId?: string;
    senderName?: string;
    senderUsername?: string;
    groupId?: string;
    groupSpace?: string;
    groupChannel?: string;
  };
};

const mocks = vi.hoisted(() => ({
  agentContext:
    vi.fn<
      typeof import("openclaw/plugin-sdk/realtime-bootstrap-context").resolveRealtimeVoiceAgentContextInstructions
    >(),
  agentCommandFromIngress: vi.fn(async (_input: MockIngressInput) => ({
    payloads: [{ text: "spoken" }],
  })),
}));

vi.mock("openclaw/plugin-sdk/realtime-bootstrap-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/realtime-bootstrap-context")>()),
  resolveRealtimeVoiceAgentContextInstructions: mocks.agentContext,
}));

vi.mock("../runtime.js", () => ({
  getDiscordRuntime: () => ({
    agent: { runCommandFromIngress: mocks.agentCommandFromIngress },
  }),
}));

import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import { resolveDiscordVoiceRealtimeAgentContext, runDiscordVoiceAgentTurn } from "./ingress.js";

describe("Discord realtime agent context", () => {
  beforeEach(() => {
    mocks.agentContext.mockReset().mockResolvedValue("Agent context: modern host instructions.");
  });

  const resolveContext = (files?: readonly []) =>
    resolveDiscordVoiceRealtimeAgentContext({
      entry: { route: { agentId: "main", sessionKey: "agent:main:discord:voice:room" } },
      cfg: {},
      discordConfig: {
        voice: { realtime: { bootstrapContextFiles: files ? [...files] : undefined } },
      },
    });

  it("uses the modern composer even with an empty profile selection", async () => {
    await expect(resolveContext([])).resolves.toBe("Agent context: modern host instructions.");
    expect(mocks.agentContext).toHaveBeenCalledWith({
      config: {},
      agentId: "main",
      sessionKey: "agent:main:discord:voice:room",
      files: [],
      warn: expect.any(Function),
    });
  });

  it("propagates modern composer failures without switching context owners", async () => {
    const error = new Error("modern context failed");
    mocks.agentContext.mockRejectedValueOnce(error);
    await expect(resolveContext()).rejects.toBe(error);
  });
});

describe("Discord voice ingress execution correlation", () => {
  beforeEach(() => mocks.agentCommandFromIngress.mockClear());
  function fixture(senderIsOwner = false) {
    const entry = {
      guildId: "guild-1",
      channelId: "channel-1",
      agentSessionContext: {
        groupId: "channel-1",
        groupSpace: "guild-1",
        groupChannel: "#lounge",
      },
      captureOnly: false,
      sessionLifecycle: { status: "active" },
      route: { agentId: "main", sessionKey: "agent:main:discord:channel:channel-1" },
    };
    return {
      entry,
      run: (overrides: Partial<Parameters<typeof runDiscordVoiceAgentTurn>[0]> = {}) =>
        runDiscordVoiceAgentTurn({
          entry: entry as never,
          accountId: "work",
          userId: senderIsOwner ? "owner" : "guest",
          message: "Change your voice",
          discordConfig: {},
          runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
          context: {
            senderIsOwner,
            speakerLabel: senderIsOwner ? "Owner" : "Guest",
            session: entry as never,
          },
          ...overrides,
        }),
    };
  }

  it.each([
    { owner: true, fail: false },
    { owner: false, fail: true },
  ])("binds until turn ends ($owner/$fail)", async ({ owner, fail }) => {
    const release = vi.fn();
    const bindRun = vi.fn(() => release);
    const { run } = fixture(owner);
    mocks.agentCommandFromIngress.mockImplementationOnce(async (input) => {
      expect(bindRun).toHaveBeenCalledWith(expect.objectContaining({ runId: input.runId }));
      expect(input.runId).toEqual(expect.any(String));
      expect(input.runContext?.senderId).toBe(owner ? "owner" : "guest");
      expect(input).not.toHaveProperty("senderIsOwner");
      expect(release).not.toHaveBeenCalled();
      if (fail) {
        throw new Error("Agent turn failed");
      }
      return { payloads: [{ text: "Voice changed." }] };
    });
    const turn = run({ voiceSelection: { bindRun, unregister: vi.fn() } });
    if (fail) {
      await expect(turn).rejects.toThrow("Agent turn failed");
    } else {
      await expect(turn).resolves.toBe("Voice changed.");
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["policy", "call", "abort"] as const)(
    "revokes a non-owner voice binding when %s authority ends during the turn",
    async (revoked) => {
      const release = vi.fn();
      const bindRun = vi.fn<RealtimeVoiceSelectionHandle["bindRun"]>(() => release);
      const cancellation = new AbortController();
      let current = true;
      const { entry, run } = fixture();
      mocks.agentCommandFromIngress.mockImplementationOnce(async () => {
        expect(bindRun).toHaveBeenCalledOnce();
        const binding = bindRun.mock.calls[0]![0];
        expect(binding.assertCurrent).not.toThrow();
        if (revoked === "policy") {
          current = false;
        } else if (revoked === "call") {
          entry.sessionLifecycle.status = "stopped";
        } else {
          cancellation.abort(new Error("Voice turn cancelled"));
        }
        expect(binding.assertCurrent).toThrow(
          revoked === "abort" ? "Voice turn cancelled" : "Discord voice access is no longer valid",
        );
        return { payloads: [{ text: "Voice change unavailable." }] };
      });
      await run({
        context: {
          senderIsOwner: false,
          speakerLabel: "Guest",
          session: entry as never,
          isCurrent: () => current,
        },
        voiceSelection: { bindRun, unregister: vi.fn() },
        signal: cancellation.signal,
      });
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("admits sequential batch voice turns without inventing a public run id", async () => {
    const { run } = fixture();
    await run({ message: "first turn" });
    await run({ message: "second turn" });

    const inputs = mocks.agentCommandFromIngress.mock.calls.map(([input]) => input);
    expect(inputs).toMatchObject(
      ["first turn", "second turn"].map((message) => ({
        message,
        sessionKey: "agent:main:discord:channel:channel-1",
        accountId: "work",
      })),
    );
    for (const input of inputs) {
      expect(input).not.toHaveProperty("runId");
    }
  });

  it.each(["guild", "channel", "id", "name", "username", "allowed"] as const)(
    "applies the routed conversation's %s tool policy",
    async (kind) => {
      const deny = { deny: ["exec"] };
      const cfg: OpenClawConfig = {
        channels: {
          discord: {
            guilds: {
              "guild-1": { tools: { allow: ["exec"] } },
              "guild-2": {
                ...(kind === "guild" ? { tools: deny } : {}),
                ...(kind === "channel" ? { channels: { target: { tools: deny } } } : {}),
                ...(kind === "id" ? { toolsBySender: { "id:guest": deny } } : {}),
                ...(kind === "name" ? { toolsBySender: { "name:Guest Name": deny } } : {}),
                ...(kind === "username" ? { toolsBySender: { "username:guest-user": deny } } : {}),
              },
            },
          },
        },
      };
      const { entry, run } = fixture();
      entry.route.sessionKey = "agent:main:discord:channel:target-id";
      entry.agentSessionContext = {
        groupId: "target-id",
        groupSpace: "guild-2",
        groupChannel: "#target",
      };
      mocks.agentCommandFromIngress.mockImplementationOnce(async (input) => {
        expect(input.runContext?.channelContext?.chat).toEqual({ voiceChannelId: entry.channelId });
        const policy = resolveDiscordGroupToolPolicy({ cfg, ...input.runContext });
        return { payloads: [{ text: policy?.deny?.includes("exec") ? "denied" : "allowed" }] };
      });
      await expect(
        run({
          context: {
            senderIsOwner: false,
            speakerLabel: "Source nickname",
            session: entry as never,
            senderName: "Guest Name",
            senderUsername: "guest-user",
          },
        }),
      ).resolves.toBe(kind === "allowed" ? "allowed" : "denied");
    },
  );

  it.each([
    { state: "stopped", captureOnly: false },
    { state: "active", captureOnly: true },
  ] as const)("rejects $state/$captureOnly ingress", async ({ state, captureOnly }) => {
    const { entry, run } = fixture();
    entry.captureOnly = captureOnly;
    entry.sessionLifecycle.status = state;
    await expect(run()).resolves.toBeNull();
    expect(mocks.agentCommandFromIngress).not.toHaveBeenCalled();
  });
});
