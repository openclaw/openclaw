import { createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import type { SecretStoreEntry } from "../../../../packages/gateway-protocol/src/index.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import { createInitialSecretsStoreState } from "../../lib/secrets-store/index.ts";
import { createApplicationGateway } from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { SecretsPageState } from "./state.ts";
import { SecretsStore } from "./view.tsx";

function mount(
  entries: SecretStoreEntry[] | (() => SecretStoreEntry[]),
  overrides: Partial<SecretsPageState> = {},
  methods = [
    "secrets.store.list",
    "secrets.store.set",
    "secrets.store.delete",
    "secrets.store.import",
    "secrets.store.allowedHosts",
  ],
): HTMLElement {
  const source = createApplicationGateway();
  source.publish({
    ...source.gateway.snapshot,
    phase: "connected",
    client: createTestGatewayClient(async () => ({})),
    hello: gatewayHelloForMethods(methods),
  });
  // SAFETY: this unbound view owner only reads the Gateway capability for permissions.
  const context = { gateway: source.gateway } as ApplicationContext;
  const state = Object.assign(new SecretsPageState(context, vi.fn()), overrides);
  state.store.entries = typeof entries === "function" ? entries() : entries;
  if (!overrides.store) {
    state.store.loaded = true;
    state.store.ownerId ??= "owner-1";
  }
  const read = typeof entries === "function" ? entries : () => state.store.entries;
  const parsed = state.bulkParsed;
  return mountSolid(() => (
    <SecretsStore
      state={state}
      scope={state.store}
      read={read}
      busy={state.store.busy}
      onSubmit={(bulk) => void (bulk ? state.submitBulk() : state.submitDraft())}
      onRemove={(entry) => void state.removeEntry(entry)}
      bulkEntries={parsed.entries}
      bulkSecretCount={parsed.entries.filter((entry) => entry.kind === "secret").length}
      bulkEntryCount={parsed.entries.length}
      bulkInvalidNames={parsed.invalidNames}
    />
  )).container;
}

it("says the store is empty instead of repeating the page name", () => {
  const container = mount([]);
  const empty = container.querySelector(".settings-empty");
  expect(empty?.textContent).toContain("No secrets yet.");
  expect(empty?.querySelector("a")?.textContent).toBe("Docs");
});

it("retains a confirmed empty inventory alongside a later read error", () => {
  const container = mount([], {
    store: { ...createInitialSecretsStoreState(), loaded: true, error: "Refresh failed" },
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Refresh failed");
  expect(container.querySelector(".settings-empty")?.textContent).toContain("No secrets yet.");
});

it("says why secrets are unavailable in the empty state, without a section or a count", () => {
  const container = mount([], {}, []);
  const state = container.querySelector(".settings-empty");
  expect(state?.querySelector('[role="status"]')?.textContent).toBe(
    "Update the Gateway to manage secrets here.",
  );
  expect(container.querySelector(".settings-section__heading")).toBeNull();
});

it("never renders a secret value even when hostile input carries one", () => {
  const env: SecretStoreEntry = {
    name: "SERVICE_URL",
    kind: "env",
    value: "https://service.test",
    scopeKind: "team",
    scopeId: "",
    createdAtMs: 1,
    updatedAtMs: 2,
    updatedBy: "Operator",
  };
  const secret = {
    ...env,
    name: "SERVICE_API_KEY",
    kind: "secret" as const,
    value: "must-never-render",
    allowedHosts: ["api.example.com"],
  };
  const container = mount([secret, env]);
  expect(container.innerHTML).not.toContain("must-never-render");
  expect(container.textContent).toContain("https://service.test");
  expect(container.textContent).toContain("api.example.com");
  expect(container.textContent).toContain("Protected secret");
  expect(container.textContent).toContain("Agent-readable environment");
});

it("shows the allowed-host field for secret add and edit dialogs", () => {
  const container = mount([], {
    dialogMode: "edit",
    draft: {
      name: "SERVICE_API_KEY",
      value: "replacement",
      kind: "secret",
      allowedHosts: "api.example.com",
    },
  });
  const field = container.querySelector<HTMLTextAreaElement>('textarea[name="allowed-hosts"]');
  expect(field?.value).toBe("api.example.com");
  expect(container.textContent).toContain("Exact hostnames only");
});

it("hides mutation controls when the gateway does not advertise them", () => {
  const container = mount([], {}, ["secrets.store.list"]);
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toContain("No secrets yet.");
});

it("uses the current system timezone for refreshed inventory timestamps", () => {
  const NativeDateTimeFormat = Intl.DateTimeFormat;
  let timeZone = "UTC";
  const formatter = vi
    .spyOn(Intl, "DateTimeFormat")
    .mockImplementation(function (locales, options) {
      return new NativeDateTimeFormat(locales, { ...options, timeZone });
    });
  try {
    const entry: SecretStoreEntry = {
      name: "SERVICE_URL",
      kind: "env",
      value: "https://service.test",
      scopeKind: "team",
      scopeId: "",
      createdAtMs: 1,
      updatedAtMs: Date.UTC(2026, 0, 1, 12),
    };
    const [entries, setEntries] = createSignal([entry]);
    const container = mount(() => entries());
    const title = () => container.querySelector("time")?.title;
    const expected = (ms: number) =>
      new NativeDateTimeFormat(i18n.getLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
      }).format(ms);
    expect(title()).toBe(expected(entry.updatedAtMs));

    timeZone = "America/Los_Angeles";
    const refreshed = { ...entry, updatedAtMs: entry.updatedAtMs + 60_000 };
    setEntries([refreshed]);
    flush();
    expect(title()).toBe(expected(refreshed.updatedAtMs));
  } finally {
    formatter.mockRestore();
  }
});

it("keeps every allowed host and who updated it, and omits empty hosts", () => {
  const base = { scopeKind: "team", scopeId: "", createdAtMs: 1, updatedAtMs: 2 } as const;
  const hosts = Array.from({ length: 8 }, (_, index) => `host-${index}.example.com`);
  const container = mount([
    { ...base, name: "MANY_HOSTS", kind: "secret", allowedHosts: hosts, updatedBy: "Operator" },
    { ...base, name: "NO_HOSTS", kind: "secret", allowedHosts: [] },
  ]);
  const row = (name: string) => container.querySelector(`[role="listitem"][aria-label="${name}"]`);
  for (const host of hosts) {
    expect(row("MANY_HOSTS")?.textContent).toContain(host);
  }
  expect(row("MANY_HOSTS")?.querySelector("time")?.textContent).toContain("Operator");
  expect(row("NO_HOSTS")?.querySelector(".secrets-store__value")).toBeNull();
  expect(row("NO_HOSTS")?.querySelector(".secrets-store__separator")).toBeNull();
});

it("uses a masked multiline textarea with eye toggle and data-1p-ignore for single entry", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
  const container = mount([], {
    dialogMode: "add",
    draft: {
      name: "SERVICE_API_KEY",
      value: pem,
      kind: "secret",
      allowedHosts: "",
    },
  });
  expect(container.querySelector('input[name="value"]')).toBeNull();
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="value"]')!;
  const mask = container.querySelector<HTMLElement>(".oc-sensitive-mask[data-sensitive-mask]")!;
  const maskText = container.querySelector<HTMLElement>("[data-sensitive-mask-text]")!;
  const toggle = container.querySelector<HTMLButtonElement>(".oc-sensitive-toggle")!;
  expect(textarea).not.toBeNull();
  expect(textarea.value).toBe(pem);
  expect(textarea.hasAttribute("data-1p-ignore")).toBe(true);
  expect(mask.hidden).toBe(false);
  expect(maskText.textContent).toBe(`${"*".repeat(27)}\n***\n${"*".repeat(25)}`);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
});

