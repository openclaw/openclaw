/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { createComponent } from "solid-js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import type { RouteId } from "../../../app-route-paths.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { RouterOutlet } from "../../../app/router-outlet.tsx";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { contextWithRequest, createAgentTarget } from "./memory-panel.test-support.ts";
import { AgentMemoryPanel } from "./memory-panel.tsx";
import { installWikiViewTestTranslations } from "./view.test-helpers.ts";
import "../../../lib/toast-host.tsx";

const restoreTranslations = installWikiViewTestTranslations();
afterAll(() => restoreTranslations());
afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("leaves the wiki through RouterOutlet while opening config is pending", async () => {
  const pathname = "/systems";
  const destinationLabel = `Wiki destination: ${pathname}`;
  const pending = deferred();
  const context = contextWithRequest(vi.fn());
  const config = context.runtimeConfig;
  vi.mocked(config.openFile).mockReturnValue(pending.promise);
  const toastHost = document.createElement("openclaw-toast-host");
  document.body.append(toastHost);
  await toastHost.updateComplete;
  context.emit({
    hello: gatewayHelloForMethods(["config.openFile"], ["operator.read", "operator.admin"]),
  });
  context.setConfig({});
  const memoryModule = {
    renderSolid: () =>
      createComponent(AgentMemoryPanel, { initialAgentTarget: createAgentTarget("main") }),
  };
  const destinationModule = {
    renderSolid: () =>
      Object.assign(document.createElement("p"), { textContent: destinationLabel }),
  };
  const router = createRouter<RouteId, ApplicationContext, typeof memoryModule>({
    routes: [
      definePage({
        id: "agents",
        path: "/settings/agents/:agentId/:panel",
        component: () => memoryModule,
      }),
      definePage({ id: "systems", path: "/systems", component: () => destinationModule }),
    ],
  });
  Object.assign(context, { router });
  const { wrapper } = createSolidApplicationContextProvider(context);
  const page = mountSolid(() => createComponent(RouterOutlet, { router, retryContext: context }), {
    wrapper,
  });
  const { container } = page;
  const navigate = (id: RouteId, path: string) =>
    router.navigate(id, context, {}, { pathname: path, search: "", hash: "" });
  const expectDestination = () => {
    expect(container.textContent).toContain(destinationLabel);
    expect(container.querySelector("openclaw-agent-memory-panel")).toBeNull();
  };
  let navigation: Promise<unknown> | undefined;
  try {
    await navigate("agents", "/settings/agents/main/memory");
    const oldHost = container.querySelector("openclaw-agent-memory-panel");
    expect(oldHost).not.toBeNull();
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Open config",
    )!;
    button.click();
    await waitForSolid(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    navigation = navigate("systems", pathname);
    await waitForSolid(() => {
      expectDestination();
      expect(oldHost?.isConnected).toBe(false);
      expect(container.querySelector("openclaw-modal-actions")).toBeNull();
    });
    pending.reject(new Error("Late Wiki failure"));
    await Promise.allSettled([pending.promise, navigation]);
    await waitForSolid(() => {
      expectDestination();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain("Late Wiki failure");
      expect(toastHost.textContent).not.toContain("Late Wiki failure");
    });
  } finally {
    pending.resolve();
    await Promise.allSettled([pending.promise, navigation]);
    page.unmount();
    router.stop();
  }
});
