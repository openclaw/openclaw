import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { fireEvent } from "@solidjs/testing-library";
import { createSignal, Show } from "solid-js";
import { expect, it } from "vitest";
import type { SecretStoreEntry } from "../../../../packages/gateway-protocol/src/index.js";
import { createChangeListeners } from "../../../../src/shared/listeners.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import {
  createApplicationGatewaySnapshot,
  createApplicationGateway,
} from "../../test-helpers/application-context-fixtures.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { SecretsPage } from "./secrets-page.tsx";

registerSettingsEnglish();

const entry = (name: string): SecretStoreEntry => ({
  name,
  kind: "env",
  value: "https://service.example.test",
  scopeKind: "team",
  scopeId: "",
  createdAtMs: 1,
  updatedAtMs: 2,
});

function mountPage(request: ReturnType<typeof createGatewayRequestMock>) {
  const snapshot = createApplicationGatewaySnapshot({
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: gatewayHelloForMethods(["secrets.store.list", "secrets.store.set"]),
  });
  const source = createApplicationGateway(snapshot);
  let pathname = "/settings/secrets";
  const route = createChangeListeners();
  // SAFETY: Secrets consumes the Gateway and pathname subscription from this fixture.
  const context = {
    gateway: source.gateway,
    router: {
      getState: () => ({ location: { pathname } }),
      subscribe: route.subscribe,
    },
  } as ApplicationContext;
  const provider = createSolidApplicationContextProvider(context);
  let hide = () => {};
  const page = mountSolid(
    () => {
      const [visible, setVisible] = createSignal(true);
      hide = () => setVisible(false);
      return (
        <Show when={visible()}>
          <SecretsPage />
        </Show>
      );
    },
    { wrapper: provider.wrapper },
  );
  flush();
  const query = (selector: string) => page.container.querySelector<HTMLElement>(selector)!;
  const dialog = () => query("openclaw-modal-dialog");
  const submit = () =>
    page.container.querySelector<HTMLButtonElement>('.secrets-store-dialog button[type="submit"]')!;
  const openDraft = async () => {
    query("button.primary").click();
    await waitForSolid(() => expect(dialog()).not.toBeNull());
    const field = page.container.querySelector<HTMLInputElement>('input[name="name"]')!;
    fireEvent.input(field, { target: { value: "api_token" } });
    fireEvent.input(query('textarea[name="value"]'), { target: { value: "https://example.test" } });
    flush();
  };
  return {
    page,
    source,
    snapshot,
    query,
    dialog,
    submit,
    openDraft,
    waitText: (text: string) =>
      waitForSolid(() => expect(page.container.textContent).toContain(text)),
    leaveRoute: () => {
      pathname = "/settings/profile";
      route.publish();
      hide();
    },
  };
}

