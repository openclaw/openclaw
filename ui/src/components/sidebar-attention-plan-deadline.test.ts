/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { createApplicationConfigCapability } from "../app/config.ts";
import { createGatewayHarness } from "../app/overlays-access.test-support.ts";
import type { SidebarAttentionStore } from "../app/sidebar-attention-store.ts";
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import type { OpenClawIdStatusResult } from "../lib/openclaw-id/types.ts";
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

function setup(openClawIdStatus?: Promise<OpenClawIdStatusResult>, expiresInMs = 25 * 60 * 60_000) {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 30));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let deadline = Date.now() + expiresInMs;
  const auth = vi.fn(async (): Promise<ModelAuthStatusResult> => ({
    ts: Date.now(),
    providers: [
      {
        provider: "google",
        displayName: "Google",
        status: "ok",
        profiles: [
          {
            profileId: "google:personal",
            type: "oauth",
            status: "ok",
            planLabel: "Google AI Ultra",
            email: "alex@example.com",
            refreshExpiresAt: deadline,
          },
        ],
      },
    ],
  }));
  const client = createTestGatewayClient((method) => {
    if (method === "openclawId.status" && openClawIdStatus) {
      return openClawIdStatus;
    }
    return method === "models.authStatus"
      ? auth()
      : Promise.resolve(method === "cron.list" ? cronPage() : { enabled: true, jobs: 0 });
  });
  const harness = createGatewayHarness(client);
  harness.update({ selfUser: { id: "alice", name: "Alice" } });
  const config = {
    current: {
      ...createApplicationConfigCapability({ resourceBasePath: "" }).current,
      openclawIdEnabled: openClawIdStatus !== undefined,
    },
    subscribe: () => () => {},
  };
  const reload = () => {
    store?.dispose();
    invalidateModelAuthStatusRequests(client);
    store = createStore(harness.gateway, undefined, undefined, config);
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

it("publishes the plan warning while OpenClaw ID is pending and merges its result later", async () => {
  const pending = createDeferred<OpenClawIdStatusResult>();
  setup(pending.promise, 23 * 60 * 60_000);
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  expect(store?.entries).toEqual([expect.objectContaining({ kind: "modelAuthDeadline" })]);
  pending.resolve({
    status: { state: "keys_refused", key: "gateway", reason: "keys_missing" },
    channel: "local_operator",
    remoteAccessSetup: "local",
    accountSignIn: "popup",
    owner: true,
    link: { linked: true, clawId: "test-claw", hostname: "test.claw.example" },
    services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(store?.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "modelAuthDeadline" }),
      expect.objectContaining({ kind: "openClawIdKeys" }),
    ]),
  );
});