it("preserves multiline values when revealed or editing an existing multiline env entry", () => {
  const multilineEnv = "line-one\nline-two\nline-three";
  const container = mount([], {
    dialogMode: "edit",
    editingEntryKind: "env",
    valueRevealed: true,
    draft: {
      name: "MULTILINE_CONFIG",
      value: multilineEnv,
      kind: "env",
      allowedHosts: "",
    },
  });
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="value"]')!;
  const mask = container.querySelector<HTMLElement>(".oc-sensitive-mask[data-sensitive-mask]")!;
  const toggle = container.querySelector<HTMLButtonElement>(".oc-sensitive-toggle")!;
  expect(textarea.value).toBe(multilineEnv);
  expect(mask.hidden).toBe(true);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
});

it("renders a dedicated allowed-hosts dialog without requiring a value", () => {
  const container = mount([], {
    dialogMode: "hosts",
    editingEntryKind: "secret",
    draft: {
      name: "SERVICE_API_KEY",
      value: "",
      kind: "secret",
      allowedHosts: "api.example.com",
    },
  });
  expect(container.querySelector('textarea[name="value"]')).toBeNull();
  expect(container.querySelector('input[name="value"]')).toBeNull();
  expect(container.querySelector('input[name="access-mode"]')).toBeNull();
  expect(
    container.querySelector<HTMLTextAreaElement>('textarea[name="allowed-hosts"]')?.value,
  ).toBe("api.example.com");
  expect(container.querySelector("openclaw-modal-dialog")?.getAttribute("label")).toBe(
    "Edit allowed hosts",
  );
});

