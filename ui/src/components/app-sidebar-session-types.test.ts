/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restorePropertyDescriptor } from "../test-helpers/property-descriptor.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  loadStoredCollapsedSessionSections,
  loadStoredHiddenSessionCatalogIds,
  loadStoredSidebarSessionSortMode,
  loadStoredSidebarSessionStatusFilter,
  loadStoredSidebarSessionOwnerFilter,
  loadStoredSidebarSessionsShowSourceIcons,
  loadStoredSidebarSessionsShowPreview,
  setStoredSessionCatalogHidden,
  storeSidebarSessionSortMode,
  storeSidebarSessionStatusFilter,
  storeSidebarSessionOwnerFilter,
  storeSidebarSessionsShowSourceIcons,
  storeSidebarSessionsShowPreview,
} from "./app-sidebar-session-types.ts";

let originalLocalStorage: PropertyDescriptor | undefined;
const gateway = "wss://one.example/ws";
const ownerFilter = (ownerId: string | null, involvingMe = false) => ({ ownerId, involvingMe });
const loadOwner = (user = "profile-ada", url = gateway) =>
  loadStoredSidebarSessionOwnerFilter(url, user);
const storeOwner = (ownerId: string | null, involvingMe = false, user = "profile-ada") =>
  storeSidebarSessionOwnerFilter(gateway, user, ownerFilter(ownerId, involvingMe));

beforeEach(() => {
  originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: createStorageMock(),
  });
});

afterEach(() => {
  restorePropertyDescriptor(globalThis, "localStorage", originalLocalStorage);
});

describe("sidebar session preferences", () => {
  it("defaults unknown stored values to active", () => {
    expect(loadStoredSidebarSessionStatusFilter()).toBe("active");
    localStorage.setItem("openclaw:sidebar:sessions:status-filter", "unexpected");
    expect(loadStoredSidebarSessionStatusFilter()).toBe("active");
  });

  it.each(["snoozed", "archived", "all"] as const)("stores the %s filter", (filter) => {
    storeSidebarSessionStatusFilter(filter);
    expect(loadStoredSidebarSessionStatusFilter()).toBe(filter);
  });

  it("isolates owner and involving-me filters by gateway and authenticated user", () => {
    storeOwner("profile-bob");
    storeOwner(null, true, "profile-grace");
    expect(loadOwner()).toEqual(ownerFilter("profile-bob"));
    expect(loadOwner("profile-grace")).toEqual(ownerFilter(null, true));
    expect(loadOwner("profile-ada", "wss://two.example/ws")).toEqual(ownerFilter(null));
  });

  it("stores an explicit all-owner choice and rejects malformed stored values", () => {
    storeOwner("profile-bob");
    const key = localStorage.key(0);
    expect(key).not.toBeNull();
    localStorage.setItem(key ?? "", "owner:");
    expect(loadOwner()).toEqual(ownerFilter(null));
    storeOwner(null);
    expect(loadOwner()).toEqual(ownerFilter(null));
    expect(localStorage.getItem(key ?? "")).toBe("all");
  });

  it("keeps rendering when browser storage rejects access", () => {
    localStorage.getItem = () => {
      throw new Error("storage disabled");
    };
    localStorage.setItem = () => {
      throw new Error("storage disabled");
    };

    expect(loadOwner()).toEqual(ownerFilter(null));
    expect(() => storeOwner(null, true)).not.toThrow();
  });

  it.each([null, "", "unexpected"])("defaults missing or invalid sort %s to updated", (stored) => {
    if (stored !== null) {
      localStorage.setItem("openclaw:sidebar:sessions:sort-mode", stored);
    }
    expect(loadStoredSidebarSessionSortMode()).toBe("updated");
  });

  it.each([
    ["created", undefined, "created"],
    ["updated", undefined, "updated"],
    ["people", true, "people"],
    ["people", false, "created"],
  ] as const)("persists %s with people capability %s as %s", (mode, capability, expected) => {
    expect(storeSidebarSessionSortMode(mode, capability)).toBe(expected);
    expect(loadStoredSidebarSessionSortMode()).toBe(expected);
  });

  it("defaults Coding to compact while Online remains expanded", () => {
    expect([...loadStoredCollapsedSessionSections()]).toEqual(["work"]);
  });

  it.each([
    ["show-preview", loadStoredSidebarSessionsShowPreview, storeSidebarSessionsShowPreview],
    [
      "show-source-icons",
      loadStoredSidebarSessionsShowSourceIcons,
      storeSidebarSessionsShowSourceIcons,
    ],
  ] as const)("requires explicit opt-in for %s", (key, read, store) => {
    expect(read()).toBe(false);
    localStorage.setItem(`openclaw:sidebar:sessions:${key}`, "1");
    expect(read()).toBe(false);
    store(true);
    expect(read()).toBe(true);
    store(false);
    expect(read()).toBe(false);
  });

  it("round-trips catalog ids and reverses one hide at a time", () => {
    setStoredSessionCatalogHidden("codex", true);
    setStoredSessionCatalogHidden("claude", true);
    expect([...loadStoredHiddenSessionCatalogIds()]).toEqual(["codex", "claude"]);

    setStoredSessionCatalogHidden("codex", false);
    expect([...loadStoredHiddenSessionCatalogIds()]).toEqual(["claude"]);
  });

  it.each(["not-json", JSON.stringify({ catalog: "codex" })])(
    "treats malformed storage as empty: %s",
    (stored) => {
      localStorage.setItem("openclaw:sidebar:sessions:hidden-catalogs", stored);
      expect(loadStoredHiddenSessionCatalogIds().size).toBe(0);
    },
  );
});
