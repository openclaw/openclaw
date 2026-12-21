/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../../test/helpers/promise.js";
import type { SkillStatusReport } from "../../api/types.ts";
import type { RouteId } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { RouterOutlet } from "../../app/router-outlet.tsx";
import { configSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createSkill } from "../skills/view.test-support.ts";
import {
  agentsCapability,
  agentsList,
  agentsRouteData,
  completeContext,
  gateway,
  pageContext,
  snapshot,
} from "./agents-page.test-support.ts";
import { AgentsPage } from "./agents-page.tsx";
import * as avatarImage from "./avatar-image.ts";
import type { GeneratedAvatar } from "./avatar-picker.tsx";
import type { AgentsRouteData } from "./route.ts";

afterEach(() => vi.restoreAllMocks());

function mountAgentsRoute(
  baseContext: ApplicationContext,
  panel: "overview" | "files" = "overview",
  agentId = "main",
) {
  completeContext(baseContext);
  const { gateway: currentGateway, agents, settingsAgentSelection } = baseContext;
  const routeData = {
    ...agentsRouteData(currentGateway, agents.state.agentsList, agentId, settingsAgentSelection),
    panel,
  };
  const router = createRouter<
    RouteId,
    ApplicationContext,
    { renderSolid: (props: SolidRouteProps) => ReturnType<typeof AgentsPage> }
  >({
    routes: [
      definePage({
        id: "agents",
        path: "/settings/agents",
        component: () => ({ renderSolid: () => <AgentsPage routeData={routeData} /> }),
      }),
      definePage({
        id: "about",
        path: "/next",
        component: () => ({ renderSolid: () => <section>Destination body</section> }),
      }),
    ],
  });
  const context: ApplicationContext = { ...baseContext, router };
  const mounted = mountSolid(() => (
    <ApplicationProvider value={context}>
      <button onClick={() => void router.navigate("about", context)}>Leave Agents</button>
      <RouterOutlet router={router} retryContext={context} />
    </ApplicationProvider>
  ));
  function expectDestination() {
    expect(mounted.getByText("Destination body", { exact: true })).toBeTruthy();
    expect(mounted.container.querySelector("openclaw-agents-page")).toBeNull();
  }
  return {
    mounted,
    enter: () => router.navigate("agents", context),
    async leave() {
      mounted.getByRole("button", { name: "Leave Agents" }).click();
      await waitForSolid(() => mounted.getByText("Destination body", { exact: true }));
      expect(mounted.container.querySelector("openclaw-agents-page")).toBeNull();
    },
    expectDestination,
    dispose() {
      mounted.unmount();
      router.stop();
    },
  };
}

function pendingRequest(expectedMethod: string, result: Promise<unknown>) {
  return vi.fn((method: string) => {
    if (method === "models.list") {
      return { models: [] };
    }
    if (method === expectedMethod) {
      return result;
    }
    throw new Error(`Unexpected request: ${method}`);
  });
}

it("leaves Agents through RouterOutlet while an admitted identity save settles later", async () => {
  const pending = createDeferred<object>();
  const request = pendingRequest("agents.update", pending.promise);
  const client = createTestGatewayClient(request);
  const currentGateway = gateway(snapshot(client));
  const agents = agentsCapability(async () => ({ agentId: "main", workspace: "", files: [] }));
  const baseContext = pageContext(currentGateway, agents);
  const invalidate = vi.fn();
  baseContext.agentIdentity.invalidate = invalidate;
  baseContext.runtimeConfig.runExternalMutation = async (task) => ({
    ok: true as const,
    value: await task(client),
    refresh: { ok: true as const },
  });
  const route = mountAgentsRoute(baseContext);
  const { mounted } = route;
  try {
    await route.enter();
    const name = await waitForSolid(() =>
      mounted.getByRole<HTMLInputElement>("textbox", { name: "Display name" }),
    );
    name.focus();
    name.value = "Saved after departure";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    name.blur();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("agents.update", {
        agentId: "main",
        name: "Saved after departure",
      }),
    );
    await route.leave();
    expect(mounted.queryByRole("textbox", { name: "Display name" })).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();

    pending.resolve({});
    await waitForSolid(() => expect(invalidate).toHaveBeenCalledWith(["main"]));
    route.expectDestination();
    expect(request.mock.calls.filter(([method]) => method === "agents.update")).toHaveLength(1);
  } finally {
    pending.resolve({});
    route.dispose();
  }
});

