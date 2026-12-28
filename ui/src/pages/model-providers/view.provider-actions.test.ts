/* @vitest-environment jsdom */

import { createComponent, createSignal, flush, merge } from "solid-js";
import { expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { buildModelProviderCards } from "./data.ts";
import { LocalCatalog, ProviderCatalog } from "./provider-catalog.tsx";
import { card, mount, props, text } from "./view.test-support.tsx";

function actions(container: HTMLElement, providerId: string) {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      `[data-provider-id="${providerId}"] .model-providers__card-actions button`,
    ),
  ].map((button) => ({
    name: button.getAttribute("aria-label") ?? text(button),
    text: text(button),
    disabled: button.disabled,
  }));
}

const providerCards = [
  card({
    displayName: "openai",
    configKey: "openai",
    configKeys: ["openai"],
    apiKey: { source: "config" },
    configApiKeys: [{ key: "openai", reference: false }],
  }),
  card({
    id: "anthropic",
    displayName: "Anthropic",
    credentialProviderIds: ["anthropic"],
    apiKey: undefined,
    modelCount: 0,
    availableModelCount: 0,
  }),
];

it.each([
  { localReady: true, remoteReady: true, localFirst: true },
  { localReady: false, remoteReady: true, localFirst: false },
  { localReady: true, remoteReady: false, localFirst: true },
  { localReady: false, remoteReady: false, localFirst: false },
])(
  "keeps catalog focus and reading order (local ready: $localReady; remote ready: $remoteReady)",
  ({ localReady, remoteReady, localFirst }) => {
    const [presented, setPresented] = createSignal(false);
    const [hasRemote, setHasRemote] = createSignal(remoteReady);
    const provider = {
      id: "demo",
      label: "Demo",
      choices: [],
      authProviders: ["demo"],
      apiKeyProviders: ["demo"],
    };
    let settle!: () => void;
    const { container } = mountSolid(() =>
      createComponent(ProviderCatalog, {
        get providers() {
          return hasRemote() ? [provider] : [];
        },
        connected: new Set<string>(),
        first: true,
        loading: false,
        disabled: false,
        onConnect: vi.fn(),
        onDiscover: vi.fn(),
        onManage: vi.fn(),
        discoverDisabled: false,
        searchRef: vi.fn(),
        get presented() {
          return presented();
        },
        renderLocal: (slot) => {
          settle = slot.onSettled;
          const local = document.createElement("button");
          local.textContent = "Local runtime";
          return local;
        },
      }),
    );
    if (localReady) {
      settle();
      flush();
    }
    setPresented(true);
    flush();
    const local = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Local runtime",
    )!;
    const remote = () =>
      container.querySelector<HTMLButtonElement>('[data-models-catalog-provider="demo"] button')!;
    const focused = remoteReady ? remote() : local;
    focused.focus();
    setHasRemote(true);
    flush();
    expect(document.activeElement).toBe(focused);
    const target = localReady ? focused : remote();
    target.focus();
    const precedesRemote = () =>
      Boolean(local.compareDocumentPosition(remote()) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(precedesRemote()).toBe(localFirst);
    settle();
    flush();
    expect(precedesRemote()).toBe(localFirst);
    expect(document.activeElement).toBe(target);
  },
);

