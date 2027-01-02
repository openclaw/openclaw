import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import {
  loadTranscriptEvents,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { ManagedPluginLifecycleError } from "../../plugins/management-lifecycle-error.js";
import type { installManagedPlugin } from "../../plugins/management-mutations.js";
import type { readPluginMcpAuthStatus } from "../../plugins/mcp-auth-status.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { getPluginRegistryForContext, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
} from "../../sessions/session-controller.mailbox.js";
import { getRpcSource, isRpcSourceQueued } from "../../sessions/session-controller.rpc-sources.js";
import { useUserProfileCatalogForTest } from "../../test-utils/user-profile-catalog.js";
import { handleGatewayRequest } from "../server-methods.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import {
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { getTestPluginRegistry } from "../test-helpers.plugin-registry.js";
import { expectHistorySuccess, requestHistory } from "./chat-history-fixtures.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { pluginMutationHandlers } from "./plugins-mutations.js";
import type { RespondFn } from "./types.js";

const installedMetadata = vi.hoisted(() => vi.fn());
vi.mock("../../plugins/management-service.js", async (original) => {
  const actual = await original<typeof import("../../plugins/management-service.js")>();
  return {
    ...actual,
    resolveManagedPluginMetadata: (
      ...args: Parameters<typeof actual.resolveManagedPluginMetadata>
    ) => installedMetadata() ?? actual.resolveManagedPluginMetadata(...args),
  };
});
const providerSetup = vi.hoisted(() => vi.fn());
vi.mock("./plugin-install-provider-setup.js", async (original) => {
  const actual = await original<typeof import("./plugin-install-provider-setup.js")>();
  return {
    ...actual,
    setupInstalledProviderSlots: (...args: Parameters<typeof actual.setupInstalledProviderSlots>) =>
      providerSetup(...args) ?? actual.setupInstalledProviderSlots(...args),
  };
});
const install = vi.hoisted(() => vi.fn<typeof installManagedPlugin>());
const readMcpStatus = vi.hoisted(() => vi.fn<typeof readPluginMcpAuthStatus>());
vi.mock("../../plugins/mcp-auth-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/mcp-auth-status.js")>()),
  readPluginMcpAuthStatus: readMcpStatus,
}));
vi.mock("../../plugins/management-mutations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-mutations.js")>()),
  installManagedPlugin: install,
}));
installGatewayTestHooks();
const prepareProfiles = useUserProfileCatalogForTest();
const createFixture = useBrowserFollowupFixture();
type Fixture = Awaited<ReturnType<typeof createFixture>>;
const application = {
  operationId: "install-one",
  generation: 2,
  pluginIds: ["workboard"],
  selectedEntries: { workboard: "/fixture/workboard/index.js" },
};
const firstInstall = {
  config: {},
  reason: "install" as const,
  pluginIds: ["workboard"],
  newInstall: true as const,
};
const plugin = {
  id: "workboard",
  name: "Workboard",
  installed: true,
  enabled: true,
  state: "enabled" as const,
};
const note =
  "The plugin Workboard (workboard) was just installed from the card in this chat and is now enabled.";
beforeEach(async () => {
  await prepareProfiles();
  readMcpStatus.mockReset().mockResolvedValue(undefined);
  installedMetadata.mockReset();
  providerSetup.mockReset();
  install.mockReset().mockImplementation(async ({ applyRuntime }) => ({
    plugin,
    application: await applyRuntime!(firstInstall),
  }));
});
async function requestCard(
  f: Fixture,
  method: "plugins.install" | "mcp.authLogin",
  params: Record<string, string>,
  client = f.client,
) {
  const respond = vi.fn<RespondFn>();
  f.context.applyPluginLifecycleChange ??= async () => application;
  await handleGatewayRequest({
    req: { type: "req", id: "card-click", method, params },
    context: f.context,
    client,
    respond,
    isWebchatConnect: () => true,
    extraHandlers: pluginMutationHandlers,
  });
  return respond.mock.calls[0];
}

function requestInstall(f: Fixture, sessionKey?: string, agentId?: string, client = f.client) {
  return requestCard(
    f,
    "plugins.install",
    {
      source: "clawhub",
      packageName: "@fixture/workboard",
      ...(sessionKey ? { sessionKey } : {}),
      ...(agentId ? { agentId } : {}),
    },
    client,
  );
}

