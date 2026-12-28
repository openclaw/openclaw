import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createContext,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import { emptySidebarAttentionStore } from "../test-helpers/application-context-fixtures.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";

it("captures the reload snapshot again when Notifications change", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const context = createContext(gateway.gateway, createSessionsHarness("main", []).sessions);
  const listeners = new Set<() => void>();
  const { sidebar } = await mountSidebarContext({
    ...context,
    sidebarAttention: {
      ...emptySidebarAttentionStore,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const capture = vi.spyOn(getAppSidebarOwner(sidebar.hostElement)!.snapshot, "capture");
  for (const listener of listeners) {
    listener();
  }
  expect(capture).toHaveBeenCalled();
});
