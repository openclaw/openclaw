import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { handleShellMetadataEvent } from "../../app/app-shell-metadata.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { t } from "../../i18n/index.ts";
import {
  invalidateChatMetadataForSessionEvent,
  invalidateChatMetadataStore,
} from "../../lib/chat/chat-metadata-cache.ts";
import { revalidateChatMetadata } from "../../lib/chat/chat-metadata-store.ts";
import { SLASH_COMMANDS } from "../../lib/chat/commands.ts";
import { refreshSlashCommands } from "../../lib/chat/slash-command-catalog.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { makeChatHost, makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { renderControls } from "./chat-pane-session-controls.test-support.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { refreshChatMetadata, retireChatMetadataRequests } from "./chat-state-refresh.ts";
import { ChatPermissionPicker } from "./components/chat-permission-picker.tsx";

afterEach(() => vi.useRealTimers());

function sessionRow(key: string, overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return {
    key,
    sessionId: "current-session",
    kind: "direct",
    updatedAt: 1,
    contextTokens: 8192,
    ...overrides,
  };
}

function metadataHost(
  request: Parameters<typeof createTestGatewayClient>[0],
  sessionKey: string,
  overrides: Partial<ChatPageHost> = {},
) {
  const client = createTestGatewayClient(request);
  const harness = createGatewayHarness(client);
  const sessions = createTestSessionCapability(harness.gateway, "work");
  const state = Object.assign(makeChatHost(), {
    client,
    sessions,
    sessionKey,
    assistantAgentId: "work",
    connected: true,
    ...overrides,
  }) as unknown as ChatPageHost;
  onTestFinished(() => retireChatMetadataRequests(state));
  return { client, sessions, state, ...harness };
}

