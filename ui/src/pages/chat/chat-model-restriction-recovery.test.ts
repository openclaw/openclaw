/* @vitest-environment jsdom */

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentRuntimeRestrictionErrorDetails } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionsPatchResult } from "../../api/types.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForConfirmDialogActions } from "../../test-helpers/modal-dialog.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { makeChatHost, requestCalls, expectRequestCounts } from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { retireChatModelSelectionOwnership, switchChatModel } from "./chat-session.ts";
import { getPendingChatPickerPatch, patchChatSessionSettings } from "./chat-settings-patches.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const recovery = {
  action: "use-native-permissions",
  sessionId: "original-incarnation",
  lifecycleRevision: "original-revision",
  expectedPermissionMode: "guarded",
  expectedSandboxMode: null,
  expectedNativeRuntimeConsent: null,
} satisfies NonNullable<AgentRuntimeRestrictionErrorDetails["recovery"]>;

function restrictionError(details: AgentRuntimeRestrictionErrorDetails) {
  return new GatewayRequestError({
    code: "INVALID_REQUEST",
    message: "Native runtime restricted",
    details,
  });
}

const restrictionDetails: AgentRuntimeRestrictionErrorDetails = {
  code: "AGENT_RUNTIME_RESTRICTED",
  runtimeId: "opencode",
  runtimeLabel: "OpenCode",
  reason: "sandbox",
  recovery,
};

function fixture(
  options: {
    details?: Partial<AgentRuntimeRestrictionErrorDetails>;
    scopes?: string[];
    rejectRecovery?: boolean;
    listRefreshError?: string;
    send?: boolean;
    repeatRefusal?: boolean;
    unbound?: boolean;
    materializedSessionId?: string;
    remembered?: boolean;
    sessionKey?: string;
    rememberedAgentId?: string;
  } = {},
) {
  if (options.send) {
    installOutboxBrowserStorage();
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  }
  const sessionKey = options.sessionKey ?? "global";
  const result = createSessionsListResult({
    model: "original",
    modelProvider: "fixture",
    ...(options.unbound ? { defaultsModel: "original", defaultsProvider: "fixture" } : {}),
  });
  result.sessions[0] = {
    ...result.sessions[0]!,
    key: sessionKey,
    updatedAt: 1,
    sessionId: options.materializedSessionId ?? recovery.sessionId,
    permissionMode: options.details?.recovery?.expectedPermissionMode ?? "guarded",
    ...(options.send ? { agentRuntime: { id: "opencode", source: "session-key" as const } } : {}),
  };
  const initialResult = options.unbound ? { ...result, count: 0, sessions: [] } : result;
  let materialized = !options.unbound;
  const details: AgentRuntimeRestrictionErrorDetails = {
    ...restrictionDetails,
    ...options.details,
  };
  let patches = 0;
  let sends = 0;
  const receipt: SessionsPatchResult = {
    ok: true,
    key: sessionKey,
    path: "",
    entry: { sessionId: recovery.sessionId, permissionMode: "full", updatedAt: 2 },
    resolved: { model: options.unbound ? "original" : "selected", modelProvider: "fixture" },
  };
  const host = makeChatHost({
    sessionKey,
    assistantAgentId: "selected-agent",
    agentsList: { defaultId: "main", scope: "global", agents: [{ id: "selected-agent" }] },
    hello: sessionMutationGatewayHello(options.scopes),
    sessionsResult: initialResult,
    chatMessage: "Keep this draft; never replay it",
    currentSessionId: options.unbound ? undefined : recovery.sessionId,
    requestHandlers: {
      "sessions.list": () => {
        if (patches > 1 && options.listRefreshError) {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: options.listRefreshError });
        }
        return materialized ? result : initialResult;
      },
      "config.get": () => ({
        hash: "config-revision",
        config: {
          agents: {
            entries: {
              [options.rememberedAgentId ?? "selected-agent"]: {
                nativeRuntimeConsent: options.remembered ? ["opencode"] : [],
              },
            },
          },
        },
      }),
      "sessions.patch": () => {
        patches += 1;
        if (patches === 1 && !options.send) {
          throw restrictionError(details);
        }
        if (options.rejectRecovery) {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "Session changed; select the model again",
          });
        }
        return receipt;
      },
      "chat.send": () => {
        materialized = true;
        if (++sends > 1 && !options.repeatRefusal) {
          return { runId: "native-confirmed-retry", status: "started" };
        }
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Admission refused",
          details,
        });
      },
    },
  });
  const stopSessionUpdates = options.unbound
    ? host.sessions.subscribe((state) => {
        host.sessionsResult = state.result;
      })
    : undefined;
  onTestFinished(async () => {
    stopSessionUpdates?.();
    const pendingSelections = Object.values(host.chatModelSwitchPromises ?? {});
    retireChatModelSelectionOwnership(host);
    try {
      await Promise.all(pendingSelections);
    } finally {
      host.sessions.dispose();
    }
  });
  return {
    host,
    receipt,
    select: () => switchChatModel(host, "fixture/selected", sessionKey, "opencode"),
  };
}

