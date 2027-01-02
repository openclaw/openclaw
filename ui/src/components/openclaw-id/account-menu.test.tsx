/* @vitest-environment jsdom */
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createGatewayHarness, flushMicrotasks } from "../../app/overlays-access.test-support.ts";
import * as clipboard from "../../lib/clipboard.ts";
import { openClawIdAccount, signOutOfOpenClawId } from "../../lib/openclaw-id/account.ts";
import { OPENCLAW_ID_CALLBACK_KEY_PREFIX } from "../../lib/openclaw-id/callback-contract.ts";
import {
  beginOpenClawIdDeviceSignIn,
  finishOpenClawIdDeviceSignIn,
} from "../../lib/openclaw-id/device-sign-in.ts";
import type { OpenClawIdPublication, OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import "../../lib/toast-host.tsx";
import { disposeSidebarContextLifecycles } from "../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { Menu, type MenuEntry, type MenuItem } from "../solid/menu.tsx";
import {
  openClawIdMenuEntries,
  openClawIdMenuIdentity,
  openClawIdSignOutEntries,
  selectOpenClawIdMenuValue,
} from "./account-menu.tsx";
import { OpenClawIdIdentityMenu } from "./identity-menu.tsx";

// mock-isolation: the confirmation dialog is answered directly so menu actions run without a modal.
vi.mock("../confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));

function status(overrides: Partial<OpenClawIdStatusResult> = {}): OpenClawIdStatusResult {
  return {
    status: { state: "on" },
    link: { linked: false },
    channel: "local_operator",
    remoteAccessSetup:
      (overrides.channel === undefined ? "local_operator" : overrides.channel) === "local_operator"
        ? "local"
        : null,
    accountSignIn: "popup",
    owner: true,
    connection: { kind: "local" },
    ownerDeviceCount: 2,
    services: {
      issuerUrl: "https://issuer.example.test",
      discoveryUrl: "https://discovery.example.test",
      loaderDomain: "claws.example.test",
      clientId: "control-ui",
    },
    ...overrides,
  };
}

function menu(
  current: OpenClawIdStatusResult | null,
  publication?: OpenClawIdPublication,
  canManageDevices = false,
) {
  return createRoot((dispose) => {
    const flatten = (items: readonly MenuEntry[]): MenuEntry[] =>
      items.flatMap((item) => (item.kind === "group" ? flatten(item.items) : [item]));
    const entries = flatten([
      ...openClawIdMenuEntries(current, publication, undefined, canManageDevices),
      ...openClawIdSignOutEntries(current),
    ]);
    const rows = entries.filter((entry): entry is MenuItem => !("kind" in entry));
    const text = entries
      .map((entry) => ("content" in entry ? (entry.content as HTMLElement)?.textContent : ""))
      .join(" ");
    const result = { labels: rows.map((entry) => entry.label), rows, text };
    dispose();
    return result;
  });
}

const linked = { linked: true, hostname: "studio-e61zr.crabd.xyz" };
const account = {
  sub: "never-display-this-id",
  email: "owner@example.test",
  name: "Owner",
  exp: 4_102_444_800,
};

async function signIn(current: OpenClawIdStatusResult) {
  const popup = { location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  const request = vi.fn(async (_method: string, params: Record<string, unknown>) =>
    params.action === "account_begin"
      ? { authorizationUrl: "https://issuer.example.test/authorize", state: "s1" }
      : { account, idToken: "test-token" },
  );
  selectOpenClawIdMenuValue("openclaw-id:sign-in", {
    status: current,
    client: { request } as unknown as GatewayBrowserClient,
    basePath: "",
  });
  await vi.waitFor(() => expect(popup.location.href).toContain("issuer.example.test"));
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: `${OPENCLAW_ID_CALLBACK_KEY_PREFIX}s1`,
      newValue: JSON.stringify({ state: "s1", code: "test-code", error: null }),
    }),
  );
  await vi.waitFor(() => expect(menu(current).labels).toContain("Sign out of OpenClaw ID"));
  return request;
}

