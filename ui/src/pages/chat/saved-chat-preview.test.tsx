// @vitest-environment jsdom
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import { disposeSidebarContextLifecycles } from "../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { SavedChatPreview } from "./saved-chat-preview.tsx";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotScopeKey } from "./session-snapshot-key.ts";

const sessionKey = "agent:main:chat:12345678-90ab-cdef-1234-567890abcdef";

beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(() => {
  cleanupSolid();
  disposeSidebarContextLifecycles();
  discardPrewarmedChatSnapshot();
  vi.unstubAllGlobals();
});

function accountClient(scope: string) {
  return { request: vi.fn(), offlineRecoveryScope: scope } as unknown as GatewayBrowserClient;
}

function showPreview() {
  const harness = createGatewayHarness(accountClient("account-a"), false);
  const scope = resolveChatSnapshotScopeKey({
    settings: harness.gateway.connection,
    client: harness.gateway.snapshot.client,
  });
  const cacheKey = `${scope}\u0000${sessionKey}`;
  void prewarmChatSnapshot(cacheKey);
  const context = createContext(harness.gateway, createSessions("main", []));
  const view = mountSolid(
    () => (
      <SavedChatPreview
        data={{
          kind: "preview",
          sessionKey,
          cacheKey,
          face: "chat",
          snapshot: {
            messages: [{ role: "assistant", content: "Remembered transcript" }],
            pagination: { hasMore: false, completeSnapshot: true },
            sessionId: "stored-session",
          },
        }}
      />
    ),
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  const preview = () => view.container.querySelector("[data-saved-chat-preview]");
  return { harness, scope, preview };
}

it("removes the preview for good once the Gateway refuses the sign-in", async () => {
  const { harness, preview } = showPreview();
  await waitForSolid(() => expect(preview()).not.toBeNull());
  harness.update({ lastError: "unauthorized", lastErrorAuthReason: "token_mismatch" });
  await waitForSolid(() => expect(preview()).toBeNull());
  harness.update({ lastError: null, lastErrorAuthReason: null });
  await waitForSolid(() => expect(preview()).toBeNull());
});

it("removes the preview when the connection signs in as another account", async () => {
  const { harness, preview } = showPreview();
  await waitForSolid(() => expect(preview()).not.toBeNull());
  harness.update({ client: accountClient("account-b"), phase: "connected" });
  await waitForSolid(() => expect(preview()).toBeNull());
});

it("removes the preview when that account's saved chats are cleared", async () => {
  const { scope, preview } = showPreview();
  await waitForSolid(() => expect(preview()).not.toBeNull());
  await clearStoredChatSnapshots(`${scope}\u0000`);
  await waitForSolid(() => expect(preview()).toBeNull());
});