it("reuses unchanged scoped commands and refreshes only changed catalogs", async () => {
  const commandResult = (name: string | null) => ({
    commands: name
      ? [
          {
            name,
            textAliases: [`/${name}`],
            description: name,
            source: "skill" as const,
            scope: "text" as const,
            acceptsArgs: false,
          },
        ]
      : [],
  });
  let writerName: string | null = "writer_before";
  let readerName = "reader_before";
  let metadataUnavailable = false;
  let metadataRejected = false;
  let holdWriterCommands = false;
  const pendingReader = createDeferred<ReturnType<typeof commandResult>>();
  const replacementCommands = createDeferred<ReturnType<typeof commandResult>>();
  const request = makeRequestMock({
    "chat.metadata": (params: unknown) => {
      if (metadataUnavailable) {
        metadataRejected = true;
        throw new Error("Metadata unavailable");
      }
      return asNullableRecord(params)?.ifRevision
        ? { revision: "same-metadata", unchanged: true }
        : { ...commandResult("agent_only"), revision: "same-metadata" };
    },
    "commands.list": (params: unknown) => {
      const scope = asNullableRecord(params);
      if (scope?.sessionKey === "agent:reader:pending") {
        return pendingReader.promise;
      }
      if (holdWriterCommands && scope?.sessionKey === "agent:writer:chat") {
        return replacementCommands.promise;
      }
      return commandResult(
        !scope?.sessionKey ? "draft_skill" : scope.agentId === "writer" ? writerName : readerName,
      );
    },
  });
  const client = createTestGatewayClient(request);
  const hello = gatewayHelloForMethods(["commands.list", "chat.metadata", "models.list"]);
  vi.spyOn(client, "hello", "get").mockReturnValue(hello);
  const context = { gateway: { snapshot: { client } } } as ApplicationContext;
  const changed = (payload: unknown) =>
    handleShellMetadataEvent(context, { type: "event", event: "chat.metadata.changed", payload });
  const writer = { client, agentId: "writer", sessionKey: "agent:writer:chat" };
  const reader = { client, agentId: "reader", sessionKey: "agent:reader:chat" };
  const host = makeChatHost({
    client,
    sessionKey: writer.sessionKey,
    assistantAgentId: writer.agentId,
  }) as ChatPageHost;
  host.chatMetadataIsPresented = () => true;
  onTestFinished(async () => {
    retireChatMetadataRequests(host);
    pendingReader.resolve(commandResult("reader_pending"));
    replacementCommands.resolve(commandResult("writer_surviving"));
    await refreshSlashCommands({ client: null });
  });
  const names = () => SLASH_COMMANDS.map((command) => command.name);
  await refreshSlashCommands({ client, agentId: "writer" });
  await refreshChatMetadata(host);
  await vi.waitFor(() =>
    expect(host.chatSessionCommandCatalog?.commands.map((command) => command.name)).toContain(
      "writer_before",
    ),
  );
  expect(names()).toContain("draft_skill");
  expect(names()).not.toContain("writer_before");
  await refreshChatCommands(host);
  await revalidateChatMetadata(client, { agentId: writer.agentId, sessionKey: writer.sessionKey });
  expect(names()).toContain("writer_before");
  retireChatMetadataRequests(host);
  const rebound = refreshChatMetadata(host);
  expect(names()).toContain("writer_before");
  await rebound;
  await refreshChatCommands(host);
  expect(requestCalls(request, "commands.list")).toHaveLength(2);
  expect(names()).not.toContain("agent_only");
  retireChatMetadataRequests(host);

  await refreshSlashCommands(reader);
  changed({
    agentId: "writer",
    modelCatalogChanged: true,
    authChanged: false,
    commandsChanged: false,
  });
  await refreshChatCommands(host);
  expect(names()).toContain("writer_before");
  await refreshSlashCommands(reader);
  expect(names()).toContain("reader_before");
  expect(requestCalls(request, "commands.list")).toHaveLength(3);
  writerName = "writer_after";
  const foreground = refreshSlashCommands({ ...reader, sessionKey: "agent:reader:pending" });
  changed({
    agentId: "writer",
    modelCatalogChanged: false,
    authChanged: false,
    commandsChanged: true,
  });
  pendingReader.resolve(commandResult("reader_pending"));
  await foreground;
  expect(names()).toContain("reader_pending");
  await refreshSlashCommands(reader);
  expect(names()).toContain("reader_before");
  expect(requestCalls(request, "commands.list")).toHaveLength(4);
  await refreshChatCommands(host);
  expect(names()).toContain("writer_after");
  expect(names()).not.toContain("writer_before");
  expect(requestCalls(request, "commands.list")).toHaveLength(5);
  writerName = null;
  readerName = "reader_after";
  changed({ modelCatalogChanged: false, authChanged: false });
  expect(names()).not.toContain("writer_after");
  await refreshChatCommands(host);
  expect(names()).not.toContain("writer_after");
  await refreshSlashCommands(reader);
  expect(names()).toContain("reader_after");
  expect(names()).not.toContain("reader_before");
  expect(requestCalls(request, "commands.list")).toHaveLength(7);

  writerName = "writer_retiring";
  changed({ agentId: "writer", modelCatalogChanged: false, authChanged: false });
  await refreshChatMetadata(host);
  await refreshChatCommands(host);
  const retained = readChatSessionCommands(host);
  expect(retained).toContainEqual(expect.objectContaining({ name: "writer_retiring" }));
  changed({
    agentId: "writer",
    modelCatalogChanged: true,
    authChanged: false,
    commandsChanged: false,
  });
  expect(readChatSessionCommands(host)).toBe(retained);
  await refreshChatMetadata(host);
  metadataUnavailable = true;
  writerName = "writer_surviving";
  holdWriterCommands = true;
  changed({ agentId: "writer", modelCatalogChanged: false, authChanged: false });
  expect(readChatSessionCommands(host)).toBeUndefined();
  await refreshChatMetadata(host);
  expect(metadataRejected).toBe(true);
  expect(readChatSessionCommands(host)).toBeUndefined();
  replacementCommands.resolve(commandResult("writer_surviving"));
  await vi.waitFor(() =>
    expect(readChatSessionCommands(host)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "writer_surviving" })]),
    ),
  );
  expect(readChatSessionCommands(host)).not.toContainEqual(
    expect.objectContaining({ name: "writer_retiring" }),
  );
});

it("keeps unrelated chat metadata when deletion also refreshes the roster", async () => {
  const row = sessionRow("agent:work:current", { agentId: "work" });
  const request = makeRequestMock({
    "chat.metadata": { commands: [] },
    "models.list": { models: [] },
    "sessions.describe": { session: row },
  });
  const { client, state } = metadataHost(request, row.key, {
    sessionsResult: sessionsResult([row], 1),
  });
  await refreshChatMetadata(state);
  request.mockClear();
  for (const payload of [
    { sessionKey: "agent:other:removed", agentId: "other", reason: "delete" },
    { reason: "delete" },
  ]) {
    invalidateChatMetadataForSessionEvent(client, payload, {});
  }
  await refreshChatMetadata(state);
  expect(requestCalls(request, "models.list")).toHaveLength(0);
  expect(requestCalls(request, "sessions.describe")).toHaveLength(0);

  invalidateChatMetadataForSessionEvent(
    client,
    { sessionKey: row.key, agentId: "work", reason: "delete" },
    {},
  );
  await refreshChatMetadata(state);
  expect(requestCalls(request, "models.list")).toHaveLength(1);
  expect(requestCalls(request, "sessions.describe")).toHaveLength(1);
});

