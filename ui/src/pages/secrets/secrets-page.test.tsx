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

function mountPage(
  request: ReturnType<typeof createGatewayRequestMock>,
  methods: readonly string[] = [
    "secrets.store.list",
    "secrets.store.set",
    "secrets.store.import",
    "secrets.store.allowedHosts",
  ],
) {
  const snapshot = createApplicationGatewaySnapshot({
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: gatewayHelloForMethods(methods),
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
    fireEvent.input(query('textarea[name="value"]'), {
      target: { value: "https://example.test" },
    });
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

it("edits allowed hosts via secrets.store.allowedHosts without re-entering a value", async () => {
  const secret: SecretStoreEntry = {
    name: "CUSTOM_SECRET",
    kind: "secret",
    allowedHosts: ["api.example.com"],
    scopeKind: "team",
    scopeId: "",
    createdAtMs: 1,
    updatedAtMs: 2,
  };
  let hosts = ["api.example.com"];
  const request = createGatewayRequestMock(async (method, params) => {
    if (method === "secrets.store.list") {
      return { entries: [{ ...secret, allowedHosts: hosts }], ownerId: "owner-42" };
    }
    if (method === "secrets.store.allowedHosts") {
      hosts = (params as { allowedHosts: string[] }).allowedHosts;
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page, dialog, submit, waitText } = mountPage(request);
  await waitText("CUSTOM_SECRET");

  page.container
    .querySelector<HTMLButtonElement>('button[aria-label="Actions: CUSTOM_SECRET"]')!
    .click();
  await waitForSolid(() =>
    expect(page.container.querySelector('.oc-menu-item[data-value="hosts"]')).not.toBeNull(),
  );
  page.container.querySelector<HTMLElement>('.oc-menu-item[data-value="hosts"]')!.click();
  await waitForSolid(() => expect(dialog()?.getAttribute("label")).toBe("Edit allowed hosts"));
  expect(page.container.querySelector('textarea[name="value"]')).toBeNull();
  expect(page.container.querySelector('input[name="value"]')).toBeNull();

  const hostsField = page.container.querySelector<HTMLTextAreaElement>(
    'textarea[name="allowed-hosts"]',
  )!;
  fireEvent.input(hostsField, { target: { value: "hooks.example.com\nedge.example.com" } });
  flush();
  submit().click();

  await waitText("Updated allowed hosts for CUSTOM_SECRET.");
  expect(request).toHaveBeenCalledWith("secrets.store.allowedHosts", {
    expectedOwnerId: "owner-42",
    name: "CUSTOM_SECRET",
    allowedHosts: ["hooks.example.com", "edge.example.com"],
  });
  expect(request.mock.calls.filter(([method]) => method === "secrets.store.set")).toHaveLength(0);
  page.unmount();
});

it("preserves multiline PEM values through masked entry, reveal toggle, and secrets.store.set", async () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
  let entries: SecretStoreEntry[] = [
    {
      name: "MULTILINE_ENV",
      kind: "env",
      value: "first-line\nsecond-line",
      scopeKind: "team",
      scopeId: "",
      createdAtMs: 1,
      updatedAtMs: 2,
    },
  ];
  const request = createGatewayRequestMock(async (method, params) => {
    if (method === "secrets.store.list") {
      return { entries, ownerId: "owner-42" };
    }
    if (method === "secrets.store.set") {
      const payload = params as { name: string; value: string; kind: "secret" | "env" };
      entries = [
        ...entries.filter((item) => item.name !== payload.name),
        payload.kind === "secret"
          ? {
              name: payload.name,
              kind: "secret",
              allowedHosts: [],
              scopeKind: "team",
              scopeId: "",
              createdAtMs: 1,
              updatedAtMs: 3,
            }
          : {
              name: payload.name,
              kind: "env",
              value: payload.value,
              scopeKind: "team",
              scopeId: "",
              createdAtMs: 1,
              updatedAtMs: 3,
            },
      ];
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page, query, dialog, submit, waitText } = mountPage(request);
  await waitText("MULTILINE_ENV");

  query("button.primary").click();
  await waitForSolid(() => expect(dialog()?.getAttribute("label")).toBe("Add secret"));
  fireEvent.input(query('input[name="name"]'), { target: { value: "SIGNING_PRIVATE_KEY" } });
  const valueField = page.container.querySelector<HTMLTextAreaElement>('textarea[name="value"]')!;
  fireEvent.input(valueField, { target: { value: pem } });
  flush();

  const toggle = page.container.querySelector<HTMLButtonElement>(".oc-sensitive-toggle")!;
  const mask = page.container.querySelector<HTMLElement>("[data-sensitive-mask]")!;
  expect(mask.hidden).toBe(false);
  expect(valueField.value).toBe(pem);
  toggle.click();
  flush();
  expect(mask.hidden).toBe(true);
  expect(valueField.value).toBe(pem);
  toggle.click();
  flush();
  expect(mask.hidden).toBe(false);
  expect(valueField.value).toBe(pem);

  submit().click();
  await waitText("Saved SIGNING_PRIVATE_KEY as Protected secret.");
  expect(request).toHaveBeenCalledWith("secrets.store.set", {
    name: "SIGNING_PRIVATE_KEY",
    value: pem,
    kind: "secret",
    allowedHosts: [],
  });

  // Editing an existing multiline env entry also retains every newline.
  page.container
    .querySelector<HTMLButtonElement>('button[aria-label="Actions: MULTILINE_ENV"]')!
    .click();
  await waitForSolid(() =>
    expect(page.container.querySelector('.oc-menu-item[data-value="edit"]')).not.toBeNull(),
  );
  page.container.querySelector<HTMLElement>('.oc-menu-item[data-value="edit"]')!.click();
  await waitForSolid(() => expect(dialog()?.getAttribute("label")).toBe("Edit secret"));
  const editValue = page.container.querySelector<HTMLTextAreaElement>('textarea[name="value"]')!;
  expect(editValue.value).toBe("first-line\nsecond-line");
  page.unmount();
});

it("surfaces visible missing-method errors on bulk import without falling back to secrets.store.set", async () => {
  const request = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      return {
        ownerId: "owner-42",
        entries: [
          {
            name: "CUSTOM_HANDLE",
            kind: "secret",
            allowedHosts: ["api.example.com"],
            scopeKind: "team",
            scopeId: "",
            createdAtMs: 1,
            updatedAtMs: 2,
          },
        ],
      };
    }
    if (method === "secrets.store.import") {
      throw new Error("unknown method: secrets.store.import");
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page, dialog, submit, waitText } = mountPage(request, [
    "secrets.store.list",
    "secrets.store.set",
  ]);
  await waitText("CUSTOM_HANDLE");

  const bulkBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === "Bulk add",
  )!;
  bulkBtn.click();
  await waitForSolid(() => expect(dialog()?.getAttribute("label")).toBe("Bulk add"));
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();

  fireEvent.input(
    page.container.querySelector<HTMLTextAreaElement>('textarea[name="bulk-values"]')!,
    {
      target: { value: "CUSTOM_HANDLE=new-value" },
    },
  );
  flush();
  submit().click();
  await waitText("unknown method: secrets.store.import");
  expect(request.mock.calls.filter(([method]) => method === "secrets.store.set")).toHaveLength(0);
  expect(request.mock.calls.filter(([method]) => method === "secrets.store.import")).toHaveLength(
    1,
  );
  page.unmount();
});

it("keeps Bulk add disabled until secrets.store.list resolves with a nonempty ownerId and recovers via Retry", async () => {
  const firstList = createDeferred<{ entries: SecretStoreEntry[]; ownerId?: string }>();
  let listCalls = 0;
  const request = createGatewayRequestMock(async (method, params) => {
    if (method === "secrets.store.list") {
      listCalls += 1;
      if (listCalls === 1) {
        return firstList.promise;
      }
      if (listCalls === 2) {
        // Loaded without an ownerId still cannot admit an atomic import.
        return { entries: [] };
      }
      return { entries: [], ownerId: "owner-ready-9" };
    }
    if (method === "secrets.store.import") {
      expect(params).toMatchObject({ expectedOwnerId: "owner-ready-9" });
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page, dialog, waitText } = mountPage(request);
  const findButton = (label: string) =>
    [...page.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === label,
    );

  // While the initial secrets.store.list is still pending, Bulk add is disabled.
  expect(findButton("Bulk add")?.disabled).toBe(true);
  findButton("Bulk add")?.click();
  flush();
  expect(dialog()).toBeNull();

  // After the initial read fails, Retry is offered while Bulk add remains disabled.
  firstList.reject(new Error("Initial secrets inventory unavailable"));
  await waitText("Initial secrets inventory unavailable");
  expect(findButton("Bulk add")?.disabled).toBe(true);
  expect(findButton("Retry")?.disabled).toBe(false);

  // Retry returning an inventory without ownerId keeps Bulk add disabled (never sends expectedOwnerId: "").
  findButton("Retry")!.click();
  await waitText("No secrets yet.");
  expect(findButton("Bulk add")?.disabled).toBe(true);
  expect(request.mock.calls.filter(([method]) => method === "secrets.store.import")).toHaveLength(
    0,
  );

  // A subsequent successful reload with a nonempty ownerId enables Bulk add and submits that ownerId.
  const triggerReload = page.container.querySelector("openclaw-secrets-page");
  expect(triggerReload).not.toBeNull();
  page.unmount();

  // Exercise the direct Retry -> ready ownerId recovery path end-to-end.
  const retryFirst = createDeferred<{ entries: SecretStoreEntry[]; ownerId?: string }>();
  let retryCalls = 0;
  const retryRequest = createGatewayRequestMock(async (method) => {
    if (method === "secrets.store.list") {
      retryCalls += 1;
      if (retryCalls === 1) {
        return retryFirst.promise;
      }
      return { entries: [], ownerId: "owner-recovered-7" };
    }
    if (method === "secrets.store.import") {
      return { ok: true, reloaded: false };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const second = mountPage(retryRequest);
  const findSecondButton = (label: string) =>
    [...second.page.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === label,
    );
  expect(findSecondButton("Bulk add")?.disabled).toBe(true);
  retryFirst.reject(new Error("Temporary inventory error"));
  await second.waitText("Temporary inventory error");
  expect(findSecondButton("Bulk add")?.disabled).toBe(true);

  findSecondButton("Retry")!.click();
  await waitForSolid(() => expect(findSecondButton("Bulk add")?.disabled).toBe(false));
  findSecondButton("Bulk add")!.click();
  await waitForSolid(() => expect(second.dialog()?.getAttribute("label")).toBe("Bulk add"));
  fireEvent.input(
    second.page.container.querySelector<HTMLTextAreaElement>('textarea[name="bulk-values"]')!,
    { target: { value: "PUBLIC_REGION=eu-central-1" } },
  );
  flush();
  expect(second.submit().disabled).toBe(false);
  second.submit().click();
  await second.waitText("Entries saved: 1 (0 protected, 1 agent-readable).");
  expect(retryRequest).toHaveBeenCalledWith("secrets.store.import", {
    expectedOwnerId: "owner-recovered-7",
    inheritExistingKind: true,
    entries: [{ name: "PUBLIC_REGION", value: "eu-central-1", kind: "env" }],
  });
  second.page.unmount();
});
