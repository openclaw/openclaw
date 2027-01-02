/* @vitest-environment jsdom */
import { createRouter, definePage, type RouterHistory } from "@openclaw/uirouter";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { AgentsListResult } from "../api/types.ts";
import { locationForRoute, routePageSpec, type RouteId } from "../app-route-paths.ts";
import { i18n } from "../i18n/index.ts";
import { agentCreationRejection } from "../lib/agents/creation.test-support.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import {
  createContext,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import "../lib/toast-host.tsx";
import "../test-helpers/app-sidebar-suite.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { createAgentSelectionCapability } from "./agent-selection.ts";
import type { ApplicationContext } from "./context.ts";
import { createApplicationAgent } from "./create-agent.ts";
import { loadSettings, patchSettings } from "./settings.ts";

const mainAgent = { id: "main", name: "Molty" };
const mainLocation = { pathname: "/chat/main", search: "", hash: "" };

function expectSelected(context: ApplicationContext, id: string | undefined) {
  expect(context.agentSelection.state.selectedId).toBe(id);
  expect(context.gateway.snapshot.sessionKey).toBe(`agent:${id}:home`);
}

async function fixture(
  options: {
    verification?: Promise<{ ok: boolean; error?: string; accountProblem?: boolean }>;
    onboardingError?: string;
  } = {},
) {
  const toast = document.createElement("openclaw-toast-host");
  document.body.append(toast);
  await toast.updateComplete;
  onTestFinished(() => toast.remove());
  const roster: AgentsListResult = {
    defaultId: "main",
    mainKey: "home",
    scope: "per-sender",
    agents: [{ ...mainAgent }],
  };
  const creationStarted = createDeferred();
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "agents.list") {
      return structuredClone(roster);
    }
    if (method === "config.get") {
      return {
        exists: true,
        valid: true,
        sourceConfig: {
          agents: {
            entries: Object.fromEntries(roster.agents.map(({ id, name }) => [id, { name }])),
          },
        },
      };
    }
    if (method === "chat.history") {
      return { messages: [{ role: "assistant" }] };
    }
    if (method === "agents.create") {
      creationStarted.resolve();
      const verification = await options.verification;
      if (verification && !verification.ok) {
        throw agentCreationRejection(
          verification.error ?? "Inference unavailable",
          verification.accountProblem ? { accountProblem: true } : undefined,
        );
      }
      if (
        !params ||
        typeof params !== "object" ||
        !("agentId" in params) ||
        typeof params.agentId !== "string" ||
        !("name" in params) ||
        typeof params.name !== "string"
      ) {
        throw new Error("Expected a stable ID and display name in agents.create");
      }
      roster.agents.push({ id: params.agentId, name: params.name });
      return {
        ok: true,
        agentId: params.agentId,
        name: params.name,
        onboarding: {
          sessionKey: `agent:${params.agentId}:home`,
          ...(options.onboardingError
            ? { status: "error", error: options.onboardingError }
            : { status: "completed" }),
        },
      };
    }
    throw new Error(`Unexpected gateway request: ${method}`);
  });
  // SAFETY: These tests exercise the client's request transport boundary only.
  const harness = createGatewayHarness({ request } as unknown as GatewayBrowserClient);
  const gateway = harness.gateway;
  harness.publish({ sessionKey: "agent:main:home" });
  gateway.setSessionKey = (sessionKey) => harness.publish({ sessionKey });
  const agents = createAgentCapability(gateway);
  await agents.ensureList();
  const agentSelection = createAgentSelectionCapability(gateway, agents);
  const context = createContext(
    gateway,
    createSessionsHarness("main", ["agent:main:home"]).sessions,
    roster,
  );
  let location = { ...mainLocation };
  const history: RouterHistory = {
    location: () => location,
    push: (next) => {
      location = next;
    },
    replace: (next) => {
      location = next;
    },
    listen: () => () => undefined,
  };
  const router = createRouter<RouteId, ApplicationContext>({
    routes: (["chat", "usage"] as const).map((id) =>
      definePage({
        ...routePageSpec(id),
        component: () => ({ renderSolid: () => null }),
      }),
    ),
  });
  let navigation: Promise<void> | undefined;
  const navigationSpy = (historyMode: "push" | "replace") =>
    vi.fn<ApplicationContext["navigate"]>((routeId, params) => {
      navigation = router.navigate(
        routeId,
        context,
        { history: historyMode },
        {
          ...locationForRoute(routeId, ""),
          ...params,
        },
      );
    });
  const navigate = navigationSpy("push");
  const replace = navigationSpy("replace");
  Object.assign(context, {
    agents,
    agentSelection,
    router,
    navigate,
    replace,
    basePath: "",
  });
  await router.start(history, "", context);
  onTestFinished(() => {
    router.stop();
    agentSelection.dispose();
    agents.dispose();
  });
  return {
    context,
    request,
    creationStarted: creationStarted.promise,
    roster,
    navigate,
    replace,
    publishGateway: (snapshot: Parameters<typeof harness.publish>[0]) => harness.publish(snapshot),
    toast,
    settledNavigation: () => navigation,
  };
}