it.each(["agent:work:current", "global"])(
  "refreshes catalog-dependent facts for %s without reloading retained roster windows",
  async (key) => {
    vi.useFakeTimers();
    const before = sessionRow(key, {
      agentId: "work",
      model: "model",
      modelProvider: "test",
      permissionMode: "workspace",
    });
    const after: GatewaySessionRow = {
      ...before,
      contextTokens: 262144,
      permissionMode: "guarded",
    };
    const other: GatewaySessionRow = {
      key: "agent:other:kept",
      sessionId: "other-session",
      kind: "direct",
      updatedAt: 1,
    };
    const query = { agentId: "work", spawnedBy: key, limit: 10000 };
    let permissionReadbackUnavailable = false;
    let currentRow = before;
    const request = makeRequestMock({
      "chat.metadata": { commands: [] },
      "sessions.describe": () => ({ session: currentRow }),
      "sessions.patch": () => {
        throw new Error("Permission application failed");
      },
      "sessions.list": (params: unknown) => {
        const otherAgent = (params as { agentId?: string }).agentId === "other";
        if (!otherAgent && permissionReadbackUnavailable) {
          throw new Error("Permission readback unavailable");
        }
        return sessionsResult(otherAgent ? [other] : [currentRow], 1);
      },
    });
    const { client, emitEvent, sessions, state } = metadataHost(request, key, {
      connectionEpoch: 1,
      chatModelSwitchPromises: {},
    });
    const lists = () => requestCalls(request, "sessions.list");
    const observation = sessions.observeList(query, () => {});
    onTestFinished(() => observation.dispose());
    await sessions.refresh({ agentId: "other" });
    await observation.refresh();
    state.sessionsResult = sessionsResult([before], 1);
    state.sessionsResultAgentId = "work";
    await refreshChatMetadata(state);
    const controls = () => renderControls(state);
    const container = document.createElement("div");
    permissionReadbackUnavailable = true;
    await controls().permissionPicker.onSelect("full");
    expect(request).toHaveBeenCalledWith(
      "sessions.patch",
      expect.objectContaining({
        key,
        permissionMode: "full",
        expectedSessionId: before.sessionId,
      }),
    );
    expect(state.chatError).toBe(t("chat.permissionControls.updateFailed"));
    expect(state.lastErrorDetail).toEqual(new Error("Permission application failed"));
    const view = mountSolid(ChatPermissionPicker, controls().permissionPicker, container);
    const picker = container.querySelector<HTMLButtonElement>("[data-chat-permission-select]")!;
    expect(picker.getAttribute("aria-label")).toContain(
      t("chat.permissionControls.modes.full.label"),
    );
    expect(picker.disabled).toBe(false);
    await expect(observation.refresh()).rejects.toThrow("Permission readback unavailable");
    permissionReadbackUnavailable = false;
    currentRow = after;
    const primaryRevision = sessions.canonicalListRevision;
    const initialLists = lists().length;
    invalidateChatMetadataStore(client);
    await refreshChatMetadata(state);
    await vi.advanceTimersByTimeAsync(1000);
    for (const result of [state.sessionsResult, sessions.listSnapshot(query).result]) {
      expect(result?.sessions[0]).toMatchObject(after);
    }
    expect(sessions.canonicalListRevision).toBe(primaryRevision);
    expect(sessions.state.agentId).toBe("other");
    expect(sessions.state.result?.sessions).toEqual([other]);
    expect(lists()).toHaveLength(initialLists);
    view.update(controls().permissionPicker);
    expect(picker.getAttribute("aria-label")).toContain(
      t("chat.permissionControls.modes.guarded.label"),
    );
    expect(picker.disabled).toBe(false);
    expect(request).toHaveBeenCalledWith("sessions.describe", { key, agentId: "work" });
    emitEvent({
      type: "event",
      event: "sessions.changed",
      payload: { key: "agent:work:new", agentId: "work", reason: "create", spawnedBy: key },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lists().length).toBeGreaterThan(initialLists);
    const afterMembership = lists().length;
    emitEvent({ type: "event", event: "config.changed", payload: {} });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lists()).toHaveLength(afterMembership + 2);
  },
);

