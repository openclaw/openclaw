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
  methods = ["secrets.store.list", "secrets.store.set", "secrets.store.delete"],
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
  state.store.loaded = true;
  const read = typeof entries === "function" ? entries : () => state.store.entries;
  return mountSolid(() => (
    <SecretsStore
      state={state}
      scope={state.store}
      read={read}
      busy={state.store.busy}
      onSubmit={(bulk) => void (bulk ? state.submitBulk() : state.submitDraft())}
      onRemove={(entry) => void state.removeEntry(entry)}
      onToggleInjection={(entry) => void state.toggleInjection(entry)}
      bulkSecretCount={0}
      bulkEntryCount={0}
      bulkInvalidNames={[]}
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

it("labels each entry's injection and offers to change it once the owner is known", () => {
  const base = { scopeKind: "team", scopeId: "", createdAtMs: 1, updatedAtMs: 2 } as const;
  const container = mount(
    [
      { ...base, name: "SHARED_MODE", kind: "env", value: "a", injection: "always" },
      { ...base, name: "NAMED_KEY", kind: "secret", allowedHosts: [], injection: "on-request" },
    ],
    { store: { ...createInitialSecretsStoreState(), ownerId: "owner", loaded: true } },
    ["secrets.store.list", "secrets.store.set", "secrets.store.injection"],
  );
  const row = (name: string) => container.querySelector(`[role="listitem"][aria-label="${name}"]`);
  expect(row("SHARED_MODE")?.querySelector(".secrets-store__injection")?.textContent).toBe(
    "Every command",
  );
  expect(row("NAMED_KEY")?.querySelector(".secrets-store__injection")?.textContent).toBe(
    "On request",
  );
});

it("offers the every-command choice in the add dialog only when the Gateway supports it", () => {
  const owner = { store: { ...createInitialSecretsStoreState(), ownerId: "owner", loaded: true } };
  const dialog = { ...owner, dialogMode: "add" as const };
  const supported = mount([], dialog, ["secrets.store.set", "secrets.store.injection"]);
  expect(supported.textContent).toContain("Give to every command");
  const older = mount([], dialog, ["secrets.store.set"]);
  expect(older.textContent).not.toContain("Give to every command");
});
