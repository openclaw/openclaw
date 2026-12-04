/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import * as toast from "../../lib/toast.ts";
import {
  click,
  expectAbsent,
  expectContent,
  profile as makeProfile,
} from "../../test-helpers/model-providers.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { ModelProviderCard } from "./data.ts";
import {
  ProviderAccountSummary,
  ProviderProfiles,
  showProfileLogoutSuccess,
  type ProviderProfilesViewProps,
} from "./profiles-view.tsx";
import { ProviderRow } from "./provider-row.tsx";
import { resetRegistryFor, type ResetCreditBalance } from "./reset-credit-operation.ts";
import { card as viewCard, props, text, usageScope } from "./view.test-support.tsx";

it("keeps visible sign-out success quiet and preserves warnings", () => {
  const toastSpy = vi.spyOn(toast, "showToast").mockReturnValue(true);
  showProfileLogoutSuccess();
  expect(toastSpy).not.toHaveBeenCalled();
  showProfileLogoutSuccess("A shared account is still in use.");
  expect(toastSpy).toHaveBeenCalledWith({
    message: "A shared account is still in use.",
    severity: "warning",
  });
});

function card(overrides: Partial<ModelProviderCard> = {}) {
  return viewCard({ apiKey: undefined, ...overrides });
}
function orderedCard(
  orders: ModelProviderCard["profileOrders"],
  overrides: Partial<ModelProviderCard> = {},
) {
  const entries = Object.entries(orders).flatMap(([owner, ids]) => ids.map((id) => [id, owner]));
  return card({
    profiles: entries.map(([id]) => makeProfile(id!)),
    profileProviderIds: Object.fromEntries(entries),
    profileOrders: orders,
    ...overrides,
  });
}
const pair = { openai: ["openai:one", "openai:two"] };
const gripSelector = ".model-providers__profile-grip";
const rowSelector = ".model-providers__profile";
function rowFor(container: ParentNode, id: string) {
  return container.querySelector<HTMLElement>(`[data-profile-id="${id}"]`)!;
}

function mount(providerCard: ModelProviderCard, viewProps: ProviderProfilesViewProps = props()) {
  const [current, setCurrent] = createSignal({ card: providerCard, props: viewProps });
  const view = mountSolid(() => <ProviderProfiles {...current().props} card={current().card} />);
  const update = (nextCard: ModelProviderCard, nextProps = viewProps) => {
    setCurrent({ card: nextCard, props: nextProps });
    flush();
  };
  flush();
  return { container: view.container, update };
}

it("shows the refresh grant deadline in the account row, then sign-in recovery", () => {
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 5, 12).getTime());
  const profile = {
    ...makeProfile("test:plan"),
    type: "oauth" as const,
    refreshExpiresAt: new Date(2026, 11, 6, 12).getTime(),
  };
  const h = mount(card({ profiles: [profile] }));
  expectContent(h.container, ["Sign in again by Sun, Dec 6"]);
  h.update(
    card({ profiles: [{ ...profile, refreshExpiresAt: Date.now() - 1, status: "expired" }] }),
  );
  expectContent(h.container, ["Sign-in expired"], ["Sign in again by"]);
});

function reorderCard() {
  return orderedCard(
    {
      "credential-owner": ["account:one", "account:two", "account:three"],
      "other-owner": ["account:other"],
    },
    { id: "route-one" },
  );
}

function pointer(target: Element, type: string, coordinates = { x: 20, y: 75 }) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: coordinates.x,
    clientY: coordinates.y,
  });
  Object.defineProperty(event, "pointerId", { value: 7 });
  target.dispatchEvent(event);
}

function movePointer(grip: Element) {
  pointer(grip, "pointerdown");
  pointer(grip, "pointermove", { x: 40, y: 285 });
}

function pointerFixture(viewProps: ProviderProfilesViewProps) {
  const providerCard = reorderCard();
  const { container, update } = mount(providerCard, viewProps);
  const grip = container.querySelector<HTMLButtonElement>(gripSelector)!;
  const target = rowFor(container, "account:three");
  let top = 0;
  const rows = [...container.querySelectorAll<HTMLElement>(rowSelector)];
  for (const [index, row] of rows.entries()) {
    const height = [80, 120, 100, 100][index]!;
    const bounds = new DOMRect(0, top, 100, height);
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
      const offset = Number.parseFloat(row.style.translate.split(" ")[1] ?? "0");
      return new DOMRect(0, bounds.top + offset, 100, height);
    });
    top += height;
  }
  const hitTest = vi.fn((): Element | null => target);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hitTest });
  const row = grip.closest<HTMLElement>(rowSelector)!;
  return { container, update, grip, row, rows, target, hitTest, providerCard };
}

