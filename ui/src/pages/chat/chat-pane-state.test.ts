import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_CODE_BROWSER_LOGIN } from "../../../../packages/gateway-protocol/src/server-capabilities.ts";
import type { ChatImageRenditionWidth } from "../../../../src/shared/chat-image-renditions.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionsListResult } from "../../api/types.ts";
import { reconcileSessionHistory } from "../../lib/sessions/reconcile.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { GatewayRequestHandler } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
} from "./chat-application-context.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { createTestPageState } from "./chat-page-state.test-support.ts";
import { createChatPaneResourceProps } from "./chat-pane-resource-presentation.ts";
import {
  bindChatPaneRunRecovery,
  createChatPaneRunRecoveryActions,
} from "./chat-pane-run-recovery.ts";
import { applySelectedSessionProjection, SessionParticipationTracker } from "./chat-pane-state.ts";

function projectionState(): Parameters<typeof applySelectedSessionProjection>[0] {
  return {
    chatEffectiveQueueMode: "interrupt",
    chatQueueModeOverride: "interrupt",
    selectedChatSessionArchived: true,
    selectedChatSessionIncognito: true,
  };
}

describe("applySelectedSessionProjection", () => {
  it.each([
    undefined,
    {
      archived: false,
      effectiveQueueMode: "followup",
      key: "agent:main:main",
      kind: "direct",
      queueMode: "followup",
      updatedAt: 1,
    },
  ] as const)("projects selected metadata only when its row is present: %j", (row) => {
    const state = projectionState();
    expect(applySelectedSessionProjection(state, row)).toBe(row !== undefined);
    expect(state).toEqual(
      row
        ? {
            chatEffectiveQueueMode: "followup",
            chatQueueModeOverride: "followup",
            selectedChatSessionArchived: false,
            selectedChatSessionIncognito: false,
          }
        : {
            chatEffectiveQueueMode: "interrupt",
            chatQueueModeOverride: "interrupt",
            selectedChatSessionArchived: true,
            selectedChatSessionIncognito: true,
          },
    );
  });

  it("adopts an archived routed row published after the active list omitted it", () => {
    const routedKey = "agent:main:dashboard:cold-archive";
    const activeResult: SessionsListResult = {
      count: 1,
      defaults: { contextTokens: null, model: null, modelProvider: null },
      path: "",
      sessions: [{ key: "agent:main:main", kind: "direct", updatedAt: 2 }],
      ts: 2,
    };
    const published = reconcileSessionHistory(
      activeResult,
      {
        archived: true,
        key: routedKey,
        kind: "direct",
        label: "Archived planning",
        updatedAt: 1,
      },
      undefined,
      { archivedFilter: "all" },
    );
    const state = { ...projectionState(), selectedChatSessionArchived: false };
    const selected = published?.sessions.find((row) =>
      areUiSessionKeysEquivalent(row.key, routedKey),
    );

    expect(applySelectedSessionProjection(state, selected)).toBe(true);
    expect(state.selectedChatSessionArchived).toBe(true);

    const afterNavigation = reconcileSessionHistory(published, selected, undefined, {
      archivedFilter: "active",
    });
    expect(afterNavigation?.sessions.map((row) => row.key)).toEqual(["agent:main:main"]);
  });
});