it("leaves Agents through RouterOutlet while its admitted default write settles in the config owner", async () => {
  const pending = createDeferred();
  let persisted = {
    agents: {
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {}, research: {} },
    },
  };
  let revision = "initial";
  const request = vi.fn((method: string, params?: unknown) => {
    if (method === "models.list") {
      return { models: [] };
    }
    if (method === "config.get") {
      return configSnapshot(persisted, revision, JSON.stringify(persisted));
    }
    if (method === "config.set") {
      // SAFETY: This is the config.set transport boundary; its public contract requires raw JSON.
      const { raw } = params as { raw: string };
      return pending.promise.then(() => {
        persisted = JSON.parse(raw);
        revision = "saved";
        return { config: persisted, hash: revision };
      });
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const client = createTestGatewayClient(request);
  const currentGateway = gateway(snapshot(client));
  const runtimeConfig = createRuntimeConfigCapability(currentGateway);
  const roster = {
    ...agentsList,
    agents: [...agentsList.agents, { id: "research", name: "Research" }],
  };
  const agents = agentsCapability(async () => ({ agentId: "research", workspace: "", files: [] }));
  agents.state.agentsList = roster;
  const route = mountAgentsRoute(
    { ...pageContext(currentGateway, agents), runtimeConfig },
    "overview",
    "research",
  );
  const { mounted } = route;
  try {
    await runtimeConfig.ensureLoaded();
    await route.enter();
    const defaultItem = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
        /^(Set default|Saving)/.test(item.textContent?.trim() ?? ""),
      );
    const trigger = await waitForSolid(() => {
      const element = mounted.container.querySelector<HTMLButtonElement>(
        ".agents-page-menu__trigger",
      );
      expect(element).not.toBeNull();
      return element!;
    });
    trigger.click();
    const control = await waitForSolid(() => {
      expect(defaultItem()?.textContent).toContain("Set default");
      return defaultItem()!;
    });
    control.click();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "config.set")).toHaveLength(1),
    );
    await waitForSolid(() => expect(defaultItem()?.textContent).toContain("Saving"));
    expect(
      defaultItem()?.getAttribute("aria-disabled") === "true" || defaultItem()?.disabled === true,
    ).toBe(true);
    await route.leave();
    expect(persisted.agents.defaults.systemAgent.agentId).toBe("main");

    pending.resolve();
    await waitForSolid(() => expect(runtimeConfig.state.configSaving).toBe(false));
    expect(persisted.agents.defaults.systemAgent.agentId).toBe("research");
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("saved");
    route.expectDestination();
  } finally {
    pending.resolve();
    route.dispose();
    runtimeConfig.dispose();
  }
});