it("keeps llama.cpp Manage focused and managed setup available through external server detection", () => {
  const [query, setQuery] = createSignal("");
  const [prepared, setPrepared] = createSignal(false);
  const onManage = vi.fn();
  const onConnect = vi.fn();
  const connectServer = vi.fn();
  const managed = {
    id: "llama-cpp",
    brandId: "llama-cpp",
    label: "Managed local server",
    description: "",
    prepared: false,
    detected: false,
    actionLabel: "Set up model",
    onConnect,
  };
  const { container } = mountSolid(() =>
    createComponent(LocalCatalog, {
      get providers() {
        return [
          managed,
          {
            ...managed,
            id: "llama-cpp-existing-server",
            label: "Existing llama-server",
            prepared: prepared(),
            detected: prepared(),
            actionLabel: "Connect server",
            onConnect: connectServer,
          },
        ];
      },
      get query() {
        return query();
      },
      connected: new Set(["llama-cpp"]),
      scanning: false,
      disabled: false,
      scanDisabled: false,
      scan: vi.fn(),
      onManage,
      failed: false,
    }),
  );
  const action = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-models-catalog-provider="${id}"] button`)!;
  const manageBrand = () =>
    Array.from(container.querySelectorAll("button")).find((button) =>
      text(button).startsWith("Manage:"),
    );
  const expectChoices = (serverAction: string) => {
    expect(text(action("llama-cpp"))).toBe("Set up model");
    expect(text(action("llama-cpp-existing-server"))).toBe(serverAction);
    expect(
      text(container.querySelector(".model-providers__catalog-heading .settings-status--ok")),
    ).toBe("1 connected");
  };
  expectChoices("Connect server");
  const manage = manageBrand()!;
  manage.click();
  expect(onManage).toHaveBeenCalledExactlyOnceWith("llama-cpp");
  onManage.mockClear();
  manage.focus();
  expect(document.activeElement).toBe(manage);
  setPrepared(true);
  flush();
  expect(manageBrand()).toBe(manage);
  expect(document.activeElement).toBe(manage);
  expectChoices("Manage");
  expect(text(action("llama-cpp-existing-server").closest("article")!)).toContain("Connected");
  expect(text(action("llama-cpp").closest("article")!)).not.toContain("Connected");
  manage.click();
  expect(onManage).toHaveBeenCalledExactlyOnceWith("llama-cpp");
  onManage.mockClear();
  action("llama-cpp-existing-server").click();
  expect(onManage).toHaveBeenCalledExactlyOnceWith("llama-cpp");
  expect(connectServer).not.toHaveBeenCalled();
  setQuery("managed");
  flush();
  expect(text(action("llama-cpp"))).toBe("Set up model");
  expect(
    container.querySelector(".model-providers__catalog-heading .settings-status--ok"),
  ).toBeNull();
  expect(manageBrand()).toBeUndefined();
  action("llama-cpp").click();
  expect(onConnect).toHaveBeenCalledOnce();
  expect(onManage).toHaveBeenCalledOnce();
  setQuery("existing");
  flush();
  expect(text(action("llama-cpp-existing-server"))).toBe("Manage");
  expect(
    text(container.querySelector(".model-providers__catalog-heading .settings-status--ok")),
  ).toBe("1 connected");
  setQuery("");
  flush();
  expectChoices("Manage");
});

it("opens Manage, not Connect, for a connected provider in the Settings catalog", async () => {
  await i18n.setLocale("en");
  const onManageProvider = vi.fn();
  const onCatalogConnect = vi.fn();
  const container = mount(
    props({
      catalogProviders: [
        {
          id: "openai",
          label: "OpenAI",
          choices: [],
          authProviders: ["openai"],
          apiKeyProviders: ["openai"],
        },
      ],
      onManageProvider,
      onCatalogConnect,
      renderCatalog: (catalog) =>
        createComponent(ProviderCatalog, { ...catalog, renderLocal: () => undefined }),
    }),
  );
  const manage = container.querySelector<HTMLButtonElement>(
    '[data-models-catalog-provider="openai"] button',
  )!;
  expect(text(manage)).toBe("Manage");
  expect(manage.getAttribute("aria-label")).toBe("Manage: OpenAI");
  const summary = container.querySelector<HTMLButtonElement>(
    '[data-provider-id="openai"] .provider-row__summary',
  )!;
  manage.click();
  flush();
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  summary.click();
  flush();
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  manage.click();
  flush();
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  expect(onManageProvider).toHaveBeenCalledTimes(2);
  expect(onManageProvider).toHaveBeenCalledWith("openai");
  expect(onCatalogConnect).not.toHaveBeenCalled();
});

it("opens the matching saved member of a grouped provider from search", async () => {
  await i18n.setLocale("en");
  const members = ["opencode", "opencode-go"];
  const onManageProvider = vi.fn();
  const onCatalogConnect = vi.fn();
  const container = mount(
    props({
      cards: members.map((id) => card({ id, displayName: id, credentialProviderIds: [id] })),
      catalogProviders: [
        {
          id: "opencode",
          label: "OpenCode",
          choices: [],
          authProviders: members,
          apiKeyProviders: members,
        },
      ],
      onManageProvider,
      onCatalogConnect,
      renderCatalog: (catalog) =>
        createComponent(ProviderCatalog, { ...catalog, renderLocal: () => undefined }),
    }),
  );
  const actionsForSearch = () => [
    ...container.querySelectorAll<HTMLButtonElement>("[data-models-catalog-provider] button"),
  ];
  expect(actionsForSearch().map(text)).toEqual(["Manage", "Manage"]);
  const input = container.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
  input.value = "opencode-go";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(actionsForSearch()).toHaveLength(1);
  actionsForSearch()[0]!.click();
  expect(onManageProvider).toHaveBeenCalledExactlyOnceWith("opencode-go");
  expect(onCatalogConnect).not.toHaveBeenCalled();
});

it.each([false, true])(
  "refines only untouched provider filters when regional models arrive (edited: %s)",
  (edited) => {
    const pull = document.createElement("input");
    const initial = props({
      cards: [],
      configuredModels: [],
      initialConfigPending: true,
      modelPull: pull,
      providerQuery: "minimax-cn",
      catalogProviders: ["minimax", "minimax-cn"].map((id) => ({
        id,
        label: id,
        choices: [],
        authProviders: [id],
        apiKeyProviders: [id],
      })),
      renderCatalog: (catalog) =>
        createComponent(ProviderCatalog, merge(catalog, { renderLocal: () => undefined })),
    });
    const container = mount(initial);
    const catalog = container.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
    const shared = card({
      id: "minimax",
      displayName: "MiniMax",
      credentialProviderIds: ["minimax"],
    });
    const loaded = { ...initial, initialConfigPending: false, cards: [shared] };
    mount(loaded, container);
    const accounts = container.querySelector<HTMLInputElement>(".model-providers__search input")!;
    for (const input of [catalog, accounts]) {
      expect(input.value).toBe("minimax");
      if (edited) {
        input.value = "mini";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    flush();
    accounts.focus();
    mount({ ...loaded, cards: [{ ...shared, catalogProviderIds: ["minimax-cn"] }] }, container);
    expect(document.activeElement).toBe(accounts);
    expect(accounts.value).toBe(edited ? "mini" : "minimax-cn");
    expect(catalog.value).toBe(edited ? "mini" : "minimax-cn");
    expect(container.querySelectorAll("[data-models-catalog-provider]")).toHaveLength(
      edited ? 2 : 1,
    );
    const regionalAction = () =>
      container
        .querySelector('[data-models-catalog-provider="minimax-cn"] button')
        ?.textContent?.trim();
    expect(regionalAction()).toBe("Manage");
    expect(pull.isConnected).toBe(true);
    expect(catalog.compareDocumentPosition(pull) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    for (const regional of [
      {
        credentialProviderIds: ["minimax", "minimax-cn"],
        rejectedKeyProviders: ["minimax-cn"],
      },
      { configKeys: ["minimax-cn"] },
    ]) {
      mount({ ...loaded, cards: [{ ...shared, ...regional }] }, container);
      expect(accounts.value).toBe(edited ? "mini" : "minimax-cn");
      expect(catalog.value).toBe(edited ? "mini" : "minimax-cn");
      expect(container.querySelectorAll("[data-models-catalog-provider]")).toHaveLength(
        edited ? 2 : 1,
      );
      expect(container.querySelector('[data-provider-id="minimax"]')).not.toBeNull();
      expect(regionalAction()).toBe("Connect");
    }
  },
);

it.each(["ok", "expired", "catalog-only"] as const)(
  "keeps a usable regional model manageable with a rejected sibling and %s status",
  async (status) => {
    await i18n.setLocale("en");
    const onManageProvider = vi.fn();
    const container = mount(
      props({
        cards: buildModelProviderCards({
          providerUsage: null,
          models: [{ id: "ready", provider: "minimax-cn", name: "Regional", available: true }],
          authStatus: {
            ts: 1,
            providers: [
              {
                provider: "minimax",
                displayName: "MiniMax",
                status: "missing",
                authProvider: "shared-sign-in",
                profiles: [{ profileId: "shared-sign-in:key", type: "api_key", status: "missing" }],
              },
              {
                provider: "minimax-cn",
                displayName: "MiniMax CN",
                status: status === "catalog-only" ? "missing" : status,
                profiles:
                  status === "catalog-only"
                    ? []
                    : [{ profileId: "minimax-cn:regional", type: "oauth", status }],
              },
            ],
          },
        }),
        catalogProviders: ["minimax", "minimax-cn"].map((id) => ({
          id,
          label: id,
          choices: [],
          authProviders: [id],
          apiKeyProviders: [id],
        })),
        providerQuery: status === "catalog-only" ? "minimax-cn" : undefined,
        onManageProvider,
        renderCatalog: (catalog) =>
          createComponent(ProviderCatalog, { ...catalog, renderLocal: () => undefined }),
      }),
    );
    const action = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        '[data-models-catalog-provider="' + id + '"] button',
      )!;
    expect(text(action("minimax"))).toBe("Connect");
    expect(text(action("minimax-cn"))).toBe("Manage");
    action("minimax-cn").click();
    flush();
    expect(onManageProvider).toHaveBeenCalledExactlyOnceWith("minimax-cn");
    const regional = container.querySelector(
      '[data-provider-id="minimax"] [data-profile-id="minimax-cn:regional"]',
    );
    const summary = container.querySelector<HTMLButtonElement>(
      '[data-provider-id="minimax"] .provider-row__summary',
    )!;
    if (status === "catalog-only") {
      expect(regional).toBeNull();
      expect(summary?.getAttribute("aria-expanded")).toBe("true");
      return;
    }
    expect(regional).not.toBeNull();
    expect(document.activeElement).toBe(regional);
    summary.focus();
    summary.click();
    flush();
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    summary.click();
    flush();
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(summary);
    action("minimax-cn").click();
    flush();
    expect(document.activeElement?.getAttribute("data-profile-id")).toBe("minimax-cn:regional");
  },
);

it.each(["key", "catalog", "read-only"] as const)(
  "keeps the sign-in owner manageable with %s access despite a rejected region",
  (access) => {
    const onManageProvider = vi.fn();
    const owner = "minimax";
    const region = "minimax-cn";
    const cards = buildModelProviderCards({
      profilesRedacted: access === "read-only",
      providerUsage: null,
      models:
        access === "catalog"
          ? [{ provider: owner, id: "cedar", name: "Cedar", available: true }]
          : null,
      authStatus: {
        ts: 1,
        providers: [
          {
            provider: region,
            authProvider: owner,
            displayName: region,
            status: "missing",
            profiles: [{ profileId: "minimax:regional", type: "api_key", status: "missing" }],
          },
          ...(access === "catalog"
            ? []
            : [
                {
                  provider: owner,
                  displayName: owner,
                  profiles: [],
                  ...(access === "key"
                    ? { status: "static" as const, apiKey: { source: "env" as const } }
                    : { status: "ok" as const }),
                },
              ]),
        ],
      },
    });
    const container = mount(
      props({
        cards,
        canMutate: access !== "read-only",
        canViewProfiles: access !== "read-only",
        onManageProvider,
        catalogProviders: [owner, region].map((id) => ({
          id,
          label: id,
          choices: [],
          authProviders: [id],
          apiKeyProviders: [id],
        })),
        renderCatalog: (catalog) =>
          createComponent(ProviderCatalog, merge(catalog, { renderLocal: () => undefined })),
      }),
    );
    const action = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        '[data-models-catalog-provider="' + id + '"] button',
      )!;
    expect(text(action(region))).toBe("Connect");
    expect(text(action(owner))).toBe("Manage");
    action(owner).click();
    expect(onManageProvider).toHaveBeenCalledExactlyOnceWith(owner);
  },
);

it.each([true, false])(
  "distinguishes hidden profiles from a signed-out account before models arrive (redacted: %s)",
  (redacted) => {
    const onManageProvider = vi.fn();
    const cards = buildModelProviderCards({
      profilesRedacted: redacted,
      providerUsage: null,
      models: null,
      authStatus: {
        ts: 1,
        providerCapabilities: [
          { provider: "google", apiKeySupported: true, quickApiKeySetup: true },
        ],
        providers: [{ provider: "google", displayName: "Google", profiles: [], status: "ok" }],
      },
    });
    const container = mount(
      props({
        cards,
        configuredModels: [],
        canViewProfiles: !redacted,
        canMutate: !redacted,
        initialCatalogPending: true,
        catalogProviders: [
          {
            id: "google",
            label: "Google",
            choices: [],
            authProviders: ["google"],
            apiKeyProviders: ["google"],
          },
        ],
        renderCatalog: (catalog) =>
          createComponent(ProviderCatalog, merge(catalog, { renderLocal: () => undefined })),
        onManageProvider,
      }),
    );
    const action = container.querySelector<HTMLButtonElement>(
      '[data-models-catalog-provider="google"] button',
    )!;
    if (!redacted) {
      expect(text(action)).toBe("Connect");
      expect(container.querySelector(".model-providers__profile")).toBeNull();
      expect(text(container.querySelector(".model-providers__catalog-heading"))).not.toContain(
        "1 connected",
      );
      return;
    }
    expect(text(action)).toBe("Manage");
    expect(text(container.querySelector(".model-providers__catalog-heading"))).toContain(
      "1 connected",
    );
    action.click();
    expect(onManageProvider).toHaveBeenCalledExactlyOnceWith("google");
  },
);

it("names connected and unconnected provider actions with their displayed provider", () => {
  const container = mount(props({ cards: providerCards, canConnect: () => true }));
  container
    .querySelector<HTMLButtonElement>('[data-provider-id="openai"] .provider-row__summary')!
    .click();
  flush();
  expect(actions(container, "openai")).toEqual([
    { name: "Remove provider: OpenAI", text: "Remove provider", disabled: false },
    { name: "Remove saved access: OpenAI", text: "Remove saved access", disabled: false },
    { name: "Test access: OpenAI", text: "Test access", disabled: false },
    { name: "Add account: OpenAI", text: "Add account", disabled: false },
  ]);
  const keyRow = container.querySelector(
    '[data-provider-id="openai"] .model-providers__credentials',
  );
  expect(text(keyRow)).toContain("Set in config");
  expect(keyRow?.querySelector("button")?.getAttribute("aria-label")).toBe(
    "Replace API key: OpenAI",
  );
  expect(actions(container, "anthropic")).toEqual([
    { name: "Add account: Anthropic", text: "Add account", disabled: false },
    { name: "Set API key: Anthropic", text: "Set API key", disabled: false },
  ]);
});

it("keeps provider identification through probe and access changes", () => {
  const viewProps = props({
    cards: providerCards,
    canConnect: () => true,
    busy: { "probe:openai": true },
  });
  const container = mount(viewProps);
  expect(actions(container, "openai")[2]).toEqual({
    name: "Testing…: OpenAI",
    text: "Testing…",
    disabled: true,
  });
  mount({ ...viewProps, busy: {}, canMutate: false }, container);
  container
    .querySelector<HTMLButtonElement>('[data-provider-id="openai"] .provider-row__summary')!
    .click();
  flush();
  expect(actions(container, "openai")).toEqual([
    { name: "Remove provider: OpenAI", text: "Remove provider", disabled: true },
    { name: "Remove saved access: OpenAI", text: "Remove saved access", disabled: true },
    { name: "Test access: OpenAI", text: "Test access", disabled: true },
    { name: "Add account: OpenAI", text: "Add account", disabled: true },
  ]);
});

it("puts Replace on a key's row only when it is the provider's only key", () => {
  const savedKey = (profileId: string) =>
    ({ profileId, type: "api_key", status: "static" }) as const;
  const rowReplace = (container: HTMLElement) =>
    [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-provider-id="openai"] .provider-row__accounts button',
      ),
    ]
      .map((button) => button.getAttribute("aria-label"))
      .filter((name) => name?.startsWith("Replace"));
  const open = (cards: ReturnType<typeof card>[]) => {
    const container = mount(props({ cards }));
    container
      .querySelector<HTMLButtonElement>('[data-provider-id="openai"] .provider-row__summary')!
      .click();
    flush();
    return container;
  };
  const setKey = { name: "Set API key: OpenAI", text: "Set API key", disabled: false };

  const single = open([card({ apiKey: undefined, profiles: [savedKey("openai:a")] })]);
  expect(rowReplace(single)).toEqual(["Replace API key: OpenAI"]);
  expect(actions(single, "openai")).not.toContainEqual(setKey);

  for (const cards of [
    [card({ apiKey: undefined, profiles: [savedKey("openai:a"), savedKey("openai:b")] })],
    [card({ apiKey: { source: "config" }, profiles: [savedKey("openai:a")] })],
  ]) {
    const container = open(cards);
    expect(rowReplace(container)).toEqual([]);
    expect(actions(container, "openai")).toContainEqual(setKey);
  }
});

it("keeps connected providers first in the default and expanded Remote lists", async () => {
  await i18n.setLocale("en");
  const featured = ["anthropic", "google", "meta", "openai", "openrouter", "xai"];
  const ids = [
    ...featured,
    "nonpopular",
    "other",
    ...Array.from({ length: 39 }, (_, n) => `fixture-${n}`),
  ];
  const inventory = (markFeatured: boolean) =>
    ids.map((id) => ({
      id,
      label: id,
      choices: [],
      authProviders: [id],
      apiKeyProviders: [id],
      ...(markFeatured && featured.includes(id) ? { featured: true as const } : {}),
    }));
  const [providers, setProviders] = createSignal(inventory(true));
  const connected = ["google", "meta", "openai", "xai", "nonpopular"];
  const [connections, setConnections] = createSignal(new Set(connected));
  const [inline, setInline] = createSignal(true);
  const { container } = mountSolid(() =>
    createComponent(ProviderCatalog, {
      get providers() {
        return providers();
      },
      get connected() {
        return connections();
      },
      first: false,
      loading: false,
      disabled: false,
      discoverDisabled: false,
      onConnect: vi.fn(),
      onDiscover: vi.fn(),
      onManage: vi.fn(),
      searchRef: vi.fn(),
      get renderLocal() {
        return inline() ? () => undefined : undefined;
      },
    }),
  );
  const rows = () =>
    [...container.querySelectorAll<HTMLElement>("[data-models-catalog-provider]")].map(
      (el) => el.dataset.modelsCatalogProvider,
    );
  const toggle = () => {
    container.querySelector<HTMLButtonElement>(".model-providers__catalog-more")!.click();
    flush();
  };
  const search = container.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
  const filter = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const connectedCount = () =>
    text(container.querySelector(".model-providers__catalog-heading .settings-status--ok"));
  const popular = [...connected, "anthropic", "openrouter"];
  expect(rows()).toEqual(popular);
  expect(connectedCount()).toBe("5 connected");
  filter("anthropic");
  expect(rows()).toEqual(["anthropic"]);
  expect(connectedCount()).toBe("");
  filter("openai");
  expect(rows()).toEqual(["openai"]);
  expect(connectedCount()).toBe("1 connected");
  filter("");
  expect(rows()).toEqual(popular);
  expect(connectedCount()).toBe("5 connected");
  toggle();
  expect(rows()).toEqual([...popular, "other", ...ids.slice(8)]);
  toggle();
  expect(rows()).toEqual(popular);
  setProviders(inventory(false));
  flush();
  expect(rows()).toEqual([...popular, "other"]);
  toggle();
  setProviders(inventory(true));
  flush();
  toggle();
  expect(rows()).toEqual(popular);
  const target = container.querySelector<HTMLButtonElement>(
    '[data-models-catalog-provider="anthropic"] button',
  )!;
  target.focus();
  setConnections(new Set([...connected, "openrouter", "other"]));
  flush();
  expect(document.activeElement).toBe(target);
  expect(rows()).toEqual([...popular, "other"]);
  expect(text(target)).toBe("Connect");
  expect(text(container.querySelector('[data-models-catalog-provider="other"] button'))).toBe(
    "Manage",
  );
  setInline(false);
  flush();
  expect(rows()).toEqual(featured);
  toggle();
  expect(rows()).toEqual(ids);
  setProviders(inventory(false));
  toggle();
  expect(rows()).toEqual(ids.slice(0, 8));
});