describe("pane artifact downloads", () => {
  afterEach(() => vi.unstubAllGlobals());

  const artifact = {
    id: "artifact-1",
    type: "image",
    title: "image",
    mimeType: "image/png",
    download: { mode: "bytes" },
  };
  const inline = { artifact, encoding: "base64", data: "cG5n" };
  const preview = {
    artifact: { ...artifact, mimeType: "image/webp" },
    encoding: "base64",
    data: "cHJldmlldw==",
  };
  const ticket = "/api/artifacts/download/connection/ticket";
  const legacy = {
    url: "/api/chat/media/outgoing/main/image/full?mediaTicket=ticket",
    expiresAt: "2026-07-28T00:00:00.000Z",
  };

  function setup(request: GatewayRequestHandler, gatewayUrl = "wss://control.test") {
    const client = createGatewayBrowserClientFixture({ gatewayUrl, request });
    const state = createTestPageState(
      makeChatHost({ client, connected: true, connectionEpoch: 1 }),
    );
    const context = createInitializationContext(client);
    const props = createChatPaneResourceProps();
    const resolve = props(state, context).resolveArtifactDownload;
    expect(props(state, context).resolveArtifactDownload).toBe(resolve);
    return { state, resolve };
  }

  it.each<{
    page?: string;
    gateway?: string;
    http: boolean;
    variant?: "full" | "thumbnail";
    previewWidth?: ChatImageRenditionWidth;
    legacyUrl?: boolean;
  }>([
    { http: true },
    { http: true, variant: "thumbnail" },
    { http: true, variant: "full" },
    { gateway: "wss://remote.test", http: false },
    { gateway: "wss://remote.test", http: false, variant: "thumbnail" },
    { page: "http://control.test", gateway: "ws://control.test", http: true, variant: "thumbnail" },
    { gateway: "wss://remote.test", http: false, legacyUrl: true },
    ...([480, 1920] as const).map((previewWidth) => ({
      gateway: "wss://remote.test",
      http: false,
      variant: "thumbnail" as const,
      previewWidth,
    })),
  ] as const)(
    "selects transport for $page -> $gateway (variant=$variant, width=$previewWidth, legacy=$legacyUrl)",
    async ({
      page = "https://control.test",
      gateway = "wss://control.test",
      http,
      variant,
      previewWidth,
      legacyUrl,
    }) => {
      vi.stubGlobal("location", new URL(page));
      const blob = new Blob(["preview"], {
        type: variant === "thumbnail" ? "image/webp" : "image/png",
      });
      const fetchMock = vi.fn(async () => ({
        ok: true,
        headers: new Headers({ "Content-Disposition": ' AtTaChMeNt ; filename="image.png" ' }),
        blob: async () => blob,
      }));
      vi.stubGlobal("fetch", fetchMock);
      const request = vi.fn().mockResolvedValue(
        legacyUrl
          ? {
              artifact: { ...artifact, download: { mode: "url" } },
              url: ` ${legacy.url} `,
              expiresAt: ` ${legacy.expiresAt} `,
            }
          : http
            ? {
                artifact:
                  variant === "thumbnail" ? { ...artifact, mimeType: "image/jpeg" } : artifact,
                url: ticket,
              }
            : variant === "thumbnail"
              ? preview
              : inline,
      );
      const { state, resolve } = setup(request, gateway);
      state.resourceBasePath = "/mount";
      const params = {
        sessionKey: previewWidth ? "main" : "agent:main:main",
        artifactId: artifact.id,
      };
      const result = await resolve({ ...params, variant, previewWidth });
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "artifacts.download",
        {
          ...params,
          ...(variant === "thumbnail" ? { previewWidth: previewWidth ?? 960 } : {}),
          ...(http ? { transport: "http" } : {}),
        },
        { timeoutMs: 30_000 },
      );
      if (http) {
        const url = `/mount${ticket}${variant === "thumbnail" ? "?variant=thumbnail&width=960" : ""}`;
        expect(result).toEqual({ url, blob });
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(url, {
          credentials: "same-origin",
          redirect: "error",
          signal: expect.any(AbortSignal),
        });
      } else {
        expect(result).toEqual(
          legacyUrl
            ? legacy
            : {
                url:
                  variant === "thumbnail"
                    ? "data:image/webp;base64,cHJldmlldw=="
                    : "data:image/png;base64,cG5n",
              },
        );
        expect(fetchMock).not.toHaveBeenCalled();
      }
    },
  );

  it.each<{
    failure: string;
    mimeType: string;
    type: string;
    reject: boolean;
    variant?: "thumbnail";
    previewWidth?: ChatImageRenditionWidth;
  }>([
    {
      failure: "preview unavailable",
      mimeType: "image/png",
      type: "image",
      reject: false,
      variant: "thumbnail",
      previewWidth: 480,
    },
    { failure: "network", mimeType: "image/png", type: "image", reject: false, variant: undefined },
    {
      failure: "network",
      mimeType: "image/png",
      type: "image",
      reject: true,
      variant: "thumbnail" as const,
    },
    {
      failure: "missing route",
      mimeType: "image/png",
      type: "image",
      reject: true,
      variant: "thumbnail" as const,
    },
    { failure: "missing route", mimeType: "image/png", type: "image", reject: false },
    { failure: "SPA fallback", mimeType: "image/png", type: "image", reject: false },
    { failure: "wrong content type", mimeType: "image/png", type: "image", reject: false },
    { failure: "unsafe SVG", mimeType: "image/svg+xml", type: "image", reject: true },
    { failure: "unsafe HTML", mimeType: "text/html", type: "image", reject: true },
    { failure: "non-image artifact", mimeType: "image/png", type: "file", reject: true },
  ])(
    "reauthorizes failed transfers but rejects unsafe blobs: $failure",
    async ({ failure, mimeType, type, reject, variant, previewWidth }) => {
      vi.stubGlobal("location", new URL("https://control.test"));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          if (failure === "network" || previewWidth) {
            throw new TypeError("Failed to fetch");
          }
          return {
            ok: failure !== "missing route",
            status: failure === "missing route" ? 404 : 200,
            headers: new Headers(
              reject || failure === "wrong content type"
                ? { "Content-Disposition": 'attachment; filename="artifact"' }
                : {},
            ),
            blob: async () => new Blob(["untrusted"], { type: reject ? mimeType : "text/html" }),
          };
        }),
      );
      const download = { artifact: { ...artifact, mimeType, type }, url: ticket };
      const request = vi
        .fn()
        .mockResolvedValueOnce(download)
        .mockResolvedValue(
          previewWidth ? null : variant === "thumbnail" ? preview : reject ? download : inline,
        );
      const { resolve } = setup(request);
      const params = {
        sessionKey: previewWidth ? "main" : "agent:main:main",
        artifactId: artifact.id,
        ...(previewWidth ? { previewWidth } : {}),
      };
      const result = await resolve({ ...params, variant });
      if (variant === "thumbnail" && !previewWidth) {
        expect(result).toEqual({ url: "data:image/webp;base64,cHJldmlldw==" });
        expect(request.mock.calls.map(([, requestParams]) => requestParams)).toEqual([
          {
            sessionKey: "agent:main:main",
            artifactId: artifact.id,
            previewWidth: 960,
            transport: "http",
          },
          { sessionKey: "agent:main:main", artifactId: artifact.id, previewWidth: 960 },
        ]);
      } else if (reject) {
        expect(result).toBeNull();
        expect(request).toHaveBeenCalledOnce();
      } else {
        expect(result).toEqual(previewWidth ? null : { url: "data:image/png;base64,cG5n" });
        expect(request.mock.calls.map(([, requestParams]) => requestParams)).toEqual([
          { ...params, transport: "http" },
          params,
        ]);
      }
    },
  );

  it.each([
    ["epoch", "transfer", undefined],
    ["epoch", "transfer", "thumbnail"],
    ...(["client", "epoch", "abort", "disconnect", "reconnect"] as const).map(
      (change) => [change, "import", undefined] as const,
    ),
  ] as const)("discards downloads on %s during %s (%s)", async (change, during, variant) => {
    vi.stubGlobal("location", new URL("https://control.test"));
    const transfer = createDeferred<Response>();
    const started = createDeferred();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return transfer.promise;
      }),
    );
    const request = vi.fn().mockResolvedValue({ artifact, url: ticket });
    const { state, resolve } = setup(request);
    const controller = new AbortController();
    if (change === "reconnect") {
      state.connected = false;
    }
    const pending = resolve(
      { sessionKey: "main", artifactId: artifact.id, variant },
      controller.signal,
    );
    if (during === "transfer") {
      await started.promise;
    }
    if (change === "client") {
      state.client = createGatewayBrowserClientFixture({ request });
    } else if (change === "epoch") {
      state.connectionEpoch += 1;
    } else if (change === "abort") {
      controller.abort();
    } else {
      state.connected = change === "reconnect";
    }
    if (during === "transfer") {
      transfer.reject(new TypeError("Connection changed"));
    }
    await expect(pending).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(during === "transfer" ? 1 : 0);
  });
});

