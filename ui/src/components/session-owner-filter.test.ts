/* @vitest-environment jsdom */

import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { sessionsResult } from "../lib/sessions/session-capability.test-support.ts";
import type { SessionListSnapshot } from "../lib/sessions/session-capability.ts";
import { createApplicationGateway } from "../test-helpers/application-context-fixtures.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  loadStoredSidebarSessionOwnerFilter,
  storeSidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";
import { createSessionOwnerFilterQuery, SessionOwnerFilter } from "./session-owner-filter.ts";

beforeEach(() => vi.stubGlobal("localStorage", createStorageMock()));
afterEach(() => vi.unstubAllGlobals());

const gatewayUrl = "wss://one.example/ws";
const choice = (ownerId: string | null, involvingMe = false) => ({ ownerId, involvingMe });
const saved = (profile = "profile-ada") => loadStoredSidebarSessionOwnerFilter(gatewayUrl, profile);

function fixture(snapshot: Partial<ApplicationGatewaySnapshot> = {}) {
  const { gateway } = createApplicationGateway();
  Object.assign(gateway.snapshot, {
    phase: "connected",
    assistantAgentId: "main",
    sessionKey: "agent:main:main",
    selfUser: { id: "profile-ada" },
    ...snapshot,
  });
  gateway.connection.gatewayUrl = gatewayUrl;
  let invalidate = () => {};
  const filter = new SessionOwnerFilter(
    () => gateway,
    () => invalidate(),
  );
  const host = {
    isConnected: false,
    sidebarSessionOwnerFilter: () => {
      const { ownerId, involvingMe } = filter.read();
      return { ownerId, involvingMe };
    },
    sessionData: {
      resetSessionList: vi.fn(),
      synchronizeSessionScope: vi.fn(),
      refreshSessionCatalogs: vi.fn(() => Promise.resolve()),
      refreshSidebarSessions: vi.fn(() => Promise.resolve()),
      scheduleSidebarSessions: vi.fn(() => Promise.resolve()),
    },
  };
  let mounted: ReturnType<typeof mountSolid> | undefined;
  const connect = () => {
    host.isConnected = false;
    mounted = mountSolid(() => {
      const [revision, setRevision] = createSignal(0);
      invalidate = () => setRevision((value) => value + 1);
      createSessionOwnerFilterQuery(filter, () => {
        revision();
        return host;
      });
      return null;
    });
    host.isConnected = true;
  };
  const disconnect = () => {
    host.isConnected = false;
    mounted?.unmount();
  };
  const update = (patch: Partial<ApplicationGatewaySnapshot> = {}, url?: string) => {
    Object.assign(gateway.snapshot, patch);
    if (url) {
      gateway.connection.gatewayUrl = url;
    }
    invalidate();
    flush();
  };
  connect();
  const setFacet = (value: SessionListSnapshot) => {
    filter.observeOwnerFacet("main", value.result?.owners);
    update();
  };
  return { host, filter, connect, disconnect, gateway, update, facet: setFacet };
}
function ownerFacet(id: string): SessionListSnapshot {
  const result = { ...sessionsResult([], 1), owners: [{ type: "human" as const, id }] };
  return { result, loading: false, error: null, agentId: "main", readSucceeded: true };
}

type Host = ReturnType<typeof fixture>["host"];
function expectOwner(host: Host, ownerId: string | null, involvingMe = false) {
  expect(host.sidebarSessionOwnerFilter()).toEqual(choice(ownerId, involvingMe));
}

function expectReads(host: ReturnType<typeof fixture>["host"], scheduled: number, refreshed = 0) {
  expect(host.sessionData.scheduleSidebarSessions).toHaveBeenCalledTimes(scheduled);
  expect(host.sessionData.refreshSidebarSessions).toHaveBeenCalledTimes(refreshed);
}

