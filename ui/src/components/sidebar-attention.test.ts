/* @vitest-environment jsdom */

import { GatewayErrorDetailCodes } from "@openclaw/gateway-protocol/gateway-error-details";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";
import type { ApplicationContext, ApplicationGateway } from "../app/context.ts";
import {
  createGatewayEvent,
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "../app/gateway-store.test-support.ts";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { createApplicationOverlays } from "../app/overlays.ts";
import {
  createSidebarAttentionStore,
  type SidebarAttentionStore,
} from "../app/sidebar-attention-store.ts";
import { getCronInventory } from "../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../lib/cron/inventory-source.ts";
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { gatewayRequestError } from "../test-helpers/gateway-errors.test-support.ts";
import { createStorageMock as createTestStorageMock } from "../test-helpers/storage.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import {
  dismissSidebarAttention,
  isSidebarAttentionDismissed,
  reconcileSidebarAttentionDismissals,
} from "./sidebar-attention-dismissals.ts";
import { buildSidebarAttentionEntries } from "./sidebar-attention-items.ts";
import { cronPage, eventJob } from "./sidebar-attention-store.test-support.ts";
import { SidebarAttentionStoreOwner } from "./sidebar-attention-store.ts";
import { resolveSidebarUpdateAttention } from "./sidebar-attention-update.ts";
import { inboxMention } from "./sidebar-inbox.test-support.ts";
import "./sidebar-attention.tsx";

const ATTENTION_KEY = 'openclaw.control.sidebarAttention.v2:["ws://gateway.test","alice"]';

function cronResponse(id?: string) {
  return { ...cronPage(id), snapshotRevision: "sidebar-attention-cron-fixture" };
}

const mentionItem = (id: string) => ({ ...inboxMention(id), sessionKey: "agent:writer:review" });

function authStatus(ts: number, status: "missing" | "ok" = "missing"): ModelAuthStatusResult {
  return { ts, providers: [{ provider: "openai", displayName: "OpenAI", status, profiles: [] }] };
}

function authItems(agentId: string, modelAuthStatus = authStatus(1)) {
  return buildSidebarAttentionEntries({
    modelAuthStatus,
    modelAuthAgentId: agentId,
    now: 0,
  }).filter((item) => item.kind === "modelAuthExpired");
}

function selection(selectedId: string, scopeId: string | null = selectedId) {
  return {
    state: { selectedId, scopeId },
    subscribe: () => () => undefined,
  } as unknown as ApplicationContext["agentSelection"];
}

function respond(responses: Record<string, unknown>) {
  return vi.fn(async (method: string) => {
    if (!Object.hasOwn(responses, method)) {
      throw new Error(`Unexpected request: ${method}`);
    }
    const response = responses[method];
    return typeof response === "function" ? response() : response;
  });
}

function queuedResponses(responses: Record<string, unknown[]>) {
  return vi.fn((method: string) => {
    const response = responses[method]?.shift();
    if (!response) {
      throw new Error(`Unexpected request: ${method}`);
    }
    return Promise.resolve(response);
  });
}

function eventGateway(
  snapshot: object,
  connection: Partial<ApplicationGateway["connection"]> = { gatewayUrl: "ws://gateway.test" },
) {
  const harness = createGatewayHarness(null);
  harness.update(snapshot);
  Object.assign(harness.gateway.connection, connection);
  return {
    gateway: harness.gateway,
    emit: (event: string) => harness.emitEvent(event, {}),
  };
}

function issues(element: ParentNode, suffix: string) {
  return element.querySelector<HTMLElement>(`.sidebar-issues-${suffix}`);
}

function attention(element: ParentNode, kind: string) {
  return element.querySelector(`[data-attention-kind="${kind}"]`);
}

function authText(element: ParentNode) {
  return attention(element, "modelAuthExpired")?.textContent?.replace(/\s+/g, " ");
}

async function openPanel(element: ParentNode, trigger: HTMLButtonElement) {
  trigger.click();
  await waitForFast(() => expect(issues(element, "panel")).not.toBeNull());
}

describe("model auth attention", () => {
  it.each([
    [undefined, undefined, true],
    ["expired", undefined, false],
    ["expired", Date.now() + 3_600_000, false],
    ["expired", 1, true],
  ] as const)(
    "requires sign-in for nonrenewable OAuth expiry but not a pending refresh (%s)",
    (reasonCode, refreshExpiresAt, requiresSignIn) => {
      const items = authItems("main", {
        ts: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            status: "expired",
            profiles: [
              {
                profileId: "openai:account",
                type: "oauth",
                status: "expired",
                reasonCode,
                refreshExpiresAt,
              },
            ],
          },
        ],
      });
      if (requiresSignIn) {
        expect(items[0]).toMatchObject({
          kind: "modelAuthExpired",
          inlineAction: { label: "Sign in", routeId: "model-providers" },
        });
      } else {
        expect(items).toEqual([]);
      }
    },
  );
  it.each([
    ["oauth", "Sign-in required", "Sign in"],
    ["api_key", "API key needs attention", "Update API key"],
    ["token", "Account needs attention", "Review account"],
  ] as const)("offers the right recovery for %s", (type, status, action) => {
    const snapshot = authStatus(1);
    snapshot.providers = [
      {
        provider: "openai",
        displayName: "OpenAI",
        status: "missing",
        profiles: [{ profileId: "openai:test", type, status: "missing" }],
      },
    ];
    const item = authItems("main", snapshot)[0];
    expect(item?.meta?.status).toBe(status);
    expect(item?.inlineAction?.label).toBe(action);
    expect(item?.detail).toContain(status);
  });
  it.each([
    ["setup_inactive", "refresh_failed", [["Sign in", "Signed-in account"]]],
    [
      undefined,
      "refresh_failed",
      [
        ["Sign in", "Signed-in account"],
        ["Update API key", "API key"],
      ],
    ],
    ["missing_credential", "expired", [["Review account", "main"]]],
    ["setup_inactive", "expired", []],
  ] as const)(
    "handles mixed account inventory with reason %s and OAuth %s",
    (reasonCode, oauthReason, expected) => {
      const snapshot = authStatus(1);
      snapshot.providers = [
        {
          provider: "openai",
          displayName: "OpenAI",
          status: "expired",
          profiles: [
            { profileId: "openai:a-key", type: "api_key", status: "missing", reasonCode },
            {
              profileId: "openai:z-login",
              type: "oauth",
              status: "expired",
              reasonCode: oauthReason,
            },
          ],
        },
      ];
      const items = authItems("main", snapshot);
      expect(items.map((item) => [item.inlineAction?.label, item.meta?.context])).toEqual(expected);
    },
  );
  it.each([
    { type: "api_key", status: "static", reconnectRequired: true },
    { type: "token", status: "expired", logoutSupported: true },
  ] as const)("opens provider settings for a $type without a direct repair", (profile) => {
    const snapshot = authStatus(1, "ok");
    snapshot.providers[0]!.profiles.push({ profileId: "openai:managed", ...profile });
    expect(authItems("main", snapshot)[0]?.action).toEqual({
      kind: "navigate",
      routeId: "model-providers",
      search: "?provider=openai",
    });
  });
  it("shares a dismissal only when both agents use the same shared account", () => {
    const snapshot = authStatus(1, "ok");
    const profile = {
      profileId: "openai:team",
      type: "api_key",
      status: "static",
      reconnectRequired: true,
      shared: true,
    } as const;
    snapshot.providers[0]!.profiles = [profile];
    const first = authItems("main", snapshot)[0]!;
    const second = authItems("writer", snapshot)[0]!;
    const shared = { modelAuthExpired: [first.dismissal!.signature] };
    expect(isSidebarAttentionDismissed(shared, second.dismissal!)).toBe(true);
    expect(second.inlineAction?.agentId).toBe("writer");
    snapshot.providers[0]!.profiles = [{ ...profile, shared: undefined }];
    const local = authItems("writer", snapshot)[0]!.dismissal!;
    expect(isSidebarAttentionDismissed(shared, local)).toBe(false);
    expect(
      isSidebarAttentionDismissed({ modelAuthExpired: [local.signature] }, second.dismissal!),
    ).toBe(false);
  });
  it("does not apply a missing provider dismissal to another agent or a new account failure", ({
    onTestFinished,
  }) => {
    vi.stubGlobal("localStorage", createTestStorageMock());
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const missing = authItems("main")[0]!.dismissal!;
    const dismissed = dismissSidebarAttention(ATTENTION_KEY, missing);
    expect(isSidebarAttentionDismissed(dismissed, authItems("writer")[0]!.dismissal!)).toBe(false);
    const snapshot = authStatus(2);
    const provider = snapshot.providers[0]!;
    provider.status = "expired";
    provider.profiles = ["Work", "Studio"].map((displayName) => ({
      displayName,
      profileId: `openai:${displayName}`,
      email: "team@example.test",
      type: "oauth",
      status: "expired",
      reasonCode: "refresh_failed",
    }));
    provider.profileOrder = ["openai:Studio"];
    const items = authItems("main", snapshot);
    const stored = reconcileSidebarAttentionDismissals({
      key: ATTENTION_KEY,
      active: items.map((item) => item.dismissal!),
      scope: { modelAuthAgentId: "main", modelAuthStatus: snapshot },
    });
    expect(isSidebarAttentionDismissed(stored, items[1]!.dismissal!)).toBe(false);
    expect(items.map((item) => item.meta?.context)).toEqual(["Work", "Studio"]);
  });

  it("keeps a missing canonical route visible beside CLI OAuth", () => {
    const items = authItems("main", {
      ts: 1,
      providers: [
        { provider: "anthropic", displayName: "Claude", status: "missing", profiles: [] },
        {
          provider: "claude-cli",
          displayName: "Claude",
          status: "expiring",
          profiles: [{ profileId: "anthropic:claude-cli", type: "oauth", status: "expiring" }],
        },
      ],
    });

    expect(items.some((entry) => entry.kind === "modelAuthExpired")).toBe(true);
  });

  it("presents expired providers to the custodian with raw status", () => {
    const item = authItems("main")[0];
    expect(item).toMatchObject({
      label: "OpenAI",
      inlineAction: { label: "Review account", routeId: "model-providers" },
    });
    const action = item?.action;
    expect(action).toMatchObject({ kind: "askCustodian" });
    if (action?.kind !== "askCustodian") {
      throw new Error("expected model auth custodian action");
    }
    expect(action.alert.facts).toEqual(["OpenAI: missing"]);
    expect(action.alert.question).toContain("OpenAI: missing");
    expect(action.alert.action?.target).toEqual({
      kind: "navigate",
      routeId: "model-providers",
    });
  });
});