it("renders a masked bulk pre-save preview with exact protected and agent-readable counts", () => {
  const existingProtected: SecretStoreEntry = {
    name: "CUSTOM_HANDLE",
    kind: "secret",
    allowedHosts: ["api.example.com"],
    scopeKind: "team",
    scopeId: "",
    createdAtMs: 1,
    updatedAtMs: 2,
  };
  const container = mount([existingProtected], {
    bulkOpen: true,
    bulkRaw:
      "CUSTOM_HANDLE=super-secret-custom\nNEW_API_TOKEN=super-secret-token\nPUBLIC_REGION=eu-central-1",
    bulkAutoDetect: true,
  });
  const preview = container.querySelector(".secrets-store-bulk__preview")!;
  expect(preview).not.toBeNull();
  // Plaintext values must never appear in the pre-save preview DOM.
  expect(preview.textContent).not.toContain("super-secret-custom");
  expect(preview.textContent).not.toContain("super-secret-token");
  expect(preview.textContent).not.toContain("eu-central-1");
  const readableGroup = preview.querySelector('[data-bulk-preview-group="env"]')!;
  const protectedGroup = preview.querySelector('[data-bulk-preview-group="secret"]')!;
  expect(readableGroup.textContent).toContain("Agent-readable (1)");
  expect(readableGroup.textContent).toContain("PUBLIC_REGION");
  expect(protectedGroup.textContent).toContain("Protected secrets (2)");
  expect(protectedGroup.textContent).toContain("CUSTOM_HANDLE");
  expect(protectedGroup.textContent).toContain("Kept protected");
  expect(protectedGroup.textContent).toContain("NEW_API_TOKEN");
  const submit = container.querySelector<HTMLButtonElement>(
    '.secrets-store-dialog button[type="submit"]',
  )!;
  expect(submit.textContent).toBe("Save 2 protected and 1 agent-readable entries");
});

it("disables Bulk add, its submit button, and preview classifications until inventory and ownerId are ready", () => {
  for (const storeState of [
    { ...createInitialSecretsStoreState(), loaded: false, ownerId: null, error: "Read failed" },
    { ...createInitialSecretsStoreState(), loaded: true, ownerId: null },
  ]) {
    const container = mount([], {
      store: storeState,
      bulkOpen: true,
      bulkRaw: "CUSTOM_HANDLE=value\nAPI_TOKEN=secret",
      bulkAutoDetect: true,
    });
    const bulkBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Bulk add",
    )!;
    const submit = container.querySelector<HTMLButtonElement>(
      '.secrets-store-dialog button[type="submit"]',
    )!;
    expect(bulkBtn.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(container.querySelector(".secrets-store-bulk__preview")).toBeNull();
    expect(container.querySelector(".secrets-store-bulk__summary")).toBeNull();
  }
});
