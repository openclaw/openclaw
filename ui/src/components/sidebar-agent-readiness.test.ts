/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { PendingSessionCreate } from "../pages/chat/pending-session-create-lazy.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createContext,
  createGatewayHarness,
  createSessions,
  createSidebarElement,
  TWO_AGENTS,
} from "../test-helpers/app-sidebar.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";

it("recovers the open selector after creation readiness fails with a warm sidebar menu", async () => {
  const gateway = createGatewayHarness(createTestGatewayClient(async () => ({ profiles: [] })));
  gateway.publish({ hello: gatewayHelloForMethods(["agents.create"]), phase: "connected" });
  const key = "agent:main:main";
  const context = createContext(gateway.gateway, createSessions("main", [key]), TWO_AGENTS);
  const submit = vi.spyOn(context.agents, "create").mockResolvedValue(null);
  const provider = createApplicationContextProvider(context);
  const sidebar = await createSidebarElement();
  sidebar.sidebarAgentsMode = "chip";
  provider.append(sidebar.hostElement);
  document.body.append(provider);
  await sidebar.updateComplete;
  const menus = sidebar.sidebarMenus;
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof PendingSessionCreate.preload>>>();
  const preload = vi.spyOn(PendingSessionCreate, "preload").mockReturnValue(pending.promise);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  menus.openSessionMenu(sidebar.findSidebarMenuSessionByKey(key)!, 0, 0);
  await vi.dynamicImportSettled();
  await waitForSolid(() =>
    expect(sidebar.querySelector(".session-menu"), "saved menu").not.toBeNull(),
  );
  menus.closeSessionMenu();
  flush();
  expect(preload).not.toHaveBeenCalled();

  const create = () => sidebar.querySelector<HTMLButtonElement>('[data-value="command:new-agent"]');
  const trigger = sidebar.querySelector<HTMLButtonElement>(".sidebar-agent-card__main")!;
  trigger.click();
  flush();
  expect(preload).toHaveBeenCalled();
  pending.reject(new Error("offline chunk"));
  await vi.dynamicImportSettled();
  flush();
  expect(create()).toBeNull();
  preload.mockRestore();
  window.dispatchEvent(new Event("online"));
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(create(), "recovered New agent").not.toBeNull());
  const dialog = () => document.querySelector<HTMLFormElement>(".agent-create-dialog");
  create()!.click();
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(dialog()).not.toBeNull());
  dialog()!.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  await waitForSolid(() => expect(dialog()).toBeNull());
  expect(context.chatSubmissions.creation).toBeUndefined();
  expect(submit).not.toHaveBeenCalled();

  trigger.click();
  flush();
  create()!.click();
  flush();
  const name = dialog()!.querySelector<HTMLInputElement>('input[name="name"]')!;
  name.value = "New agent";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await vi.dynamicImportSettled();
  expect(submit).toHaveBeenCalledOnce();
});