beforeEach(() => i18n.setLocale("en"));

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementFromPoint");
});

it("retains account summary focus while refreshed snapshots update account data and recovery", () => {
  const profileId = "account:shared";
  const cards = ["one", "two"].map((name) =>
    card({
      id: `route-${name}`,
      profiles: [makeProfile(profileId, { source: "saved", email: `${name}@example.invalid` })],
      profileProviderIds: { [profileId]: `owner-${name}` },
    }),
  );
  cards[0]!.apiKey = { source: "env", envVar: "EXAMPLE_API_KEY" };
  const originalUse = vi.fn();
  const [current, setCurrent] = createSignal({
    cards,
    recovery: { authProvider: "owner-one", disabled: false, onUse: originalUse },
  });
  const { container } = mountSolid(() => <ProviderAccountSummary {...current()} />);
  flush();
  const rows = [...container.querySelectorAll(".model-provider-login__account")];
  expect(rows).toHaveLength(2);
  const button = rows[0]!.querySelector<HTMLButtonElement>("[data-models-use-account]")!;
  expectAbsent(rows[1]!, "[data-models-use-account]");
  button.focus();

  const refreshed = structuredClone(cards);
  refreshed[0]!.profiles[0]!.email = "updated-one@example.invalid";
  refreshed[0]!.catalogStatus = "auth-rejected";
  refreshed[0]!.apiKey = { source: "config" };
  refreshed[1]!.profiles[0]!.email = "updated-two@example.invalid";
  const latestUse = vi.fn();
  setCurrent({
    cards: refreshed,
    recovery: { authProvider: "owner-one", disabled: false, onUse: latestUse },
  });
  flush();

  const updatedRows = [...container.querySelectorAll(".model-provider-login__account")];
  expect(updatedRows[0]).toBe(rows[0]);
  expect(updatedRows[1]).toBe(rows[1]);
  expectContent(rows[0]!, ["updated-one@example.invalid", "Account added"]);
  expectContent(rows[1]!, ["updated-two@example.invalid"]);
  expect(container.querySelector("p.muted")?.textContent).toBe("API key set in config");
  expectContent(container, [], ["EXAMPLE_API_KEY"]);
  expect(rows[0]!.querySelector("[data-models-use-account]")).toBe(button);
  expect(document.activeElement).toBe(button);
  button.click();
  expect(latestUse).toHaveBeenCalledExactlyOnceWith(profileId);
  expect(originalUse).not.toHaveBeenCalled();
});

it("shows account provenance and removes drag handles for config-locked priority", () => {
  const providerCard = orderedCard(
    {
      "openai-config": ["openai:configured", "openai:codex"],
      openai: ["openai:saved", "openai:inherited"],
    },
    { profileOrderLocks: { "openai-config": "provider-config" } },
  );
  const sources = ["config", "external", "saved", "inherited"] as const;
  providerCard.profiles.forEach((profile, index) => {
    profile.source = sources[index]!;
  });
  providerCard.profiles[1]!.displayName = "Codex import";
  providerCard.profileOrders["openai-config"] = ["openai:configured"];

  mount(providerCard);

  expect(document.querySelectorAll(gripSelector)).toHaveLength(2);
  for (const id of ["openai:configured", "openai:codex"]) {
    expectAbsent(rowFor(document, id), gripSelector);
  }
  expectAbsent(document, ".model-providers__profile-logout");
  expectContent(
    document.body,
    [
      "Provider config",
      "Codex import",
      "Shared account",
      "Priority is managed by provider configuration",
    ],
    ["Saved in OpenClaw"],
  );
  expect(
    [...document.querySelectorAll("button")].map((button) => button.textContent),
  ).not.toContain("Clear custom order");
});