describe("approved OpenClaw ID account menu", () => {
  beforeEach(() => {
    vi.mocked(showConfirmDialog).mockReset().mockResolvedValue(true);
    const matchMedia = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const media = matchMedia(query);
      Object.defineProperty(media, "matches", {
        value: query === "(prefers-reduced-motion: reduce)",
      });
      return media;
    });
  });

  afterEach(() => {
    cleanupSolid();
    disposeSidebarContextLifecycles();
    signOutOfOpenClawId();
    flush();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["local_operator", true, true, true],
    ["local_operator", true, false, false],
    ["local_operator", false, true, true],
    ["local_operator", false, false, false],
    ["tunnel", true, true, false],
    [null, true, true, false],
  ] as const)(
    "shows reset only for a local v2 claw (channel %s, linked %s, v2 %s)",
    (channel, isLinked, v2, visible) => {
      const current = status({ channel, link: { ...linked, linked: isLinked } });
      expect(menu(current, undefined, v2).labels.includes("Reset remote access")).toBe(visible);
    },
  );

  it("opens only the account confirmation for v2 unlink, and only locally", () => {
    const accountUnlinkUrl = "https://claws.example.test/?unlink=example";
    const local = status({ link: { ...linked, version: 2, accountUnlinkUrl } });
    const remote = { ...local, channel: "tunnel" as const };
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const request = vi.fn();
    const client = createTestGatewayClient(request);
    expect(menu(local, undefined, true).labels).toContain("Unlink from OpenClaw ID");
    expect(menu(remote, undefined, true).labels).not.toContain("Unlink from OpenClaw ID");
    selectOpenClawIdMenuValue("openclaw-id:unlink", { status: remote, client, basePath: "" });
    expect(open).not.toHaveBeenCalled();
    selectOpenClawIdMenuValue("openclaw-id:unlink", { status: local, client, basePath: "" });
    expect(open).toHaveBeenCalledWith(accountUnlinkUrl, "_blank", "noopener,noreferrer");
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [2, 2],
    [undefined, 1],
  ] as const)(
    "rereads link status on People changes only for a v2 link (version %s)",
    async (version, reads) => {
      const current = status({ link: { ...linked, ...(version ? { version } : {}) } });
      const request = vi.fn(async (method: string) => {
        if (method === "openclawId.status") {
          return current;
        }
        return { link: current.link };
      });
      const h = createGatewayHarness(createTestGatewayClient(request));
      const context = createContext(h.gateway, createSessions("main", []));
      mountSolid(
        () => (
          <OpenClawIdIdentityMenu
            position={{ x: 0, bottom: 400, width: 280 }}
            nativeGatewaySnapshot={null}
            basePath=""
            gatewayVersion={null}
            updateAvailable={false}
            canRetryConnection={false}
            themeMode="system"
            triggerWidth={280}
            onClose={() => {}}
            onNavigate={() => {}}
          />
        ),
        { wrapper: createSolidApplicationContextProvider(context).wrapper },
      );
      const statusReads = () =>
        request.mock.calls.filter(([method]) => method === "openclawId.status").length;
      await waitForSolid(() => expect(statusReads()).toBe(1));
      await request.mock.results[0]?.value;
      await flushMicrotasks();
      flush();
      h.emitEvent("openclawId.people.changed", {});
      flush();
      await waitForSolid(() => expect(statusReads()).toBe(reads));
    },
  );

  it("offers reset to a signed-in local v2 operator instead of legacy key operations", async () => {
    const current = status({
      link: {
        ...linked,
        version: 2,
        accountUnlinkUrl: "https://claws.example.test/?unlink=example",
      },
    });
    await signIn(current);
    const { labels } = menu(current, undefined, true);
    expect(labels).toContain("Unlink from OpenClaw ID");
    expect(labels).not.toContain("Signed-in devices");
    expect(labels).toContain("Reset remote access");
    expect(labels).not.toContain("Move to new keys");
  });

  it("offers approval without a legacy link or local sign-in, including beside reset", async () => {
    const local = status();
    const tunnel = status({ channel: "tunnel", owner: false, connection: { kind: "none" } });
    const approve = "Approve another device";
    expect(menu(local, undefined, true).labels).toContain(approve);
    expect(menu(tunnel, undefined, true).labels).toEqual([approve]);
    expect(menu(tunnel).labels).not.toContain(approve);
    await signIn(local);
    expect(menu(local, undefined, true).labels).toEqual([
      approve,
      "Reset remote access",
      "Sign out of OpenClaw ID",
    ]);
  });

  it.each([
    { retirement: "client", code: "needs_link_code", label: "Publish", remedy: "Publish new keys" },
    {
      retirement: "revision",
      code: "binding_superseded",
      label: "Newer keys",
      remedy: "Move to new keys",
    },
  ])(
    "keeps $code on a rejected refresh and discards it on $retirement retirement",
    async ({ retirement, code, label, remedy }) => {
      const current = status({ link: { ...linked, rootPub: "fixture-root" } });
      await signIn(current);
      const pending = Promise.withResolvers<OpenClawIdPublication>();
      let publication: OpenClawIdPublication | Promise<OpenClawIdPublication> = {
        state: "failed",
        code,
        message: "publication failed",
      };
      const request = vi.fn(async (method: string) => {
        if (method === "openclawId.status") {
          return current;
        }
        if (method === "openclawId.people") {
          return { link: { ...linked, publication: await publication } };
        }
        throw new Error(`Unexpected request: ${method}`);
      });
      const client = createTestGatewayClient(request);
      const h = createGatewayHarness(client);
      const context = createContext(h.gateway, createSessions("main", []));
      const stopEvents = vi.fn();
      const subscribeEvents = h.gateway.subscribeEvents.bind(h.gateway);
      vi.spyOn(h.gateway, "subscribeEvents").mockImplementation((listener) => {
        const stop = subscribeEvents(listener);
        return () => {
          stopEvents();
          return stop();
        };
      });
      const onClose = vi.fn();
      const view = mountSolid(
        () => (
          <OpenClawIdIdentityMenu
            position={{ x: 0, bottom: 400, width: 280 }}
            nativeGatewaySnapshot={null}
            basePath=""
            gatewayVersion={null}
            updateAvailable={false}
            canRetryConnection={false}
            themeMode="system"
            triggerWidth={280}
            onClose={onClose}
            onNavigate={() => {}}
          />
        ),
        { wrapper: createSolidApplicationContextProvider(context).wrapper },
      );
      const warning = () => view.container.querySelector('[data-attention="true"]');
      await waitForSolid(() => expect(warning()?.textContent).toContain(label));
      const menuElement = view.container.querySelector(".sidebar-identity-menu");
      await waitForSolid(() => expect(menuElement?.getAttribute("data-phase")).toBe("open"));
      h.emitEvent("sessions.changed", {});
      flush();
      expect(request.mock.calls.filter(([method]) => method === "openclawId.people")).toHaveLength(
        1,
      );
      publication = pending.promise;
      h.emitEvent("openclawId.people.changed", {});
      await waitForSolid(() =>
        expect(
          request.mock.calls.filter(([method]) => method === "openclawId.people"),
        ).toHaveLength(2),
      );
      expect(warning()?.querySelector("span")?.style.color).toBe("var(--warn)");
      pending.reject(new Error("People unavailable"));
      await expect(request.mock.results.at(-1)?.value).rejects.toThrow("People unavailable");
      await flushMicrotasks();
      flush();
      expect(warning()?.textContent).toContain(label);
      expect(view.getByText(remedy)).toBeDefined();
      publication = { state: "published", ownerAccountId: "owner", snapshotSeq: 2 };
      h.emitEvent("openclawId.people.changed", {});
      await waitForSolid(() => expect(warning()).toBeNull());
      publication = { state: "failed", code: "binding_superseded", message: "superseded" };
      h.emitEvent("openclawId.people.changed", {});
      await waitForSolid(() => expect(warning()?.textContent).toContain("Newer keys"));
      expect(view.container.querySelector(".sidebar-identity-menu")).toBe(menuElement);
      expect(menuElement?.getAttribute("data-phase")).toBe("open");
      expect(onClose).not.toHaveBeenCalled();
      const retired = Promise.withResolvers<OpenClawIdPublication>();
      publication = retired.promise;
      h.emitEvent("openclawId.people.changed", {});
      await waitForSolid(() =>
        expect(
          request.mock.calls.filter(([method]) => method === "openclawId.people"),
        ).toHaveLength(5),
      );
      const replacement = vi.fn(async (method: string) => {
        if (method === "openclawId.status") {
          return current;
        }
        throw new Error("New owner's People unavailable");
      });
      const replacementClient = createTestGatewayClient(replacement);
      if (retirement === "client") {
        h.update({ client: replacementClient });
      } else {
        client.request = replacementClient.request.bind(replacementClient);
        h.gateway.connectionRevision++;
        h.update({});
      }
      await waitForSolid(() => expect(warning()).toBeNull());
      expect(stopEvents).toHaveBeenCalledOnce();
      retired.resolve({ state: "failed", code: "binding_superseded", message: "old owner" });
      await request.mock.results.at(-1)?.value;
      h.emitEvent("openclawId.people.changed", {});
      flush();
      expect(warning()).toBeNull();
      await waitForSolid(() => expect(replacement).toHaveBeenCalledWith("openclawId.people", {}));
      const replacementCalls = replacement.mock.calls.length;
      const nonOwner = vi.fn(async (method: string) =>
        method === "openclawId.reset"
          ? { state: "idle" }
          : { ...current, link: { linked: false }, owner: false },
      );
      h.update({ client: createTestGatewayClient(nonOwner) });
      await waitForSolid(() => expect(stopEvents).toHaveBeenCalledTimes(2));
      h.emitEvent("openclawId.people.changed", {});
      flush();
      expect(warning()).toBeNull();
      await waitForSolid(() =>
        expect(nonOwner).toHaveBeenCalledWith("openclawId.reset", { action: "status" }),
      );
      expect(nonOwner).toHaveBeenCalledWith("openclawId.status", {});
      const calls = request.mock.calls.length;
      view.unmount();
      expect(stopEvents).toHaveBeenCalledTimes(2);
      h.emitEvent("openclawId.people.changed", {});
      flush();
      expect(request).toHaveBeenCalledTimes(calls);
      expect(replacement).toHaveBeenCalledTimes(replacementCalls);
      expect(nonOwner).toHaveBeenCalledTimes(2);
    },
  );

  it("signs in over a personal sign-in with a device code and shows the account", async () => {
    vi.useFakeTimers();
    const personal = status({
      channel: null,
      accountSignIn: "device",
      owner: false,
      connection: { kind: "none" },
    });
    expect(openClawIdMenuIdentity(personal)).toBeNull();
    let polls = 0;
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      expect(method).toBe("openclawId.account");
      if (params.action === "device_begin") {
        return {
          state: "d1",
          userCode: "WDJB-MJHT",
          verificationUri: "https://issuer.example.test/device",
          verificationUriComplete: "https://issuer.example.test/device?user_code=WDJB-MJHT",
          expiresAt: Date.now() + 600_000,
          interval: 5,
        };
      }
      expect(params).toEqual({ action: "device_poll", state: "d1" });
      polls += 1;
      return polls < 2 ? { pending: true, interval: 5 } : { account, idToken: "device-token" };
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const started = await beginOpenClawIdDeviceSignIn(client);
    const finished = finishOpenClawIdDeviceSignIn({
      client,
      started,
      basePath: "",
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(polls).toBe(0);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(finished).resolves.toMatchObject({ signedIn: { email: "owner@example.test" } });
    expect(openClawIdAccount()?.idToken).toBe("device-token");
    expect(openClawIdMenuIdentity(personal)).toEqual({
      name: "Owner",
      detail: "owner@example.test · OpenClaw ID",
    });
    const signedIn = menu(personal);
    expect(signedIn.labels).toContain("Sign out of OpenClaw ID");
    expect(signedIn.labels).not.toContain("Move to new keys");
    expect(signedIn.labels).not.toContain("Signed-in devices");
    vi.useRealTimers();
  });

  it("retires a device sign-in when this origin signs out while it starts", async () => {
    const begun = Promise.withResolvers<unknown>();
    const request = vi.fn(async () => begun.promise);
    const starting = beginOpenClawIdDeviceSignIn({ request } as unknown as GatewayBrowserClient);
    window.localStorage.setItem("openclaw.openclawId.signedOut", "another-tab");
    begun.resolve({
      state: "d1",
      userCode: "WDJB-MJHT",
      verificationUri: "https://issuer.example.test/device",
      verificationUriComplete: null,
      expiresAt: Date.now() + 600_000,
      interval: 5,
    });
    await expect(starting).rejects.toThrow("You signed out while sign-in was in progress");
  });

  it("stops polling a device sign-in when it is cancelled", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => ({ pending: true, interval: 5 }));
    const stop = new AbortController();
    const finished = finishOpenClawIdDeviceSignIn({
      client: { request } as unknown as GatewayBrowserClient,
      started: {
        state: "d1",
        userCode: "WDJB-MJHT",
        verificationUri: "https://issuer.example.test/device",
        verificationUriComplete: null,
        expiresAt: Date.now() + 600_000,
        interval: 5,
        signOutGeneration: window.localStorage.getItem("openclaw.openclawId.signedOut"),
      },
      basePath: "",
      signal: stop.signal,
    });
    const settled = expect(finished).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    stop.abort();
    await settled;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledOnce();
    expect(openClawIdAccount()).toBeNull();
    vi.useRealTimers();
  });

  it("is absent when the Labs flag is off", () => {
    expect(menu(null).labels).toEqual([]);
    expect(menu(status({ status: { state: "off" } })).text.trim()).toBe("");
  });

  it("local signed-out shows sign-in, keeps the local identity, and still offers Unlink", () => {
    const current = status({ link: linked });
    expect(openClawIdMenuIdentity(current)).toEqual({
      name: "Local access",
      detail: "This computer",
    });
    expect(menu(current).labels).toEqual(["Sign in with OpenClaw ID", "Unlink from OpenClaw ID"]);
    const entries = menu(current);
    expect(entries.text.trim()).toBe("Unlink from OpenClaw ID");
    expect(entries.rows[0]?.render).toBeTypeOf("function");
    expect(menu(status()).labels).toEqual(["Sign in with OpenClaw ID"]);
    expect(menu(status({ channel: null, link: linked })).labels).not.toContain(
      "Unlink from OpenClaw ID",
    );
  });

  it("puts a standby copy's explanation first, signed in or not", async () => {
    const current = status({
      status: { state: "standby", reason: "held_elsewhere", hostname: "studio-e61zr.crabd.xyz" },
    });
    const text = menu(current).text;
    expect(text).toContain("Another copy of this claw is running");
    expect(text).toContain("studio-e61zr.crabd.xyz");
    expect(text).toContain("stop the Gateway on the old computer");
    expect(text).toContain("up to 5 minutes");
    const ids = createRoot((dispose) => {
      const flat = (items: readonly MenuEntry[]): string[] =>
        items.flatMap((item) =>
          "kind" in item && item.kind === "group" ? flat(item.items) : [item.id],
        );
      const result = flat(openClawIdMenuEntries(current));
      dispose();
      return result;
    });
    expect(ids.indexOf("openclaw-id-standby")).toBe(0);
    expect(ids).toContain("openclaw-id:sign-in");
    expect(menu(status({ status: { state: "standby", reason: "checking" } })).text).not.toContain(
      "Another copy",
    );
    expect(
      menu(status({ channel: "tunnel", status: { state: "standby", reason: "stale" } })).text,
    ).not.toContain("out of date");
  });

  it.each([
    [status(), null],
    [
      status({ channel: null, accountSignIn: null, owner: false, connection: { kind: "none" } }),
      "Sign in through Tailscale or another personal sign-in, or on the computer that runs this claw.",
    ],
    [
      status({
        channel: null,
        accountSignIn: "device",
        owner: false,
        connection: { kind: "none" },
      }),
      null,
    ],
    [
      status({ services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null } }),
      "OpenClaw ID is not set up for this claw. Ask the person who manages it to finish setup.",
    ],
  ])("renders the sign-in card with its availability reason", async (current, reason) => {
    const onSelect = vi.fn();
    const { container } = mountSolid(() => (
      <Menu
        id="account-sign-in"
        label="Account"
        open
        items={openClawIdMenuEntries(current)}
        onSelect={onSelect}
      />
    ));
    const card = () =>
      container.querySelector<HTMLButtonElement>('[data-value="openclaw-id:sign-in"]');
    await waitForSolid(() => expect(card()).not.toBeNull());
    expect(card()?.classList.contains("sidebar-openclaw-id__card")).toBe(true);
    expect(card()?.getAttribute("aria-label")).toBe("Sign in with OpenClaw ID");
    expect(card()?.disabled).toBe(Boolean(reason));
    if (reason) {
      expect(card()?.textContent).toContain(reason);
      expect(card()?.getAttribute("aria-description")).toBe(reason);
    }
    card()!.click();
    await waitForSolid(() => expect(onSelect).toHaveBeenCalledTimes(reason ? 0 : 1));
  });

  it("remote owner shows verified account, encrypted device and no local actions", () => {
    const current = status({
      channel: "tunnel",
      link: linked,
      connection: {
        kind: "owner",
        deviceLabel: "Owner phone",
        ownerAccountId: account.sub,
        accountEmail: account.email,
        accountName: account.name,
      },
    });
    expect(openClawIdMenuIdentity(current)).toEqual({
      name: "Owner",
      detail: "owner@example.test · Owner",
    });
    expect(menu(current).labels).toEqual(["Signed-in devices"]);
    expect(menu(current).text).toContain("End-to-end encryptedOwner phone · this device");
    expect(menu(current).text).not.toMatch(
      /reachable|crabd|People|\bAccess\b|Sign in|Regenerate|never-display/,
    );
    expect(menu(current).rows[0]?.details).toBeUndefined();
  });

  it.each([
    ["viewer", "Viewer"],
    ["operator", "Operator"],
    ["guest", "guest"],
  ] as const)(
    "remote %s shows own identity and member device actions without owner controls",
    (role, label) => {
      const current = status({
        channel: "tunnel",
        owner: false,
        link: linked,
        connection: {
          kind: "member",
          role,
          accountId: "member-id",
          email: "member@example.test",
          displayName: "Member",
          invitedBy: { name: "Owner", email: "owner@example.test" },
        },
      });
      expect(openClawIdMenuIdentity(current)).toEqual({
        name: "member@example.test",
        detail: `${label} on studio`,
      });
      expect(menu(current).labels).toEqual(["Approve a new device", "Signed-in devices"]);
      expect(menu(current).text).toContain("Invited by Owner");
      expect(menu(current).text).not.toMatch(/People|\bAccess\b|Regenerate|Remote access|Sign in/);
    },
  );

  it("omits the unknown inviter rather than inventing one", () => {
    const current = status({
      channel: "tunnel",
      owner: false,
      connection: {
        kind: "member",
        role: "viewer",
        accountId: "secret-id",
        email: null,
        displayName: null,
      },
    });
    expect(openClawIdMenuIdentity(current)?.name).toBe("OpenClaw ID account");
    expect(menu(current).text).not.toContain("Invited by");
  });

  it("shows this browser's own account before a v2 claw is linked", async () => {
    const current = status({
      protocol: { active: null, offered: "v2" },
      connection: { kind: "local", accountEmail: null, accountName: null },
    });
    expect(openClawIdMenuIdentity(current)?.name).toBe("Local access");
    await signIn(current);
    expect(openClawIdMenuIdentity(current)).toEqual({
      name: account.name,
      detail: `${account.email} · Local access`,
    });
  });

  it("does not claim Owner when tunnel identity is unavailable", () => {
    const current = status({ channel: "tunnel", owner: false, connection: { kind: "none" } });
    expect(openClawIdMenuIdentity(current)).toEqual({
      name: "OpenClaw ID account",
      detail: "End-to-end encrypted",
    });
    expect(menu(current).labels).toEqual([]);
  });

  it("uses the account fallback, never a raw ID, when the owner email is missing", () => {
    const current = status({
      channel: "tunnel",
      link: linked,
      connection: { kind: "owner", deviceLabel: null, ownerAccountId: account.sub },
    });
    expect(openClawIdMenuIdentity(current)).toEqual({
      name: "OpenClaw ID account",
      detail: "Owner",
    });
    expect(menu(current).text).not.toContain(account.sub);
  });

  it.each([true, false])(
    "local linked reflects relayOnline=%s and offers a copy link and devices",
    async (relayOnline) => {
      const current = status({
        link: linked,
        status: { state: "on", tunnel: { state: "running", relayOnline } },
        connection: { kind: "local", accountEmail: account.email, accountName: account.name },
      });
      await signIn(current);
      expect(openClawIdMenuIdentity(current)?.detail).toBe("owner@example.test · Local access");
      expect(menu(current).labels).toEqual([
        "Copy claw link",
        "Move to new keys",
        "Unlink from OpenClaw ID",
        "Signed-in devices",
        "Sign out of OpenClaw ID",
      ]);
      expect(menu(current).text).toContain(`Remote access on${relayOnline ? "Online" : "Offline"}`);
      expect(menu(current).text).not.toMatch(/People|\bAccess\b|Regenerate|Turn off remote/);
    },
  );

  it.each(["local_operator", null] as const)(
    "says that work may still run while an unlink is pending, channel=%s",
    async (channel) => {
      const reason = "Remote access has ended, but work that it started may still be running.";
      const pending = (unlinkPending?: true) =>
        status({
          channel,
          link: linked,
          status: { state: "failed", reason, unlinkPending },
          connection: { kind: "local", accountEmail: account.email, accountName: account.name },
        });
      expect(menu(pending(true)).text).toContain(reason);
      await signIn(pending(true));
      expect(menu(pending(true)).text).toContain(reason);
      expect(menu(pending(true)).text).not.toContain("Remote access on");
      expect(menu(pending()).text).toContain("Remote access on");
      expect(menu(pending()).text).not.toContain(reason);
    },
  );

  it("points to the account menu when copying the Claw link fails", async () => {
    vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(false);
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    try {
      selectOpenClawIdMenuValue("openclaw-id:copy-link", {
        status: status({ link: linked }),
        client: null,
        basePath: "",
      });
      await waitForSolid(() =>
        expect(toast.querySelector('[role="alert"] .app-toast__body')?.textContent).toBe(
          "OpenClaw couldn’t copy the Claw link. Try copying it again from the account menu.",
        ),
      );
    } finally {
      toast.remove();
    }
  });

  it("offers another sign-in when OpenClaw ID sign-in does not finish", async () => {
    vi.stubGlobal("webkit", {
      messageHandlers: {
        openclawIdSignIn: {
          postMessage: vi.fn(async () => ({ state: "fixture", code: null, error: null })),
        },
      },
    });
    const request = vi.fn(async () => ({
      authorizationUrl: "https://issuer.example.test/authorize",
      state: "fixture",
    }));
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    try {
      selectOpenClawIdMenuValue("openclaw-id:sign-in", {
        status: status(),
        client: createTestGatewayClient(request),
        basePath: "",
      });
      await waitForSolid(() =>
        expect(toast.querySelector('[role="alert"] .app-toast__body')?.textContent).toBe(
          "Sign-in with OpenClaw ID didn’t finish. You can start sign-in again.",
        ),
      );
      expect(toast.querySelector('[role="alert"] details')).toBeNull();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      toast.remove();
    }
  });

  it("only offers Make reachable after sign-in, without trusting browser profile storage", async () => {
    const current = status();
    const request = await signIn(current);
    expect(menu(current).labels).toEqual(["Turn on remote access", "Sign out of OpenClaw ID"]);
    expect(openClawIdMenuIdentity(current)?.name).toBe("OpenClaw ID account");
    expect(request).toHaveBeenLastCalledWith("openclawId.authority", {
      action: "account_complete",
      state: "s1",
      code: "test-code",
    });
    selectOpenClawIdMenuValue("openclaw-id:sign-out", {
      status: current,
      client: null,
      basePath: "",
    });
    expect(showConfirmDialog).toHaveBeenCalledWith({
      title: "Sign out of OpenClaw ID",
      message: "This claw stays reachable for you and the people you've invited.",
      confirmLabel: "Sign out of OpenClaw ID",
    });
    await vi.waitFor(() => expect(menu(current).labels).toEqual(["Sign in with OpenClaw ID"]));
  });

  it("keeps the local account when the reachability confirmation is cancelled", async () => {
    const current = status({ link: linked });
    await signIn(current);
    vi.mocked(showConfirmDialog).mockResolvedValueOnce(false);
    selectOpenClawIdMenuValue("openclaw-id:sign-out", {
      status: current,
      client: null,
      basePath: "",
    });
    await Promise.resolve();
    flush();
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(menu(current).labels).toContain("Sign out of OpenClaw ID");
  });

  it("warns about unusable or superseded keys on this computer, each with its fix", async () => {
    const refused = status({
      link: linked,
      status: { state: "keys_refused", key: "gateway", reason: "keys_missing" },
    });
    await signIn(refused);
    const keys = menu(refused);
    expect(keys.text).toContain("Remote access is off: a key file is missing");
    expect(keys.text).not.toContain("Remote access on");
    expect(keys.labels).toContain("Move to new keys");
    expect(keys.labels).not.toContain("Unlink from OpenClaw ID");
    const endpointRefused = menu(
      status({
        link: linked,
        status: { state: "keys_refused", key: "endpoint", reason: "key_mismatch" },
      }),
    );
    expect(endpointRefused.text).toContain("Remote access is off: a key file has the wrong key");
    expect(endpointRefused.labels).toContain("Unlink from OpenClaw ID");
    const superseded = menu(status({ link: linked }), {
      state: "failed",
      code: "binding_superseded",
      message: "x",
    });
    expect(superseded.text).toContain("Newer keys are in use for this claw");
    expect(superseded.labels).toContain("Move to new keys");
    const pending = menu(status({ link: linked }), {
      state: "failed",
      code: "needs_link_code",
      message: "x",
    });
    expect(pending.text).toContain("New keys aren't published yet");
    expect(pending.labels).toContain("Publish new keys");
    const remote = menu(status({ channel: "tunnel", link: linked, connection: { kind: "none" } }), {
      state: "failed",
      code: "binding_superseded",
      message: "x",
    });
    expect(remote.text).not.toContain("Newer keys");
    expect(remote.labels).not.toContain("Move to new keys");
    expect(remote.labels).not.toContain("Unlink from OpenClaw ID");
  });

  it("publishes new keys with a link code fetched from the signed-in account", async () => {
    const current = status({ link: linked });
    await signIn(current);
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) =>
      params.action === "account_link_code"
        ? { code: "ACCOUNT-CODE" }
        : { publication: { state: "published", ownerAccountId: "a", snapshotSeq: 3 } },
    );
    selectOpenClawIdMenuValue("openclaw-id:publish-keys", {
      status: current,
      client: { request } as unknown as GatewayBrowserClient,
      basePath: "",
    });
    await vi.waitFor(() =>
      expect(request).toHaveBeenLastCalledWith("openclawId.authority", {
        action: "publish",
        enrollmentCode: "ACCOUNT-CODE",
      }),
    );
    expect(request).toHaveBeenCalledWith("openclawId.authority", {
      action: "account_link_code",
      idToken: "test-token",
    });
  });

  it("explains who can set up v2, and shows nothing extra to an admin who can", async () => {
    const v2 = (overrides: Partial<OpenClawIdStatusResult>) =>
      status({
        channel: null,
        remoteAccessSetup: null,
        accountSignIn: null,
        owner: false,
        connection: { kind: "none" },
        protocol: { active: null, offered: "v2" },
        ...overrides,
      });
    expect(menu(v2({})).text).toContain(
      "sign in as an admin through Tailscale or another personal sign-in, or open OpenClaw on the computer that runs this claw.",
    );
    await signIn(status());
    expect(menu(v2({ accountSignIn: "device" })).text).toContain(
      "Only an admin can turn on remote access for this claw.",
    );
    const admin = menu(v2({ accountSignIn: "device", remoteAccessSetup: "personal_admin" }));
    expect(admin.text).not.toContain("Set up remote access");
    signOutOfOpenClawId();
    const member = menu(v2({ accountSignIn: "device" }));
    expect(member.labels).toContain("Sign in with OpenClaw ID");
    expect(member.text).toContain("Only an admin can turn on remote access for this claw.");
    const unconfigured = menu(v2({ channel: "local_operator", status: { state: "unconfigured" } }));
    expect(unconfigured.text).toContain("Remote access is not set up for this claw");
    const missing = { state: "unconfigured" as const, missing: ["discoveryUrl", "relayUrl"] };
    expect(menu(v2({ channel: "local_operator", status: missing })).text).toContain(
      "An admin needs to add these OpenClaw ID settings first: discovery URL, relay URL.",
    );
  });

  it("offers Turn on remote access to an admin on a personal sign-in, not to other people", async () => {
    await signIn(status());
    const personal = (remoteAccessSetup: OpenClawIdStatusResult["remoteAccessSetup"]) =>
      status({
        channel: null,
        remoteAccessSetup,
        accountSignIn: "device",
        owner: false,
        connection: { kind: "none" },
      });
    const admin = menu(personal("personal_admin"));
    expect(admin.labels).toEqual(["Turn on remote access", "Sign out of OpenClaw ID"]);
    expect(admin.rows[0]?.disabled).toBeFalsy();
    const graham = menu(personal(null)).rows[0];
    expect(graham?.label).toBe("Turn on remote access");
    expect(graham?.disabled).toBe(true);
    expect(graham?.attributes?.title).toBe(
      "Only an admin can turn on remote access for this claw.",
    );
    const linkedAdmin = menu(
      status({
        channel: null,
        remoteAccessSetup: "personal_admin",
        accountSignIn: "device",
        owner: false,
        connection: { kind: "none" },
        link: linked,
        publication: { state: "failed", code: "needs_link_code", message: "x" },
      }),
    );
    expect(linkedAdmin.text).toContain("New keys aren't published yet");
    expect(linkedAdmin.labels).toContain("Publish new keys");
    expect(linkedAdmin.labels).not.toContain("Move to new keys");
    expect(linkedAdmin.labels).not.toContain("Copy claw link");
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) =>
      params.action === "account_link_code" ? { code: "ACCOUNT-CODE" } : { publication: null },
    );
    selectOpenClawIdMenuValue("openclaw-id:publish-keys", {
      status: personal("personal_admin"),
      client: { request } as unknown as GatewayBrowserClient,
      basePath: "",
    });
    await vi.waitFor(() =>
      expect(request).toHaveBeenLastCalledWith("openclawId.authority", {
        action: "publish",
        enrollmentCode: "ACCOUNT-CODE",
      }),
    );
  });

  it("offers remote sign-out only with the loader's real service worker", async () => {
    const postMessage = vi.fn((_message: unknown, [port]: [MessagePort]) => {
      port.postMessage({ value: {} });
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: { postMessage, scriptURL: "https://claw.example.test/_loader/sw.js" },
      },
    });
    expect(menu(status({ channel: "tunnel", link: linked })).labels).toContain(
      "Sign out of OpenClaw ID",
    );
    expect(menu(null).labels).toEqual(["Sign out of OpenClaw ID"]);
    expect(
      selectOpenClawIdMenuValue("openclaw-id:sign-out", {
        status: null,
        client: null,
        basePath: "",
      }),
    ).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      { type: "ocl-signout", endIssuer: true },
      expect.anything(),
    );
    await flushMicrotasks();
    expect(
      selectOpenClawIdMenuValue("openclaw-id:copy-link", {
        status: null,
        client: null,
        basePath: "",
      }),
    ).toBe(false);
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: { postMessage: vi.fn(), scriptURL: "https://claw.example.test/sw.js" },
      },
    });
    expect(menu(null).labels).toEqual([]);
    expect(
      selectOpenClawIdMenuValue("openclaw-id:sign-out", {
        status: null,
        client: null,
        basePath: "",
      }),
    ).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(menu(null).labels).toEqual([]);
  });
});