type RecoveryHost = ReturnType<typeof fixture>["host"];
async function selecting(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  const selection = f.select();
  return { ...f, selection, modal: await dialog() };
}

const selectionChanges = {
  cancel: () => {},
  connection(host) {
    host.client = createTestGatewayClient(host.request);
  },
  epoch(host) {
    host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
  },
  session(host) {
    host.sessionKey = "agent:main:other";
  },
  agent(host) {
    host.assistantAgentId = "other-agent";
  },
  reset(host) {
    host.sessionsResult!.sessions[0]!.sessionId = "replacement";
  },
  authority(host) {
    host.hello = sessionMutationGatewayHello(["operator.write"]);
  },
  retired: retireChatModelSelectionOwnership,
  "newer-selection": (host) => switchChatModel(host, "fixture/newer", "global", "openclaw"),
} satisfies Record<string, (host: RecoveryHost) => void | Promise<unknown>>;

async function dialog() {
  await waitForConfirmDialogActions();
  const modal = document.querySelector("openclaw-modal-dialog");
  if (!modal) {
    throw new Error("Expected native runtime confirmation");
  }
  return modal;
}

function click(modal: Element, label: string) {
  const button = Array.from(modal.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!button) {
    throw new Error("Missing confirmation action: " + label);
  }
  button.click();
}

function expectNoPatchFields(host: ReturnType<typeof fixture>["host"], ...fields: string[]) {
  for (const [, params] of requestCalls(host.request, "sessions.patch")) {
    for (const field of fields) {
      expect(params).not.toHaveProperty(field);
    }
  }
}

it.each([false, true])(
  "requires explicit consent and handles a rejected recovery=%s without replay",
  async (rejectRecovery) => {
    const { host, selection, modal } = await selecting({ rejectRecovery });
    for (const phrase of ["own permissions", "Gateway device", "Only this session"]) {
      expect(modal.textContent).toContain(phrase);
    }
    expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
    click(modal, "Continue for this session");
    await expect(selection).resolves.toBe(!rejectRecovery);
    const patches = requestCalls(host.request, "sessions.patch");
    expect(patches).toHaveLength(2);
    expect(patches[1]?.[1]).toEqual({
      key: "global",
      agentId: "selected-agent",
      expectedSessionId: recovery.sessionId,
      model: "fixture/selected",
      agentRuntime: "opencode",
      nativeRuntimeConsent: "opencode",
      sandboxMode: "off",
      permissionMode: "full",
      expectedLifecycleRevision: recovery.lifecycleRevision,
      expectedPermissionMode: "guarded",
      expectedSandboxMode: null,
      expectedNativeRuntimeConsent: null,
    });
    expectRequestCounts(host.request, { "chat.send": 0, "config.patch": 0 });
    expect(host.chatMessage).toBe("Keep this draft; never replay it");
    expect(host.chatError ?? null).toEqual(
      rejectRecovery ? expect.stringContaining("Session changed") : null,
    );
  },
);

it("reports the saved native recovery when the separate session read fails", async () => {
  const { host, selection, modal } = await selecting({
    listRefreshError: "Fixture session roster temporarily unavailable.",
  });
  click(modal, "Continue for this session");
  await expect(selection).resolves.toBe(true);
  expectRequestCounts(host.request, { "sessions.patch": 2, "chat.send": 0, "config.patch": 0 });
  expect(host.chatError).toBe(
    "OpenClaw saved the session update but couldn’t refresh this session. Reload to see the saved model and permissions.\nFixture session roster temporarily unavailable.",
  );
});