describe("SessionParticipationTracker", () => {
  const resolve = (
    tracker: SessionParticipationTracker,
    patch: Partial<Parameters<SessionParticipationTracker["resolve"]>[0]> = {},
  ) =>
    tracker.resolve({
      catalog: false,
      listLoading: false,
      sessionKey: "agent:main:tracked",
      session: undefined,
      ...patch,
    });

  it.each([
    { visibility: "draft", sharingRole: "member", blocked: true },
    { visibility: "read-only", sharingRole: "viewer", blocked: true },
    { visibility: "shared", sharingRole: "member", blocked: false },
  ] as const)(
    "holds only observed restrictions while refreshing: $visibility",
    ({ visibility, sharingRole, blocked }) => {
      const tracker = new SessionParticipationTracker();
      expect(resolve(tracker, { session: { visibility, sharingRole } })).toBe(blocked);
      expect(resolve(tracker, { listLoading: true })).toBe(blocked);
      expect(resolve(tracker)).toBe(false);
      expect(resolve(tracker, { session: { visibility: "shared", sharingRole: "member" } })).toBe(
        false,
      );
      expect(resolve(tracker, { listLoading: true })).toBe(false);
    },
  );

  it.each(["connection", "agent"] as const)("scopes held restrictions to the %s", (change) => {
    const tracker = new SessionParticipationTracker();
    const sessionKey = "main\0global";
    expect(
      resolve(tracker, { sessionKey, session: { visibility: "draft", sharingRole: "member" } }),
    ).toBe(true);
    expect(resolve(tracker, { sessionKey, listLoading: true })).toBe(true);
    if (change === "connection") {
      tracker.reset();
      expect(resolve(tracker, { sessionKey, listLoading: true })).toBe(false);
    } else {
      expect(resolve(tracker, { sessionKey: "work\0global", listLoading: true })).toBe(false);
      expect(resolve(tracker, { sessionKey, listLoading: true })).toBe(true);
    }
  });
});

