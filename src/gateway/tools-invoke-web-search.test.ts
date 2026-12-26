import { expect, it, vi } from "vitest";
import { createClaudeMcpCliBackend, testing } from "../agents/cli-backends.test-support.js";
import * as isolated from "../agents/isolated-completion.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as providers from "../plugins/web-search-providers.runtime.js";
import { createWebSearchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
import { withToolsInvokeTestState } from "./tools-invoke-http.test-support.js";
import { invokeGatewayTool } from "./tools-invoke-shared.js";

it("uses current search settings for each delegated Claude search", async ({ onTestFinished }) => {
  await withToolsInvokeTestState({ scenario: "minimal" }, async (state) => {
    const target = { agentId: "main", sessionKey: "agent:main:dashboard:research" };
    const entry = {
      sessionId: "research",
      updatedAt: Date.now(),
      agentRuntimeOverride: "claude-cli",
      authProfileOverride: "anthropic:research",
      authProfileOverrideSource: "user" as const,
    };
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          model: "anthropic/claude-sonnet-4-6",
          sandbox: { mode: "all" },
        },
      },
      tools: { profile: "full", sandbox: { tools: { allow: ["web_search"] } } },
    };
    const search = async (
      settings: { enabled?: boolean; provider?: string } = {},
      filters: Record<string, string> = {},
      session = target,
    ) => {
      const config = { ...cfg, tools: { ...cfg.tools, web: { search: settings } } };
      setRuntimeConfigSnapshot(config);
      return invokeGatewayTool({
        cfg: config,
        input: { ...session, name: "web_search", args: { query: "river survey", ...filters } },
        senderIsOwner: true,
        operatorScopes: ["operator.admin"],
        toolCallIdPrefix: "rpc",
      });
    };
    const url = "https://example.test/survey";
    const native = vi.spyOn(isolated, "runIsolatedCompletion").mockImplementation(async (input) => {
      input.onWebSearchResults?.([{ title: "Survey", url }]);
      return {
        provider: input.provider,
        model: input.model,
        text: "",
        owner: { kind: "cli", id: "claude-cli" },
      };
    });
    const managed = vi.fn(async () => ({ results: [] }));
    const available = vi.spyOn(providers, "resolvePluginWebSearchProviders").mockReturnValue([]);
    testing.setDepsForTest({
      resolveRuntimeCliBackends: () => [
        {
          ...createClaudeMcpCliBackend(),
          modelProvider: "anthropic",
          resolveManagedNativeTools: () => ["WebSearch"],
        },
      ],
    });
    onTestFinished(() => {
      testing.resetDepsForTest();
      native.mockRestore();
      available.mockRestore();
    });
    await replaceSessionEntry(target, entry);
    for (const objective of [undefined, "Find government sources"]) {
      await expect(search({}, objective ? { objective } : {})).resolves.toMatchObject({
        ok: true,
        result: { details: { kind: "results", provider: "claude-cli", results: [{ url }] } },
      });
      expect(native).toHaveBeenLastCalledWith(
        expect.objectContaining({
          model: "claude-sonnet-4-6",
          authProfileId: "anthropic:research",
          prompt: expect.stringMatching(/^Call WebSearch\b.*\n\{"query":"river survey"\}$/u),
        }),
      );
    }
    await expect(search({}, { freshness: "day" })).resolves.toMatchObject({
      ok: false,
      status: 400,
    });
    await replaceSessionEntry(target, { ...entry, execHost: "sandbox" });
    await expect(search()).resolves.toMatchObject({ ok: false });
    await replaceSessionEntry(target, entry);
    available.mockReturnValue([
      createWebSearchTestProvider({
        id: "brave",
        pluginId: "brave",
        getConfiguredCredentialValue: () => "test-key",
        credentialPath: "test",
        createTool: () => ({ description: "Search", parameters: {}, execute: managed }),
      }),
    ]);
    const brave = { ok: true, result: { details: { provider: "brave" } } };
    await expect(search({ provider: "brave" })).resolves.toMatchObject(brave);
    await expect(search()).resolves.toMatchObject(brave);
    await expect(search({}, { freshness: "day" })).resolves.toMatchObject(brave);
    expect(managed).toHaveBeenLastCalledWith(
      expect.objectContaining({ freshness: "day" }),
      expect.anything(),
    );
    await expect(search({ enabled: false })).resolves.toMatchObject({ ok: false });
    await replaceSessionEntry(target, { ...entry, toolOverrides: { webSearch: false } });
    await expect(search()).resolves.toMatchObject({ ok: false });
    await replaceSessionEntry(target, { ...entry, sandbox: "required" });
    await expect(search()).resolves.toMatchObject(brave);
    const child = { agentId: "main", sessionKey: "agent:main:dashboard:child" };
    await replaceSessionEntry(child, {
      ...entry,
      sessionId: "child",
      createdVia: "spawn",
      spawnedBy: target.sessionKey,
      spawnDepth: 1,
    });
    await expect(search({}, {}, child)).resolves.toMatchObject(brave);
    available.mockReturnValue([]);
    await expect(search({}, {}, child)).resolves.toMatchObject({ ok: false });
    expect(native).toHaveBeenCalledTimes(2);
    expect(managed).toHaveBeenCalledTimes(5);
  });
});