describe("sidebar owner filter", () => {
  it("retains a known profile's filter while reconnect identity is unresolved", () => {
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("profile-ada"));
    const { gateway, host, update } = fixture();
    update();
    for (const phase of ["reconnecting", "connected"] as const) {
      update({ phase, selfUser: undefined });
      expectOwner(host, "profile-ada");
      expect(host.sessionData.scheduleSidebarSessions).toHaveBeenCalledOnce();
      expect(host.sessionData.resetSessionList).not.toHaveBeenCalled();
    }
    update({ selfUser: null });
    expectOwner(host, null);

    update({ selfUser: { id: "profile-ada" } });
    Object.assign(gateway, { connectionRevision: 1 });
    update({ selfUser: undefined }, "wss://two.example/ws");
    expectOwner(host, null);
  });

  it("honors an explicit choice while a team profile is unresolved without changing the returning profile's preference", () => {
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("profile-ada"));
    const { gateway, filter, update, host } = fixture({ selfUser: undefined });
    const hello = {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: ["operator.read"] },
      policy: { hasMultipleSessionSharingIdentities: true },
    } satisfies NonNullable<ApplicationGatewaySnapshot["hello"]>;
    update({ hello });
    expect(filter.awaitingProfile).toBe(true);
    filter.set(null);
    expect(filter.awaitingProfile).toBe(false);
    expectOwner(host, null);
    expect(saved()).toEqual(choice("profile-ada"));
    update({ hello: { ...hello, features: { methods: ["sessions.catalog.list"] } } });
    expect(filter.awaitingProfile).toBe(false);
    Object.assign(gateway, { connectionRevision: gateway.connectionRevision + 1 });
    update({ hello: { ...hello } });
    expect(filter.awaitingProfile).toBe(true);
    update({ selfUser: { id: "profile-ada" } });
    expect(filter.awaitingProfile).toBe(false);
    expectOwner(host, "profile-ada");
  });

  it("filters to the boot record's profile for this account until users.self resolves", () => {
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("profile-ada"));
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-bo", choice("profile-bo"));
    const scope = gatewayCredentialScope(gatewayUrl);
    const rememberProfile = (profileId: string | null) =>
      localStorage.setItem(
        `openclaw.control.bootRecord.v1:${scope}`,
        JSON.stringify(makeBootRecord(scope, { recoveryScope: "scope-ada", profileId })),
      );
    const hello = {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: ["operator.read"] },
      policy: { hasMultipleSessionSharingIdentities: true },
    } satisfies NonNullable<ApplicationGatewaySnapshot["hello"]>;
    const page = (recoveryScope: string) =>
      fixture({ hello: { ...hello, auth: { ...hello.auth, recoveryScope } }, selfUser: undefined });
    rememberProfile("profile-ada");

    const returning = page("scope-ada");
    expect(returning.filter.awaitingProfile).toBe(false);
    expectOwner(returning.host, "profile-ada");
    // A transport drop before users.self answers keeps the remembered profile.
    returning.update({ phase: "reconnecting" });
    expectOwner(returning.host, "profile-ada");
    returning.update({ phase: "connected" });
    returning.filter.set(null);
    expectOwner(returning.host, null);
    expect(saved()).toEqual(choice("profile-ada"));
    // A different resolved person replaces the remembered profile and its rows.
    returning.update({ selfUser: { id: "profile-bo" } });
    expectOwner(returning.host, "profile-bo");
    returning.disconnect();

    // A profileless answer outlives a later reconnect hello; the stale profile does not return.
    const profileless = page("scope-ada");
    expectOwner(profileless.host, "profile-ada");
    profileless.update({ selfUser: null });
    rememberProfile(null);
    profileless.update({ selfUser: undefined });
    expect(profileless.filter.selfUserId).toBeUndefined();
    expect(profileless.filter.awaitingProfile).toBe(true);
    profileless.disconnect();
    rememberProfile("profile-ada");

    // Another account, or one last identified as profileless, has nothing to remember.
    const otherAccount = page("scope-cy");
    expect(otherAccount.filter.awaitingProfile).toBe(true);
    expectOwner(otherAccount.host, null);
    otherAccount.update({ phase: "reconnecting" });
    expect(otherAccount.filter.awaitingProfile).toBe(true);
    otherAccount.update({ phase: "connected", selfUser: null });
    expect(otherAccount.filter.awaitingProfile).toBe(false);
    otherAccount.disconnect();
    rememberProfile(null);
    expect(page("scope-ada").filter.awaitingProfile).toBe(true);
  });

  it("keeps a choice made before the first identification once the profile resolves", () => {
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("profile-ada"));
    const hello = {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: ["operator.read"] },
      policy: { hasMultipleSessionSharingIdentities: true },
    } satisfies NonNullable<ApplicationGatewaySnapshot["hello"]>;
    const { filter, update, host } = fixture({ hello, selfUser: undefined });
    filter.set("profile-sam");
    update({ selfUser: { id: "profile-ada" } });
    expectOwner(host, "profile-sam");
    expect(saved()).toEqual(choice("profile-ada"));
  });

  it.each(["no query change", "replacement profile", "disconnected host"])(
    "does not carry explicit intent into later automatic work after %s",
    (retirement) => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("profile-ada"));
      storeSidebarSessionOwnerFilter(gatewayUrl, "replacement-profile", choice(null, true));
      const { connect, disconnect, filter, host, update } = fixture();
      update();
      filter.set(filter.read().ownerId, filter.read().involvingMe);
      if (retirement === "no query change") {
        update();
      } else if (retirement === "disconnected host") {
        disconnect();
        connect();
      }
      update({ selfUser: { id: "replacement-profile" } });
      expectReads(host, 2);
      expectOwner(host, null, true);
    },
  );

  it.each([choice("owner-bob"), choice(null, true), choice(null)])(
    "restores $ownerId/$involvingMe before initial subscription without another read",
    (savedFilter) => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", savedFilter);
      const { filter, host, update } = fixture();
      expect(filter.read()).toMatchObject(savedFilter);
      update();
      update();
      expectReads(host, 1);
      expect(saved()).toEqual(savedFilter);
      expect(fixture().host.sidebarSessionOwnerFilter()).toEqual(savedFilter);
    },
  );

  describe("guest default", () => {
    const auth = (scopes: string[], sessionCap?: "view" | "write") =>
      ({
        hello: { auth: { role: "operator", scopes, sessionCap } },
      }) as unknown as Partial<ApplicationGatewaySnapshot>;
    const guest = auth(["operator.sessions.write"], "view");

    it("starts a guest without a saved choice on Involving me, then keeps their later choice", () => {
      const { filter, host, update } = fixture(guest);
      update();
      expectOwner(host, null, true);
      expect(localStorage.length).toBe(0);
      filter.set("profile-ada");
      expect(fixture(guest).host.sidebarSessionOwnerFilter()).toEqual(choice("profile-ada"));
    });

    it.each([choice("profile-ada"), choice("owner-bob"), choice(null)])(
      "keeps a guest's saved $ownerId choice",
      (savedFilter) => {
        storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", savedFilter);
        expect(fixture(guest).host.sidebarSessionOwnerFilter()).toEqual(savedFilter);
      },
    );

    it.each([
      ["team member", auth(["operator.read", "operator.write"], "view")],
      ["write role", auth(["operator.sessions.write"], "write")],
      ["admin operator", auth(["operator.admin"])],
      ["legacy hello", {}],
    ])("starts on All owners: %s", (_label, snapshot) => {
      expect(fixture(snapshot).host.sidebarSessionOwnerFilter()).toEqual(choice(null));
    });
  });

  describe("authenticated person-timeline admission", () => {
    const hello = (viewerId?: string | null, sessionCap = "view") =>
      ({
        auth: {
          role: "operator",
          scopes: ["operator.sessions.write"],
          roleAllowsAdmin: false,
          sessionCap,
          ...(viewerId !== undefined ? { profileActivityViewerId: viewerId } : {}),
        },
      }) as NonNullable<ApplicationGatewaySnapshot["hello"]>;

    it.each(["write", "suggest", "view", "invited", "none"])(
      "admits a restored owner before a %s role's first query",
      (sessionCap) => {
        storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("owner-bob"));
        const { host, update } = fixture({ hello: hello("profile-ada", sessionCap) });
        expectOwner(host, "owner-bob");
        update();
        expectReads(host, 1);
        expect(saved()).toEqual(choice("owner-bob"));
      },
    );

    it("keeps a saved choice when a delivered hello has no auth projection", () => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("owner-bob"));
      const { filter, host, update } = fixture({
        // Shipped hellos without auth remain review-only; absence grants no viewer authority.
        hello: { type: "hello-ok", protocol: 4 } as NonNullable<
          ApplicationGatewaySnapshot["hello"]
        >,
      });
      update();
      expectOwner(host, "owner-bob");
      expect(filter.selfUserId).toBe("profile-ada");
      expect(saved()).toEqual(choice("owner-bob"));
    });

    it.each([false, true])(
      "retires prior intent and facets when an equal choice changes profile (new hello=%s)",
      (replaceHello) => {
        storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice(null));
        storeSidebarSessionOwnerFilter(gatewayUrl, "profile-bob", choice(null));
        const { filter, gateway } = fixture({ hello: hello() });
        const previous = filter.read();
        filter.observeOwnerFacet("main", [{ type: "human", id: "owner-foreign" }]);
        filter.set(null);
        expect(filter.hasMultipleOwners("main")).toBe(true);
        gateway.snapshot.selfUser = { id: "profile-bob" };
        if (replaceHello) {
          gateway.snapshot.hello = hello();
        }
        expect(filter.read()).toMatchObject(choice(null));
        expect(filter.read().scope).not.toBe(previous.scope);
        expect(filter.takeUserIntent()).toBe(false);
        expect(filter.hasMultipleOwners("main")).toBe(false);
        expect(saved("profile-ada")).toEqual(choice(null));
        expect(saved("profile-bob")).toEqual(choice(null));
      },
    );

    it("keeps a broad role's foreign choice despite a reduced socket grant", () => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("owner-bob"));
      const { host, update } = fixture({ hello: hello() });
      update();
      expectOwner(host, "owner-bob");
      expect(saved()).toEqual(choice("owner-bob"));
    });

    it("keeps the selected owner across a reduced-authority hello and read errors", () => {
      const { filter, host, update, facet } = fixture({ hello: hello() });
      update();
      filter.set("owner-bob");
      update();
      update({ hello: hello("profile-ada") });
      expectOwner(host, "owner-bob");
      expect(saved()).toEqual(choice("owner-bob"));
      filter.set("owner-bob");
      update();
      facet({ ...ownerFacet("profile-ada"), error: "Other people's activity is private." });
      expectOwner(host, "owner-bob");
      expect(saved()).toEqual(choice("owner-bob"));
    });

    it("binds replacement admission to the hello identity while old display identity is retained", () => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("owner-before"));
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-bob", choice("owner-foreign"));
      const { filter, host, update } = fixture({ hello: hello() });
      update();
      update({ phase: "reconnecting", selfUser: undefined });
      expectOwner(host, "owner-before");
      update({ phase: "connected", selfUser: undefined, hello: hello("profile-bob") });
      expectOwner(host, "owner-foreign");
      expect(filter.selfUserId).toBe("profile-bob");
      expect(saved("profile-ada")).toEqual(choice("owner-before"));
      expect(saved("profile-bob")).toEqual(choice("owner-foreign"));
    });

    it("does not overwrite a retained profile preference for an unidentified restricted hello", () => {
      storeSidebarSessionOwnerFilter(gatewayUrl, "profile-ada", choice("owner-before"));
      const { filter, host, update } = fixture({ hello: hello() });
      update();
      update({ phase: "connected", selfUser: undefined, hello: hello(null) });
      expectOwner(host, null);
      expect(filter.selfUserId).toBeUndefined();
      expect(saved()).toEqual(choice("owner-before"));
    });
  });

  it("keeps profiles and gateways isolated, including a temporarily unavailable identity", () => {
    const { filter, update, host } = fixture();
    update();
    filter.set("owner-ada");
    update();
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-bob", choice(null, true));
    update({ selfUser: null });
    expectOwner(host, null);
    update({ selfUser: { id: "profile-bob" } });
    expectOwner(host, null, true);
    update({}, "wss://two.example/ws");
    expectOwner(host, null);
    filter.set("owner-two");
    update();
    update({ selfUser: { id: "profile-ada" } }, gatewayUrl);
    expect(filter.read().ownerId).toBe("owner-ada");
    expect(saved("profile-bob")).toEqual(choice(null, true));
  });

  it("waits for the replacement profile's query before validating its saved owner", async () => {
    const { filter, host, update, facet } = fixture();
    update();
    facet(ownerFacet("owner-ada"));
    storeSidebarSessionOwnerFilter(gatewayUrl, "profile-bob", choice("owner-bob"));
    const pending = createDeferred();
    host.sessionData.scheduleSidebarSessions.mockReturnValueOnce(pending.promise);
    update({ selfUser: { id: "profile-bob" } });
    facet(ownerFacet("owner-ada"));
    expect(filter.read().ownerId).toBe("owner-bob");
    expectReads(host, 2);
    facet(ownerFacet("owner-bob"));
    pending.resolve();
    await pending.promise;
    update();
    expect(filter.read().ownerId).toBe("owner-bob");
    expectReads(host, 2);
  });

  it("keeps an absent owner selected when the readable session facet becomes empty", async () => {
    const { filter, host, update, facet } = fixture();
    filter.set("owner-bob");
    update();
    await Promise.resolve();
    for (const patch of [
      { loading: true },
      { startupPending: true },
      { error: "offline" },
      { readSucceeded: false },
      { result: sessionsResult([], 1) },
    ]) {
      facet({ ...ownerFacet("profile-ada"), ...patch });
      expect(filter.read().ownerId).toBe("owner-bob");
    }
    facet(ownerFacet("owner-bob"));
    expect(filter.read().ownerId).toBe("owner-bob");
    facet(ownerFacet("profile-ada"));
    expect(filter.read().ownerId).toBe("owner-bob");
    expect(saved()).toEqual(choice("owner-bob"));
    update();
    expectReads(host, 0, 1);
  });
});