describe("failed run recovery actions", () => {
  it.each([
    { failoverReason: "rate_limit", hasReset: true },
    { failoverReason: "rate_limit", hasReset: false },
    { failoverReason: "billing", hasReset: false },
  ])(
    "continues $failoverReason (reset: $hasReset) after confirmed switch and explicit current click",
    ({ failoverReason, hasReset }) => {
      const state = {
        sessionKey: "session-a",
        connected: true,
        chatRunId: null,
        chatSending: false,
        chatStream: null as string | null,
        handleSendChat: vi.fn(async () => {}),
      };
      const failure = {
        runId: "run-a",
        summary: "Rate limited",
        cause: {
          provider: "openai",
          model: "large",
          failoverReason,
          ...(hasReset ? { rateLimitResetAt: Date.now() + 60_000 } : {}),
        },
      };
      let modelProvider = "openai";
      let model: string | undefined = "large";
      let switching = false;
      let canContinue = true;
      let latest = "run-a";
      const { providerFailureContinue } = createChatPaneRunRecoveryActions(state, {
        canSend: true,
        isCurrent: () => true,
        latestFailedRunId: () => latest,
        canContinue: () => canContinue,
        readConfirmedModel: () => (switching ? undefined : { modelProvider, model }),
      });
      const action = () => providerFailureContinue?.(failure);
      expect(action()).toBeUndefined();
      model = "small";
      // A different model ID doesn't establish that the account's limit was lifted.
      expect(action()).toBeUndefined();
      modelProvider = " OpenAI-Codex ";
      expect(action()).toBeUndefined();
      if (failoverReason === "rate_limit") {
        modelProvider = " ";
        expect(action()).toBeUndefined();
      }
      modelProvider = "alternate";
      model = undefined;
      expect(action()).toBeUndefined();
      model = "small";
      switching = true;
      expect(action()).toBeUndefined();
      switching = false;
      const click = action();
      expect(click).toBeTypeOf("function");
      expect(state.handleSendChat).not.toHaveBeenCalled();
      state.chatStream = "in flight";
      click?.();
      state.chatStream = null;
      canContinue = false;
      click?.();
      canContinue = true;
      latest = "run-b";
      click?.();
      latest = "run-a";
      modelProvider = "openai";
      click?.();
      modelProvider = "alternate";
      model = undefined;
      click?.();
      model = "small";
      switching = true;
      click?.();
      expect(state.handleSendChat).not.toHaveBeenCalled();
      switching = false;
      click?.();
      expect(state.handleSendChat).toHaveBeenCalledExactlyOnceWith(
        "Continue from where you stopped. Check which actions already completed before retrying anything.",
        { recoveryRunId: "run-a" },
      );
    },
  );
  it("requires a known elapsed reset to continue on the same route", () => {
    using now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_800_000_000_000);
    const { providerFailureContinue } = createChatPaneRunRecoveryActions(
      {
        sessionKey: "session-a",
        connected: true,
        chatRunId: null,
        chatSending: false,
        handleSendChat: vi.fn(async () => {}),
      },
      {
        canSend: true,
        isCurrent: () => true,
        latestFailedRunId: () => "run-a",
        canContinue: () => true,
        readConfirmedModel: () => undefined,
      },
    );
    const action = (rateLimitResetAt?: number) =>
      providerFailureContinue?.({
        runId: "run-a",
        summary: "Rate limited",
        cause: { provider: "acme", failoverReason: "rate_limit", rateLimitResetAt },
      });
    expect(action()).toBeUndefined();
    expect(action(1_800_000_000_000)).toBeTypeOf("function");
    expect(action(1_800_000_000_001)).toBeUndefined();
  });
  it("continues once from the current failed run without replaying the original prompt", () => {
    const state = {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null as string | null,
      chatSending: false,
      handleSendChat: vi.fn(async () => {
        state.chatSending = true;
      }),
    };
    let current = true;
    const actions = createChatPaneRunRecoveryActions(state, {
      canSend: true,
      isCurrent: () => current,
      latestFailedRunId: () => "run-a",
    });
    actions.onRetryRun?.("old-run");
    expect(state.handleSendChat).not.toHaveBeenCalled();
    actions.onRetryRun?.("run-a");
    actions.onRetryRun?.("run-a");
    expect(state.handleSendChat).toHaveBeenCalledOnce();
    state.chatSending = false;
    current = false;
    actions.onRetryRun?.("run-a");
    expect(state.handleSendChat).toHaveBeenCalledOnce();
  });
  it.each([
    ["claude-cli", "operator.admin", true, false, true, false, true],
    ["anthropic", "operator.admin", true, false, false, true, true],
    ["claude-cli", "operator.admin", true, true, false, true, true],
    ["claude-cli", "operator.read", true, false, false, false, true],
    ["claude-cli", "operator.admin", false, false, false, false, true],
    ["claude-cli", "operator.admin", true, false, false, false, false],
  ] as const)(
    "gates %s login for %s, method=%s cloud=%s, case %#",
    (provider, scope, advertised, cloud, allowed, remote, nativeLogin) => {
      const client = createGatewayBrowserClientFixture();
      const key = "agent:main:main";
      const state = createTestPageState(makeChatHost({ client, sessionKey: key, connected: true }));
      state.sessionsResult = {
        ts: 1,
        path: "",
        count: 1,
        defaults: { model: null, modelProvider: null, contextTokens: null },
        sessions: [
          {
            key,
            kind: "direct",
            updatedAt: 1,
            sessionId: "original",
            status: "failed",
            lastRunId: "failed",
            execNode: "retained-node",
            ...(cloud
              ? {
                  placement: {
                    state: "requested" as const,
                    generation: 1,
                    createdAtMs: 1,
                    updatedAtMs: 1,
                    stateChangedAtMs: 1,
                  },
                }
              : {}),
          },
        ],
      };
      const context = createInitializationContext(client);
      const hello = gatewayHelloForMethods(advertised ? ["models.authLogin"] : [], [scope]);
      context.gateway.snapshot.hello = {
        ...hello,
        features: {
          ...hello.features,
          capabilities: nativeLogin ? [CLAUDE_CODE_BROWSER_LOGIN] : [],
        },
      };
      const actions = bindChatPaneRunRecovery(
        state,
        context,
        { canSend: true, isCurrent: () => true },
        undefined,
      );
      expect(actions.remoteClaudeHost?.(provider)).toBe(remote);
      const notice = {
        runId: "failed",
        summary: "Failed",
        cause: { provider, failoverReason: "auth" as const },
      };
      if (!advertised || !nativeLogin || scope !== "operator.admin") {
        expect(actions.readClaudeSignInTarget).toBeUndefined();
      }
      expect(Boolean(actions.readClaudeSignInTarget?.(notice))).toBe(allowed);
    },
  );

  it("only resolves the sign-in target for the active failure in its original chat", () => {
    const state = {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat: vi.fn(async () => {}),
    };
    const target = {
      agentId: "main",
      client: createGatewayBrowserClientFixture({ request: vi.fn() }),
    };
    const actions = createChatPaneRunRecoveryActions(state, {
      canSend: true,
      isCurrent: () => true,
      latestFailedRunId: () => "run-a",
      claudeSignInTarget: () => target,
    });
    expect(
      actions.readClaudeSignInTarget?.({ runId: "old-run", summary: "Example" }),
    ).toBeUndefined();
    expect(actions.readClaudeSignInTarget?.({ runId: "run-a", summary: "Example" })).toBe(target);
    state.sessionKey = "session-b";
    expect(
      actions.readClaudeSignInTarget?.({ runId: "run-a", summary: "Example" }),
    ).toBeUndefined();
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });

  it("binds settings, refresh, and new session only to the current idle failure", () => {
    const state = {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null as string | null,
      chatSending: false,
      handleSendChat: vi.fn(async () => {}),
    };
    const openModels = vi.fn();
    const refresh = vi.fn();
    const start = vi.fn();
    let latestFailedRunId = "run-a";
    const actions = createChatPaneRunRecoveryActions(state, {
      canSend: true,
      canRetry: false,
      isCurrent: () => true,
      latestFailedRunId: () => latestFailedRunId,
      runFailureModelsAction: (provider) => (provider === "acme" ? openModels : undefined),
      onRefreshRunFailure: refresh,
      onStartNewSession: start,
    });
    const modelsAction = actions.runFailureModelsAction?.("run-a", "acme");
    expect(modelsAction).toBeTypeOf("function");
    const invoke = () => {
      modelsAction?.();
      actions.onRefreshRunFailure?.("run-a");
      actions.onStartNewSession?.("run-a");
    };
    expect(actions.onRetryRun).toBeUndefined();
    invoke();
    state.chatSending = true;
    expect(actions.runFailureModelsAction?.("run-a", "acme")).toBeTypeOf("function");
    invoke();
    state.chatSending = false;
    state.chatRunId = "active-run";
    expect(actions.runFailureModelsAction?.("run-a", "acme")).toBeUndefined();
    invoke();
    state.chatRunId = null;
    latestFailedRunId = "run-b";
    invoke();
    expect(openModels).toHaveBeenCalledExactlyOnceWith();
    expect(refresh).toHaveBeenCalledExactlyOnceWith();
    expect(start).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("rejects a retained retry after its provider changes", () => {
    const state = {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat: vi.fn(async () => {}),
    };
    let modelProvider = "original-provider";
    const options = {
      canSend: true,
      isCurrent: () => true,
      latestFailedRunId: () => "run-a",
      readConfirmedModel: () => ({ modelProvider, model: "same-model-id" }),
      cancelRetry: vi.fn(),
      onStartNewSession: vi.fn(),
    };
    const actions = createChatPaneRunRecoveryActions(state, options);
    modelProvider = "replacement-provider";
    actions.onRetryRun?.("run-a");
    expect(options.cancelRetry).not.toHaveBeenCalled();
    expect(state.handleSendChat).not.toHaveBeenCalled();
    actions.onStartNewSession?.("run-a", "Recover in a new session");
    expect(options.onStartNewSession).toHaveBeenCalledExactlyOnceWith("Recover in a new session");
    modelProvider = "original-provider";
    actions.onRetryRun?.("run-a");
    expect(options.cancelRetry).toHaveBeenCalledOnce();
    expect(state.handleSendChat).toHaveBeenCalledExactlyOnceWith(
      "Continue from where you stopped. Check which actions already completed before retrying anything.",
      { recoveryRunId: "run-a" },
    );
  });

  it("does not expose actions without their capabilities", () => {
    const state = {
      sessionKey: "session-a",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat: vi.fn(async () => {}),
    };
    expect(
      createChatPaneRunRecoveryActions(state, {
        canSend: false,
        isCurrent: () => true,
        latestFailedRunId: () => "run-a",
      }),
    ).toMatchObject({
      onRetryRun: undefined,
      onStartNewSession: undefined,
      runFailureModelsAction: undefined,
      onRefreshRunFailure: undefined,
    });
  });
});