it.each<[string, ModelProviderCard, string?, number?]>([
  [
    "Priority is managed by auth.order",
    orderedCard(pair, {
      profileOrderLocks: { openai: "auth-config" },
    }),
    "provider configuration",
  ],
  [
    "Clear custom order",
    orderedCard(pair, {
      profileOrders: { openai: ["openai:removed", "openai:one"] },
      profileOrderStoredProviders: ["openai"],
    }),
    undefined,
    2,
  ],
  [
    "Priority is inherited or managed across provider routes",
    orderedCard(
      { "shared-owner": ["shared:one", "shared:two"] },
      {
        id: "route-one",
        profileOrders: { "shared-owner": ["shared:one", "shared:two", "shared:three"] },
      },
    ),
  ],
  [
    "API key from environment (OPENAI_API_KEY)",
    card({
      apiKey: { source: "env", envVar: "OPENAI_API_KEY" },
      profiles: [{ ...makeProfile("openai:oauth"), source: "saved" }],
      profileOrders: { openai: ["openai:oauth"] },
    }),
  ],
])("shows %s and blocks reordering", (message, providerCard, excluded, count = 0) => {
  const onProfileOrderChange = vi.fn();
  const { container } = providerCard.apiKey
    ? mountSolid(() => <ProviderRow {...props({ onProfileOrderChange })} card={providerCard} />)
    : mount(providerCard, props({ onProfileOrderChange }));
  if (providerCard.apiKey) {
    click(container, ".provider-row__summary");
    flush();
  }
  const grips = [...container.querySelectorAll<HTMLButtonElement>(gripSelector)];
  expect(grips).toHaveLength(count);
  expectContent(
    container,
    providerCard.apiKey ? ["API key", "From environment (OPENAI_API_KEY)"] : [message],
  );
  if (excluded) {
    expectContent(container, [], [excluded]);
  }
  if (count) {
    expect(grips.every((grip) => grip.disabled)).toBe(true);
    pointer(grips[0]!, "pointerdown");
    grips[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  }
  expect(onProfileOrderChange).not.toHaveBeenCalled();
});

it.each(["Escape", "pointercancel", "lostpointercapture", "outside-section", "other-owner"])(
  "does not save a %s drag and allows the next drag",
  (ending) => {
    const onProfileOrderChange = vi.fn();
    const { container, grip, row, rows, target, hitTest } = pointerFixture(
      props({ onProfileOrderChange }),
    );
    const exitSettings = vi.fn();
    const settingsShortcut = (event: KeyboardEvent) => event.defaultPrevented || exitSettings();
    document.addEventListener("keydown", settingsShortcut);
    movePointer(grip);
    expect(row.style.translate).toBe("20px 210px");
    if (ending === "Escape") {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(exitSettings).not.toHaveBeenCalled();
    } else if (ending === "outside-section" || ending === "other-owner") {
      const rejectedTarget =
        ending === "other-owner"
          ? rowFor(container, "account:other")
          : document.createElement("div");
      if (ending === "outside-section" && rejectedTarget instanceof HTMLElement) {
        rejectedTarget.className = "model-providers__profile";
        rejectedTarget.dataset.profileId = "account:three";
        rejectedTarget.dataset.profileProvider = "credential-owner";
        document.body.append(rejectedTarget);
      }
      hitTest.mockReturnValue(rejectedTarget);
    } else {
      pointer(grip, ending);
    }
    document.removeEventListener("keydown", settingsShortcut);
    pointer(grip, "pointerup", { x: 40, y: 285 });
    expect(onProfileOrderChange).not.toHaveBeenCalled();
    expect(rows.every((candidate) => candidate.style.translate === "")).toBe(true);

    hitTest.mockReturnValue(target);
    movePointer(grip);
    pointer(grip, "pointerup", { x: 40, y: 285 });
    expect(onProfileOrderChange).toHaveBeenCalledExactlyOnceWith("route-one", "credential-owner", [
      "account:two",
      "account:three",
      "account:one",
    ]);
  },
);

it("names hidden identities by credential kind, numbering only repeated kinds", () => {
  const { container } = mount(
    card({
      profiles: [
        makeProfile("openai:token-a", { type: "token", status: "static" }),
        makeProfile("openai:oauth"),
        makeProfile("openai:token-b", { type: "token", status: "static" }),
        makeProfile("openai:named", { type: "token", status: "static", email: "ops@example.com" }),
      ],
      profileOrders: {
        openai: ["openai:token-a", "openai:oauth", "openai:token-b", "openai:named"],
      },
    }),
  );
  expect(
    [...container.querySelectorAll(".model-providers__profile-copy strong")].map(
      (identity) => identity.textContent,
    ),
  ).toEqual(["Access token 1", "Signed-in account", "Access token 2", "ops@example.com"]);
});

it("releases a removed row's drag without handling the next Escape", () => {
  const onProfileOrderChange = vi.fn();
  const { container, update, grip, row, rows, hitTest, providerCard } = pointerFixture(
    props({ onProfileOrderChange }),
  );
  movePointer(grip);
  expect(row.style.translate).toBe("20px 210px");

  update({
    ...providerCard,
    profiles: providerCard.profiles.filter(({ profileId }) => profileId !== row.dataset.profileId),
    profileOrders: {
      ...providerCard.profileOrders,
      "credential-owner": ["account:two", "account:three"],
    },
  });
  expect(row.isConnected).toBe(false);
  expect(rows.every((candidate) => candidate.style.translate === "")).toBe(true);
  expectAbsent(container, ".model-providers__profiles--sorting");
  hitTest.mockClear();
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const stopPropagation = vi.spyOn(escape, "stopPropagation");
  document.dispatchEvent(escape);
  pointer(grip, "pointerup", { x: 40, y: 285 });
  expect(escape.defaultPrevented).toBe(false);
  expect(stopPropagation).not.toHaveBeenCalled();
  expect(hitTest).not.toHaveBeenCalled();
  expect(onProfileOrderChange).not.toHaveBeenCalled();
});

it("prevents both pointer and keyboard reordering without write access", () => {
  const onProfileOrderChange = vi.fn();
  const { grip } = pointerFixture(props({ canMutate: false, onProfileOrderChange }));
  expect(grip.disabled).toBe(true);
  pointer(grip, "pointerdown");
  pointer(grip, "pointerup");
  grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(onProfileOrderChange).not.toHaveBeenCalled();
});

it("keeps focus on the drag handle through repeated keyboard moves", async () => {
  const providerCard = reorderCard();
  const onProfileOrderChange = vi.fn(
    (_cardId: string, provider: string, order: string[] | null) => {
      if (!order) {
        throw new Error("Expected an account order");
      }
      viewProps = { ...viewProps, profileOrders: { [provider]: order } };
      queueMicrotask(() => update(providerCard, viewProps));
    },
  );
  let viewProps = props({ onProfileOrderChange });
  const { container, update } = mount(providerCard, viewProps);
  const grip = container.querySelector<HTMLButtonElement>(gripSelector)!;
  grip.focus();
  const movedRow = grip.closest(rowSelector)!;
  expect(container.querySelectorAll(".model-providers__profile-position")).toHaveLength(0);
  expect(grip.getAttribute("aria-keyshortcuts")).toBe("ArrowUp ArrowDown");

  for (const order of [
    ["account:two", "account:one", "account:three", "account:other"],
    ["account:two", "account:three", "account:one", "account:other"],
  ]) {
    grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await waitForSolid(() => {
      expect(
        [...container.querySelectorAll<HTMLElement>(rowSelector)].map(
          (row) => row.dataset.profileId,
        ),
      ).toEqual(order);
      expect(document.activeElement).toBe(grip);
      expect(grip.closest(rowSelector)).toBe(movedRow);
      expect(container.querySelectorAll(".model-providers__profile-position")).toHaveLength(3);
    });
  }
  grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(onProfileOrderChange).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(grip);
});

const failed = makeProfile("openai:failed@example.com", {
  logoutSupported: true,
  email: "failed@example.com",
  status: "expired",
  reasonCode: "refresh_failed",
});

it.each([undefined, "auth-rejected"] as const)(
  "keeps account-level recovery independent of provider outcome %s in both account surfaces",
  (catalogStatus) => {
    const expiring = makeProfile("example:short", {
      status: "expiring",
      expiry: { at: 4_000_000, remainingMs: 3_600_000, label: "1h" },
    });
    const expired = makeProfile("example:elapsed", {
      status: "expired",
      expiry: { at: 1, remainingMs: -1, label: "0m" },
    });
    const refreshing = makeProfile("example:refreshing", {
      status: "expired",
      reasonCode: "expired",
    });
    const healthy = makeProfile("example:healthy");
    const missing = makeProfile("example:missing", {
      status: "missing",
      reasonCode: "missing_credential",
    });
    const external = makeProfile("example:external", {
      expiry: expired.expiry,
      status: "expired",
      externallyManaged: true,
      source: "external",
    });
    const staticToken = makeProfile("example:static", {
      type: "token",
      status: "expired",
      reasonCode: "expired",
    });
    const providerCard = card({
      id: "example",
      catalogStatus,
      profiles: [expiring, expired, refreshing, failed, missing, external, staticToken, healthy],
    });
    const { container } = mount(providerCard, {
      ...props(),
      canSignInAgain: () => true,
      onSignInAgain: vi.fn(),
    });
    const buttons = container.querySelectorAll("[data-models-sign-in-again]");
    expect(
      [...buttons].map(
        (button) => button.closest<HTMLElement>("[data-profile-id]")?.dataset.profileId,
      ),
    ).toEqual([failed.profileId, missing.profileId]);
    const summary = mountSolid(() => <ProviderAccountSummary cards={[providerCard]} />).container;
    flush();
    for (const root of [container, summary]) {
      expectContent(rowFor(root, expiring.profileId), [
        "Access token expires in 1h",
        "Access-token expiry alone does not mean you need to sign in again.",
      ]);
      expectContent(rowFor(root, expired.profileId), ["Access token expired"], ["Sign in again"]);
      expectContent(rowFor(root, refreshing.profileId), ["Refreshing"], ["Sign in again"]);
      expectContent(rowFor(root, failed.profileId), ["Sign-in expired"]);
      expectContent(rowFor(root, missing.profileId), ["Not signed in"]);
      expectContent(
        rowFor(root, external.profileId),
        [root === container ? "External CLI" : "Managed externally"],
        ["Signed in"],
      );
      expectContent(
        rowFor(root, staticToken.profileId),
        ["Expired"],
        ["Access-token expiry alone"],
      );
    }
  },
);

it.each([
  { labels: ["Week"], credits: 0 },
  { labels: ["5h"], credits: undefined },
  { labels: [], credits: 12.75 },
  { labels: [], credits: undefined },
  { labels: ["5h", "Week", "30d"], credits: 4 },
])(
  "reconciles reserved slots against reported windows $labels and credits $credits",
  async ({ labels, credits }) => {
    const slow = Promise.withResolvers<void>();
    const accountUsage = usageScope(async (profileId) => {
      if (profileId === pair.openai[1]) {
        await slow.promise;
      }
      return {
        updatedAt: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            windows: labels.map((label) => ({ label, usedPercent: 25 })),
            billing:
              credits === undefined ? [] : [{ type: "balance", amount: credits, unit: "credits" }],
          },
        ],
      };
    });
    const { container } = mount(orderedCard(pair), {
      ...props(),
      accountUsage,
    });
    const waiting = ".model-providers__usage-segment[aria-hidden=true]";
    await waitForSolid(() =>
      expect(container.querySelectorAll(".model-providers__credit > :empty")).toHaveLength(1),
    );
    // No returned account still looks pending, even if it omitted a common window entirely.
    for (const slot of container.querySelectorAll(".model-providers__usage-track")) {
      expect(slot.firstElementChild?.matches(waiting)).toBe(false);
    }
    expect(container.querySelectorAll(waiting)).toHaveLength(
      new Set(["5h", "Week", ...labels]).size,
    );
    slow.resolve();
    await waitForSolid(() =>
      expect(
        [...container.querySelectorAll(".model-providers__credit > span[aria-hidden=true]")].map(
          (el) => el.textContent,
        ),
      ).toEqual(Array(2).fill(credits === undefined ? "—" : String(Math.round(credits)))),
    );
    expect(
      [...container.querySelectorAll(".model-providers__usage-window[role=group]")].map(
        (row) => row.ariaLabel,
      ),
    ).toEqual([...labels, "Credits"]);
    expect(container.querySelector(".model-providers__usage-segment[aria-hidden=true]")).toBeNull();
  },
);