it("leaves Agents through RouterOutlet while its admitted file write settles", async () => {
  const pending = createDeferred();
  let persisted = "Original instructions";
  const file = () => ({
    agentId: "main",
    workspace: "/synthetic/garden",
    file: {
      name: "AGENTS.md",
      path: "/synthetic/garden/AGENTS.md",
      missing: false,
      content: persisted,
      hash: "a".repeat(64),
    },
  });
  const request = vi.fn((method: string, params?: unknown) => {
    if (method === "models.list") {
      return { models: [] };
    }
    if (method === "agents.files.get") {
      return file();
    }
    if (method === "agents.files.set") {
      // SAFETY: This is the agents.files.set transport boundary and its required content field.
      const { content } = params as { content: string };
      return pending.promise.then(() => {
        persisted = content;
        return file();
      });
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const client = createTestGatewayClient(request);
  const currentGateway = gateway({
    ...snapshot(client),
    hello: gatewayHelloForMethods(["agents.files.list", "agents.files.get", "agents.files.set"]),
  });
  const agents = agentsCapability(async () => ({
    agentId: "main",
    workspace: "/synthetic/garden",
    files: [file().file],
  }));
  const route = mountAgentsRoute(pageContext(currentGateway, agents), "files");
  const { mounted } = route;
  try {
    await route.enter();
    const editor = await waitForSolid(() => {
      const textarea = mounted.container.querySelector<HTMLTextAreaElement>(".agent-file-textarea");
      expect(textarea?.value).toBe(persisted);
      return textarea!;
    });
    editor.value = "Saved after leaving";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    const save = await waitForSolid(() =>
      mounted.getByRole<HTMLButtonElement>("button", { name: /^Save$/ }),
    );
    save.click();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "agents.files.set")).toHaveLength(
        1,
      ),
    );
    await waitForSolid(() => expect(save.textContent).toContain("Saving"));
    expect(save.getAttribute("aria-disabled")).toBe("true");
    save.click();
    expect(request.mock.calls.filter(([method]) => method === "agents.files.set")).toHaveLength(1);
    await route.leave();
    expect(persisted).toBe("Original instructions");

    pending.resolve();
    await waitForSolid(() => expect(persisted).toBe("Saved after leaving"));
    route.expectDestination();
    expect(request.mock.calls.filter(([method]) => method === "agents.files.set")).toHaveLength(1);
  } finally {
    pending.resolve();
    route.dispose();
  }
});

it("leaves the avatar route before its admitted generation settles", async () => {
  const pending = createDeferred<GeneratedAvatar>();
  const request = pendingRequest("agents.avatar.generate", pending.promise);
  const currentGateway = gateway({
    ...snapshot(createTestGatewayClient(request)),
    hello: gatewayHelloForMethods(["agents.list", "agents.update", "agents.avatar.generate"]),
  });
  const agents = agentsCapability(async () => ({ agentId: "main", workspace: "", files: [] }));
  const convert = vi
    .spyOn(avatarImage, "svgToAvatarDataUrl")
    .mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,YXZhdGFy" });
  const route = mountAgentsRoute(pageContext(currentGateway, agents));
  const { mounted } = route;
  try {
    await route.enter();
    const avatar = await waitForSolid(() => mounted.getByRole("button", { name: "Edit avatar" }));
    avatar.click();
    const generateTab = await waitForSolid(() =>
      mounted.getByRole("button", { name: /^Generate$/ }),
    );
    generateTab.click();
    const prompt = await waitForSolid(() =>
      mounted.getByRole<HTMLTextAreaElement>("textbox", { name: "Describe your blobster…" }),
    );
    prompt.value = "A patient gardener";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() =>
      expect(mounted.getAllByRole("button", { name: /^Generate$/ })).toHaveLength(2),
    );
    const generateButton = mounted.getAllByRole("button", { name: /^Generate$/ })[1];
    if (!generateButton) {
      throw new Error("Avatar generation button is missing");
    }
    generateButton.click();
    const generationCalls = () =>
      request.mock.calls.filter(([method]) => method === "agents.avatar.generate");
    await waitForSolid(() => expect(generationCalls()).toHaveLength(1));
    expect(request).toHaveBeenCalledWith(
      "agents.avatar.generate",
      { agentId: "main", prompt: "A patient gardener" },
      { timeoutMs: 100_000 },
    );
    await route.leave();
    expect(mounted.queryByRole("textbox")).toBeNull();
    pending.resolve({ name: "Retired gardener", description: "Late result", svg: "<svg/>" });
    await nextEventLoopTurn();
    await waitForSolid(route.expectDestination);
    expect(convert).not.toHaveBeenCalled();
    expect(mounted.queryByText("Retired gardener")).toBeNull();
    expect(generationCalls()).toHaveLength(1);
    expect(request.mock.calls.some(([method]) => method === "agents.update")).toBe(false);
  } finally {
    route.dispose();
    pending.reject(new Error("Retired synthetic generation"));
    await pending.promise.catch(() => undefined);
  }
});

