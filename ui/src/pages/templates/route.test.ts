/* @vitest-environment jsdom */

import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { createComponent } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createChangeListeners } from "../../../../src/shared/listeners.ts";
import { createApplicationRouter, startApplicationRouter } from "../../app-routes.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { TemplatesPage } from "./page.tsx";

async function setup(pathname: string, initialConfig: Record<string, unknown> | null = null) {
  const source = createApplicationGateway();
  const agents = createAgentCapability(source.gateway);
  const agentSelection = createAgentSelectionCapability(source.gateway, agents);
  let bootstrapConfig = initialConfig;
  const configListeners = createChangeListeners();
  const runtimeConfig = createRuntimeConfigCapability(source.gateway, {
    current: () => bootstrapConfig,
    subscribe: configListeners.subscribe,
  });
  const context = {
    basePath: "",
    gateway: source.gateway,
    agents,
    agentSelection,
    runtimeConfig,
    navigate: vi.fn(),
  } as unknown as ApplicationContext;
  let location: RouteLocation = { pathname, search: "", hash: "" };
  const writeHistory = (next: RouteLocation) => {
    location = next;
  };
  const history: RouterHistory = {
    location: () => location,
    push: writeHistory,
    replace: writeHistory,
    listen: () => () => undefined,
  };
  const router = createApplicationRouter();
  onTestFinished(() => {
    router.stop();
    runtimeConfig.dispose();
    agentSelection.dispose();
    agents.dispose();
  });
  await startApplicationRouter(router, history, "", context);
  return {
    ...source,
    context,
    router,
    history,
    publishConfig: (config: Record<string, unknown>) => {
      bootstrapConfig = config;
      configListeners.publish();
    },
  };
}

function templatesConfig(enabled?: boolean) {
  return { gateway: { controlUi: { experimental: { templates: enabled } } } };
}

it("rejects a direct visit when Templates is known-disabled", async () => {
  const fixture = await setup("/templates/workflow-operator", templatesConfig(false));
  expect(fixture.router.getState().matches[0]?.status).toBe("notFound");
});

it.each([
  ["/templates", undefined],
  ["/templates", true],
  ["/templates/workflow-operator", false],
] as const)("gates cold %s until Templates availability=%s", async (pathname, enabled) => {
  const fixture = await setup(pathname);
  expect(fixture.router.getState().matches[0]).toMatchObject({
    routeId: "templates",
    status: "success",
    data: { location: { pathname } },
  });
  const view = mountSolid(
    () =>
      createComponent(TemplatesPage, {
        routeData: { basePath: "", location: fixture.history.location() },
      }),
    { wrapper: createSolidApplicationContextProvider(fixture.context).wrapper },
  );
  const loading = () => view.container.querySelector(".plugin-catalog-detail--loading");
  const explore = () => view.container.querySelector("[data-templates-explore]");
  expect(loading()).not.toBeNull();
  expect(view.container.textContent).not.toContain("Templates is turned off");
  expect(explore()).toBeNull();

  const request = vi.fn(async (method: string) =>
    method === "agents.list"
      ? { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }] }
      : { entries: [] },
  );
  fixture.publishConfig(templatesConfig(enabled));
  fixture.publish({
    ...fixture.gateway.snapshot,
    phase: "connected",
    client: createTestGatewayClient(request),
    hello: gatewayHelloForMethods(["templates.catalog.search"], ["operator.read"]),
  });
  await vi.waitFor(() => expect(loading()).toBeNull());
  await vi.waitFor(() => expect(explore() !== null).toBe(enabled !== false));
  if (enabled === false) {
    expect(view.container.textContent).toContain("Templates is turned off");
    expect(request.mock.calls.filter(([method]) => method.startsWith("templates."))).toEqual([]);
  }
  expect(fixture.history.location().pathname).toBe(pathname);
});