async function seedGlobalConversations(f: Fixture) {
  const template = path.join(path.dirname(f.scope.storePath), "{agentId}", "sessions.json");
  testState.sessionStorePath = template;
  testState.sessionConfig = { scope: "global" };
  testState.agentsConfig = { ownership: "explicit", entries: { main: {}, research: {} } };
  testState.agentConfig = { systemAgent: { agentId: "main" } };
  const row = (agentId: string) => ({
    sessionKey: "global",
    agentId,
    sessionId: `${agentId}-global`,
    storePath: template.replace("{agentId}", agentId),
  });
  const targets = { main: row("main"), research: row("research") };
  for (const target of Object.values(targets)) {
    await writeSessionStore({
      ...target,
      entries: { global: { sessionId: target.sessionId, updatedAt: Date.now() } },
    });
  }
  return targets;
}

describe("plugin install from a chat card", () => {
  it("continues once and shows only the reply live and after reloading history", async ({
    signal,
  }) => {
    await using f = await createFixture({ active: false, preserveContent: true });
    const original = getTestPluginRegistry();
    const tool = {
      pluginId: plugin.id,
      source: application.selectedEntries.workboard,
      names: ["workboard_connect"],
      optional: false,
      factory: () => null,
    };
    const installed = { ...original, tools: [...original.tools, tool] };
    f.context.applyPluginLifecycleChange = async () => {
      setActivePluginRegistry(installed);
      return application;
    };
    const model = createDeferred();
    const received = createDeferred<string>();
    const answer = "I can now help you connect your account.";
    let seenTools: string[] | undefined;
    let receivedInput: unknown;
    dispatchInboundMessageMock.mockImplementation(async (params: unknown) => {
      const { ctx, dispatcher, replyOptions } = params as Parameters<
        typeof dispatchInboundMessage
      >[0];
      const recorder = replyOptions?.userTurnTranscriptRecorder;
      const input = await recorder?.resolveMessage();
      receivedInput = input;
      seenTools = getPluginRegistryForContext()?.tools.flatMap((entry) => entry.names);
      await recorder?.persistApproved();
      received.resolve(String(ctx.Body));
      await model.promise;
      dispatcher.sendFinalReply({ text: answer });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      return { queuedFinal: true, counts: { final: 1, block: 0, tool: 0 } };
    });
    try {
      expect(await requestInstall(f, f.scope.sessionKey)).toMatchObject([
        true,
        { plugin },
        undefined,
      ]);
      const instructions = await withinTest(received.promise, signal);
      expect(instructions).toContain(note);
      expect(instructions).toContain(
        "If the user only picked the plugin, suggest two or three concise actions",
      );
      expect(instructions).toContain(
        "tool descriptions available for this plugin in the current connection",
      );
      expect(instructions).toContain(
        "Keep suggestions hypothetical and use only those descriptions",
      );
      expect(instructions).toContain(
        "If the user asked for a specific task that needs this plugin",
      );
      expect(receivedInput).toMatchObject({ role: "user", display: false });
      expect(seenTools).toContain("workboard_connect");
      expect(await requestInstall(f, f.scope.sessionKey)).toMatchObject([
        true,
        { plugin },
        undefined,
      ]);
    } finally {
      model.resolve();
      await f.finishDispatch();
      setActivePluginRegistry(original);
    }
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    const live = JSON.stringify(vi.mocked(f.context.broadcast).mock.calls);
    expect(live).toContain(answer);
    expect(live).not.toContain(note);
    const history = expectHistorySuccess(
      await requestHistory(
        "chat.history",
        { sessionKey: f.scope.sessionKey },
        await createHistoryReadContext(),
        f.client,
      ),
    );
    expect(JSON.stringify(history.messages)).toContain(answer);
    expect(JSON.stringify(history.messages)).not.toContain(note);
  });

  it("continues only in the selected agent's global conversation", async ({ signal }) => {
    await using f = await createFixture({ active: false });
    const targets = await seedGlobalConversations(f);
    const receipt = await requestInstall(f, "global", "research");
    expect(receipt).toMatchObject([true, { plugin }, undefined]);
    const recorder = await withinTest(f.dispatchedRecorder, signal);
    expect(dispatchInboundMessageMock.mock.calls[0]?.[0]).toMatchObject({
      ctx: { AgentId: "research", SessionKey: "global" },
    });
    await recorder.persistApproved();
    expect(JSON.stringify(await loadTranscriptEvents(targets.research))).toContain(note);
    expect(JSON.stringify(await loadTranscriptEvents(targets.main))).not.toContain(note);
  });

  it("keeps the install receipt without a turn if MCP sign-in is pending or cannot be inspected", async () => {
    await using f = await createFixture({ active: false });
    readMcpStatus.mockResolvedValueOnce([
      { serverName: "available", state: "authorized" },
      { serverName: plugin.id, state: "requires-authorization" },
    ]);
    expect((await requestInstall(f, f.scope.sessionKey))?.[0]).toBe(true);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    readMcpStatus.mockRejectedValueOnce(new Error("Sign-in store unavailable"));
    expect((await requestInstall(f, f.scope.sessionKey))?.[0]).toBe(true);
    expect(f.context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("Sign-in store unavailable"),
    );
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  });

  it("waits behind an active turn without dropping or displaying the note", async ({ signal }) => {
    await using f = await createFixture({ active: true, preserveContent: true });
    const offered = createDeferred();
    let body: string | undefined;
    let mode: string | undefined;
    let queued = false;
    dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
      const { ctx, replyOptions } = raw as Parameters<typeof dispatchInboundMessage>[0];
      const source = replyOptions?.runId && getRpcSource(replyOptions.runId);
      if (!source) {
        throw new Error("Expected admitted input to own a mailbox source");
      }
      mode = replyOptions?.queueModeOverride;
      queued = isRpcSourceQueued(source);
      const turn = claimSessionControllerTask(source.input, () => {
        body = String(ctx.Body);
      });
      offered.resolve();
      const claim = await turn;
      try {
        await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      } finally {
        releaseSessionControllerClaim(claim);
      }
      return {};
    });
    try {
      expect((await requestInstall(f, f.scope.sessionKey))?.[0]).toBe(true);
      await withinTest(offered.promise, signal);
      expect(mode).toBe("followup");
      expect(queued).toBe(true);
      expect(body).toBeUndefined();
      expect(f.readTranscript()).toEqual(f.activeTranscript);
    } finally {
      await f.finishDispatch();
    }
    expect(body).toContain(note);
    expect(JSON.stringify(vi.mocked(f.context.broadcast).mock.calls)).not.toContain(note);
  });

  it("preserves the install receipt if the admitted session was replaced during install", async () => {
    await using f = await createFixture({ active: false });
    f.context.applyPluginLifecycleChange = async () => {
      replaceSessionEntrySync(f.scope, { sessionId: "replacement", updatedAt: Date.now() });
      return application;
    };
    expect(await requestInstall(f, f.scope.sessionKey)).toMatchObject([
      true,
      { plugin },
      undefined,
    ]);
    await f.finishDispatch();
    expect(f.context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not start post-install chat"),
    );
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  });

  it("continues after an enabled provider stays unloaded without changing a default it cannot serve", async () => {
    await using f = await createFixture({ active: false });
    installedMetadata.mockReturnValueOnce(
      createPluginMetadataSnapshotFixture({
        plugins: [
          { id: plugin.id, origin: "global", contracts: { videoGenerationProviders: ["film"] } },
        ],
      }),
    );
    const config = {
      ...f.context.getRuntimeConfig(),
      plugins: { entries: { [plugin.id]: { enabled: true } } },
      agents: { defaults: { mediaModels: { video: "studio/current" } } },
    };
    f.context.getRuntimeConfig = () => config;
    f.context.applyPluginLifecycleChange = async () => ({ ...application, selectedEntries: {} });
    expect((await requestInstall(f, f.scope.sessionKey))?.[0]).toBe(true);
    await f.finishDispatch();
    const text = (
      dispatchInboundMessageMock.mock.calls[0]?.[0] as
        | Parameters<typeof dispatchInboundMessage>[0]
        | undefined
    )?.ctx.Body;
    expect(text).toContain(
      "video_generate provider film needs setup before it can be the default. agents.defaults.mediaModels.video is unchanged.",
    );
    expect(text).toContain("that you can switch any of them back if they ask");
    expect(text).toContain("The plugin was not loaded when installation finished");
    expect(text).toContain("Report its other tools as unavailable in this conversation");
  });

  it("sets provider defaults for every plugin in an install outside chat and reports them in the receipt instead", async () => {
    await using f = await createFixture({ active: false });
    const change = "Web search now uses Example Search (example).";
    const child = "workboard-search";
    installedMetadata.mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: [
          { id: plugin.id, origin: "global" },
          { id: child, origin: "global", contracts: { webSearchProviders: ["example"] } },
        ],
      }),
    );
    const config = {
      ...f.context.getRuntimeConfig(),
      plugins: { entries: { [child]: { enabled: true } } },
    };
    f.context.getRuntimeConfig = () => config;
    install.mockImplementation(async ({ applyRuntime }) => ({
      plugin,
      application: await applyRuntime!({ ...firstInstall, pluginIds: [plugin.id, child] }),
    }));
    providerSetup.mockResolvedValue({ hints: [change], notices: [change] });
    expect(await requestInstall(f)).toMatchObject([
      true,
      { plugin, warnings: [change] },
      undefined,
    ]);
    expect(providerSetup.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      [undefined, [child]],
    ]);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    const receipt = await requestInstall(f, f.scope.sessionKey);
    await f.finishDispatch();
    expect(receipt?.[0]).toBe(true);
    expect(receipt?.[1]).not.toHaveProperty("warnings");
    expect(
      (
        dispatchInboundMessageMock.mock.calls[0]?.[0] as
          | Parameters<typeof dispatchInboundMessage>[0]
          | undefined
      )?.ctx.Body,
    ).toContain(change);
  });

  it("says the plugin installed and the newer setting was kept if a provider setting changed during install", async () => {
    await using f = await createFixture({ active: false });
    installedMetadata.mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: [
          { id: plugin.id, origin: "global", contracts: { webSearchProviders: ["example"] } },
        ],
      }),
    );
    providerSetup.mockRejectedValue(new Error("Provider settings changed during installation."));
    expect(await requestInstall(f)).toMatchObject([
      true,
      {
        plugin,
        warnings: [
          "The plugin is installed. Its tool defaults were not applied because a provider setting changed during the install, and that newer setting was kept. To use this plugin for a tool, choose it in Settings.",
        ],
      },
      undefined,
    ]);
  });

  it("does not continue an ordinary plugin without a new, enabled, loaded install and an existing target", async () => {
    await using f = await createFixture({ active: false });
    const key = f.scope.sessionKey;
    expect((await requestInstall(f))?.[0]).toBe(true);
    expect((await requestInstall(f, "agent:main:missing"))?.[0]).toBe(true);
    install.mockResolvedValueOnce({ plugin, application });
    expect((await requestInstall(f, key))?.[0]).toBe(true);
    for (const state of ["already-installed", "disabled", "unloaded", "restart"]) {
      f.context.applyPluginLifecycleChange = async () =>
        state === "unloaded"
          ? { ...application, selectedEntries: {} }
          : { ...application, restartRequired: state === "restart" };
      install.mockImplementationOnce(async ({ applyRuntime }) => ({
        plugin: state === "disabled" ? { ...plugin, enabled: false, state: "disabled" } : plugin,
        application: await applyRuntime!(
          state === "already-installed"
            ? { config: {}, reason: "install", pluginIds: [plugin.id] }
            : firstInstall,
        ),
      }));
      expect((await requestInstall(f, key))?.[0]).toBe(true);
    }
    for (const failure of [
      new Error("Install failed"),
      new ManagedPluginLifecycleError("Policy review required", {
        installPolicyWarning: {
          targetType: "plugin",
          targetName: plugin.id,
          requestMode: "install",
          reason: "Review required",
          findings: [],
        },
      }),
    ]) {
      install.mockRejectedValueOnce(failure);
      expect((await requestInstall(f, key))?.[0]).toBe(false);
    }
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  });

  it("refuses card actions targeting an agent outside the admin's named role", async () => {
    await using f = await createFixture({ active: false });
    await seedGlobalConversations(f);
    const admin = roleClient("write", "card-installer");
    admin.connect.scopes = ["operator.admin"];
    const roles = rolePolicyConfig(["main"]);
    roles.gateway!.roles!.definitions!.write!.scopes.push("operator.admin");
    const cfg = { ...f.context.getRuntimeConfig(), ...roles };
    f.context.getRuntimeConfig = () => cfg;
    expect(await requestInstall(f, f.scope.sessionKey, "research", admin)).toMatchObject([
      false,
      undefined,
      {
        code: "INVALID_REQUEST",
        message: 'agent "research" does not match session key agent "main"',
      },
    ]);
    expect(await requestInstall(f, "global", "research", admin)).toMatchObject([
      false,
      undefined,
      { code: "FORBIDDEN", message: expect.stringContaining("agent") },
    ]);
    expect(
      await requestCard(
        f,
        "mcp.authLogin",
        {
          serverName: "docs",
          sessionId: "card-sign-in",
          sessionKey: "global",
          agentId: "research",
        },
        admin,
      ),
    ).toMatchObject([
      false,
      undefined,
      { code: "FORBIDDEN", message: expect.stringContaining("agent") },
    ]);
    expect(install).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  });
});