it("keeps the Skills filter reactive across clearing and retained panel/agent routes", async () => {
  const roster = {
    ...agentsList,
    agents: [...agentsList.agents, { id: "research", name: "Research" }],
  };
  const reports: Record<string, SkillStatusReport> = {
    main: {
      workspaceDir: "/synthetic/main",
      managedSkillsDir: "/synthetic/skills",
      skills: [createSkill({ name: "Main shared" }), createSkill({ name: "Main other" })],
    },
    research: {
      workspaceDir: "/synthetic/research",
      managedSkillsDir: "/synthetic/skills",
      skills: [createSkill({ name: "Research shared" }), createSkill({ name: "Research other" })],
    },
  };
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (
      method === "skills.status" &&
      typeof params === "object" &&
      params !== null &&
      "agentId" in params &&
      typeof params.agentId === "string" &&
      reports[params.agentId]
    ) {
      return reports[params.agentId];
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const currentGateway = gateway({
    ...snapshot(createTestGatewayClient(request)),
    hello: gatewayHelloForMethods(["skills.status"]),
  });
  const agents = agentsCapability(async () => ({ agentId: "main", workspace: "", files: [] }));
  agents.state.agentsList = roster;
  const context = pageContext(currentGateway, agents);
  completeContext(context);
  const route = (agentId: string, panel: "skills" | "files"): AgentsRouteData => ({
    ...agentsRouteData(currentGateway, roster, agentId, context.settingsAgentSelection),
    panel,
  });
  let goTo!: (agentId: string, panel: "skills" | "files") => void;
  const mounted = mountSolid(() => {
    const [routeData, setRouteData] = createSignal(route("main", "skills"));
    goTo = (agentId, panel) => setRouteData(route(agentId, panel));
    return (
      <ApplicationProvider value={context}>
        <AgentsPage routeData={routeData()} />
      </ApplicationProvider>
    );
  });
  const titles = () =>
    [
      ...mounted.container.querySelectorAll(".agent-skill-row:not([hidden]) .settings-row__title"),
    ].map((node) => node.textContent?.trim());
  const filter = () => mounted.getByRole<HTMLInputElement>("textbox", { name: "Filter" });
  const enter = (value: string) => {
    const control = filter();
    control.focus();
    control.value = value;
    control.dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    // Let the lazy Skills panel load before polling its reactive rows.
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(titles().toSorted()).toEqual(["Main other", "Main shared"]));
    const retainedPage = mounted.container.querySelector("openclaw-agents-page");
    const initialFilter = filter();
    enter("shared");
    await waitForSolid(() => expect(titles()).toEqual(["Main shared"]));
    expect(filter()).toBe(initialFilter);
    expect(filter().value).toBe("shared");

    enter("");
    await waitForSolid(() => expect(titles().toSorted()).toEqual(["Main other", "Main shared"]));
    expect(filter()).toBe(initialFilter);
    expect(filter().value).toBe("");
    enter("shared");
    await waitForSolid(() => expect(titles()).toEqual(["Main shared"]));

    goTo("main", "files");
    await waitForSolid(() => expect(mounted.queryByRole("textbox", { name: "Filter" })).toBeNull());
    goTo("main", "skills");
    await waitForSolid(() => expect(titles()).toEqual(["Main shared"]));
    expect(filter().value).toBe("shared");

    goTo("research", "skills");
    await waitForSolid(() => expect(titles()).toEqual(["Research shared"]));
    expect(filter().value).toBe("shared");
    goTo("main", "skills");
    await waitForSolid(() => expect(titles()).toEqual(["Main shared"]));
    expect(filter().value).toBe("shared");
    expect(mounted.container.querySelector("openclaw-agents-page")).toBe(retainedPage);
  } finally {
    mounted.unmount();
  }
});