const pro = { provider: "openai", displayName: "OpenAI", plan: "Pro", windows: [] };

it("keeps same-email sign-ins visible and reads Codex quota only for the subscription", async () => {
  const email = "same@example.test";
  const sub = makeProfile("openai:codex", {
    email,
    authRequirement: "subscription",
    displayName: "Codex login",
  });
  const app = makeProfile("openai:app", {
    email,
    authRequirement: "api-key",
    displayName: "Sign in with ChatGPT",
  });
  const readUsage = vi.fn((_id: string) => ({
    updatedAt: 1,
    providers: [{ ...pro, windows: [{ label: "Week", usedPercent: 100 }] }],
  }));
  const { container } = mount(
    orderedCard({ openai: [app.profileId, sub.profileId] }, { profiles: [app, sub] }),
    { ...props(), accountUsage: usageScope(readUsage) },
  );
  await waitForSolid(() => expectContent(container, ["Pro"]));
  expect(readUsage).toHaveBeenCalledExactlyOnceWith(sub.profileId);
  expectContent(
    rowFor(container, app.profileId),
    [email, "Sign in with ChatGPT", "Responses API · No Codex quota"],
    ["Pro", "100%", "Reset credits"],
  );
  expectContent(rowFor(container, sub.profileId), [email, "Codex login", "Pro"]);
});

