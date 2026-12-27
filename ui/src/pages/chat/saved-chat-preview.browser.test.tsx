import { afterEach, expect, it, vi } from "vitest";
import {
  adoptBootComposer,
  retireBootComposer,
  takeBootComposer,
  ROUTE_TRANSCRIPT_DRAWN_EVENT,
} from "../../app/boot-composer.ts";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import { disposeSidebarContextLifecycles } from "../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { holdUntilChatDrawn, SavedChatPreview } from "./saved-chat-preview.tsx";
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

function accountGateway(scope: string) {
  const client = createTestGatewayClient(vi.fn());
  Object.defineProperty(client, "recoveryScope", { value: scope });
  const harness = createGatewayHarness(client);
  const hello = harness.gateway.snapshot.hello!;
  harness.update({ hello: { ...hello, auth: { ...hello.auth!, recoveryScope: scope } } });
  return harness;
}

async function showPreview() {
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  const composer = document.body.appendChild(document.createElement("textarea"));
  composer.id = "openclaw-boot-composer";
  composer.setAttribute("data-submit-queued", "");
  adoptBootComposer(true);
  const harness = accountGateway("account-a");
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
  await waitForSolid(() => {
    expect(preview()).not.toBeNull();
    expect(composer.hasAttribute("data-submit-queued")).toBe(false);
  });
  composer.value = "A reply to the saved chat";
  const removed = () => waitForSolid(() => expect(preview()).toBeNull());
  return { harness, scope, cacheKey, removed, view };
}

it("does not restore the preview when the sign-in error clears", async () => {
  const { harness, removed } = await showPreview();
  harness.update({ lastError: "unauthorized", lastErrorAuthReason: "token_mismatch" });
  await removed();
  harness.update({ lastError: null, lastErrorAuthReason: null });
  await removed();
});

it("discards the preview and draft when another account signs in", async () => {
  const { harness, removed, view } = await showPreview();
  harness.update(accountGateway("account-b").gateway.snapshot);
  await removed();
  view.unmount();
  expect(takeBootComposer()?.text).toBe("");
});

it("discards the draft when the account's saved chats are cleared", async () => {
  const { scope, removed, view } = await showPreview();
  await clearStoredChatSnapshots(`${scope}\u0000`);
  await removed();
  view.unmount();
  expect(takeBootComposer()?.text).toBe("");
});

it("keeps the draft when only its saved transcript is evicted", async () => {
  const { cacheKey, removed, view } = await showPreview();
  await deleteStoredChatSnapshot(cacheKey, "cache-eviction");
  await removed();
  view.unmount();
  expect(takeBootComposer()?.text).toBe("A reply to the saved chat");
});

it("keeps a still copy of the preview in place until the live chat reports its transcript drawn", () => {
  const root = document.body.appendChild(document.createElement("div"));
  root.style.cssText = "position: absolute; left: 10px; top: 20px; width: 300px; height: 400px";
  root.innerHTML =
    '<div class="chat saved-chat-preview" data-saved-chat-preview=""><div class="chat-thread" role="log" style="height: 100px; overflow: auto"><div style="height: 900px">Remembered transcript</div></div></div><textarea id="openclaw-boot-composer" placeholder="Message..."></textarea>';
  const thread = root.querySelector(".chat-thread");
  const field = root.querySelector("textarea");
  if (!thread || !field) {
    throw new Error("preview fixture incomplete");
  }
  thread.scrollTop = 400;
  expect(thread.scrollTop).toBe(400);
  field.value = "A reply to the saved chat";
  const { gateway } = accountGateway("account-a");
  holdUntilChatDrawn(root, createContext(gateway, createSessions("main", [])));
  root.remove();
  const held = [...document.body.children].find((element) =>
    element.textContent?.includes("Remembered transcript"),
  );
  if (!(held instanceof HTMLElement)) {
    throw new Error("no still copy of the preview");
  }
  expect(held.getBoundingClientRect()).toMatchObject({
    left: 10,
    top: 20,
    width: 300,
    height: 400,
  });
  expect(held.inert).toBe(true);
  expect(held.getAttribute("aria-hidden")).toBe("true");
  expect(document.getElementById("openclaw-boot-composer")).toBeNull();
  expect(held.querySelector(".chat-thread")?.scrollTop).toBe(400);
  expect(held.querySelector("textarea")).toMatchObject({
    value: "A reply to the saved chat",
    placeholder: "Message...",
  });
  expect(document.querySelector("[data-saved-chat-preview], [role=log]")).toBeNull();
  document.dispatchEvent(new Event(ROUTE_TRANSCRIPT_DRAWN_EVENT));
  expect(held.isConnected).toBe(false);
});