it.each(["reconnect", "route"])("retires connection-scoped reads and saves on %s", async (exit) => {
  const stale = createDeferred<{ entries: SecretStoreEntry[] }>();
  const previousRequest = createGatewayRequestMock(async () => stale.promise);
  const { page, source, snapshot, query, dialog, submit, openDraft, waitText, leaveRoute } =
    mountPage(previousRequest);
  const firstSave = createDeferred<unknown>();
  const secondSave = createDeferred<unknown>();
  let saveCount = 0;
  source.publish({ ...snapshot, phase: "reconnecting" });
  flush();
  const currentRequest = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      return { entries: [entry("CURRENT_URL")] };
    }
    if (method === "secrets.store.set") {
      return ++saveCount === 1 ? firstSave.promise : secondSave.promise;
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  source.publish({ ...snapshot, client: createTestGatewayClient(currentRequest) });
  await waitText("CURRENT_URL");
  stale.resolve({ entries: [entry("STALE_URL")] });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  flush();
  expect(page.container.textContent).toContain("CURRENT_URL");
  expect(page.container.textContent).not.toContain("STALE_URL");

  await openDraft();
  expect(page.container.querySelector<HTMLInputElement>('input[value="secret"]')!.checked).toBe(
    true,
  );
  submit().click();
  await waitForSolid(() => expect(submit().textContent).toContain("Saving"));
  expect(submit().disabled).toBe(true);
  firstSave.reject(new Error("Synthetic save unavailable"));
  await waitForSolid(() => expect(submit().disabled).toBe(false));
  expect(page.container.textContent).toContain("Synthetic save unavailable");
  expect(page.container.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe(
    "API_TOKEN",
  );
  submit().click();
  await waitForSolid(() => expect(submit().disabled).toBe(true));
  expect(saveCount).toBe(2);
  if (exit === "reconnect") {
    const replacement = createGatewayRequestMock(async () => ({
      entries: [entry("REPLACEMENT_URL")],
    }));
    source.publish({ ...snapshot, client: createTestGatewayClient(replacement) });
    await waitText("REPLACEMENT_URL");
    expect(dialog()).toBeNull();
  } else {
    leaveRoute();
    await waitForSolid(() => expect(query("openclaw-secrets-page")).toBeNull());
  }
  secondSave.reject(new Error("Retired save unavailable"));
  await Promise.resolve();
  flush();
  expect(page.container.textContent).not.toContain("Retired save unavailable");
  page.unmount();
  const retiredRequest = createGatewayRequestMock(async () => ({ entries: [] }));
  source.publish({ ...snapshot, client: createTestGatewayClient(retiredRequest) });
  flush();
  expect(retiredRequest).not.toHaveBeenCalled();
});

const protectedEntry = {
  name: "PARTNER_TOKEN",
  kind: "secret",
  scopeKind: "team",
  scopeId: "",
  createdAtMs: 1,
  updatedAtMs: 2,
  allowedHosts: ["api.example.test"],
} satisfies SecretStoreEntry;

function hostsEditor(request: ReturnType<typeof createGatewayRequestMock>) {
  const mounted = mountPage(request);
  const openMenu = async (name: string) => {
    const trigger = mounted.query(`button[aria-label="Actions: ${name}"]`);
    if (trigger.getAttribute("aria-expanded") !== "true") {
      trigger.click();
    }
    await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  };
  const open = async () => {
    await openMenu(protectedEntry.name);
    mounted.query('.oc-menu-item[data-value="hosts"]').click();
    await waitForSolid(() =>
      expect(mounted.dialog()?.getAttribute("label")).toBe("Edit allowed hosts"),
    );
  };
  const input = () =>
    mounted.page.container.querySelector<HTMLTextAreaElement>('textarea[name="allowed-hosts"]')!;
  const enter = (value: string) => {
    fireEvent.input(input(), { target: { value } });
    flush();
  };
  const button = (label: string, scope = mounted.page.container) =>
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => element.textContent?.trim() === label,
    )!;
  return { ...mounted, openMenu, open, input, enter, button };
}

it("changes or clears a protected allowlist without using the value, and retains an acknowledged save after a list error", async () => {
  const envEntry = entry("PARTNER_REGION");
  const inventory = { ownerId: "state-owner", entries: [protectedEntry, envEntry] };
  let listCalls = 0;
  const request = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      if (++listCalls === 2) {
        throw new Error("Inventory temporarily unavailable");
      }
      return listCalls === 1
        ? inventory
        : { ...inventory, entries: [{ ...protectedEntry, allowedHosts: [] }, envEntry] };
    }
    if (method === "secrets.store.allowedHosts") {
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const ui = hostsEditor(request);
  await ui.waitText(envEntry.name);
  await ui.openMenu(envEntry.name);
  expect(ui.query('.oc-menu-item[data-value="hosts"]')).toBeNull();
  await ui.open();
  expect(ui.input().value).toBe("api.example.test");
  expect(ui.dialog().querySelector('[name="value"], [name="access-mode"]')).toBeNull();
  ui.enter("");
  ui.submit().click();
  await ui.waitText("Saved allowed hosts for PARTNER_TOKEN.");
  expect(ui.dialog()).toBeNull();
  expect(request).toHaveBeenCalledWith(
    "secrets.store.allowedHosts",
    {
      name: protectedEntry.name,
      expectedOwnerId: "state-owner",
      expectedEntry: { createdAtMs: 1, updatedAtMs: 2, allowedHosts: ["api.example.test"] },
      allowedHosts: [],
    },
    { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true },
  );
  await ui.waitText("Inventory temporarily unavailable");
  ui.button("Retry").click();
  await waitForSolid(() => expect(ui.button("Retry")).toBeUndefined());
  await ui.open();
  expect(ui.input().value).toBe("");
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "secrets.store.list",
    "secrets.store.allowedHosts",
    "secrets.store.list",
    "secrets.store.list",
  ]);
  ui.page.unmount();
});