it("moves credentials across collapsed subscriptions and keeps credit and recovery on the right account", async () => {
  const healthy = makeProfile("openai:other", { email: "other@example.com" });
  const key = makeProfile("openai:key", { type: "api_key", status: "static" });
  const app = makeProfile("openai:app", { authRequirement: "api-key" });
  const profiles = [failed, key, app, healthy];
  const onSignInAgain = vi.fn(),
    onRequestLogout = vi.fn(),
    onProfileOrderChange = vi.fn();
  const accountUsage = usageScope((id) => {
    const partial = id === failed.profileId;
    return {
      updatedAt: 1,
      providers: [
        {
          ...pro,
          error: partial ? "Partial reading" : undefined,
          billing: partial
            ? [{ type: "balance", amount: 0, unit: "credits" }]
            : [{ type: "spend", amount: 42, unit: "credits" }],
        },
      ],
    };
  });
  const ids = profiles.map((p) => p.profileId);
  const providerCard = orderedCard(
    { openai: ids },
    { profiles, logoutTargets: [{ provider: "openai", profileIds: [failed.profileId] }] },
  );
  const { container, update } = mount(providerCard, {
    ...props(),
    accountUsage,
    onRequestLogout,
    onProfileOrderChange,
    canSignInAgain: () => true,
    onSignInAgain,
  });
  await waitForSolid(() => {
    const credits = container.querySelectorAll(".model-providers__credit > span:nth-child(2)");
    expect([...credits].map((cell) => cell.textContent)).toEqual(["0", "—"]);
  });
  expect(container.textContent).not.toContain("No live usage data");
  const [a, k, r, b] = [failed.profileId, key.profileId, app.profileId, healthy.profileId] as const;
  const priorityFor = (id: string) =>
    rowFor(container, id).querySelector<HTMLSelectElement>("select");
  expect([k, r].map((id) => priorityFor(id)?.selectedOptions[0]?.textContent)).toEqual([
    "Priority 2",
    "Priority 3",
  ]);
  for (const [id, slot, expected] of [
    [k, 0, [k, a, r, b]],
    [k, 3, [a, r, b, k]],
    [r, 0, [r, a, k, b]],
  ] as const) {
    const priority = priorityFor(id)!;
    priority.selectedIndex = slot;
    priority.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onProfileOrderChange).toHaveBeenLastCalledWith("openai", "openai", expected);
  }
  expect(rowFor(container, failed.profileId)).toBeNull();
  const name = container.querySelector<HTMLButtonElement>(".model-providers__segment-name")!;
  expect(name.textContent).toContain("Sign-in expired");
  name.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(onProfileOrderChange).toHaveBeenLastCalledWith("openai", "openai", [b, k, r, a]);
  name.click();
  flush();
  const row = rowFor(container, failed.profileId);
  expectContent(container.querySelector("small[role=status]")!, ["Partial reading"]);
  expectAbsent(container, gripSelector);
  click(row, "[data-models-sign-in-again]");
  click(row, ".model-providers__profile-logout");
  expect(onSignInAgain).toHaveBeenCalledOnce();
  expect(onRequestLogout).toHaveBeenCalledWith(
    expect.objectContaining({ target: { provider: "openai", profileIds: [failed.profileId] } }),
  );
  expectContent(row, ["Pro"], ["0 credits", "Sign-in expired", "Partial reading"]);
  expect(rowFor(container, healthy.profileId)).toBeNull();
  update({ ...providerCard, profileOrders: { openai: [...ids, "openai:unlisted"] } });
  expectAbsent(container, "select", "[data-movable]", '[data-profile-id="openai:unlisted"]');
});

