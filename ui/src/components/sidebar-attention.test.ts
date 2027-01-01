/* @vitest-environment jsdom */

import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOGIN_APPROVAL_WARNING } from "../../../src/infra/exec-approvals-core.ts";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";
import type { ApplicationContext, ApplicationGateway } from "../app/context.ts";
import {
  approvalRecord,
  client as mockClient,
  createGatewayHarness,
} from "../app/overlays-access.test-support.ts";
import { createApplicationOverlays } from "../app/overlays.ts";
import {
  createSidebarAttentionStore,
  type SidebarAttentionStore,
} from "../app/sidebar-attention-store.ts";
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { createStorageMock as createTestStorageMock } from "../test-helpers/storage.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import {
  dismissSidebarAttention,
  isSidebarAttentionDismissed,
  reconcileSidebarAttentionDismissals,
} from "./sidebar-attention-dismissals.ts";
import { inboxSeenId, isNewInboxEntry } from "./sidebar-attention-entries.ts";
import { buildSidebarAttentionEntries } from "./sidebar-attention-items.ts";
import { cronPage } from "./sidebar-attention-store.test-support.ts";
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
        const visited = new Set(items.flatMap((item) => inboxSeenId(item) ?? []));
        expect(items.map((item) => isNewInboxEntry(item, visited))).toEqual(items.map(() => true));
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
    store.activate(SidebarAttentionStoreOwner);
    stores.add(store);
    const provider = createApplicationContextProvider({
      ...sources,
      sidebarAttention: store,
    } as unknown as ApplicationContext);
    const element = document.createElement("openclaw-sidebar-attention");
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

  function seenProfile() {
    const state = {
      mentions: [mentionItem("first")],
      stored: {} as Record<string, unknown>,
      readsFail: false,
      writesFail: false,
      revision: 1,
    };
    const request = vi.fn(async (method: string, params?: unknown) => {
      const entries = asNullableRecord(asNullableRecord(params)?.entries);
      const expected = asNullableRecord(asNullableRecord(params)?.expectedEntries);
      switch (method) {
        case "cron.list":
          return cronResponse();
        case "models.authStatus":
          return { ts: 1, providers: [] };
        case "mentions.list":
          return {
            gatewayInstanceId: "boot-a",
            revision: state.revision,
            items: state.mentions,
          };
        case "users.prefs.get":
          if (state.readsFail) {
            throw new Error("read timed out");
          }
          return { status: "ok", entries: state.stored };
        case "users.prefs.set":
          if (state.writesFail) {
            throw new Error("write timed out");
          }
          if (
            Object.entries(expected ?? {}).some(
              ([key, value]) => JSON.stringify(state.stored[key] ?? null) !== JSON.stringify(value),
            )
          ) {
            return { status: "conflict" };
          }
          state.stored = { ...state.stored, ...entries };
          return { status: "ok" };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const device = async () => {
      const harness = createGatewayHarness(mockClient(request));
      harness.update({
        hello: {
          type: "hello-ok",
          protocol: 1,
          server: { bootId: "boot-a", connId: "connection-a" },
          auth: { role: "operator", scopes: ["operator.read"] },
          features: { methods: ["mentions.list", "users.prefs.get", "users.prefs.set"] },
        },
        selfUser: { id: "bob", identity: { type: "profile", id: "bob" }, name: "Bob" },
      });
      const mounted = await mountAttention({
        gateway: harness.gateway,
        agentSelection: selection("main", "main"),
      });
      const count = () => issues(mounted.element, "button__count")?.textContent?.trim() ?? null;
      return {
        count,
        waiting: () => issues(mounted.element, "button__waiting") !== null,
        marked: () =>
          [...mounted.element.querySelectorAll("[data-inbox-new] [data-mention-id]")].map((row) =>
            row.getAttribute("data-mention-id"),
          ),
        open: () => openPanel(mounted.element, mounted.trigger),
        navigate: () => Object.assign(mounted.element, { activeRouteId: "cron" }),
        close: async () => {
          mounted.trigger.click();
          await waitForFast(() => expect(issues(mounted.element, "panel")).toBeNull());
        },
        receive: (...events: Array<"mentions" | "prefs">) => {
          for (const event of events) {
            if (event === "mentions") {
              state.revision += 1;
              harness.emitEvent("mentions.changed", {
                gatewayInstanceId: "boot-a",
                revision: state.revision,
              });
            } else {
              harness.emitEvent("users.prefs.changed", {
                profileId: "bob",
                keys: ["ui.inbox.seen"],
              });
            }
          }
        },
      };
    };
    const storedIds = () => (state.stored["ui.inbox.seen"] as { ids: string[] } | undefined)?.ids;
    return { state, device, storedIds };
  }

  it("counts only requests that arrived since this profile last opened Notifications", async () => {
    const profile = seenProfile();
    const desktop = await profile.device();
    const phone = await profile.device();

    await waitForFast(() => expect([desktop.count(), phone.count()]).toEqual(["1", "1"]));
    await desktop.open();
    expect(desktop.marked()).toEqual(["first"]);
    await desktop.close();
    expect(desktop.count()).toBeNull();
    expect(desktop.waiting()).toBe(true);

    profile.state.mentions = [mentionItem("second"), mentionItem("first")];
    desktop.receive("mentions", "prefs");
    phone.receive("mentions", "prefs");
    await waitForFast(() => expect([desktop.count(), phone.count()]).toEqual(["1", "1"]));

    await desktop.open();
    await phone.open();
    await phone.close();
    desktop.receive("prefs");
    await waitForFast(() => expect(desktop.count()).toBeNull());
    expect(desktop.marked()).toEqual(["second"]);
    await desktop.close();
    expect(desktop.waiting()).toBe(true);

    profile.state.mentions = [mentionItem("third"), mentionItem("second"), mentionItem("first")];
    desktop.receive("mentions");
    await waitForFast(() => expect(desktop.count()).toBe("1"));
    await desktop.open();
    await desktop.close();
    profile.state.mentions = [mentionItem("fourth"), mentionItem("second"), mentionItem("first")];
    phone.receive("mentions");
    await waitForFast(() => expect(phone.count()).toBe("1"));
    await phone.open();
    await phone.close();
    await waitForFast(() => expect(profile.storedIds()).toHaveLength(4));
  });

  it("records a visit when a route change closes Notifications", async () => {
    const profile = seenProfile();
    const desktop = await profile.device();
    await waitForFast(() => expect(desktop.count()).toBe("1"));
    await desktop.open();
    desktop.navigate();
    await waitForFast(() => expect(profile.storedIds()).toHaveLength(1));
    expect(desktop.count()).toBeNull();
  });

  it("shows the reload snapshot's total until the snapshot carries a new count", async () => {
    const { element, trigger } = await mountAttention();
    const badge = () => [
      issues(element, "button__count")?.textContent?.trim() ?? null,
      issues(element, "button__waiting") !== null,
      trigger.getAttribute("aria-label"),
    ];
    Object.assign(element, { cachedCount: 23 });
    await waitForFast(() => expect(badge()).toEqual(["9+", false, "23 notifications"]));
    Object.assign(element, { cachedNewCount: 3 });
    await waitForFast(() => expect(badge()).toEqual(["3", false, "3 new notifications"]));
    Object.assign(element, { cachedNewCount: 0 });
    await waitForFast(() => expect(badge()).toEqual([null, true, "23 notifications"]));
  });

  it("leaves rows unmarked until a read succeeds and retries a failed save on the next visit", async () => {
    const profile = seenProfile();
    profile.state.readsFail = true;
    const desktop = await profile.device();
    await waitForFast(() => expect(desktop.count()).toBe("1"));
    await desktop.open();
    expect(desktop.marked()).toEqual([]);
    profile.state.readsFail = false;
    await desktop.close();
    await waitForFast(() => expect(profile.storedIds()).toHaveLength(1));
    expect(desktop.count()).toBeNull();

    profile.state.mentions = [mentionItem("second"), ...profile.state.mentions];
    desktop.receive("mentions");
    await waitForFast(() => expect(desktop.count()).toBe("1"));
    profile.state.writesFail = true;
    await desktop.open();
    await desktop.close();
    await waitForFast(() => expect(desktop.count()).toBe("1"));
    expect(profile.storedIds()).toHaveLength(1);
    profile.state.writesFail = false;
    await desktop.open();
    await desktop.close();
    await waitForFast(() => expect(profile.storedIds()).toHaveLength(2));
    expect(desktop.count()).toBeNull();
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
    ["none", {}],
    ["node", { nodeId: "node-lab-west" }],
    ["agent", { agentId: "reports-west" }],
    ["directory", { cwd: "/home/prod/work" }],
    ["environment", { envKeys: ["REPORT_DATE"] }],
  ] as const)(
    "keeps the displayed sidebar login offer when replaced=%s",
    async (replace, replacement) => {
      const request = respond({
        "approval.resolve": { ok: true },
        "update.status": { sentinel: null, updateAvailable: null },
        "cron.list": cronResponse(),
        "exec.approval.list": [],
        "plugin.approval.list": [],
        "openclaw.approval.list": [],
      });
      const harness = createGatewayHarness(mockClient(request));
      harness.update({ selfUser: { id: "alice", name: "Alice" } });
      const overlays = createApplicationOverlays(harness.gateway);
      const decide = overlays.decideApproval;
      const offer = {
        id: "login",
        createdAtMs: 1,
        expiresAtMs: Date.now() + 60_000,
        request: {
          command: `echo "first  line
${"detail".repeat(60)}  end"`,
          warningText: LOGIN_APPROVAL_WARNING,
          host: "node",
          nodeId: "node-lab-east",
          cwd: "/home/dev/report  dev ",
          envKeys: ["REGION", "REPORT_DATE"],
          agentId: "reports-east",
          scope: {
            kind: "standing-grant",
            automation: "Nightly report",
            command: "echo masked",
            expiresInDays: 7,
          },
        },
      };
      try {
        const { element, trigger } = await mountAttention({ gateway: harness.gateway, overlays });
        harness.emitEvent("exec.approval.requested", offer);
        trigger.click();
        const selector = '[data-approval-id="login"] .sidebar-approval-row__action--allow-once';
        await waitForFast(() => expect(element.querySelector(selector)).not.toBeNull());
        expect(element.textContent).toContain(LOGIN_APPROVAL_WARNING);
        expect(element.querySelector(".exec-approval-warning--request strong")?.textContent).toBe(
          "Always allow",
        );
        expect(element.textContent).toContain("node-lab-east");
        expect(element.textContent).toContain(`"/home/dev/report  dev "`);
        expect(element.textContent).toContain("REGION, REPORT_DATE");
        expect(element.textContent).toContain("reports-east");
        expect(element.textContent).toContain("Nightly report");
        expect(element.textContent).not.toContain("echo masked");
        const shown = element.querySelector(".sidebar-approval-row__command");
        expect(shown?.textContent).toContain(offer.request.command);
        expect(getComputedStyle(shown!).whiteSpace).toBe("pre-wrap");
        const action = vi.spyOn(overlays, "decideApproval").mockImplementationOnce((...args) => {
          if (replace !== "none") {
            harness.emitEvent("exec.approval.requested", {
              ...offer,
              request: { ...offer.request, ...replacement },
            });
          }
          return decide(...args);
        });
        element.querySelector<HTMLButtonElement>(selector)!.click();
        await action.mock.results[0]!.value;
        if (replace !== "none") {
          expect(request).not.toHaveBeenCalledWith("approval.resolve", expect.anything());
          expect(overlays.snapshot.approvalQueue[0]?.request).toMatchObject(replacement);
        } else {
          expect(request).toHaveBeenCalledWith("approval.resolve", {
            id: "login",
            kind: "exec",
            decision: "allow-once",
            reviewedOperation: "dynamic-login",
          });
        }
      } finally {
        overlays.dispose();
      }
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
      expect(decideApproval).toHaveBeenCalledExactlyOnceWith(
        "allow-once",
        "selected",
        undefined,
        expect.objectContaining({ id: "selected" }),
      );
      await waitForFast(() =>
        expect(request).toHaveBeenCalledWith("approval.resolve", {
          id: "selected",
          kind: "exec",
          decision: "allow-once",
        }),
      );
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
      resolution.resolve({
        applied: true,
        ...approvalRecord("selected", "allowed", "allow-once"),
      });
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
      resolution.resolve({
        applied: true,
        ...approvalRecord("selected", "allowed", "allow-once"),
      });
      overlays.dispose();
    }
  });

  it.each([
    "next approval",
    "same approval while it still waits",
    "empty list",
    "control chosen meanwhile",
  ] as const)("keeps the keyboard on Check again, then moves it to the %s", async (next) => {
    const harness = createGatewayHarness(
      mockClient(
        respond({
          "update.status": { sentinel: null, updateAvailable: null },
          "cron.list": cronResponse(),
          "exec.approval.list": [],
          "plugin.approval.list": [],
          "openclaw.approval.list": [],
        }),
      ),
    );
    harness.update({ selfUser: { id: "alice", name: "Alice" } });
    const source = createApplicationOverlays(harness.gateway);
    const answer = deferred();
    const checkDecision = vi.fn(() => answer.promise);
    const listeners = new Set<(snapshot: typeof source.snapshot) => void>();
    try {
      harness.emitApproval("remaining", 1);
      harness.emitApproval("selected", 2);
      harness.emitApproval("newer", 3);
      const [remaining, selected, newer] = ["remaining", "selected", "newer"].map((id) =>
        source.snapshot.approvalQueue.find((approval) => approval.id === id)!,
      );
      const show = (queue: typeof source.snapshot.approvalQueue, error?: string) => {
        overlays.snapshot = {
          ...source.snapshot,
          approvalQueue: queue,
          approvalErrors: new Map(error ? [["selected", error]] : []),
        };
        listeners.forEach((listener) => listener(overlays.snapshot));
        flush();
      };
      const overlays = {
        ...source,
        snapshot: source.snapshot,
        checkDecision,
        subscribe(listener: (snapshot: typeof source.snapshot) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const unconfirmed = "Couldn’t check whether your decision was saved.";
      show([selected!], unconfirmed);
      const { element, trigger } = await mountAttention({ gateway: harness.gateway, overlays });
      await openPanel(element, trigger);
      const button = () =>
        [
          ...element.querySelectorAll<HTMLButtonElement>('[data-approval-id="selected"] button'),
        ].find(({ textContent }) => textContent?.trim() === "Check again");
      await waitForFast(() => expect(button()).toBeDefined());
      const first = element.querySelector<HTMLButtonElement>(".sidebar-issues-panel__more")!;
      first.focus();
      first.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      const check = button()!;
      expect(document.activeElement).toBe(check);

      show([remaining!, selected!], unconfirmed);
      check.click();
      const checking = "Checking whether your decision was saved…";
      show([remaining!, selected!], checking);
      show([remaining!, selected!, newer!], checking);
      const rows = () =>
        [...element.querySelectorAll<HTMLElement>("[data-approval-id]")].map(
          ({ dataset }) => dataset.approvalId,
        );
      await waitForFast(() => expect(rows()).toEqual(["newer", "selected", "remaining"]));
      expect(document.activeElement).toBe(check);
      expect(check.getAttribute("aria-disabled")).toBe("true");
      check.click();
      expect(checkDecision).toHaveBeenCalledExactlyOnceWith("selected");

      if (next === "control chosen meanwhile") {
        first.focus();
      }
      const staying = next === "same approval while it still waits";
      show(next === "empty list" ? [] : staying ? [remaining!, selected!] : [remaining!, newer!]);
      await waitForFast(() => expect(check.isConnected).toBe(false));
      const rowTarget = staying ? "selected" : "remaining";
      const expected = () =>
        next === "control chosen meanwhile"
          ? first
          : next === "empty list"
            ? issues(element, "panel__list")
            : element.querySelector(`[data-approval-id="${rowTarget}"] [data-issue-row-focus]`);
      await waitForFast(() => expect(document.activeElement).toBe(expected()));
      answer.resolve();
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(document.activeElement).toBe(expected());
    } finally {
      answer.resolve();
      source.dispose();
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
    const informational = resolveSidebarUpdateAttention(context);
    expect(informational).toMatchObject({ requiresAction: false });
    expect(isNewInboxEntry(informational!, new Set())).toBe(false);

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
