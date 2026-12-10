/* @vitest-environment jsdom */
import { createRouter } from "@openclaw/uirouter";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { RouteId } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { LobsterPetProps } from "../../components/lobster-pet-contract.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createGatewayBrowserClientFixture,
  createSessionContext,
} from "../chat/chat-application-context.test-support.ts";
import "./new-session-page-entry.ts";
import { createNewSessionRouteData as routeData } from "./location.test-support.ts";
import { NewSessionPageOwner, type PageHost } from "./new-session-page-owner.ts";
import * as targetControls from "./target-controls-view.tsx";

const MODELS = {
  models: [
    { id: "initial-model", provider: "openai", name: "Initial model" },
    { id: "changed-model", provider: "openai", name: "Changed model" },
  ],
};

/** `held` answers the Gateway's saved New chat choices and its model list when each resolves. */
async function mountSessionDraft(
  agents = [{ id: "main", name: "Assistant" }],
  held?: { userPrefs: Promise<unknown>; models: Promise<unknown> },
) {
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    queueMicrotask(() => callback({ didTimeout: false, timeRemaining: () => 50 }));
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const recent: GatewaySessionRow = {
    key: "agent:main:dashboard:recent",
    sessionId: "recent-session",
    kind: "direct",
    label: "Recent research",
    updatedAt: 100,
    status: "done",
  };
  const pin: GatewaySessionRow = {
    key: "agent:main:dashboard:pin",
    sessionId: "pinned-session",
    kind: "direct",
    label: "Saved research",
    updatedAt: 1,
    rowMode: "sidebar",
    status: "done",
  };
  const result = sessionsResult([recent, pin]);
  result.defaults = { modelProvider: "openai", model: "initial-model", contextTokens: null };
  const defaults = createDeferred<{ defaults: Array<{ name: string }> }>();
  let described: GatewaySessionRow = { ...pin, rowMode: undefined, thinkingLevel: "high" };
  const shown: unknown[] = [];
  const client = createGatewayBrowserClientFixture({
    request: (method, params) => {
      if (method === "sessions.newChat.shown") {
        shown.push(params);
        return {};
      }
      if (method === "sessions.list") {
        return result;
      }
      if (method === "sessions.subscribe") {
        return { subscribed: true };
      }
      if (method === "sessions.describe") {
        return { session: described };
      }
      if (method === "sessions.groups.list") {
        return { groups: [{ name: "Research" }] };
      }
      if (method === "sessions.groups.defaults") {
        return defaults.promise;
      }
      if (method === "agents.list") {
        return {
          defaultId: "main",
          mainKey: "main",
          scope: "per-sender",
          agents,
        };
      }
      if (method === "models.list") {
        return held?.models ?? MODELS;
      }
      if (method === "users.prefs.get" && held) {
        return held.userPrefs;
      }
      if (method === "agent.identity.get") {
        return { agentId: "main", name: "Assistant" };
      }
      return {};
    },
  });
  const context = createSessionContext(client);
  const lifetime = new AbortController();
  Object.assign(context, {
    lifecycleAbortSignal: lifetime.signal,
    router: createRouter<RouteId, ApplicationContext>({
      routes: [{ id: "new-session", path: "/new", component: () => ({}) }],
    }),
  });
  context.publishGatewaySnapshot({
    ...context.gateway.snapshot,
    ...(held ? { selfUser: { id: "person-a" } } : {}),
    hello: gatewayHelloForMethods([
      "agents.list",
      "agent.identity.get",
      "models.list",
      "sessions.list",
      "sessions.describe",
      "sessions.subscribe",
      "sessions.create",
      "sessions.groups.list",
      "sessions.groups.defaults",
      "sessions.newChat.shown",
      ...(held ? ["users.prefs.get", "users.prefs.set"] : []),
    ]),
  });
  await context.agents.ensureList();
  await context.sessions.refresh({ agentId: "main", force: true });
  const provider = createApplicationContextProvider(context);
  const page = document.createElement("openclaw-new-session-page") as PageHost;
  page.data = routeData("main");
  provider.append(page);
  document.body.append(provider);
  onTestFinished(() => {
    lifetime.abort();
    provider.remove();
    sessionStorage.clear();
    localStorage.clear();
  });
  await waitForSolid(() => expect(page.querySelector("textarea")).not.toBeNull());
  await vi.dynamicImportSettled();
  if (!held) {
    await waitForSolid(() =>
      expect(page.querySelector("[data-chat-model-select]")?.textContent).toContain(
        "Initial model",
      ),
    );
  }
  const pet = () => page.querySelector<HTMLElement & LobsterPetProps>("openclaw-lobster-pet");
  await waitForSolid(() => expect(pet()).not.toBeNull());
  const describe = async (next: GatewaySessionRow) => {
    described = next;
    const observation = context.sessions.observeRow({ key: next.key, agentId: "main" }, () => {});
    try {
      const reconcile = observation.captureReconcile();
      const response = await context.sessions.describe({ key: next.key }, { refresh: true });
      reconcile(response.session ?? undefined);
      flush();
      await page.updateComplete;
    } finally {
      observation.dispose();
    }
  };
  return { context, page, recent, pin, describe, defaults, pet, shown };
}

