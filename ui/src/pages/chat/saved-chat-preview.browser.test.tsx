import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  adoptBootComposer,
  retireBootComposer,
  takeBootComposer,
} from "../../app/boot-composer.ts";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import { disposeSidebarContextLifecycles } from "../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { SavedChatPreview } from "./saved-chat-preview.tsx";
import {
  clearStoredChatSnapshots,
  deleteStoredChatSnapshot,
} from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotScopeKey } from "./session-snapshot-key.ts";

const sessionKey = "agent:main:chat:12345678-90ab-cdef-1234-567890abcdef";

afterEach(async () => {
  cleanupSolid();
  disposeSidebarContextLifecycles();
  discardPrewarmedChatSnapshot();
  retireBootComposer();
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  await clearStoredChatSnapshots();
});

function accountClient(scope: string) {
  return { request: vi.fn(), offlineRecoveryScope: scope } as unknown as GatewayBrowserClient;
}

function showPreview() {
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  const composer = document.body.appendChild(document.createElement("textarea"));
  composer.id = "openclaw-boot-composer";
  composer.setAttribute("data-submit-queued", "");
  adoptBootComposer(true);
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
  const settled = () =>
    waitForSolid(() => {
      expect(preview()).not.toBeNull();
      expect(composer.hasAttribute("data-submit-queued")).toBe(false);
    });
  return { harness, scope, cacheKey, preview, composer, view, settled };
}

it("removes the preview for good once the Gateway refuses the sign-in", async () => {
  const { harness, preview, settled } = showPreview();
  await settled();
  harness.update({ lastError: "unauthorized", lastErrorAuthReason: "token_mismatch" });
  await waitForSolid(() => expect(preview()).toBeNull());
  harness.update({ lastError: null, lastErrorAuthReason: null });
  await waitForSolid(() => expect(preview()).toBeNull());
});

it("removes the preview and the text typed under it when another account signs in", async () => {
  const { harness, preview, composer, view, settled } = showPreview();
  await settled();
  composer.value = "A reply to the saved chat";
  harness.update({ client: accountClient("account-b"), phase: "connected" });
  await waitForSolid(() => expect(preview()).toBeNull());
  view.unmount();
  expect(takeBootComposer()?.text).toBe("");
});

it("keeps the text typed under the preview for the same account's chat", async () => {
  const { composer, view, settled } = showPreview();
  await settled();
  composer.value = "A reply to the saved chat";
  view.unmount();
  expect(takeBootComposer()?.text).toBe("A reply to the saved chat");
});

it("removes the preview and the text typed under it when that account's saved chats are cleared", async () => {
  const { scope, preview, composer, view, settled } = showPreview();
  await settled();
  composer.value = "A reply to the saved chat";
  await clearStoredChatSnapshots(`${scope}\u0000`);
  await waitForSolid(() => expect(preview()).toBeNull());
  view.unmount();
  expect(takeBootComposer()?.text).toBe("");
});

it("keeps the text typed under the preview when only its saved transcript is evicted", async () => {
  const { cacheKey, preview, composer, view, settled } = showPreview();
  await settled();
  composer.value = "A reply to the saved chat";
  await deleteStoredChatSnapshot(cacheKey, "cache-eviction");
  await waitForSolid(() => expect(preview()).toBeNull());
  view.unmount();
  expect(takeBootComposer()?.text).toBe("A reply to the saved chat");
});