it("keeps a reported reset count passive without a verified member, offer, journal or capability", async () => {
  const valid = {
    availableCount: 2,
    creditId: "credit",
    accountBinding: "binding",
    accountLabel: "Studio",
    workspaceId: "workspace",
    memberId: "member",
  };
  const balances: Record<string, ResetCreditBalance> = {
    usable: valid,
    incomplete: { ...valid, memberId: undefined },
    countOnly: { ...valid, creditId: undefined },
    journalUnavailable: { ...valid, journalUnavailable: true },
    readOnly: { ...valid, readOnly: true },
    zero: { ...valid, availableCount: 0 },
    pending: {
      ...valid,
      availableCount: 0,
      creditId: undefined,
      pending: { creditId: "last", idempotencyKey: "11944201-c32b-407b-a140-967fc4bccbef" },
    },
  };
  const ids = Object.keys(balances);
  const providerCard = orderedCard({ openai: ids });
  const accountUsage = {
    ...usageScope((id) => ({ providers: [], resetCredits: balances[id] })),
    canConsume: () => true,
    registry: resetRegistryFor({}, "ws://test.invalid", "operator"),
  };
  const { container, update } = mount(providerCard, { ...props(), accountUsage });
  const resetCells = () => [
    ...container.querySelectorAll(
      '[role="group"][aria-label="Reset credits"] .model-providers__credit',
    ),
  ];
  await waitForSolid(() => expect(resetCells()).toHaveLength(ids.length));
  const reviewable = () =>
    ids.filter((_, i) => resetCells()[i]?.querySelector("[data-reset-credit-action]"));
  expect(reviewable()).toEqual(["usable"]); // Balances do not contain a retry button.
  const review = container.querySelector(
    ".model-providers__reset-status [data-reset-credit-action]",
  )!;
  const recovery = review.closest(".model-providers__reset-status")!;
  expect(recovery.querySelector("[role=status]")?.textContent).toContain("Reset pending");
  expect(review.textContent).toContain("Review reset");
  expect(recovery.querySelector('[role="status"] button')).toBeNull();
  update(providerCard, { ...props(), accountUsage: { ...accountUsage, canConsume: () => false } });
  expect(container.querySelector("[data-reset-credit-action]")).toBeNull();
  expect(resetCells()[0]?.textContent).toContain("2");
});