it("tells the Gateway the page is shown, again on each window focus while it is, and once when it leaves", async () => {
  const { page, shown } = await mountSessionDraft();
  await waitForSolid(() => expect(shown).toEqual([{ agentId: "main" }]));

  window.dispatchEvent(new Event("focus"));
  expect(shown).toHaveLength(2);

  page.remove();
  await waitForSolid(() =>
    expect(shown).toEqual([
      { agentId: "main" },
      { agentId: "main" },
      { agentId: "main", shown: false },
    ]),
  );

  window.dispatchEvent(new Event("focus"));
  await page.updateComplete;
  expect(shown).toHaveLength(3);
});

it("tells the Gateway the model a New chat page picks", async () => {
  const ready = vi.spyOn(NewSessionPageOwner.prototype, "readyToShowNewChat");
  const { shown } = await mountSessionDraft();
  await waitForSolid(() => expect(shown).toEqual([{ agentId: "main" }]));
  const owner = ready.mock.contexts.at(-1) as NewSessionPageOwner;

  owner.place.modelControl.selectModel("openai/changed-model");

  await waitForSolid(() =>
    expect(shown).toEqual([
      { agentId: "main" },
      { agentId: "main", model: "openai/changed-model" },
    ]),
  );
});

it("tells the Gateway the page is shown only once its saved model is restored", async () => {
  const ready = vi.spyOn(NewSessionPageOwner.prototype, "readyToShowNewChat");
  const userPrefs = createDeferred<unknown>();
  const models = createDeferred<unknown>();
  const { shown } = await mountSessionDraft(undefined, {
    userPrefs: userPrefs.promise,
    models: models.promise,
  });
  await waitForSolid(() => expect(ready).toHaveBeenCalled());
  const owner = ready.mock.contexts.at(-1) as NewSessionPageOwner;

  // The saved choices are still loading from the Gateway.
  expect(owner.gateway.preferenceLoading).toBe(true);
  window.dispatchEvent(new Event("focus"));
  // The saved model waits for the model list.
  userPrefs.resolve({
    status: "ok",
    entries: {
      "new-session.migration.v1": true,
      "new-session.v1:main": { model: "openai/changed-model" },
    },
  });
  await waitForSolid(() => expect(owner.place.modelControl.isRestoringPreference()).toBe(true));
  window.dispatchEvent(new Event("focus"));
  expect(shown).toEqual([]);

  models.resolve(MODELS);
  await waitForSolid(() =>
    expect(shown).toEqual([{ agentId: "main", model: "openai/changed-model" }]),
  );
});