describe("sidebar attention refresh ownership", () => {
  const stores = new Set<SidebarAttentionStore>();
  afterEach(() => {
    for (const store of stores) {
      store.dispose();
    }
    stores.clear();
    vi.restoreAllMocks();
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mountAttention(
    overrides: Partial<
      Pick<ApplicationContext, "agentSelection" | "settingsAgentSelection" | "gateway" | "overlays">
    > = {},
    chat = false,
  ) {
    const sources = {
      config: { current: { openclawIdEnabled: false }, subscribe: () => () => undefined },
      gateway: {
        snapshot: { phase: "connected", client: null, hello: null },
        connection: { gatewayUrl: "" },
        subscribe: () => () => undefined,
        subscribeEvents: () => () => undefined,
      },
      overlays: { snapshot: { approvalQueue: [] }, subscribe: () => () => undefined },
      agentSelection: {
        state: { selectedId: null, scopeId: null },
        subscribe: () => () => undefined,
      },
      ...overrides,
      agents: { state: { agentsList: null }, subscribe: () => () => undefined },
    } as unknown as Parameters<typeof createSidebarAttentionStore>[0];
    const store = createSidebarAttentionStore(sources);
    if (!chat) {
      store.activate(SidebarAttentionStoreOwner);
    }
    stores.add(store);
    const provider = createApplicationContextProvider({
      ...sources,
      sidebarAttention: store,
    } as unknown as ApplicationContext);
    const element = document.createElement("openclaw-sidebar-attention");
    if (chat) {
      element.activeRouteId = "chat";
    }
    provider.append(element);
    document.body.append(provider);

    await waitForFast(() => expect(issues(element, "button")).not.toBeNull());
    const trigger = element.querySelector<HTMLButtonElement>(".sidebar-issues-button")!;
    return { element, provider, store, trigger };
  }

  it("prewarms without opening and keeps the attention panel inside its top-layer menu surface", async () => {
    const { element, trigger } = await mountAttention();
    trigger.focus();
    await vi.dynamicImportSettled();
    flush();
    expect(issues(element, "panel")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.click();
    await vi.dynamicImportSettled();
    flush();

    const panel = issues(element, "panel");
    expect(panel).not.toBeNull();
    expect(panel?.closest("openclaw-menu-surface")).not.toBeNull();
    panel!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(issues(element, "panel")).toBeNull();
    await waitForFast(() => expect(document.activeElement).toBe(trigger));
  });

  it("resamples Inbox overflow after resizing while preserving the two-pixel scroll threshold", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const resized = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class implements ResizeObserver {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          resized.set(target, () =>
            this.callback(
              [
                {
                  target,
                  contentRect: new DOMRectReadOnly(),
                  borderBoxSize: [],
                  contentBoxSize: [],
                  devicePixelContentBoxSize: [],
                },
              ],
              this,
            ),
          );
        }
        unobserve(target: Element) {
          resized.delete(target);
        }
        disconnect() {
          resized.clear();
        }
      },
    );
    const { element, trigger } = await mountAttention();
    trigger.click();
    await vi.dynamicImportSettled();
    flush();
    const list = issues(element, "panel__list")!;
    const above = issues(element, "panel__overflow-cue--top")!;
    const below = issues(element, "panel__overflow-cue--bottom")!;
    let viewport = 100;
    Object.defineProperties(list, {
      scrollHeight: { get: () => 304 },
      clientHeight: { get: () => viewport },
    });
    list.focus();
    list.scrollTop = 2;
    list.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    flush();
    expect(above.hidden).toBe(true);
    expect(below.hidden).toBe(false);

    viewport = 302;
    resized.get(list)?.();
    vi.advanceTimersToNextFrame();
    flush();
    expect(below.hidden).toBe(true);
    expect(document.activeElement).toBe(list);

    viewport = 100;
    list.scrollTop = 3;
    list.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    flush();
    expect(above.hidden).toBe(false);
    element.querySelector<HTMLButtonElement>("#sidebar-issues-tab-mentions")!.click();
    flush();
    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    flush();
    expect(list.scrollTop).toBe(0);
    expect(above.hidden).toBe(true);
  });

  it("wraps panel focus across collapsed details, expanded actions and an empty tab", async () => {
    const request = respond({
      "cron.list": cronResponse(),
      "models.authStatus": authStatus(1),
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const { element, trigger } = await mountAttention({
      gateway: harness.gateway,
      agentSelection: selection("main", null),
    });
    await waitForFast(() => expect(issues(element, "button__count")?.textContent).toBe("1"));
    await openPanel(element, trigger);
    const details = attention(element, "modelAuthExpired") as HTMLDetailsElement;
    const first = element.querySelector<HTMLButtonElement>(".sidebar-issues-panel__more")!;
    const summary = details.querySelector("summary")!;
    const dismiss = summary.querySelector<HTMLButtonElement>("button")!;
    const wrap = (from: HTMLElement, shiftKey = false) => {
      from.focus();
      const event = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      from.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };

    expect(details.open).toBe(false);
    wrap(first, true);
    expect(document.activeElement).toBe(dismiss);

    summary.click();
    expect(details.open).toBe(true);
    const ask = details.querySelector<HTMLButtonElement>(
      ".sidebar-issues-panel__body .sidebar-issues-panel__action:not(.sidebar-issues-panel__action--primary)",
    )!;
    wrap(ask);
    expect(document.activeElement).toBe(first);

    element.querySelector<HTMLButtonElement>("#sidebar-issues-tab-mentions")!.click();
    flush();
    expect(attention(element, "modelAuthExpired")).toBeNull();
    wrap(issues(element, "panel__list")!);
    expect(document.activeElement).toBe(first);

    first.click();
    await waitForFast(() => expect(first.getAttribute("aria-expanded")).toBe("true"));
    first.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await waitForFast(() => expect(first.getAttribute("aria-expanded")).toBe("false"));
    expect(issues(element, "panel__list")).not.toBeNull();
    expect(document.activeElement).toBe(first);
  });

  it.each([false, true])(
    "only dismisses on window blur into an outside frame: %s",
    async (outsideFrame) => {
      const { element, trigger } = await mountAttention();
      const frame = outsideFrame
        ? document.body.appendChild(document.createElement("iframe"))
        : null;
      await openPanel(element, trigger);

      frame?.focus();
      window.dispatchEvent(new Event("blur"));
      flush();

      if (frame) {
        expect(issues(element, "panel")).toBeNull();
        expect(document.activeElement).toBe(frame);
      } else {
        expect(issues(element, "panel")).not.toBeNull();
      }
    },
  );

  it("updates cross-agent mentions and opens them through shell navigation", async () => {
    let result = { gatewayInstanceId: "boot-a", revision: 1, items: [mentionItem("first")] };
    const request = respond({
      "cron.list": cronResponse(),
      "models.authStatus": { ts: 1, providers: [] },
      "mentions.list": () => result,
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({
      hello: {
        type: "hello-ok",
        protocol: 1,
        server: { bootId: "boot-a", connId: "connection-a" },
        auth: { role: "operator", scopes: ["operator.read"] },
        features: { methods: ["mentions.list", "mentions.dismiss"] },
      },
      selfUser: { id: "bob", identity: { type: "profile", id: "bob" }, name: "Bob" },
    });
    const { element } = await mountAttention({
      gateway: harness.gateway,
      agentSelection: selection("main", "main"),
    });

    await waitForFast(() =>
      expect(issues(element, "button__count")?.textContent?.trim()).toBe("1"),
    );
    result = { ...result, revision: 2, items: [mentionItem("first"), mentionItem("second")] };
    harness.emitEvent("mentions.changed", { gatewayInstanceId: "boot-a", revision: 2 });
    await waitForFast(() =>
      expect(issues(element, "button__count")?.textContent?.trim()).toBe("2"),
    );
    expect(issues(element, "panel")).toBeNull();
    const onNavigate = vi.fn();
    element.onNavigate = onNavigate;
    issues(element, "button")!.click();
    await waitForFast(() => expect(element.querySelector(".sidebar-mention-row a")).not.toBeNull());
    const connected = harness.gateway.snapshot;
    harness.update({ phase: "reconnecting", hello: null, selfUser: null });
    flush();
    expect(element.querySelectorAll(".sidebar-mention-row")).toHaveLength(2);
    expect(
      element.querySelector<HTMLButtonElement>(
        ".sidebar-mention-row .sidebar-issues-panel__dismiss",
      )?.disabled,
    ).toBe(true);
    expect(element.querySelector('[data-value="dismiss-shown"]')).toBeNull();
    harness.update(connected);
    await waitForFast(() =>
      expect(element.querySelector('[data-value="dismiss-shown"]')).not.toBeNull(),
    );
    element.querySelector<HTMLAnchorElement>(".sidebar-mention-row a")!.click();
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/writer/review" }),
    );
    flush();
    expect(issues(element, "panel")).toBeNull();
  });

  it("retains an open panel during a move but resets it after a genuine disconnect", async () => {
    const { element, provider, trigger } = await mountAttention();
    await openPanel(element, trigger);
    const panel = issues(element, "panel");

    element.remove();
    provider.append(element);
    flush();
    expect(issues(element, "panel")).toBe(panel);

    element.remove();
    await Promise.resolve();
    provider.append(element);
    await waitForFast(() => expect(issues(element, "button")).not.toBeNull());
    expect(issues(element, "panel")).toBeNull();
    const reconnectedTrigger = element.querySelector<HTMLButtonElement>(".sidebar-issues-button")!;
    expect(reconnectedTrigger.getAttribute("aria-expanded")).toBe("false");
    await openPanel(element, reconnectedTrigger);
  });

  it("reads automation attention on leaving Chat before the first profile resolves", async () => {
    const request = respond({ "cron.list": cronResponse("failed") });
    const harness = createGatewayHarness(mockClient(request));
    const { element, store } = await mountAttention({ gateway: harness.gateway }, true);
    const reads = () => request.mock.calls.filter(([method]) => method === "cron.list").length;
    expect(reads()).toBe(0);
    element.activeRouteId = "cron";
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
    expect(reads()).toBe(1);
    harness.update({ selfUser: null });
    flush();
    expect(reads()).toBe(1);
  });

  it("reads automation attention only while Inbox is requested on chat", async () => {
    const request = respond({
      "cron.list": cronResponse("failed"),
      "models.authStatus": authStatus(1),
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const { element, store, trigger } = await mountAttention(
      { gateway: harness.gateway, agentSelection: selection("main", null) },
      true,
    );
    const reads = () => request.mock.calls.filter(([method]) => method === "cron.list").length;
    await waitForFast(() =>
      expect(request.mock.calls.some(([method]) => method === "models.authStatus")).toBe(true),
    );
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const show = (next: DocumentVisibilityState) => {
      visibility.mockReturnValue(next);
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const finish = (lastRunStatus: "ok" | "error", updatedAtMs: number) => {
      const job = eventJob({ id: "failed", updatedAtMs, state: { lastRunStatus } });
      harness.emitEvent("cron", { action: "finished", jobId: job.id, job });
    };
    expect(reads()).toBe(0);
    show("hidden");
    finish("ok", 1);
    show("visible");
    await Promise.resolve();
    expect(reads()).toBe(0);
    await openPanel(element, trigger);
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
    expect(reads()).toBe(1);
    element.dismissPanel();
    flush();
    show("hidden");
    finish("ok", 2);
    expect(store.hasFailedAutomation).toBe(true);
    show("visible");
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(false));
    finish("error", 3);
    expect(store.hasFailedAutomation).toBe(true);
    harness.update({ client: mockClient(request) });
    expect(reads()).toBe(1);
    await openPanel(element, trigger);
    await waitForFast(() => expect(reads()).toBe(2));
  });

  it.each([
    "same",
    "session",
    "reconnect",
    "replacement",
    "restricted",
    "retired",
    "forbidden",
    "token",
    "password",
    "profileless",
    "token-held",
    "token-after",
    "token-denied",
    "token-denied-held",
    "token-untouched",
    "token-session",
    "token-reconnect",
    "token-replacement",
    "token-restricted",
    "token-retired",
    "untouched",
  ] as const)(
    "scopes dismissed cold Inbox demand to its in-flight profile: %s",
    async (boundary) => {
      const { gateway, current } = createGatewayStoreTestStore();
      const profile = deferred<unknown>();
      try {
        gateway.start();
        const client = current();
        const hello = {
          ...GATEWAY_STORE_TEST_HELLO,
          auth: {
            role: "operator",
            method:
              boundary === "password"
                ? "password"
                : boundary.startsWith("token")
                  ? "token"
                  : "trusted-proxy",
            scopes: [
              boundary === "restricted" || boundary === "token-restricted"
                ? "operator.sessions.read"
                : "operator.read",
            ],
          },
          features: { methods: ["users.self", "cron.list"] },
        };
        client.request.mockImplementation((method) =>
          method === "users.self" ? profile.promise : Promise.resolve(cronResponse("failed")),
        );
        client.testOptions.onHello?.(hello);
        const calls = (rpc: string) => client.request.mock.calls.filter(([name]) => name === rpc);
        const { element, store, trigger } = await mountAttention({ gateway }, true);
        expect(calls("users.self")).toHaveLength(1);
        expect(gateway.snapshot.selfUser).toBeUndefined();
        if (!["untouched", "token-untouched", "token-after"].includes(boundary)) {
          await openPanel(element, trigger);
          if (boundary !== "token-held" && boundary !== "token-denied-held") {
            issues(element, "panel")!.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
            );
            flush();
            expect(issues(element, "panel")).toBeNull();
          }
        }
        expect(calls("cron.list")).toHaveLength(0);
        if (boundary === "session" || boundary === "token-session") {
          const session = gateway.snapshot.sessionKey;
          gateway.setSessionKey("agent:main:other");
          gateway.setSessionKey(session);
        } else if (boundary === "reconnect" || boundary === "token-reconnect") {
          client.testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
          client.testOptions.onHello?.({ ...hello });
        } else if (boundary === "replacement" || boundary === "token-replacement") {
          client.testOptions.onEvent?.(
            createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
          );
        }
        if (boundary === "retired" || boundary === "token-retired") {
          client.retireOfflineRecoveryScope();
        }
        if (
          boundary === "forbidden" ||
          boundary === "password" ||
          boundary === "profileless" ||
          boundary.startsWith("token")
        ) {
          const profileless =
            boundary !== "forbidden" &&
            boundary !== "token-denied" &&
            boundary !== "token-denied-held";
          profile.reject(
            gatewayRequestError(
              "FORBIDDEN",
              "Profile unavailable",
              profileless
                ? { details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER } }
                : undefined,
            ),
          );
          await waitForFast(() => expect(gateway.snapshot.selfUser).toBeNull());
        } else {
          profile.resolve({ profile: { id: "reader", emails: [] } });
          await waitForFast(() => expect(gateway.snapshot.selfUser?.id).toBe("reader"));
        }
        if (boundary === "token-after") {
          expect(calls("cron.list")).toHaveLength(0);
          await openPanel(element, trigger);
        }
        const requested = [
          "same",
          "token",
          "password",
          "profileless",
          "token-held",
          "token-denied-held",
          "token-after",
        ].includes(boundary);
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(requested));
        expect(calls("cron.list")).toHaveLength(requested ? 1 : 0);
        expect(calls("users.self")).toHaveLength(
          ["reconnect", "replacement", "token-reconnect", "token-replacement"].includes(boundary)
            ? 2
            : 1,
        );
      } finally {
        gateway.stop();
      }
    },
  );

  it.each([
    "session",
    "after-session",
    "denied-after-session",
    "shared",
    "completed",
    "replacement",
    "reconnect",
    "restricted",
    "retired",
    "agent",
    "identity",
  ] as const)("retires a profileless Inbox inventory after %s", async (boundary) => {
    vi.stubGlobal("localStorage", createTestStorageMock());
    const { gateway, current } = createGatewayStoreTestStore();
    const profile = deferred<unknown>();
    const nextProfile = deferred<unknown>();
    const inventory = deferred<ReturnType<typeof cronResponse>>();
    const selectionState = { selectedId: null as string | null, scopeId: null as string | null };
    const selectionListeners = new Set<() => void>();
    const agentSelection = {
      state: selectionState,
      subscribe: (listener: () => void) => {
        selectionListeners.add(listener);
        return () => selectionListeners.delete(listener);
      },
    } as unknown as ApplicationContext["agentSelection"];
    try {
      gateway.start();
      const client = current();
      let profiles = 0;
      let inventories = 0;
      let inventorySignal: AbortSignal | undefined;
      client.request.mockImplementation((method, _params, options) => {
        if (method === "users.self") {
          return ++profiles === 1 ? profile.promise : nextProfile.promise;
        }
        if (method === "cron.list") {
          inventories += 1;
          if (inventories === 1) {
            inventorySignal = options?.signal;
            return inventory.promise;
          }
          return Promise.resolve(cronResponse());
        }
        return Promise.resolve({});
      });
      const hello = {
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", method: "token" as const, scopes: ["operator.read"] },
        features: { methods: ["users.self", "cron.list"] },
      };
      client.testOptions.onHello?.(hello);
      const { element, store, trigger } = await mountAttention({ gateway, agentSelection }, true);
      const openedAfter = boundary === "after-session" || boundary === "denied-after-session";
      if (!openedAfter) {
        await openPanel(element, trigger);
        element.dismissPanel();
        flush();
      }
      profile.reject(
        gatewayRequestError(
          "FORBIDDEN",
          "Profile unavailable",
          boundary === "denied-after-session"
            ? undefined
            : { details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER } },
        ),
      );
      if (openedAfter) {
        await waitForFast(() => expect(gateway.snapshot.selfUser).toBeNull());
        await openPanel(element, trigger);
        element.dismissPanel();
        flush();
      }
      await waitForFast(() => expect(inventories).toBe(1));
      const sibling =
        boundary === "shared"
          ? readCompactCronInventory(client, { agentId: undefined }, { canRead: () => true })
          : undefined;
      if (boundary === "completed") {
        inventory.resolve(cronResponse("stale"));
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
      }
      if (
        ["session", "after-session", "denied-after-session", "shared", "completed"].includes(
          boundary,
        )
      ) {
        const session = gateway.snapshot.sessionKey;
        gateway.setSessionKey("agent:main:other");
        expect(gateway.snapshot.sessionKey).not.toBe(session);
        gateway.setSessionKey(session);
      } else if (boundary === "replacement") {
        client.testOptions.onEvent?.(
          createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
        );
      } else if (boundary === "reconnect" || boundary === "restricted") {
        client.testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
        client.testOptions.onHello?.({
          ...hello,
          auth: {
            ...hello.auth,
            scopes: [boundary === "restricted" ? "operator.sessions.read" : "operator.read"],
          },
        });
      } else if (boundary === "retired") {
        client.retireOfflineRecoveryScope();
        gateway.setSessionKey("agent:main:other");
      } else if (boundary === "agent") {
        selectionState.scopeId = "other";
        for (const listener of selectionListeners) {
          listener();
        }
      } else {
        client.testOptions.onEvent?.(
          createGatewayEvent("presence", {
            presence: [{ instanceId: client.instanceId, user: { id: "reader", name: "Reader" } }],
            reset: true,
            version: 1,
            keys: ["self"],
          }),
        );
      }
      if (boundary === "shared" || boundary === "completed") {
        expect(inventorySignal?.aborted).toBe(false);
      } else {
        await waitForFast(() => expect(inventorySignal?.aborted).toBe(true));
      }
      if (boundary !== "completed") {
        inventory.resolve(cronResponse("stale"));
      }
      if (sibling) {
        expect((await sibling).jobs).toHaveLength(1);
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(store.hasFailedAutomation).toBe(false);
      expect(inventories).toBe(1);
      if (boundary === "session") {
        await openPanel(element, trigger);
        await waitForFast(() => expect(inventories).toBe(2));
        expect(store.hasFailedAutomation).toBe(false);
      } else if (boundary === "completed") {
        await openPanel(element, trigger);
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
        expect(inventories).toBe(1);
      }
    } finally {
      gateway.stop();
    }
  });

  it("does not carry a profileless Inbox request across replacement and a session switch", async () => {
    vi.stubGlobal("localStorage", createTestStorageMock());
    const { gateway, current } = createGatewayStoreTestStore();
    const first = deferred<unknown>();
    const replacement = deferred<unknown>();
    const inventory = deferred<ReturnType<typeof cronResponse>>();
    try {
      gateway.start();
      const client = current();
      let profiles = 0;
      let inventories = 0;
      client.request.mockImplementation((method) => {
        if (method === "users.self") {
          return ++profiles === 1 ? first.promise : replacement.promise;
        }
        if (method === "cron.list") {
          return ++inventories === 1 ? Promise.resolve(cronResponse("failed")) : inventory.promise;
        }
        return Promise.resolve({});
      });
      client.testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", method: "token", scopes: ["operator.read"] },
        features: { methods: ["users.self", "cron.list"] },
      });
      const { element, store, trigger } = await mountAttention({ gateway }, true);
      await openPanel(element, trigger);
      first.reject(
        gatewayRequestError("FORBIDDEN", "No authenticated user", {
          details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER },
        }),
      );
      await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
      expect(inventories).toBe(1);
      vi.useFakeTimers();
      client.testOptions.onEvent?.(
        createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
      );
      expect(profiles).toBe(2);
      element.dismissPanel();
      flush();
      const original = gateway.snapshot.sessionKey;
      gateway.setSessionKey("agent:main:replacement-switch");
      expect(gateway.snapshot.sessionKey).not.toBe(original);
      replacement.reject(
        gatewayRequestError("FORBIDDEN", "No authenticated user", {
          details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER },
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(inventories).toBe(1);
      expect(store.hasFailedAutomation).toBe(false);
    } finally {
      gateway.stop();
    }
  });

  it.each(["session", "agent", "shared", "replacement", "held-session", "held-shared"] as const)(
    "retires a terminal-profile Inbox inventory after %s",
    async (boundary) => {
      vi.stubGlobal("localStorage", createTestStorageMock());
      const { gateway, current } = createGatewayStoreTestStore();
      const profile = deferred<unknown>();
      const replacement = deferred<unknown>();
      const inventory = deferred<ReturnType<typeof cronResponse>>();
      const state = { selectedId: null as string | null, scopeId: null as string | null };
      const listeners = new Set<() => void>();
      const agentSelection = {
        state,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      } as unknown as ApplicationContext["agentSelection"];
      try {
        gateway.start();
        const client = current();
        let profiles = 0;
        let inventories = 0;
        let inventorySignal: AbortSignal | undefined;
        client.request.mockImplementation((method, _params, options) => {
          if (method === "users.self") {
            return ++profiles === 1 ? profile.promise : replacement.promise;
          }
          if (method === "cron.list") {
            inventories += 1;
            if (inventories === 1) {
              inventorySignal = options?.signal;
            }
            return inventories === 1 ? inventory.promise : Promise.resolve(cronResponse());
          }
          return Promise.resolve({});
        });
        client.testOptions.onHello?.({
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", scopes: ["operator.read"] },
          features: { methods: ["users.self", "cron.list"] },
        });
        const { element, store, trigger } = await mountAttention({ gateway, agentSelection }, true);
        await openPanel(element, trigger);
        const held = boundary.startsWith("held-");
        if (!held) {
          element.dismissPanel();
          flush();
        }
        profile.reject(gatewayRequestError("UNAVAILABLE", "Profile failed"));
        await waitForFast(() => expect(inventories).toBe(1));
        const pending = [...getCronInventory(client).compact.values()].find(
          (entry) => entry.pending,
        )?.pending;
        const previousReaders = new Set(pending?.subscribers);
        expect(previousReaders.size).toBe(1);
        const sibling =
          boundary === "shared" || boundary === "held-shared"
            ? readCompactCronInventory(client, { agentId: undefined }, { canRead: () => true })
            : undefined;
        if (boundary === "agent") {
          state.scopeId = "other";
          for (const listener of listeners) {
            listener();
          }
        } else if (boundary === "replacement") {
          client.testOptions.onEvent?.(
            createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
          );
        } else {
          const original = gateway.snapshot.sessionKey;
          gateway.setSessionKey("agent:main:terminal-switch");
          expect(gateway.snapshot.sessionKey).not.toBe(original);
        }
        if (sibling) {
          expect(inventorySignal?.aborted).toBe(false);
          expect([...previousReaders].some((reader) => pending?.subscribers.has(reader))).toBe(
            false,
          );
        } else {
          await waitForFast(() => expect(inventorySignal?.aborted).toBe(true));
        }
        if (held && !sibling) {
          await waitForFast(() => expect(inventories).toBe(2));
        }
        inventory.resolve(cronResponse("stale"));
        if (sibling) {
          expect((await sibling).jobs).toHaveLength(1);
        }
        await Promise.resolve();
        await Promise.resolve();
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(boundary === "held-shared"));
        expect(inventories).toBe(held && !sibling ? 2 : 1);
        if (boundary === "session") {
          await openPanel(element, trigger);
          await waitForFast(() => expect(inventories).toBe(2));
          expect(store.hasFailedAutomation).toBe(false);
        }
      } finally {
        gateway.stop();
      }
    },
  );

  it.each(["authenticated", "profileless", "authenticated-held", "profileless-held"] as const)(
    "keeps pending Inbox demand with its agent: %s",
    async (scenario) => {
      vi.stubGlobal("localStorage", createTestStorageMock());
      const { gateway, current } = createGatewayStoreTestStore();
      const profile = deferred<unknown>();
      const state = { selectedId: null as string | null, scopeId: "main" as string | null };
      const listeners = new Set<() => void>();
      const agentSelection = {
        state,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      } as unknown as ApplicationContext["agentSelection"];
      try {
        gateway.start();
        const client = current();
        client.request.mockImplementation((method) =>
          method === "users.self" ? profile.promise : Promise.resolve(cronResponse("failed")),
        );
        client.testOptions.onHello?.({
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", method: "token", scopes: ["operator.read"] },
          features: { methods: ["users.self", "cron.list"] },
        });
        const { element, store, trigger } = await mountAttention({ gateway, agentSelection }, true);
        const reads = () => client.request.mock.calls.filter(([name]) => name === "cron.list");
        const held = scenario.endsWith("-held");
        await openPanel(element, trigger);
        if (!held) {
          element.dismissPanel();
          flush();
        }
        state.scopeId = "writer";
        for (const listener of listeners) {
          listener();
        }
        if (held) {
          element.dismissPanel();
          flush();
        }
        expect(reads()).toHaveLength(0);
        if (scenario.startsWith("profileless")) {
          profile.reject(
            gatewayRequestError("FORBIDDEN", "No authenticated user", {
              details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER },
            }),
          );
          await waitForFast(() => expect(gateway.snapshot.selfUser).toBeNull());
        } else {
          profile.resolve({ profile: { id: "reader", emails: [] } });
          await waitForFast(() => expect(gateway.snapshot.selfUser?.id).toBe("reader"));
        }
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(held));
        expect(reads()).toHaveLength(held ? 1 : 0);
      } finally {
        gateway.stop();
      }
    },
  );

  it.each([
    ["replacement", "unavailable"],
    ["reconnect", "unavailable"],
    ["replacement", "profileless"],
    ["reconnect", "profileless"],
    ["replacement", "unavailable", true],
    ["replacement", "profileless", true],
    ["replacement", "authenticated", true],
    ["replacement", "denied", true],
  ] as const)(
    "retains an open Inbox through %s when dismissed before %s resolves (previously profileless: %s)",
    async (change, outcome, previouslyProfileless = false) => {
      vi.stubGlobal("localStorage", createTestStorageMock());
      const { gateway, current } = createGatewayStoreTestStore();
      const first = deferred<unknown>();
      const second = deferred<unknown>();
      try {
        gateway.start();
        const client = current();
        let attempts = 0;
        client.request.mockImplementation((method) => {
          if (method === "users.self") {
            return ++attempts === 1 ? first.promise : second.promise;
          }
          return Promise.resolve(cronResponse("failed"));
        });
        const hello = {
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", method: "token" as const, scopes: ["operator.read"] },
          features: { methods: ["users.self", "cron.list"] },
        };
        client.testOptions.onHello?.(hello);
        const { element, store, trigger } = await mountAttention({ gateway }, true);
        const reads = () => client.request.mock.calls.filter(([name]) => name === "cron.list");
        await openPanel(element, trigger);
        if (previouslyProfileless) {
          first.reject(
            gatewayRequestError("FORBIDDEN", "No authenticated user", {
              details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER },
            }),
          );
          await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
          vi.useFakeTimers();
        }
        const initialReads = previouslyProfileless ? 1 : 0;
        if (change === "replacement") {
          client.testOptions.onEvent?.(
            createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
          );
        } else {
          client.testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
          client.testOptions.onHello?.({ ...hello });
        }
        expect(attempts).toBe(2);
        element.dismissPanel();
        flush();
        expect(reads()).toHaveLength(initialReads);
        if (outcome === "profileless") {
          second.reject(
            gatewayRequestError("FORBIDDEN", "No authenticated user", {
              details: { code: GatewayErrorDetailCodes.NO_AUTHENTICATED_USER },
            }),
          );
        } else if (outcome === "authenticated") {
          second.resolve({ profile: { id: "reader", emails: [] } });
        } else if (outcome === "denied") {
          second.reject(gatewayRequestError("FORBIDDEN", "Profile denied"));
        } else {
          second.reject(gatewayRequestError("UNAVAILABLE", "Profile failed"));
        }
        if (previouslyProfileless) {
          await vi.advanceTimersByTimeAsync(100);
          vi.useRealTimers();
        }
        if (outcome === "profileless" || outcome === "denied") {
          await waitForFast(() => expect(gateway.snapshot.selfUser).toBeNull());
        } else if (outcome === "authenticated") {
          await waitForFast(() => expect(gateway.snapshot.selfUser?.id).toBe("reader"));
        } else {
          await waitForFast(() => expect(gateway.snapshot.lastError).toContain("Profile failed"));
        }
        const requested = outcome !== "denied";
        await waitForFast(() => expect(store.hasFailedAutomation).toBe(requested));
        expect(reads()).toHaveLength(initialReads + Number(requested));
      } finally {
        gateway.stop();
      }
    },
  );

  it.each([
    "in flight",
    "backoff",
    "untouched",
    "session",
    "same session",
    "replacement",
    "retired",
  ] as const)(
    "scopes dismissed Inbox demand across a Gateway profile retry: %s",
    async (scenario) => {
      const { gateway, current } = createGatewayStoreTestStore();
      const first = deferred<unknown>();
      const second = deferred<unknown>();
      try {
        gateway.start();
        const client = current();
        let attempts = 0;
        client.request.mockImplementation((method) => {
          if (method === "users.self") {
            return ++attempts === 1 ? first.promise : second.promise;
          }
          return Promise.resolve(cronResponse("failed"));
        });
        client.testOptions.onHello?.({
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", scopes: ["operator.read"] },
          features: { methods: ["users.self", "cron.list"] },
        });
        const { element, store, trigger } = await mountAttention({ gateway }, true);
        const reads = () => client.request.mock.calls.filter(([name]) => name === "cron.list");
        const dismiss = async () => {
          await openPanel(element, trigger);
          issues(element, "panel")!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
          );
          flush();
          expect(issues(element, "panel")).toBeNull();
        };
        if (scenario === "in flight") {
          await dismiss();
        }
        vi.useFakeTimers();
        first.reject(
          gatewayRequestError("UNAVAILABLE", "Profile busy", {
            retryable: true,
            retryAfterMs: 45_000,
          }),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        if (scenario !== "untouched" && scenario !== "in flight") {
          await dismiss();
        }
        expect(gateway.snapshot.selfUser).toBeUndefined();
        expect(attempts).toBe(1);
        expect(reads()).toHaveLength(0);
        if (scenario === "session") {
          const original = gateway.snapshot.sessionKey;
          const next = original === "agent:main:other" ? "agent:main:another" : "agent:main:other";
          gateway.setSessionKey(next);
          expect(gateway.snapshot.sessionKey).toBe(next);
        } else if (scenario === "same session") {
          gateway.setSessionKey(gateway.snapshot.sessionKey);
        } else if (scenario === "replacement") {
          client.testOptions.onEvent?.(
            createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
          );
        } else if (scenario === "retired") {
          client.retireOfflineRecoveryScope();
        }
        await vi.advanceTimersByTimeAsync(45_000);
        expect(attempts).toBe(2);
        expect(reads()).toHaveLength(0);
        second.resolve({ profile: { id: "reader", emails: [] } });
        await vi.advanceTimersByTimeAsync(0);
        expect(gateway.snapshot.selfUser?.id).toBe("reader");
        const requested =
          scenario === "in flight" || scenario === "backoff" || scenario === "same session";
        expect(reads()).toHaveLength(requested ? 1 : 0);
        expect(store.hasFailedAutomation).toBe(requested);
        expect(attempts).toBe(2);
      } finally {
        gateway.stop();
      }
    },
  );

  it.each([
    "held",
    "held-replacement",
    "dismissed",
    "after",
    "reopen",
    "manual",
    "retry",
    "untouched",
    "session",
    "replacement",
    "restricted",
    "retired",
  ] as const)("handles a terminal initial profile error for Inbox: %s", async (scenario) => {
    const { gateway, current } = createGatewayStoreTestStore();
    const profile = deferred<unknown>();
    try {
      gateway.start();
      const client = current();
      let attempts = 0;
      client.request.mockImplementation((method) => {
        if (method !== "users.self") {
          return Promise.resolve(cronResponse("failed"));
        }
        attempts += 1;
        if (attempts === 2 && scenario === "retry") {
          return Promise.reject(gatewayRequestError("UNAVAILABLE", "Profile failed"));
        }
        return profile.promise;
      });
      const hello = {
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: ["operator.read"] },
        features: { methods: ["users.self", "cron.list"] },
      };
      client.testOptions.onHello?.(hello);
      const { element, store, trigger } = await mountAttention({ gateway }, true);
      const reads = () => client.request.mock.calls.filter(([name]) => name === "cron.list");
      if (scenario !== "untouched" && scenario !== "after" && scenario !== "manual") {
        await openPanel(element, trigger);
        if (scenario !== "held" && scenario !== "held-replacement") {
          issues(element, "panel")!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
          );
          flush();
          expect(issues(element, "panel")).toBeNull();
        }
      }
      expect(reads()).toHaveLength(0);
      const switchSession = () => {
        const original = gateway.snapshot.sessionKey;
        gateway.setSessionKey("agent:main:terminal-switch");
        expect(gateway.snapshot.sessionKey).not.toBe(original);
        gateway.setSessionKey(original);
      };
      if (scenario === "session") {
        switchSession();
      } else if (scenario === "replacement" || scenario === "held-replacement") {
        client.testOptions.onEvent?.(
          createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
        );
      } else if (scenario === "restricted") {
        client.testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
        client.testOptions.onHello?.({
          ...hello,
          auth: { role: "operator", scopes: ["operator.sessions.read"] },
        });
      } else if (scenario === "retired") {
        client.retireOfflineRecoveryScope();
      }
      if (scenario === "retry") {
        vi.useFakeTimers();
        profile.reject(
          gatewayRequestError("UNAVAILABLE", "Busy", { retryable: true, retryAfterMs: 45_000 }),
        );
        await vi.advanceTimersByTimeAsync(44_999);
        expect(reads()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
      } else {
        profile.reject(gatewayRequestError("UNAVAILABLE", "Profile failed"));
      }
      await waitForFast(() => expect(gateway.snapshot.lastError).toContain("Profile failed"));
      expect(gateway.snapshot.selfUser).toBeUndefined();
      if (scenario === "manual") {
        await expect(gateway.loadSelfProfile()).rejects.toThrow("Profile failed");
        expect(gateway.snapshot.selfUser).toBeUndefined();
        expect(reads()).toHaveLength(0);
        await openPanel(element, trigger);
      }
      if (scenario === "after" || scenario === "reopen") {
        if (scenario === "after") {
          expect(reads()).toHaveLength(0);
        }
        await openPanel(element, trigger);
      }
      const requested = [
        "held",
        "held-replacement",
        "dismissed",
        "after",
        "reopen",
        "manual",
        "retry",
      ].includes(scenario);
      await waitForFast(() => expect(store.hasFailedAutomation).toBe(requested));
      expect(reads()).toHaveLength(requested ? 1 : 0);
      expect(attempts).toBe(
        ["retry", "replacement", "held-replacement", "restricted", "manual"].includes(scenario)
          ? 2
          : 1,
      );
      if (scenario === "dismissed") {
        switchSession();
        expect(store.hasFailedAutomation).toBe(false);
        expect(reads()).toHaveLength(1);
      }
    } finally {
      gateway.stop();
    }
  });

  it("retains a dismissed Inbox request while a reconnecting profile loads", async () => {
    const request = respond({
      "cron.list": cronResponse("failed"),
      "models.authStatus": authStatus(1),
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const { hello, selfUser } = harness.gateway.snapshot;
    const { element, store, trigger } = await mountAttention(
      { gateway: harness.gateway, agentSelection: selection("main", null) },
      true,
    );
    const reads = () => request.mock.calls.filter(([method]) => method === "cron.list").length;
    expect(reads()).toBe(0);
    harness.update({ phase: "reconnecting", hello: null, selfUser: undefined });
    harness.update({ phase: "connected", hello });
    await openPanel(element, trigger);
    expect(reads()).toBe(0);
    element.dismissPanel();
    flush();
    harness.update({ selfUser });
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
    expect(reads()).toBe(1);
  });

  it("catches up when the first automation is added after an empty Inbox inventory", async () => {
    const empty = deferred<ReturnType<typeof cronResponse>>();
    let inventories = 0;
    const request = respond({
      "cron.list": () => {
        inventories += 1;
        return inventories === 1
          ? empty.promise
          : { ...cronPage("first", "error"), snapshotRevision: "first-job" };
      },
      "models.authStatus": authStatus(1),
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const { element, store, trigger } = await mountAttention(
      { gateway: harness.gateway, agentSelection: selection("main", null) },
      true,
    );
    expect(inventories).toBe(0);
    await openPanel(element, trigger);
    await waitForFast(() => expect(inventories).toBe(1));
    const loaded = deferred();
    const stop = store.subscribe(() => loaded.resolve());
    empty.resolve(cronResponse());
    await loaded.promise;
    stop();
    expect(store.hasFailedAutomation).toBe(false);
    element.dismissPanel();
    flush();
    harness.emitEvent("cron.inventory.changed", {});
    await waitForFast(() => expect(inventories).toBe(2));
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(true));
    const job = eventJob({ id: "first", state: { lastRunStatus: "ok" } });
    harness.emitEvent("cron", { action: "finished", jobId: job.id, job });
    await waitForFast(() => expect(store.hasFailedAutomation).toBe(false));
    harness.update({ client: mockClient(request) });
    harness.emitEvent("cron.inventory.changed", {});
    await Promise.resolve();
    expect(inventories).toBe(2);
  });

  it("keeps loaded health attention across a view-only remount", async () => {
    const request = respond({
      "cron.list": cronResponse("failed"),
      "models.authStatus": authStatus(1),
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const { element, provider } = await mountAttention({
      gateway: harness.gateway,
      agentSelection: selection("main", null),
    });
    await waitForFast(() => expect(issues(element, "button__count")?.textContent).toBe("1"));

    element.remove();
    provider.append(element);

    expect(issues(element, "button__count")?.textContent).toBe("1");
  });

  it.each(["open", "close"] as const)(
    "does not let obsolete %s focus steal a later interaction",
    async (operation) => {
      const { element, trigger } = await mountAttention();
      if (operation === "close") {
        await openPanel(element, trigger);
      }
      const pending: VoidFunction[] = [];
      vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) =>
        pending.push(callback),
      );
      if (operation === "open") {
        trigger.click();
        await vi.dynamicImportSettled();
      } else {
        issues(element, "panel")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      }
      flush();
      if (operation === "open") {
        expect(issues(element, "panel")).not.toBeNull();
      }
      const obsolete = pending.splice(0);
      if (operation === "open") {
        element.dismissPanel();
        flush();
      }
      trigger.click();
      await vi.dynamicImportSettled();
      flush();
      for (const callback of pending.splice(0)) {
        callback();
      }
      expect(document.activeElement).toBe(issues(element, "panel__list"));
      if (operation === "close") {
        element.dismissPanel();
        flush();
      }
      const nextControl = document.body.appendChild(document.createElement("button"));
      nextControl.focus();
      for (const callback of obsolete) {
        callback();
      }
      expect(document.activeElement).toBe(nextControl);
    },
  );

  it.each([
    { name: "same panel", reopen: false },
    { name: "reopened panel", reopen: true },
  ])("restores approval focus only within the initiating panel ($name)", async ({ reopen }) => {
    const resolution = deferred<unknown>();
    const request = respond({
      "approval.resolve": () => resolution.promise,
      "update.status": { sentinel: null, updateAvailable: null },
      "cron.list": cronResponse(),
      "exec.approval.list": [],
      "plugin.approval.list": [],
      "openclaw.approval.list": [],
    });
    const harness = createGatewayHarness(mockClient(request));
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const overlays = createApplicationOverlays(harness.gateway);
    const decideApproval = vi.spyOn(overlays, "decideApproval");
    try {
      const { element, trigger } = await mountAttention({ gateway: harness.gateway, overlays });
      harness.emitApproval("remaining", 1);
      harness.emitApproval("selected", 2);
      trigger.click();
      const decisionSelector =
        '[data-approval-id="selected"] .sidebar-approval-row__action--allow-once';
      await waitForFast(() => expect(element.querySelector(decisionSelector)).not.toBeNull());
      element.querySelector<HTMLButtonElement>(decisionSelector)!.click();
      expect(decideApproval).toHaveBeenCalledExactlyOnceWith("allow-once", "selected");
      expect(request).toHaveBeenCalledWith("approval.resolve", {
        id: "selected",
        kind: "exec",
        decision: "allow-once",
      });
      await waitForFast(() =>
        expect(element.querySelector<HTMLButtonElement>(decisionSelector)?.disabled).toBe(true),
      );
      if (reopen) {
        element.dismissPanel();
        await waitForFast(() => expect(issues(element, "panel")).toBeNull());
        trigger.click();
        await waitForFast(() =>
          expect(document.activeElement).toBe(issues(element, "panel__list")),
        );
      }
      const tab = element.querySelector<HTMLElement>("#sidebar-issues-tab-all")!;
      if (reopen) {
        tab.focus();
      }
      resolution.resolve({ ok: true });
      await decideApproval.mock.results[0]!.value;
      flush();

      expect(overlays.snapshot.approvalQueue.map((approval) => approval.id)).toEqual(["remaining"]);
      await waitForFast(() =>
        expect(document.activeElement).toBe(
          reopen
            ? tab
            : element.querySelector('[data-approval-id="remaining"] [data-issue-row-focus]'),
        ),
      );
    } finally {
      resolution.resolve({ ok: true });
      overlays.dispose();
    }
  });

  it.each(["success", "failure"] as const)(
    "keeps writer auth ownership after a stale Main %s settles",
    async (outcome) => {
      const pendingCron = deferred<unknown>();
      const staleAuth = deferred<ModelAuthStatusResult>();
      const switchedAuth = deferred<ModelAuthStatusResult>();
      const request = queuedResponses({
        "cron.list": [
          Promise.resolve(cronResponse("current")),
          pendingCron.promise,
          Promise.resolve(cronResponse("current")),
        ],
        "models.authStatus": [
          Promise.resolve(authStatus(1)),
          staleAuth.promise,
          switchedAuth.promise,
        ],
      });
      const client = { request } as unknown as GatewayBrowserClient;
      const { gateway, emit } = eventGateway({
        client,
        phase: "connected",
        selfUser: { id: "alice", name: "Alice" },
        hello: {
          auth: { role: "operator", scopes: ["operator.admin", "operator.read"] },
          features: { methods: ["update.run"] },
        },
      });
      const overlays = {
        snapshot: {
          approvalQueue: [{ id: "approval-1", request: { command: "echo proof" } }],
          approvalBusy: false,
          approvalCanGrant: true,
          approvalErrors: new Map(),
          updateAvailable: {
            currentVersion: "2026.8.1",
            latestVersion: "2026.8.2",
            channel: "stable",
          },
        },
        subscribe: () => () => undefined,
      } as unknown as ApplicationContext["overlays"];
      const selectionState = {
        selectedId: "main" as string | null,
        scopeId: null as string | null,
      };
      const selectionListeners = new Set<() => void>();
      const agentSelection = {
        state: selectionState,
        subscribe: (listener: () => void) => {
          selectionListeners.add(listener);
          return () => selectionListeners.delete(listener);
        },
      } as unknown as ApplicationContext["agentSelection"];
      vi.stubGlobal("localStorage", createTestStorageMock());
      localStorage.setItem(
        ATTENTION_KEY,
        JSON.stringify({
          modelAuthExpired: ["agent:writer\nold-provider"],
        }),
      );
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      let now = 120_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);

      const { element, store, trigger } = await mountAttention({
        agentSelection,
        gateway,
        overlays,
      });
      await waitForFast(() =>
        expect(
          store.entries.some(
            (entry) => entry.type === "attention" && entry.kind === "modelAuthExpired",
          ),
        ).toBe(true),
      );
      trigger.click();
      await waitForFast(() => expect(attention(element, "modelAuthExpired")).not.toBeNull());

      now = 200_000;
      emit("cron.inventory.changed");
      invalidateModelAuthStatusRequests(client);
      emit("chat.metadata.changed");
      await waitForFast(() =>
        expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(2),
      );

      selectionState.selectedId = "writer";
      for (const listener of selectionListeners) {
        listener();
      }

      flush();
      expect(attention(element, "modelAuthExpired")).toBeNull();
      expect(store.hasFailedAutomation).toBe(true);
      expect(attention(element, "updateAvailable")).not.toBeNull();
      expect(element.querySelector('[data-approval-id="approval-1"]')).not.toBeNull();

      await waitForFast(() =>
        expect(
          request.mock.calls.filter(([method]) => method === "models.authStatus"),
        ).toHaveLength(3),
      );
      emit("cron.inventory.changed");
      expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(2);
      switchedAuth.resolve(authStatus(2));
      await waitForFast(() => expect(authText(element)).toContain("writer"));
      const storedDismissals = localStorage.getItem(ATTENTION_KEY);

      now = 300_000;
      pendingCron.resolve(cronResponse("refreshed"));
      if (outcome === "success") {
        staleAuth.resolve(authStatus(3, "ok"));
      } else {
        staleAuth.reject(new Error("stale Main auth"));
      }
      await Promise.allSettled([pendingCron.promise, staleAuth.promise, switchedAuth.promise]);
      await waitForFast(() =>
        expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(3),
      );
      flush();

      expect(authText(element)).toContain("writer");
      expect(localStorage.getItem(ATTENTION_KEY)).toBe(storedDismissals);
      expect(store.hasFailedAutomation).toBe(true);
      expect(attention(element, "updateAvailable")).not.toBeNull();
      expect(element.querySelector('[data-approval-id="approval-1"]')).not.toBeNull();
    },
  );

  it("opens provider recovery with the alert's agent, not the previous Settings agent", async () => {
    const request = respond({ "cron.list": cronResponse(), "models.authStatus": authStatus(1) });
    const { gateway } = createGatewayHarness(mockClient(request));
    const settings = selection("research");
    settings.set = (id) => {
      settings.state.selectedId = id;
    };
    const { element, trigger } = await mountAttention({
      gateway,
      agentSelection: selection("writer"),
      settingsAgentSelection: settings,
    });
    const navigate = vi.fn(() => settings.state.selectedId);
    element.onNavigate = navigate;
    await openPanel(element, trigger);
    const primary = () =>
      attention(element, "modelAuthExpired")?.querySelector<HTMLButtonElement>(
        ".sidebar-issues-panel__action--primary",
      );
    await waitForFast(() => expect(primary()).toBeTruthy());
    primary()!.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("model-providers", undefined);
    expect(navigate).toHaveReturnedWith("writer");
  });

  it("opens top-mounted attention downward and offers account help", async () => {
    const request = queuedResponses({
      "cron.list": [cronResponse()],
      "models.authStatus": [authStatus(1)],
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway } = eventGateway(
      {
        client,
        phase: "connected",
        selfUser: { id: "alice", name: "Alice" },
        hello: {
          auth: { role: "operator", scopes: ["operator.admin"] },
          features: { methods: ["openclaw.chat"] },
        },
        assistantAgentId: "main",
        sessionKey: "agent:main:main",
        lastError: null,
        lastErrorCode: null,
      },
      {
        gatewayUrl: "ws://gateway.test",
        token: "",
        bootstrapToken: "",
        password: "",
      },
    );
    const overlays = {
      snapshot: { approvalQueue: [] },
      subscribe: () => () => undefined,
    } as unknown as ApplicationContext["overlays"];
    const agentSelection = selection("main");
    vi.stubGlobal("localStorage", createTestStorageMock());

    const { element, trigger } = await mountAttention({ gateway, overlays, agentSelection });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 10, 32, 32));
    trigger.click();
    await waitForFast(() => expect(attention(element, "modelAuthExpired")).not.toBeNull());
    const panel = issues(element, "panel")!;
    expect(panel.style).toMatchObject({ top: "50px", bottom: "" });
    expect(panel.style.getPropertyValue("--sidebar-issues-panel-top")).toBe("50px");
    expect(
      Array.from(
        panel.querySelectorAll("header button"),
        (button) => button.getAttribute("aria-label") ?? button.textContent,
      ).some((label) => label?.includes("Ask OpenClaw")),
    ).toBe(false);

    const { custodianAlertStore } = await import("../pages/custodian/custodian-alert-store.ts");
    const dispatch = vi.spyOn(window, "dispatchEvent");
    try {
      const alertAction = panel.querySelector<HTMLButtonElement>(
        '[data-attention-kind="modelAuthExpired"] .sidebar-issues-panel__action:not(.sidebar-issues-panel__action--primary)',
      )!;
      expect(alertAction.textContent?.trim()).toBe("Ask OpenClaw");
      alertAction.click();
      await waitForFast(() =>
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: CUSTODIAN_PANEL_TOGGLE_EVENT, detail: { open: true } }),
        ),
      );
      expect(custodianAlertStore.alert?.id).toBe("modelAuthExpired:agent:main\nopenai");
      expect(issues(element, "panel")).toBeNull();
    } finally {
      custodianAlertStore.dismiss();
    }
  });
});