it("disables account recovery while busy or read-only and hides unavailable sign-in", () => {
  const providerCard = card({ profiles: [failed] });
  const viewProps = { ...props(), canSignInAgain: () => true, onSignInAgain: vi.fn() };
  const { container, update } = mount(providerCard, viewProps);
  const button = () => container.querySelector<HTMLButtonElement>("[data-models-sign-in-again]");
  expect(button()?.textContent).toBe("Sign in again");
  expect(button()?.getAttribute("aria-label")).toBe("Sign in again as failed@example.com");

  // One sign-in at a time, and only with write access.
  update(providerCard, { ...viewProps, loginBusy: true });
  expect(button()?.disabled).toBe(true);
  update(providerCard, { ...viewProps, canMutate: false, mutationBlockedReason: "Read-only" });
  expect(button()?.disabled).toBe(true);
  expect(button()?.title).toBe("Read-only");

  // A provider without a startable sign-in keeps the status but offers no dead button.
  update(providerCard, { ...viewProps, canSignInAgain: () => false });
  expect(button()).toBeNull();
  expect(text(rowFor(container, failed.profileId))).toContain("Sign-in expired");
});

it("starts the account's provider sign-in from its row", () => {
  const providerCard = card({ profiles: [failed] });
  const onConnect = vi.fn();
  const { container } = mountSolid(() => (
    <ProviderRow {...props({ onConnect, canConnect: () => true })} card={providerCard} />
  ));
  click(container, ".provider-row__summary");
  flush();
  click(rowFor(container, failed.profileId), "[data-models-sign-in-again]");
  expect(onConnect).toHaveBeenCalledWith(providerCard);
});