describe("application agent creation", () => {
  it.each([
    ["read-only", "You need admin access to create an agent."],
    ["unadvertised", "This Gateway doesn’t support agent creation."],
    ["unpaired", "Reconnect to create an agent."],
  ] as const)("refuses %s creation before opening a provisional chat", async (access, message) => {
    const { context, request, navigate, toast, publishGateway } = await fixture();
    publishGateway({
      hello:
        access === "unpaired"
          ? null
          : gatewayHelloForMethods(
              access === "unadvertised" ? [] : ["agents.create"],
              access === "read-only" ? ["operator.read"] : ["operator.admin"],
            ),
    });
    await createApplicationAgent(context);
    expect(navigate).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([method]) => method)).toEqual(["agents.list"]);
    expect(context.chatSubmissions.creation).toBeUndefined();
    await vi.waitFor(() => expect(toast.toasts[0]?.options.message).toBe(message));
  });

  it("creates the chosen name and avatar and opens that agent's own chat", async () => {
    const avatar = "data:image/webp;base64,Ym90";
    const { context, request, roster, settledNavigation } = await fixture();

    const previousLocale = i18n.getRequestedLocale();
    onTestFinished(() => i18n.setLocale(previousLocale));
    await i18n.setLocale("pt-BR");
    await createApplicationAgent(context, { name: "Scout", avatar });
    await settledNavigation();

    const agent = roster.agents[1];
    expect(agent).toEqual({ id: expect.stringMatching(/^bot-/), name: "Scout" });
    expectSelected(context, agent?.id);
    expect(request).toHaveBeenCalledWith("agents.create", {
      agentId: agent?.id,
      name: "Scout",
      onboarding: true,
      locale: "pt-BR",
      avatar,
    });
  });

  it("keeps the created agent first after reconnect and a fresh sidebar", async () => {
    const { context, roster, publishGateway, settledNavigation } = await fixture();
    await createApplicationAgent(context);
    await settledNavigation();
    const createdId = roster.agents[1]!.id;
    publishGateway({ phase: "reconnecting" });
    publishGateway({ phase: "connected", sessionKey: "agent:main:home" });
    await context.agents.ensureList();
    expect(context.agents.state.recentlyCreatedAgentId).toBeUndefined();
    expect(context.agents.state.agentsList?.agents.map(({ id }) => id)).toEqual([
      "main",
      createdId,
    ]);

    const resumed = createContext(
      context.gateway,
      createSessionsHarness("main", ["agent:main:home"]).sessions,
      structuredClone(roster),
    );
    const { sidebar } = await mountSidebarContext(resumed);
    sidebar.connected = true;
    await sidebar.updateComplete;
    sidebar.querySelector<HTMLButtonElement>(".sidebar-agent-card__main")!.click();
    await sidebar.updateComplete;
    expect(sidebar.querySelector('[data-value^="agent:"]')?.getAttribute("data-value")).toBe(
      `agent:${createdId}`,
    );
    expect(sidebar.querySelector('[data-value="agent:main"]')?.getAttribute("aria-current")).toBe(
      "true",
    );
    expect(sidebar.querySelector('[data-value="scope:all"]')?.textContent).toContain("Show all");
    expect(resumed.navigation.snapshot.pinnedAgentIds).toEqual([]);
  });

  it.each([
    [
      true,
      "Couldn’t create an agent. Check your account in Models and try again. Inference failed",
    ],
    [false, "Couldn’t create an agent. Try again. Inference failed"],
  ])("mentions the account only for an account problem: %s", async (accountProblem, text) => {
    const { context, toast } = await fixture({
      verification: Promise.resolve({ ok: false, error: "Inference failed", accountProblem }),
    });
    await createApplicationAgent(context);
    await vi.waitFor(() => expect(toast.textContent?.replace(/\s+/gu, " ")).toContain(text));
  });

  it("explains failed inference and restores the prior chat without persisting an agent", async () => {
    const { context, roster, replace, toast, settledNavigation } = await fixture({
      verification: Promise.resolve({ ok: false, error: "Provider credentials expired" }),
    });
    patchSettings(
      {
        gatewayUrl: context.gateway.connection.gatewayUrl,
        sidebarRecentlyCreatedAgentId: "previous",
      },
      { selectGateway: false },
    );
    vi.useFakeTimers();
    await createApplicationAgent(context);
    await settledNavigation();
    await toast.updateComplete;
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_000);
    await toast.updateComplete;
    expect(roster.agents).toEqual([mainAgent]);
    expect(replace).toHaveBeenCalledWith("chat", mainLocation);
    expect(context.chatSubmissions.creation).toBeUndefined();
    expectSelected(context, "main");
    expect(loadSettings(context.gateway.connection.gatewayUrl).sidebarRecentlyCreatedAgentId).toBe(
      "previous",
    );
    expect(toast.toasts[0]?.active).toBe(true);
    expect(toast.querySelector(".app-toast__description")?.textContent).toContain(
      "Provider credentials expired",
    );
  });

  it.each(["waiting", "left"] as const)("finishes after a reconnect: %s", async (person) => {
    const verification = createDeferred<{ ok: boolean }>();
    const {
      context,
      request,
      roster,
      replace,
      publishGateway,
      settledNavigation,
      creationStarted,
    } = await fixture({
      verification: verification.promise,
    });
    const client = context.gateway.snapshot.client;
    const creating = createApplicationAgent(context);
    await settledNavigation();
    expect(context.router.getState().location.pathname).toMatch(/^\/chat\/bot-/);

    await creationStarted;
    publishGateway({ phase: "reconnecting" });
    expect(context.gateway.snapshot.client).toBe(client);
    verification.resolve({ ok: true });
    await vi.waitFor(() => expect(roster.agents).toHaveLength(2));
    if (person === "left") {
      context.navigate("usage");
      await settledNavigation();
    }
    publishGateway({ phase: "connected" });
    await creating;
    await settledNavigation();

    const created = roster.agents[1]!;
    expect(context.router.getState().location.pathname).toBe(
      person === "left" ? "/usage" : `/chat/${created.id}`,
    );
    expect(replace).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([method]) => method === "agents.create")).toHaveLength(1);
    expect(context.agentSelection.state.selectedId).toBe(person === "left" ? "main" : created.id);
    expect(context.chatSubmissions.creation).toBeUndefined();
  });

  it("creates the agent in the background when the request was lost and the person left", async () => {
    const verification = createDeferred<{ ok: boolean }>();
    const options: Parameters<typeof fixture>[0] = { verification: verification.promise };
    const { context, roster, publishGateway, settledNavigation, creationStarted, toast } =
      await fixture(options);
    const creating = createApplicationAgent(context, { name: "Scout", avatar: null });
    await creationStarted;
    publishGateway({ phase: "reconnecting" });
    options.verification = undefined;
    verification.resolve({ ok: false });
    context.navigate("usage");
    await settledNavigation();
    publishGateway({ phase: "connected" });
    await creating;
    await settledNavigation();

    expect(roster.agents.map(({ name }) => name)).toEqual(["Molty", "Scout"]);
    expect(context.router.getState().location.pathname).toBe("/usage");
    expectSelected(context, "main");
    expect(toast.toasts).toEqual([]);
  });

  it("returns to the form when the connection ends for good", async () => {
    const verification = createDeferred<{ ok: boolean }>();
    const { context, request, publishGateway, settledNavigation, creationStarted } = await fixture({
      verification: verification.promise,
    });
    const failed = vi.fn<(error: string) => void>();
    const creating = createApplicationAgent(context, { name: "Scout", avatar: null }, failed);
    await creationStarted;
    publishGateway({ phase: "reconnecting" });
    verification.resolve({ ok: true });
    publishGateway({ phase: "offline", lastError: "Sign in again." });
    await creating;
    await settledNavigation();

    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Sign in again."));
    await createApplicationAgent(context, { name: "Scout", avatar: null }, failed);
    expect(failed).toHaveBeenLastCalledWith("Reconnect to create an agent.");
    expect(context.router.getState().location.pathname).toBe("/chat/main");
    expect(context.chatSubmissions.creation).toBeUndefined();
    expect(request.mock.calls.filter(([method]) => method === "agents.create")).toHaveLength(1);
  });

  it.each(["route", "selection"] as const)(
    "finishes the bot and its chat in the background after newer %s intent",
    async (intent) => {
      const verification = createDeferred<{ ok: boolean }>();
      const { context, roster, navigate, toast, settledNavigation } = await fixture({
        verification: verification.promise,
      });
      const creating = createApplicationAgent(context);
      if (intent === "route") {
        context.navigate("usage");
        await settledNavigation();
      } else {
        context.agentSelection.setScope(null);
      }
      const location = context.router.getState().location;
      const selection = context.agentSelection.state;
      navigate.mockClear();
      verification.resolve({ ok: true });
      await creating;
      expect(roster.agents[1]).toEqual({ id: expect.stringMatching(/^bot-/), name: "New agent" });
      expect(context.agents.state.agentsList?.agents).toContainEqual(roster.agents[1]);
      expect(context.router.getState().location).toBe(location);
      expect(context.agentSelection.state).toEqual(selection);
      expect(context.gateway.snapshot.sessionKey).toBe("agent:main:home");
      expect(navigate).not.toHaveBeenCalled();
      expect(
        loadSettings(context.gateway.connection.gatewayUrl).sidebarRecentlyCreatedAgentId,
      ).toBe(roster.agents[1]?.id);
      expect(toast.toasts).toEqual([]);
    },
  );

  it("retains the created agent when onboarding admission fails and offers recovery", async () => {
    const { context, roster, toast, settledNavigation } = await fixture({
      onboardingError: "Provider disconnected before admission",
    });
    await createApplicationAgent(context);
    await settledNavigation();
    const agent = roster.agents[1];
    expect(agent?.name).toBe("New agent");
    expect(context.agents.state.agentsList?.agents).toContainEqual(agent);
    expectSelected(context, agent?.id);
    await toast.updateComplete;
    await vi.dynamicImportSettled();
    expect(toast.toasts[0]?.active).toBe(true);
    expect(toast.querySelector(".app-toast__body")?.textContent).toContain(
      "Your agent was created. Couldn’t send its first message.",
    );
  });
});