it("retains the welcome agent selector across draft publications and removes it for catalog targets", async () => {
  const renderSelector = vi.spyOn(targetControls, "AgentSelect");
  const { page } = await mountSessionDraft([
    { id: "main", name: "Assistant" },
    { id: "research", name: "Research" },
  ]);
  const selector = () => page.querySelector(".agent-chat__welcome-name openclaw-agent-select");
  await waitForSolid(() => expect(selector()).not.toBeNull());
  expect(renderSelector).toHaveBeenCalledOnce();
  const initial = selector();
  const input = page.querySelector<HTMLTextAreaElement>("textarea")!;
  input.value = "Keep this unsent draft";
  input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
  await page.updateComplete;
  expect(selector()).toBe(initial);
  expect(renderSelector).toHaveBeenCalledOnce();
  expect(input.value).toBe("Keep this unsent draft");

  page.data = { ...routeData("main"), catalogId: "catalog-agent" };
  await waitForSolid(() => expect(selector()).toBeNull());
  const heading = page.querySelector(".agent-chat__welcome-identity-copy h2");
  expect(heading).not.toBeNull();
  expect(heading?.classList).not.toContain("sr-only");
  page.data = routeData("main");
  await waitForSolid(() => expect(selector()).not.toBeNull());
  expect(selector()).not.toBe(initial);
  expect(renderSelector).toHaveBeenCalledTimes(2);
});

it("keeps pin detail enrichment out of composer preparation while live recents update", async () => {
  const { context, page, recent, pin, describe } = await mountSessionDraft();
  const input = page.querySelector<HTMLTextAreaElement>("textarea")!;
  input.value = "Keep this unsent draft";
  input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
  await page.updateComplete;
  const prepare = vi.spyOn(NewSessionPageOwner.prototype, "composerOptions");
  // This is the production pin path: full-row read, captured reconciliation, and global publication.
  await describe({ ...pin, rowMode: undefined, thinkingLevel: "high" });
  expect(
    context.sessions.state.result?.sessions.find((row) => row.key === pin.key)?.thinkingLevel,
  ).toBe("high");
  expect(prepare).not.toHaveBeenCalled();
  expect(page.querySelector("textarea")).toBe(input);
  expect(input.value).toBe("Keep this unsent draft");

  // Reveal recents again; their independent owner must still publish a real title update.
  input.value = "";
  input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
  await page.updateComplete;
  prepare.mockClear();
  context.sessions.captureReconcile()({ ...recent, label: "Live research title", updatedAt: 101 });
  await waitForSolid(() =>
    expect(page.querySelector(".agent-chat__recent-name")?.textContent).toBe("Live research title"),
  );
  expect(prepare).not.toHaveBeenCalled();
});

it("keeps default models, group loading, and run presentation live", async () => {
  const { context, page, recent, pin, describe, defaults, pet } = await mountSessionDraft();
  const currentDefaults = context.sessions.state.result!.defaults;
  currentDefaults.model = "changed-model";
  // Preserve the defaults object's identity while a new row receipt publishes the owner.
  await describe({ ...pin, rowMode: undefined, thinkingLevel: "low" });
  await waitForSolid(() =>
    expect(page.querySelector("[data-chat-model-select]")?.textContent).toContain("Changed model"),
  );

  context.sessions.captureReconcile()({
    ...recent,
    hasActiveRun: true,
    status: "running",
    updatedAt: 200,
  });
  await waitForSolid(() => expect(pet()?.mode).toBe("busy"));
  context.sessions.captureReconcile()({
    ...recent,
    hasActiveRun: false,
    status: "failed",
    endedAt: 300,
    updatedAt: 300,
  });
  await waitForSolid(() => expect(pet()).toMatchObject({ mode: "idle", runOutcome: "error" }));

  page.data = { ...routeData("main"), group: "Research", groupStatus: "missing" };
  await page.updateComplete;
  const retry = () =>
    page.querySelector<HTMLButtonElement>(".new-session-page__catalog-unavailable button");
  await waitForSolid(() => expect(retry()?.disabled).toBe(false));
  const loading = context.sessions.groupsLoad();
  await waitForSolid(() => expect(retry()?.disabled).toBe(true));
  defaults.resolve({ defaults: [{ name: "Research" }] });
  await loading;
  await waitForSolid(() => expect(retry()?.disabled).toBe(false));
});