describe("update attention", () => {
  it("hides an unhydrated campaign only while update status can be polled", () => {
    const overlaySnapshot = {
      updateAvailable: {
        currentVersion: "2026.8.1",
        latestVersion: "2026.8.1",
        channel: "beta",
        commitsBehind: 2,
      },
      updateSchedule: {
        channel: "beta",
        campaign: {
          state: "waiting-for-idle",
        },
      },
      updateCampaignStatusHydrated: false,
      updateRunning: false,
      updateStatusBanner: null,
    };
    const gatewaySnapshot = {
      client: {} as GatewayBrowserClient,
      phase: "connected" as const,
      hello: {
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods: ["update.status"] },
      },
    };
    const context = {
      gateway: { snapshot: gatewaySnapshot },
      overlays: { snapshot: overlaySnapshot },
    } as unknown as ApplicationContext;

    expect(resolveSidebarUpdateAttention(context)).toBeNull();

    gatewaySnapshot.hello.auth.scopes = ["operator.read"];
    expect(resolveSidebarUpdateAttention(context)).not.toBeNull();

    gatewaySnapshot.hello.auth.scopes = ["operator.admin"];
    overlaySnapshot.updateCampaignStatusHydrated = true;
    expect(resolveSidebarUpdateAttention(context)).not.toBeNull();
  });

  it("keeps restart reconciliation visible after update metadata clears", () => {
    const context = {
      gateway: { snapshot: { phase: "connected" } },
      overlays: {
        snapshot: {
          updateAvailable: null,
          updateSchedule: null,
          updateRunning: false,
          updateReconciliationPending: true,
          updateStatusBanner: null,
        },
      },
    } as unknown as ApplicationContext;

    expect(resolveSidebarUpdateAttention(context)).not.toBeNull();
  });
});