it.each([
  { sessionKey: "global", rememberedAgentId: "selected-agent" },
  { sessionKey: "agent:selected-agent:chat", rememberedAgentId: "selected-agent" },
  { sessionKey: "agent:other-agent:chat", rememberedAgentId: "other-agent" },
])(
  "requires confirmation even when the owning agent remembers the runtime ($sessionKey)",
  async ({ sessionKey, rememberedAgentId }) => {
    const { host, selection, modal } = await selecting({
      remembered: true,
      sessionKey,
      rememberedAgentId,
    });
    expectRequestCounts(host.request, { "sessions.patch": 1, "config.get": 0 });
    click(modal, "Cancel");
    await expect(selection).resolves.toBe(false);
    expectRequestCounts(host.request, { "sessions.patch": 1, "config.patch": 0 });
    expectNoPatchFields(host, "permissionMode", "sandboxMode", "nativeRuntimeConsent");
  },
);

it.each([
  ["permission-mode", "OpenCode can’t enforce this session’s current permissions."],
  ["sandbox", "OpenCode runs on the computer running OpenClaw, outside this session’s sandbox."],
  [
    "tool-policy",
    "OpenCode can’t enforce this session’s restrictions on the tools it runs itself.",
  ],
  ["workspace-only", "OpenCode can’t limit its own file access to this session’s workspace."],
] as const)(
  "explains the %s refusal before and after canceling confirmation",
  async (reason, text) => {
    const { host, selection, modal } = await selecting({ details: { reason } });
    expect(modal.textContent).toContain(text);
    expect(modal.textContent).toContain("OpenClaw-managed tools keep their own policy checks.");
    click(modal, "Cancel");
    await expect(selection).resolves.toBe(false);
    expect(host.chatError).toBe(
      `${text} Choose another model to keep this session’s current execution restrictions.`,
    );
    expect(host.chatMessage).toBe("Keep this draft; never replay it");
    expectRequestCounts(host.request, { "sessions.patch": 1, "config.patch": 0, "chat.send": 0 });
  },
);

it("explains remote execution configuration without offering native permission recovery", async () => {
  const { host, select } = fixture({
    details: { reason: "remote-execution", recovery: undefined },
  });
  await expect(select()).resolves.toBe(false);
  expect(host.chatError).toContain(
    "This session is configured to run commands on a remote device. OpenCode runs only on the computer running the Gateway.",
  );
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  expectRequestCounts(host.request, { "sessions.patch": 1, "config.get": 0, "chat.send": 0 });
});

it("requires confirmation when only the UI-selected agent remembers consent", async () => {
  const sessionKey = "agent:other-agent:chat";
  const { host, selection, modal } = await selecting({
    remembered: true,
    sessionKey,
    rememberedAgentId: "selected-agent",
  });
  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
  click(modal, "Cancel");
  await expect(selection).resolves.toBe(false);
  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
});

it.each([
  {
    name: "mandatory sandbox",
    details: { reason: "sandbox-required" as const, recovery: undefined },
  },
  { name: "no feasible recovery", details: { recovery: undefined } },
  { name: "write-only operator", scopes: ["operator.write"] },
  {
    name: "different incarnation",
    details: { recovery: { ...recovery, sessionId: "replacement" } },
  },
])("does not offer a bypass for $name", async (options) => {
  const { host, select } = fixture(options);
  await expect(select()).resolves.toBe(false);
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  expect(host.chatError).toContain("Choose another model");
  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
});

it.each([
  "cancel",
  "connection",
  "epoch",
  "session",
  "agent",
  "reset",
  "authority",
  "retired",
  "newer-selection",
] as const)("does not apply confirmation after %s", async (change) => {
  const { host, selection, modal } = await selecting();
  await selectionChanges[change](host);
  if (change === "newer-selection" || change === "retired") {
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  } else {
    click(modal, change === "cancel" ? "Cancel" : "Continue for this session");
  }
  await expect(selection).resolves.toBe(false);
  const patches = requestCalls(host.request, "sessions.patch");
  expectNoPatchFields(host, "sandboxMode");
  expect(patches).toHaveLength(change === "newer-selection" ? 2 : 1);
  expect(host.chatMessage).toBe("Keep this draft; never replay it");
});

