/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { createGatewayHarness } from "../app/overlays-access.test-support.ts";
import type { SidebarAttentionStore } from "../app/sidebar-attention-store.ts";
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { sidebarInboxTabCounts } from "./sidebar-attention-entries.ts";
import { createStore, cronPage } from "./sidebar-attention-store.test-support.ts";
import { SidebarAttentionStoreOwner } from "./sidebar-attention-store.ts";

let store: SidebarAttentionStore | undefined;
afterEach(() => {
  store?.dispose();
  store = undefined;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 30));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let deadline = Date.now() + 25 * 60 * 60_000;
  const auth = vi.fn(async (): Promise<ModelAuthStatusResult> => ({
    ts: Date.now(),
    providers: [
      {
        provider: "google-gemini-cli",
        displayName: "Google",
        status: "ok",
        profiles: [
          {
            profileId: "google:personal",
            type: "oauth",
            status: "ok",
            subscriptionType: "google-ai-ultra",
            planLabel: "Google AI Ultra",
            email: "alex@example.com",
            refreshExpiresAt: deadline,
          },
        ],
      },
    ],
  }));
  const client = createTestGatewayClient((method) =>
    method === "models.authStatus"
      ? auth()
      : Promise.resolve(method === "cron.list" ? cronPage() : { enabled: true, jobs: 0 }),
  );
  const harness = createGatewayHarness(client);
  harness.update({ selfUser: { id: "alice", name: "Alice" } });
  const reload = () => {
    store?.dispose();
    invalidateModelAuthStatusRequests(client);
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner);
  };
  reload();
  return {
    auth,
    reload,
    renew: () => {
      deadline += 60 * 60_000;
    },
  };
}

it("shows one Google plan notice in the last day without refreshing credential status", async () => {
  const { auth } = setup();
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  expect(store?.entries).toEqual([]);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(store?.entries).toEqual([
    expect.objectContaining({
      detail: expect.stringMatching(
        /^Your Google AI Ultra sign-in for alex@example.com ends .+\. Sign in again to keep using it\.$/,
      ),
      severity: "warning",
      inlineAction: { label: "Sign in", routeId: "model-providers", agentId: "main" },
      action: { kind: "navigate", routeId: "model-providers" },
    }),
  ]);
  expect(sidebarInboxTabCounts(store?.entries ?? []).all).toBe(1);
  expect(auth).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(store?.entries).toEqual([]);
});

it("keeps a dismissed grant hidden after a reload and shows a renewed grant", async () => {
  const { reload, renew } = setup();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  await vi.dynamicImportSettled();
  const dismissal = store?.entries[0]?.dismissal;
  expect(dismissal).toBeTruthy();
  if (!dismissal) {
    throw new Error("Expected a dismissible plan notice");
  }
  store?.dismiss(dismissal);
  expect(store?.entries).toEqual([]);
  reload();
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  expect(store?.entries).toEqual([]);
  renew();
  reload();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  await vi.dynamicImportSettled();
  expect(store?.entries).toHaveLength(1);
});
