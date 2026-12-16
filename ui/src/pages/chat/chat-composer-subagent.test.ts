/* @vitest-environment jsdom */
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, ModelCatalogResult } from "../../api/types.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { disposeQuestionPromptState } from "../../app/question-prompt.ts";
import { buildCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import {
  createComposerContainer,
  disposeComposer,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import { createPaneTestHost } from "./chat-pane.test-support.ts";
import { refreshChatMetadata, retireChatMetadataRequests } from "./chat-state-refresh.ts";
import { disposeChatView, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import type { ChatProps } from "./chat-view.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

const defaults = { modelProvider: null, model: null, contextTokens: null };

afterEach(async () => {
  await resetComposerFixture();
});

function createRecoveringComposer(draft: string) {
  let recoveryReady = false;
  const client = createGatewayBrowserClientFixture();
  Object.defineProperty(client, "recoveryScopeReady", { get: () => recoveryReady });
  const { pane, state, context } = createRefreshChatPane(client);
  context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.write"]);
  state.chatLoading = true;
  state.currentSessionId = null;
  state.chatMessage = draft;
  state.handleSendChat = vi.fn();
  const container = createComposerContainer();
  const draw = () => {
    pane.render();
    assert(pane.chatProps);
    renderComposerInto(container, pane.chatProps);
    const input = container.querySelector<HTMLTextAreaElement>("textarea");
    const send = container.querySelector<HTMLButtonElement>(".chat-send-btn--send");
    assert(input);
    assert(send);
    return { input, send, props: pane.chatProps };
  };
  return {
    pane,
    state,
    context,
    container,
    draw,
    finishRecovery: () => {
      recoveryReady = true;
    },
  };
}

class SuggestionRecoveryPane extends ChatPaneRuntime {
  chatProps: ChatProps | undefined;

  initialize({ state, context }: ReturnType<typeof createRefreshChatPane>) {
    this.state = state;
    this.context = context;
    this.connectedClient = state.client;
    Object.defineProperty(this, "isConnected", { value: true });
    this.presence.update({
      presence: [
        { user: { id: "owner" }, ts: 1 },
        { user: { id: "viewer" }, ts: 1 },
      ],
    });
    onTestFinished(() => disposeQuestionPromptState(this.questionPromptState));
  }

  override render(...args: Parameters<ChatPaneRuntime["render"]>) {
    return { ...super.render(...args) };
  }

  protected override renderChatPaneLayout({ chatProps }: { chatProps: ChatProps }) {
    this.chatProps = chatProps;
    return null;
  }
}

it.each([
  { draft: "Keep this draft", control: false, cached: false },
  { draft: "/stop", control: true, cached: false },
  { draft: "Keep the cached reader in place", control: false, cached: true },
])(
  "holds early input until recovery is ready, preserving live controls: $draft",
  ({ draft, control, cached }) => {
    const { state, container, draw, finishRecovery } = createRecoveringComposer(draft);
    if (cached) {
      state.currentSessionId = "cached-session";
      state.chatMessages = [{ role: "assistant", content: "Cached reply", timestamp: 1 }];
      state.chatLoading = false;
    }
    try {
      const held = draw();
      expect(held.input.disabled).toBe(false);
      expect(held.input.value).toBe(draft);
      expect(held.send.disabled).toBe(!control);
      expect(container.querySelector(".agent-chat__composer-status")).toBeNull();
      if (!control) {
        expect(held.send.getAttribute("aria-label")).toBe(
          "Finishing connection recovery. Try sending again when it is ready.",
        );
        expect(held.send.getAttribute("aria-busy")).toBe("true");
        held.send.click();
        held.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        void held.props.onSend();
        expect(state.handleSendChat).not.toHaveBeenCalled();
        expect(held.input.value).toBe(draft);
      } else {
        held.send.click();
        expect(state.handleSendChat).toHaveBeenCalledOnce();
      }

      finishRecovery();
      const ready = draw();
      expect(state.chatLoading).toBe(!cached);
      expect(ready.input.value).toBe(draft);
      expect(ready.send.disabled).toBe(false);
      expect(ready.send.getAttribute("aria-busy")).toBe("false");
      ready.send.click();
      expect(state.handleSendChat).toHaveBeenCalledTimes(control ? 2 : 1);
    } finally {
      disposeComposer(container);
    }
  },
);

it("keeps ordinary input usable while the initial placement turn is pending", () => {
  const { state, context, container, draw, finishRecovery } =
    createRecoveringComposer("Queue this follow-up");
  finishRecovery();
  state.hasPendingInitialTurn = () => true;
  vi.spyOn(context.placementStartup, "get").mockReturnValue({
    sessionKey: state.sessionKey,
    phase: "provisioning",
    startedAt: 1,
  });
  try {
    const { input, send } = draw();
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(false);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(state.handleSendChat).toHaveBeenCalledOnce();
  } finally {
    disposeComposer(container);
  }
});

it("explains an unresolved initial turn while offline without blocking the outbox", () => {
  const { state, container, draw } = createRecoveringComposer("Queue this follow-up");
  // An established account keeps its offline outbox owner while disconnected.
  assert(state.client);
  Object.defineProperty(state.client, "offlineRecoveryScope", { get: () => "account:offline" });
  state.hasPendingInitialTurn = () => true;
  state.connected = false;
  try {
    const { input, send } = draw();
    expect(container.querySelector(".agent-chat__composer-status-band")?.textContent).toBe(
      "The first message is unresolved. Reconnect if needed, then review it before sending another.",
    );
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(false);
  } finally {
    disposeComposer(container);
  }
});

it.each(["Keep this suggestion", "/stop"])(
  "keeps suggestion submission independent of chat recovery: %s",
  async (draft) => {
    const fixture = createRecoveringComposer(draft);
    const { state, context, container } = fixture;
    state.sessionKey = "agent:main:suggestion-recovery";
    const pane = createPaneTestHost("openclaw-suggestion-recovery-test", SuggestionRecoveryPane);
    pane.initialize(fixture);
    const features = context.gateway.snapshot.hello?.features;
    assert(features?.methods);
    features.methods = [...features.methods, "session.suggestions.add", "session.suggestions.list"];
    state.sessionsResult = {
      ts: 1,
      path: "",
      count: 1,
      defaults,
      sessions: [
        { key: state.sessionKey, kind: "direct", visibility: "suggest", sharingRole: "viewer" },
      ],
    };
    assert(state.client);
    try {
      pane.render();
      const props = pane.chatProps;
      assert(props);
      renderComposerInto(container, props);
      const send = container.querySelector<HTMLButtonElement>(".chat-send-btn--send");
      assert(send);
      expect(props.suggestionComposer).toBe(true);
      expect(send.disabled).toBe(false);
      const request = vi.spyOn(state.client, "request").mockResolvedValue({
        suggestion: {
          id: "suggestion-1",
          sessionKey: state.sessionKey,
          agentId: "main",
          author: { type: "human", id: "viewer", label: "Viewer" },
          text: draft,
          createdAt: 1,
          state: "pending",
        },
      });
      await props.onSend();
      expect(request).toHaveBeenCalledExactlyOnceWith("session.suggestions.add", {
        sessionKey: state.sessionKey,
        text: draft,
      });
      expect(state.chatMessage).toBe("");
      expect(state.handleSendChat).not.toHaveBeenCalled();
    } finally {
      disposeComposer(container);
    }
  },
);

it.each(["send", "suggest", "read"] as const)(
  "routes invited %s composition with one identity and read-only scope",
  async (access) => {
    const fixture = createRecoveringComposer("Review the plan");
    fixture.finishRecovery();
    const { state, context, container } = fixture;
    const pane = createPaneTestHost("openclaw-suggestion-recovery-test", SuggestionRecoveryPane);
    pane.initialize(fixture);
    pane.presence.update({ presence: [{ user: { id: "viewer" }, ts: 1 }] });
    context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.sessions.read"]);
    const hello = context.gateway.snapshot.hello;
    assert(hello.auth && hello.features?.methods && state.client);
    hello.auth.sessionCap = "invited";
    hello.features.methods.push("session.suggestions.add", "session.suggestions.list");
    state.sessionsResult = {
      ts: 1,
      path: "",
      count: 1,
      defaults,
      sessions: [
        {
          key: state.sessionKey,
          kind: "direct",
          visibility: "shared",
          invitedAccess: access,
          invitedPermission: access === "send" ? "guarded" : undefined,
          sharingRole: access === "send" ? "member" : "viewer",
          permissionMode: "workspace",
          createdActor: { type: "human", id: "owner", label: "Morgan" },
        },
      ],
    };
    const request = vi.spyOn(state.client, "request").mockResolvedValue({
      suggestion: {
        id: "suggestion-1",
        sessionKey: state.sessionKey,
        agentId: "main",
        text: "Review the plan",
        author: { type: "human", id: "viewer" },
        createdAt: 1,
        state: "pending",
      },
    });
    try {
      pane.render();
      const props = pane.chatProps;
      assert(props);
      renderComposerInto(container, props);
      const input = container.querySelector<HTMLTextAreaElement>("textarea");
      expect(input?.disabled).toBe(access === "read");
      if (access === "send") {
        expect(props.permissionPicker).toMatchObject({
          participant: true,
          mode: "guarded",
        });
      }
      if (access === "read") {
        input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      } else {
        await props.onSend();
      }
      const suggestions = request.mock.calls.filter(
        ([method]) => method === "session.suggestions.add",
      );
      if (access === "suggest") {
        expect(suggestions).toEqual([
          [
            "session.suggestions.add",
            {
              sessionKey: state.sessionKey,
              text: "Review the plan",
            },
          ],
        ]);
      } else {
        expect(suggestions).toEqual([]);
      }
      expect(state.handleSendChat).toHaveBeenCalledTimes(access === "send" ? 1 : 0);
    } finally {
      disposeComposer(container);
    }
  },
);

it.each([
  { reason: "Your operator role requires a sandboxed session.", scope: "operator.write" },
  { reason: null, scope: "operator.read" },
])("disables composition before a denied send ($reason, $scope)", ({ reason, scope }) => {
  const { pane, state, context } = createRefreshChatPane(
    createGatewayBrowserClientFixture({ recoveryScopeReady: true }),
  );
  context.gateway.snapshot.hello = sessionMutationGatewayHello([scope]);
  const row: GatewaySessionRow = {
    key: state.sessionKey,
    kind: "direct",
    sharingRole: "owner",
    sendDisabledReason: reason,
  };
  state.sessionsResult = { ts: 1, path: "", count: 1, defaults, sessions: [row] };
  state.chatMessage = "Keep this draft";
  state.handleSendChat = vi.fn();
  const container = createComposerContainer();
  const draw = () => {
    pane.render();
    assert(pane.chatProps);
    renderComposerInto(container, pane.chatProps);
  };
  try {
    draw();
    const input = container.querySelector<HTMLTextAreaElement>("textarea");
    expect(input?.disabled).toBe(true);
    expect(input?.value).toBe("Keep this draft");
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled,
    ).toBe(true);
    const displayedReason = reason ?? pane.chatProps?.disabledReason;
    expect(displayedReason).toBeTruthy();
    expect(container.querySelector(".agent-chat__composer-status-text")?.textContent).toBe(
      displayedReason,
    );
    expect(input?.getAttribute("aria-describedby")).toContain("disabled-reason");
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    void pane.chatProps?.onSend();
    expect(state.handleSendChat).not.toHaveBeenCalled();

    row.sendDisabledReason = null;
    context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.write"]);
    draw();
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Keep this draft");
    expect(container.querySelector(".agent-chat__composer-status-text")).toBeNull();
    void pane.chatProps?.onSend();
    expect(state.handleSendChat).toHaveBeenCalledOnce();
  } finally {
    disposeComposer(container);
  }
});

it.each([
  { draft: "Hello", allowed: false, restricted: false },
  { draft: "Hello", allowed: false, restricted: true },
  { draft: "/models", allowed: true, restricted: true },
])(
  "admits $draft with no default (restricted: $restricted): $allowed",
  async ({ draft, allowed, restricted }) => {
    const { pane, state, context } = createRefreshChatPane(
      createGatewayBrowserClientFixture({ recoveryScopeReady: true }),
    );
    state.sessionKey = "agent:main:setup";
    context.agents.state.agentsList = makeBootRoster({ scope: "global" });
    state.handleSendChat = vi.fn();
    state.chatMessage = draft;
    state.chatModelCatalogInitialized = true;
    if (restricted) {
      state.chatModelSelectionPolicy = { restricted: true, defaultModel: null };
      state.chatModelCatalog = [];
    }
    pane.render();

    expect(pane.chatProps?.disabledBanner?.actionLabel).toBe(
      restricted ? undefined : "Set up a model",
    );
    expect(pane.chatProps?.disabledReason).toBeNull();
    expect(pane.chatProps?.canSend).toBe(true);
    void pane.chatProps?.onSend();
    expect(state.handleSendChat).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (restricted) {
      assert(pane.chatProps);
      expect(pane.chatProps.modelRequiredReason).toBe("No models are permitted by your admin.");
      const container = createComposerContainer();
      renderComposerInto(container, pane.chatProps);
      await waitForSolid(() =>
        expect(container.querySelector(".agent-chat__disabled-banner-detail")?.textContent).toBe(
          "No models are permitted by your admin.",
        ),
      );
      expect(container.querySelector(".agent-chat__disabled-banner button")).toBeNull();
      disposeComposer(container);
    }
  },
);

it.each([
  { override: "example/custom", storedModel: "retired", allowed: true },
  { override: null, storedModel: "custom", allowed: false },
])(
  "uses the current model choice $override when the role has no default",
  ({ override, storedModel, allowed }) => {
    const { pane, state, context } = createRefreshChatPane(
      createGatewayBrowserClientFixture({ recoveryScopeReady: true }),
    );
    state.sessionKey = "agent:main:choice";
    context.agents.state.agentsList = makeBootRoster({ scope: "global" });
    state.sessionsResult = {
      ts: 1,
      path: "",
      count: 1,
      defaults,
      sessions: [
        { key: state.sessionKey, kind: "direct", model: storedModel, modelProvider: "example" },
      ],
    };
    state.sessions.state.modelOverrides = { [state.sessionKey]: override };
    state.chatModelCatalog = [{ id: "custom", name: "Custom model", provider: "example" }];
    state.chatModelCatalogInitialized = true;
    state.chatModelSelectionPolicy = { restricted: true, defaultModel: null };
    state.chatMessage = "Hello";
    state.handleSendChat = vi.fn();
    pane.render();
    expect(pane.chatProps?.disabledBanner?.actionLabel).toBeUndefined();
    expect(pane.chatProps?.modelRequiredReason).toBe(allowed ? undefined : "Choose a model");
    void pane.chatProps?.onSend();
    expect(state.handleSendChat).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

it.each([
  { restricted: false, cachedDefault: false },
  { restricted: true, cachedDefault: false },
  { restricted: false, cachedDefault: true },
  { restricted: true, cachedDefault: true },
])(
  "waits for the first catalog receipt before presenting setup or historical choices (restricted: $restricted, cached default: $cachedDefault)",
  async ({ restricted, cachedDefault }) => {
    const catalog = createDeferred<ModelCatalogResult>();
    const client = createGatewayBrowserClientFixture({
      recoveryScopeReady: true,
      request: (method) =>
        method === "models.list" ? catalog.promise : { commands: [], swarmEnabled: false },
    });
    const { pane, state, context } = createRefreshChatPane(client);
    state.sessionKey = "agent:main:first-catalog";
    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "global",
      agents: [{ id: "main", model: cachedDefault ? { primary: "example/cached-default" } : {} }],
    };
    state.sessionsResult = {
      ts: 1,
      path: "",
      count: 1,
      defaults: cachedDefault
        ? { ...defaults, model: "cached-default", modelProvider: "example" }
        : defaults,
      sessions: [
        {
          key: state.sessionKey,
          kind: "direct",
          model: "primary-model",
          modelProvider: "example",
          modelOverrideSource: "user",
        },
      ],
    };
    const historyRow = state.sessionsResult.sessions[0];
    state.handleSendChat = vi.fn();
    const pending = refreshChatMetadata(state);
    const container = createComposerContainer();
    const draw = () => {
      pane.render();
      assert(pane.chatProps);
      renderComposerInto(container, pane.chatProps);
      return pane.chatProps;
    };
    try {
      const initial = draw();
      await waitForSolid(() =>
        expect(container.querySelector("[data-chat-model-select]")).not.toBeNull(),
      );
      expect(state.chatModelCatalogInitialized).toBe(false);
      expect(initial.disabledBanner).toBeUndefined();
      expect(initial.modelRequiredReason).toBeUndefined();
      expect(container.querySelector(".agent-chat__disabled-banner")).toBeNull();
      expect(container.querySelector("[data-chat-model-select]")?.getAttribute("aria-busy")).toBe(
        "false",
      );
      expect(
        container.querySelector("[data-chat-model-select]")?.getAttribute("aria-label"),
      ).not.toContain("Loading models…");
      expect(container.textContent).not.toContain("primary-model");
      expect(container.textContent).not.toContain("cached-default");
      expect(container.querySelector("[data-chat-model-option]")).toBeNull();
      state.chatMessage = "Ordinary message";
      void draw().onSend();
      expect(state.handleSendChat).toHaveBeenCalledOnce();
      state.chatMessage = "/models";
      void draw().onSend();
      expect(state.handleSendChat).toHaveBeenCalledTimes(2);
      catalog.resolve({
        models: [],
        ...(restricted
          ? { modelSelectionPolicy: { restricted: true as const, defaultModel: null } }
          : {}),
      });
      await pending;
      const settled = draw();
      expect(state.chatModelCatalogInitialized).toBe(true);
      expect(settled.disabledBanner?.actionLabel).toBe(
        !restricted && !cachedDefault ? "Set up a model" : undefined,
      );
      if (restricted) {
        expect(settled.modelRequiredReason).toBe("No models are permitted by your admin.");
        expect(container.querySelector(".agent-chat__disabled-banner button")).toBeNull();
        expect(container.textContent).not.toContain("primary-model");
        expect(container.textContent).not.toContain("cached-default");
      }
      expect(state.sessionsResult.sessions[0]).toBe(historyRow);
      expect(historyRow?.model).toBe("primary-model");
      retireChatMetadataRequests(state);
      expect(state.chatModelCatalogInitialized).toBe(false);
    } finally {
      catalog.resolve({ models: [] });
      await pending;
      retireChatMetadataRequests(state);
      disposeComposer(container);
    }
  },
);

it("keeps catalog composition independent of local model credentials", () => {
  const { pane, state, context } = createRefreshChatPane(
    createGatewayBrowserClientFixture({ recoveryScopeReady: true }),
  );
  state.sessionKey = buildCatalogSessionKey(
    { catalogId: "fixture", hostId: "gateway:local", threadId: "thread-1" },
    "main",
  );
  context.agents.state.agentsList = {
    defaultId: "main",
    mainKey: "main",
    scope: "global",
    agents: [{ id: "main", model: { primary: "example/model" } }],
  };
  state.chatModelCatalog = [
    {
      id: "model",
      name: "Model",
      provider: "example",
      available: false,
      unavailableReason: "missing-auth",
    },
  ];
  pane.render();
  expect(pane.chatProps?.modelRequiredReason).toBeUndefined();
});

describe("subagent composer", () => {
  it("keeps a spawned persistent dashboard session editable", () => {
    const { pane, state } = createRefreshChatPane();
    state.sessionKey = "agent:main:dashboard:01234567-89ab-cdef-0123-456789abcdef";
    state.sessionsResult = {
      ts: 1,
      path: "",
      count: 1,
      defaults,
      sessions: [{ key: state.sessionKey, kind: "direct", spawnedBy: "agent:main:parent" }],
    };
    state.chatMessage = "Continue this work";
    pane.render();
    const container = createComposerContainer();
    renderComposerInto(container, pane.chatProps!);

    expect(container.querySelector("textarea")).not.toBeNull();
    expect(pane.chatProps?.canSend).toBe(true);
    expect(container.textContent).not.toContain("View-only subagent");
  });

  it.each([
    { name: "subagent key", key: "agent:main:subagent:reply-owner" },
    {
      name: "subagent classification",
      key: "agent:main:reply-owner",
      row: { classification: "subagent", spawnedBy: "agent:main:parent" },
    },
    { name: "archive", key: "agent:main:reply-owner", row: { archived: true } },
  ] satisfies { name: string; key: string; row?: Partial<GatewaySessionRow> }[])(
    "keeps copy but not Reply when $name replaces the composer",
    async ({ key, ...scenario }) => {
      installTranscriptDomMocks();
      const { pane, state, context } = createRefreshChatPane();
      state.sessionKey = key;
      state.sessionsResult = {
        ts: 1,
        path: "",
        count: "row" in scenario ? 1 : 0,
        defaults,
        sessions: "row" in scenario ? [{ key, kind: "direct", ...scenario.row }] : [],
      };
      state.chatLoading = false;
      state.chatMessages = [
        {
          role: "assistant",
          content: "The workspace review is complete.",
          timestamp: 1_000,
          __openclaw: { id: "review-result", seq: 1 },
        },
      ];
      const container = document.body.appendChild(createComposerContainer());
      try {
        pane.render();
        renderChatPropsInto(container, pane.chatProps!, context);
        await waitForSolid(() =>
          expect(container.textContent).toContain("The workspace review is complete."),
        );
        expect(container.querySelector("textarea")).toBeNull();
        expect(container.querySelector(".chat-reply-btn")).toBeNull();
        expect(container.querySelector(".chat-copy-btn")).not.toBeNull();
      } finally {
        disposeChatView(container);
        resetTranscriptTestDom();
      }
    },
  );

  it.each([
    { lineage: { spawnedBy: "agent:main:parent" }, parentLoaded: true },
    { lineage: { parentSessionKey: "agent:main:parent" }, parentLoaded: true },
    {
      lineage: { spawnedBy: "agent:main:controller", parentSessionKey: "agent:main:parent" },
      parentLoaded: true,
    },
    {
      lineage: {
        key: "agent:main:worker",
        classification: "subagent",
        spawnedBy: "agent:main:parent",
      },
      parentLoaded: true,
    },
    { lineage: { spawnedBy: "agent:main:missing" }, parentLoaded: false },
    { lineage: null, parentLoaded: false },
  ] satisfies { lineage: Partial<GatewaySessionRow> | null; parentLoaded: boolean }[])(
    "replaces subagent input with parent navigation for %j",
    async ({ lineage, parentLoaded }) => {
      const { pane, state } = createRefreshChatPane();
      const parent: GatewaySessionRow = {
        key: "agent:main:parent",
        kind: "direct",
        label: "Investigation request",
        updatedAt: 1,
      };
      const child: GatewaySessionRow = {
        key: "agent:main:subagent:worker",
        kind: "direct",
        label: "Check onboarding",
        updatedAt: 2,
        ...lineage,
      };
      state.sessionKey = child.key;
      const sessions = lineage ? (parentLoaded ? [parent, child] : [child]) : [];
      state.sessionsResult = { ts: 2, path: "", count: sessions.length, defaults, sessions };
      state.chatMessage = "Retained draft";
      pane.onPaneSessionChange = vi.fn();
      state.handleSendChat = vi.fn();
      pane.render();
      const props = pane.chatProps!;
      const container = createComposerContainer();
      renderComposerInto(container, { ...props, canAbort: true, onAbort: vi.fn() });
      expect(props.canSend).toBe(false);
      void props.onSend();
      expect(state.handleSendChat).not.toHaveBeenCalled();
      expect(container.querySelector("textarea, input[type=file]")).toBeNull();
      expect(container.querySelector(".agent-chat__composer-footer")).toBeNull();
      expect(
        container.querySelector('[aria-label="Stop"], [aria-label="Stop generating"]'),
      ).toBeNull();
      await waitForSolid(() =>
        expect(container.querySelector(".agent-chat__disabled-banner")?.textContent).toContain(
          "View-only subagent",
        ),
      );
      const banner = container.querySelector(".agent-chat__disabled-banner");
      const navigate = banner?.querySelector<HTMLButtonElement>("button");
      expect(navigate?.disabled).toBe(lineage === null);
      expect(navigate?.getAttribute("title")).toBe(
        lineage === null ? "OpenClaw doesn’t have a link to the parent session." : null,
      );
      if (parentLoaded) {
        expect(banner?.textContent).toContain("Investigation request");
        navigate?.click();
        expect(pane.onPaneSessionChange).toHaveBeenCalledWith(pane.paneId, parent.key);
      }
    },
  );

  it.each([true, false])(
    "keeps an ordinary nested session reply editable while connected=%s",
    async (connected) => {
      installTranscriptDomMocks();
      const { pane, state, context } = createRefreshChatPane(
        connected ? createGatewayBrowserClientFixture() : undefined,
      );
      state.sessionKey = "agent:main:fork";
      state.sessionsResult = {
        ts: 0,
        path: "",
        count: 1,
        defaults,
        sessions: [
          {
            key: state.sessionKey,
            kind: "direct",
            updatedAt: 0,
            parentSessionKey: "agent:main:parent",
          },
        ],
      };
      state.chatLoading = false;
      state.chatModelCatalogInitialized = true;
      state.chatMessage = "Keep this draft";
      state.chatMessages = [{ role: "assistant", content: "Review complete.", timestamp: 1_000 }];
      const container = document.body.appendChild(createComposerContainer());
      const draw = () => {
        pane.render();
        renderChatPropsInto(container, pane.chatProps!, context);
      };
      try {
        draw();
        expect(pane.chatProps?.canSend).toBe(true);
        expect(container.querySelector(".agent-chat__disabled-banner")).toBeNull();
        const reply = await waitForSolid(() => {
          const button = container.querySelector<HTMLButtonElement>(".chat-reply-btn");
          expect(button).not.toBeNull();
          return button;
        });
        reply!.click();
        expect(state.chatReplyTarget?.text).toBe("Review complete.");
        draw();
        await import("./components/chat-composer-reply-preview.tsx");
        await waitForSolid(() =>
          expect(container.querySelector(".chat-reply-preview__text")?.textContent).toBe(
            "Review complete.",
          ),
        );
        expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
          "Keep this draft",
        );
      } finally {
        disposeChatView(container);
        resetTranscriptTestDom();
      }
    },
  );
});