it.each(["entry", "owner", "saved", "deleted", "env"])("protects a %s draft", async (changed) => {
  const gone = changed === "deleted" || changed === "env";
  const retry = changed === "owner" || changed === "saved";
  const saved = changed === "saved";
  const message = saved
    ? "Secret store entry was saved, but post-write runtime refresh failed. Resolve provider errors and retry secrets.reload."
    : "The protected secret changed.";
  const latest = {
    ...protectedEntry,
    updatedAtMs: 3,
    allowedHosts: [saved ? "draft.example.test" : "changed.example.test"],
  };
  const before = { ownerId: "original", entries: [protectedEntry] };
  const after =
    changed === "owner" ? { ...before, ownerId: "different" } : { ...before, entries: [latest] };
  let listCalls = 0;
  const request = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      if (++listCalls === 2 && retry) {
        throw new Error("Failed to refresh");
      }
      if (listCalls > 1 && gone) {
        return { ...before, entries: changed === "env" ? [entry(protectedEntry.name)] : [] };
      }
      return listCalls === 1 ? before : after;
    }
    if (method === "secrets.store.allowedHosts") {
      throw new Error(message);
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const ui = hostsEditor(request);
  await ui.waitText(protectedEntry.name);
  await ui.open();
  ui.enter("draft.example.test");
  ui.submit().click();
  if (retry) {
    await ui.waitText("Reload secrets list");
    ui.enter("revised.example.test");
    ui.button("Reload secrets list", ui.dialog()).click();
  }
  await ui.waitText("Close this editor");
  const alerts = ui.dialog().querySelectorAll('[role="alert"]');
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.textContent).toContain(message);
  expect(alerts[0]?.textContent).toContain(
    gone ? "review the current secrets list" : "reopen it to review the latest hosts",
  );
  expect(ui.input().value).toBe(retry ? "revised.example.test" : "draft.example.test");
  expect(ui.submit().disabled).toBe(true);
  ui.submit().click();
  expect(request.mock.calls.filter(([method]) => method !== "secrets.store.list")).toHaveLength(1);
  ui.button("Cancel").click();
  if (!gone) {
    await ui.open();
    expect(ui.input().value).toBe(after.entries[0]?.allowedHosts.join("\n"));
    expect(ui.submit().disabled).toBe(false);
  }
  ui.page.unmount();
});

it("keeps the inventory usable on a Gateway without owner metadata", async () => {
  const request = createGatewayRequestMock(async () => ({ entries: [protectedEntry] }));
  const ui = hostsEditor(request);
  await ui.waitText(protectedEntry.name);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "secrets.store.list",
    {},
    { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true },
  );
  await ui.openMenu(protectedEntry.name);
  expect(ui.query('.oc-menu-item[data-value="edit"]')).not.toBeNull();
  expect(ui.query('.oc-menu-item[data-value="hosts"]')).toBeNull();
  expect(ui.query('[role="alert"]')).toBeNull();
  ui.page.unmount();
});

it("recovers a failed host edit without sending a second write until Save", async () => {
  let listCalls = 0;
  let saveCalls = 0;
  const request = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      if (++listCalls === 2) {
        throw new Error("Failed to refresh");
      }
      return { ownerId: "current-owner", entries: [protectedEntry] };
    }
    if (method === "secrets.store.allowedHosts") {
      if (++saveCalls === 1) {
        throw new Error("Host update unavailable");
      }
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const ui = hostsEditor(request);
  await ui.waitText(protectedEntry.name);
  await ui.open();
  ui.enter("new.example.test, api.example.test\nnew.example.test");
  ui.submit().click();
  await ui.waitText("Host update unavailable");
  expect(ui.submit().disabled).toBe(true);
  ui.button("Reload secrets list", ui.dialog()).click();
  await waitForSolid(() => expect(ui.submit().disabled).toBe(false));
  expect(ui.input().value).toBe("new.example.test, api.example.test\nnew.example.test");
  expect(ui.dialog().textContent).toContain("Host update unavailable");
  expect(ui.dialog().textContent).toContain("Check your draft before choosing Save again");
  expect(saveCalls).toBe(1);
  ui.submit().click();
  await ui.waitText("Saved allowed hosts for PARTNER_TOKEN.");
  expect(request).toHaveBeenLastCalledWith(
    "secrets.store.list",
    {},
    { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true },
  );
  expect(request.mock.calls.filter(([method]) => method === "secrets.store.allowedHosts")).toEqual(
    Array.from({ length: 2 }, () => [
      "secrets.store.allowedHosts",
      {
        name: protectedEntry.name,
        expectedOwnerId: "current-owner",
        expectedEntry: { createdAtMs: 1, updatedAtMs: 2, allowedHosts: ["api.example.test"] },
        allowedHosts: ["new.example.test", "api.example.test"],
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true },
    ]),
  );
  ui.page.unmount();
});
