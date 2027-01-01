import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  prepareChatAccountSelection,
  resolveChatAccountSelection,
} from "./chat-account-selection.js";

const statusAuth = vi.hoisted(() => ({
  resolveClaudeCliStatusAuth: vi.fn(),
}));
vi.mock("../../status/status-model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../status/status-model-auth.js")>()),
  resolveClaudeCliStatusAuth: statusAuth.resolveClaudeCliStatusAuth,
}));

describe("resolveChatAccountSelection", () => {
  it.each(["\ud83e", "\udd16"])("repairs a shared label ending in %j", (surrogate) => {
    const prefix = "x".repeat(255);
    const selection = resolveChatAccountSelection({
      authStore: {
        version: 1,
        profiles: {
          shared: {
            type: "token",
            provider: "example",
            token: "fixture-token",
            displayName: `${prefix}${surrogate}`,
          },
        },
      },
      sessionEntry: { authProfileOverride: "shared" },
    });

    expect(selection.label).toBe(`${prefix}\ufffd`);
  });

  it.each([255, 254])("keeps shared labels complete after %i ASCII units", (length) => {
    const prefix = "x".repeat(length);
    const selection = resolveChatAccountSelection({
      authStore: {
        version: 1,
        profiles: {
          shared: {
            type: "token",
            provider: "example",
            token: "fixture-token",
            displayName: `${prefix}🤖`,
          },
        },
      },
      sessionEntry: { authProfileOverride: "shared" },
    });

    expect(selection.label).toBe(length === 254 ? `${prefix}🤖` : prefix);
  });

  it.each([
    [undefined, ["OpenRouter 1", "OpenRouter 2"]],
    ["Work", ["Work", "OpenRouter"]],
  ])("tells two OpenRouter sign-ins apart when the first is named %s", (displayName, labels) => {
    const signIn = (userId: string) => ({
      type: "api_key" as const,
      provider: "openrouter",
      key: "synthetic-key",
      displayName: `OpenRouter ${userId}`,
      metadata: { authFlow: "oauth-pkce", userId },
    });
    const authStore = {
      version: 1,
      profiles: { first: signIn("user_a"), second: signIn("user_b") },
    };
    const cfg = {
      auth: {
        profiles: { first: { provider: "openrouter", mode: "api_key" as const, displayName } },
      },
    };
    expect(
      ["first", "second"].map(
        (authProfileOverride) =>
          resolveChatAccountSelection({ cfg, authStore, sessionEntry: { authProfileOverride } })
            .label,
      ),
    ).toEqual(labels);
  });

  it("keeps personal owner labels valid at the UTF-16 limit", () => {
    const prefix = "x".repeat(255);
    const selection = resolveChatAccountSelection({
      authStore: { version: 1, profiles: {} },
      ownerDisplayName: `${prefix}🤖`,
      sessionEntry: {
        authProfileOverride:
          "personal:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222",
      },
    });

    expect(selection.label).toBe(prefix);
  });

  it.each(["\ud83e", "\udd16"])("repairs an owner label ending in %j", (surrogate) => {
    const prefix = "x".repeat(255);
    const selection = resolveChatAccountSelection({
      authStore: { version: 1, profiles: {} },
      ownerDisplayName: `${prefix}${surrogate}`,
      sessionEntry: {
        authProfileOverride:
          "personal:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222",
      },
    });

    expect(selection.label).toBe(`${prefix}\ufffd`);
  });
});

describe("prepareChatAccountSelection native Claude login", () => {
  const claudeCliConfig = (extra: Partial<OpenClawConfig> = {}): OpenClawConfig => ({
    agents: {
      defaults: {
        model: "anthropic/claude-opus-5-6",
        models: { "anthropic/claude-opus-5-6": { agentRuntime: { id: "claude-cli" } } },
      },
    },
    ...extra,
  });
  const agent = { agentId: "main", agentDir: "/tmp/agent" };
  const emptyStore = { version: 1, profiles: {} };

  beforeEach(() => {
    statusAuth.resolveClaudeCliStatusAuth.mockReset();
    statusAuth.resolveClaudeCliStatusAuth.mockResolvedValue({
      authLabel: "native (claude-cli)",
      authProfileId: "anthropic:claude-cli",
    });
  });

  it("names the native login when the chat can only run on it", async () => {
    const read = await prepareChatAccountSelection({
      cfg: claudeCliConfig(),
      authStore: emptyStore,
      sessionEntry: {},
      agent,
    });
    expect(read()).toEqual({
      kind: "native",
      label: "Claude Code sign-in",
      authProfileId: "anthropic:claude-cli",
    });
    expect(statusAuth.resolveClaudeCliStatusAuth).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main", agentDir: "/tmp/agent", authStore: emptyStore }),
      "anthropic",
      "claude-opus-5-6",
    );
  });

  it.each([
    ["the session runs on a paired node", { execHost: "node" }, claudeCliConfig(), emptyStore],
    [
      "a skill sets its own Claude configuration directory",
      {},
      claudeCliConfig({
        skills: { entries: { work: { env: { " CLAUDE_CONFIG_DIR ": "/srv/claude-work" } } } },
      }),
      emptyStore,
    ],
    [
      "a saved Anthropic account exists",
      {},
      claudeCliConfig(),
      {
        version: 1,
        profiles: {
          "anthropic:work": { type: "token" as const, provider: "anthropic", token: "fixture" },
        },
      },
    ],
    ["the chat does not use Claude CLI", {}, {}, emptyStore],
  ])("stays automatic when %s", async (_case, sessionEntry, cfg, authStore) => {
    const read = await prepareChatAccountSelection({ cfg, authStore, sessionEntry, agent });
    expect(read()).toEqual({ kind: "automatic", label: "Automatic account selection" });
  });

  it("stays automatic when the Gateway sets its own Claude secure-storage directory", async () => {
    vi.stubEnv("CLAUDE_SECURESTORAGE_CONFIG_DIR", " /home/me/.claude ");
    try {
      const read = await prepareChatAccountSelection({
        cfg: claudeCliConfig(),
        authStore: emptyStore,
        sessionEntry: {},
        agent,
      });
      expect(read()).toEqual({ kind: "automatic", label: "Automatic account selection" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stays automatic when the /status lookup selects a saved account", async () => {
    statusAuth.resolveClaudeCliStatusAuth.mockResolvedValue({
      authLabel: "token (work)",
      authProfileId: "anthropic:work",
    });
    const read = await prepareChatAccountSelection({
      cfg: claudeCliConfig(),
      authStore: emptyStore,
      sessionEntry: {},
      agent,
    });
    expect(read()).toEqual({ kind: "automatic", label: "Automatic account selection" });
  });
});