it("does not publish a catalog descriptor after the chat changes its session", async () => {
  const described = createDeferred<{ session: GatewaySessionRow }>();
  const row = sessionRow("agent:work:old", { sessionId: "old-session" });
  const request = makeRequestMock({
    "chat.metadata": { commands: [] },
    "sessions.describe": () => described.promise,
  });
  const { client, state } = metadataHost(request, row.key, {
    sessionsResult: sessionsResult([row], 1),
  });
  onTestFinished(() => described.resolve({ session: row }));
  await refreshChatMetadata(state);
  invalidateChatMetadataStore(client);
  const pending = refreshChatMetadata(state);
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("sessions.describe", { key: row.key, agentId: "work" }),
  );
  const replacement = sessionsResult(
    [{ ...row, key: "agent:work:new", sessionId: "new-session" }],
    2,
  );
  state.sessionKey = "agent:work:new";
  state.sessionsResult = replacement;
  described.resolve({ session: { ...row, contextTokens: 262144 } });
  await pending;
  expect(state.sessionsResult).toBe(replacement);
});

it("keeps a pending descriptor when only catalog hints change", async () => {
  const facts = createDeferred<{ session: GatewaySessionRow }>();
  const before = sessionRow("agent:work:current", { agentId: "work" });
  const after = { ...before, contextTokens: 262144 };
  const request = makeRequestMock({
    "chat.metadata": { commands: [] },
    "sessions.describe": () => facts.promise,
    "sessions.list": () => sessionsResult([before], 1),
  });
  const { client, sessions, state } = metadataHost(request, before.key, {
    sessionsResultAgentId: "work",
  });
  onTestFinished(() => facts.resolve({ session: after }));
  await sessions.refresh({ agentId: "work" });
  state.sessionsResult = sessions.state.result;
  await refreshChatMetadata(state);
  invalidateChatMetadataStore(client);
  await vi.waitFor(() => expect(requestCalls(request, "sessions.describe")).toHaveLength(1));

  invalidateChatMetadataStore(client, { agentId: "work" }, undefined, "refresh", {
    commandsChanged: false,
    refreshSessionFacts: false,
  });
  facts.resolve({ session: after });
  await refreshChatMetadata(state);

  expect(state.sessionsResult?.sessions[0]?.contextTokens).toBe(262144);
  expect(sessions.state.result?.sessions[0]?.contextTokens).toBe(262144);
  expect(requestCalls(request, "sessions.describe")).toHaveLength(1);
});

it.each(["direct command revalidation", "scoped invalidation"] as const)(
  "converges pending descriptor facts after %s retires the old read",
  async (retirement) => {
    const oldFacts = createDeferred<{ session: GatewaySessionRow }>();
    const freshFacts = createDeferred<{ session: GatewaySessionRow }>();
    const oldCommands = createDeferred<{ commands: [] }>();
    const before = sessionRow("agent:work:current", { agentId: "work" });
    const after = { ...before, contextTokens: 262144 };
    let describes = 0;
    let holdCommands = false;
    let commandReads = 0;
    const request = makeRequestMock({
      "sessions.describe": () => (++describes === 1 ? oldFacts.promise : freshFacts.promise),
      "sessions.list": () => sessionsResult([before], 1),
      "chat.metadata": () =>
        holdCommands && ++commandReads === 1 ? oldCommands.promise : { commands: [] },
    });
    const { client, sessions, state } = metadataHost(request, before.key, {
      sessionsResultAgentId: "work",
    });
    await sessions.refresh({ agentId: "work" });
    state.sessionsResult = sessions.state.result;
    onTestFinished(() => {
      oldCommands.resolve({ commands: [] });
      oldFacts.resolve({ session: before });
      freshFacts.resolve({ session: after });
    });
    await refreshChatMetadata(state);
    const lists = requestCalls(request, "sessions.list").length;
    holdCommands = retirement === "scoped invalidation";
    invalidateChatMetadataStore(client);
    await vi.waitFor(() => expect(describes).toBe(1));
    if (retirement === "scoped invalidation") {
      invalidateChatMetadataStore(client, { agentId: "work", sessionKey: before.key });
    } else {
      await revalidateChatMetadata(client, { agentId: "work", sessionKey: before.key });
    }
    oldFacts.resolve({ session: { ...before, contextTokens: 16384 } });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(state.sessionsResult?.sessions[0]?.contextTokens).toBe(8192);
    oldCommands.resolve({ commands: [] });
    await vi.waitFor(() => expect(describes).toBe(2));
    freshFacts.resolve({ session: after });
    await vi.waitFor(() => expect(state.sessionsResult?.sessions[0]?.contextTokens).toBe(262144));
    expect(sessions.state.result?.sessions[0]?.contextTokens).toBe(262144);
    expect(requestCalls(request, "sessions.list")).toHaveLength(lists);
    expect(describes).toBe(2);
  },
);