it("rechecks a confirmed recovery after the shared settings tail, before dispatch", async () => {
  const { host, receipt, selection, modal } = await selecting();
  const held = createDeferred<SessionsPatchResult>();
  onTestFinished(() => held.resolve(receipt));
  host.request.mockImplementationOnce(async () => held.promise);
  const pending = patchChatSessionSettings(
    host,
    "global",
    { thinkingLevel: "high" },
    { agentId: "selected-agent" },
  );
  await waitForFast(() => expect(requestCalls(host.request, "sessions.patch")).toHaveLength(2));
  const previousTail = getPendingChatPickerPatch(host, "global", "selected-agent");
  click(modal, "Continue for this session");
  await waitForFast(() =>
    expect(getPendingChatPickerPatch(host, "global", "selected-agent")).not.toBe(previousTail),
  );
  host.hello = sessionMutationGatewayHello(["operator.write"]);
  held.resolve(receipt);
  await pending;
  await expect(selection).resolves.toBe(false);
  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(2);
});

it("does not open a late refusal on a replacement connection", async () => {
  const { host } = fixture();
  const response = createDeferred<SessionsPatchResult>();
  host.request.mockImplementationOnce(() => response.promise);
  const selection = switchChatModel(host, "fixture/selected", "global", "opencode");
  host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
  response.reject(restrictionError(restrictionDetails));
  await expect(selection).resolves.toBe(false);
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  expect(host.chatError ?? null).toBeNull();
  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(1);
});

it("asks for explicit session consent before retrying a tool-policy refusal on a stored Full/off session", async () => {
  const { host } = fixture({
    send: true,
    remembered: true,
    details: {
      reason: "tool-policy",
      recovery: { ...recovery, expectedPermissionMode: "full", expectedSandboxMode: "off" },
    },
  });
  const sending = handleSendChat(host);
  const modal = await dialog();
  expect(modal.textContent).toContain("Only this session");
  expectRequestCounts(host.request, { "chat.send": 1, "sessions.patch": 0, "config.get": 0 });
  click(modal, "Continue for this session");
  await sending;
  expectRequestCounts(host.request, { "chat.send": 2, "sessions.patch": 1 });
  expect(requestCalls(host.request, "sessions.patch")[0]?.[1]).toMatchObject({
    permissionMode: "full",
    sandboxMode: "off",
    nativeRuntimeConsent: "opencode",
    expectedPermissionMode: "full",
    expectedSandboxMode: "off",
    expectedNativeRuntimeConsent: null,
  });
  expectNoPatchFields(host, "agentRuntime", "model");
});

it.each(["repeated refusal", "newer draft", "unbound session"] as const)(
  "retries the confirmed input once with %s",
  async (scenario) => {
    const { host } = fixture({
      send: true,
      repeatRefusal: scenario === "repeated refusal",
      unbound: scenario === "unbound session",
    });
    const sending = handleSendChat(host);
    const modal = await dialog();
    if (scenario === "newer draft") {
      host.chatMessage = "A newer draft, not yet submitted";
    }
    click(modal, "Continue for this session");
    await sending;
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(2);
    const patches = requestCalls(host.request, "sessions.patch");
    expect(patches).toHaveLength(1);
    if (scenario === "repeated refusal") {
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(host.chatMessage).toBe("Keep this draft; never replay it");
    } else {
      expect(sends[1]?.[1]).toMatchObject({ message: "Keep this draft; never replay it" });
      if (scenario === "newer draft") {
        expect(host.chatMessage).toBe("A newer draft, not yet submitted");
      } else {
        expect(sends[1]?.[1]).toMatchObject({ sessionId: recovery.sessionId });
        expect(patches[0]?.[1]).toMatchObject({
          expectedSessionId: recovery.sessionId,
          nativeRuntimeConsent: "opencode",
        });
        expectNoPatchFields(host, "model", "agentRuntime");
        expect(host.request.mock.calls.some(([method]) => method === "sessions.create")).toBe(
          false,
        );
      }
    }
  },
);

it.each(["newer-selection", "server-selection", "session"] as const)(
  "does not grant native send consent after %s",
  async (change) => {
    const { host } = fixture({ send: true, details: { reason: "workspace-only" } });
    const sending = handleSendChat(host);
    const modal = await dialog();
    if (change === "server-selection") {
      host.sessionsResult!.sessions[0]!.model = "newer";
    } else {
      await selectionChanges[change](host);
    }
    if (change !== "newer-selection") {
      click(modal, "Continue for this session");
    }
    await sending;
    expectNoPatchFields(host, "nativeRuntimeConsent");
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

it("does not adopt an unrelated incarnation after a first-send refusal", async () => {
  const { host } = fixture({
    send: true,
    unbound: true,
    materializedSessionId: "unrelated-incarnation",
  });
  await handleSendChat(host);
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  expectRequestCounts(host.request, { "chat.send": 1, "sessions.patch": 0 });
});
