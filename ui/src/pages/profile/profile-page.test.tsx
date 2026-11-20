/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { UserProfile } from "../../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createApplicationConfigCapability } from "../../app/config.ts";
import { createGatewaySelfProfile } from "../../app/gateway-store.self-profile.ts";
import "../../app/user-prefs-request.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import { i18n, t } from "../../i18n/index.ts";
import { setAvatarGatewayOrigin } from "../../lib/identity-avatar-context.ts";
import { uploadsDisabledMessage } from "../../lib/uploads.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { openPicker, choosePickerValue } from "../../test-helpers/select-picker.ts";
import { waitForSolid as waitForFast, flush } from "../../test-helpers/solid-settle.ts";
import * as avatarProcessing from "./avatar-processing.ts";
import {
  createConnectedContext,
  modelAccountProfile,
  mountProfilePage,
} from "./profile-page.test-support.tsx";
import { mockRpc } from "./profile-rpc.test-support.ts";

const refreshButton = (page: ParentNode) =>
  page.querySelector<HTMLButtonElement>(".profile-refresh");
function rpcCalls(request: { mock: { calls: readonly (readonly unknown[])[] } }, method: string) {
  return request.mock.calls.filter(([name]) => name === method);
}
const profileName = (page: ParentNode) =>
  page.querySelector<HTMLInputElement>(".identity-name-control input");

const modelAccountCatalog = {
  providers: [
    { id: "openai", label: "OpenAI", methods: [{ id: "browser", label: "Browser sign-in" }] },
  ],
};
const modelAccountStep = {
  id: "redirect",
  type: "text",
  message: "Paste the redirect URL or wait for sign-in to finish.",
  externalUrl: "https://auth.openai.com/oauth/authorize?state=s",
};
function stubProfileAvatarProcessing(decode = vi.fn<() => Promise<void>>(async () => undefined)) {
  class StubUrl extends URL {
    static override createObjectURL = vi.fn(() => "blob:avatar");
    static override revokeObjectURL = vi.fn();
  }
  class StubImage {
    decoding = "auto";
    src = "";
    naturalWidth = 512;
    naturalHeight = 256;
    decode = decode;
  }
  vi.stubGlobal("URL", StubUrl);
  vi.stubGlobal("Image", StubImage);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback, type) => {
    callback(new Blob([new Uint8Array([1, 2, 3])], { type: type ?? "image/png" }));
  });
}

function selectProfileAvatar(
  page: ParentNode,
  file = new File(["avatar"], "avatar.png", { type: "image/png" }),
) {
  const avatarInput = page.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(avatarInput, "files", {
    configurable: true,
    value: [file],
  });
  avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
}

async function startProfileSignIn(page: ParentNode) {
  page.querySelector<HTMLButtonElement>(".profile-auth-add-account")!.click();
  await waitForFast(() =>
    expect(
      page.querySelector<HTMLButtonElement>(".profile-auth-provider .picker-select__trigger")
        ?.disabled,
    ).toBe(false),
  );
  await openPicker(page.querySelector<HTMLElement>(".profile-auth-provider")!);
  await waitForFast(() =>
    expect(page.querySelector('[role="option"][data-value="openai"]')).not.toBeNull(),
  );
  const picker = page.querySelector<HTMLElement>(".profile-auth-provider")!;
  await choosePickerValue(picker, "openai");
  await waitForFast(() =>
    expect(page.querySelector<HTMLButtonElement>(".profile-auth-connect-start")?.disabled).toBe(
      false,
    ),
  );
  page.querySelector<HTMLButtonElement>(".profile-auth-connect-start")!.click();
}

beforeEach(async () => {
  await i18n.setLocale("en");
});

afterEach(async () => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await i18n.setLocale("en");
});

it("refreshes translated copy when the locale changes while mounted", async () => {
  const { context } = createConnectedContext(vi.fn() as GatewayBrowserClient["request"]);
  const page = mountProfilePage(context);
  await waitForFast(() =>
    expect(page.querySelector("#settings-profile-identity h2")).not.toBeNull(),
  );

  const title = page.querySelector("#settings-profile-identity h2");
  const englishTitle = title?.textContent?.trim();

  await i18n.setLocale("de");
  flush();

  await waitForFast(() => {
    const translatedTitle = page
      .querySelector("#settings-profile-identity h2")
      ?.textContent?.trim();
    expect(translatedTitle).toBe(t("profilePage.identity.title"));
    expect(translatedTitle).not.toBe(englishTitle);
  });
});

it("renders identity before Usage statistics and opens the usage page", async () => {
  const profile = modelAccountProfile;
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => ({ profile }),
    "users.listModelAccounts": () => ({ profileId: profile.id, accounts: [], links: [] }),
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: profile.id,
    email: profile.emails[0],
    name: profile.displayName ?? undefined,
  });
  const page = mountProfilePage(harness.context);
  await waitForFast(() => expect(page.querySelector("#settings-profile-identity")).not.toBeNull());
  await waitForFast(() =>
    expect(page.querySelector('[data-github-connection="personal"]')).not.toBeNull(),
  );

  await waitForFast(() =>
    expect(request.mock.calls.map(([method]) => method).toSorted()).toEqual(
      [
        "users.self",
        "users.listModelAccounts",
        "users.prefs.get",
        "users.channelIdentity",
        "users.channelIdentity",
      ].toSorted(),
    ),
  );
  const identity = page.querySelector("#settings-profile-identity");
  expect(identity?.textContent).toContain("Unavailable");
  expect(identity?.textContent).not.toContain("No single verified GitHub sign-in account");
  expect(
    [...(identity?.querySelectorAll(".settings-row__title") ?? [])].filter(
      (node) => node.textContent?.trim() === "Linked emails",
    ),
  ).toHaveLength(1);
  const docsLink = page.querySelector<HTMLAnchorElement>(".page-subtitle a");
  expect(docsLink?.textContent?.trim()).toBe("Learn more");
  expect(docsLink?.href).toBe("https://docs.openclaw.ai/concepts/user-model");
  const usageRow = page.querySelector<HTMLAnchorElement>("a.settings-row--nav");
  expect(usageRow?.getAttribute("href")).toBe("/usage");
  expect(usageRow?.textContent).toContain("Usage statistics");
  expect(page.querySelector("#settings-profile-identity")?.compareDocumentPosition(usageRow!)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers });
    usageRow!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(harness.context.navigate).not.toHaveBeenCalled();
  }

  usageRow!.click();
  expect(harness.context.navigate).toHaveBeenCalledWith("usage");
});

it("offers identity connection setup without profile RPCs or secret inputs for unidentified connections", async () => {
  const request = vi.fn();
  const harness = createConnectedContext(request as GatewayBrowserClient["request"]);
  const page = mountProfilePage(harness.context);

  await waitForFast(() =>
    expect(page.querySelector("#settings-profile-identity")?.textContent).toContain(
      "This connection has no personal profile",
    ),
  );

  expect(
    request.mock.calls.some(
      ([method]) =>
        method === "users.self" ||
        method === "users.listModelAccounts" ||
        method.startsWith("users.authConnect."),
    ),
  ).toBe(false);
  const identity = page.querySelector("#settings-profile-identity");
  expect(identity?.textContent).toContain("This connection has no personal profile");
  expect(identity?.textContent).toContain("Cloudflare Access, Tailscale Serve, or a trusted proxy");
  expect(
    page.querySelector('a[href="https://docs.openclaw.ai/concepts/user-model"]'),
  ).not.toBeNull();
  expect(page.querySelector(".identity-name-control")).toBeNull();
  expect(page.querySelector('input[type="file"]')).toBeNull();
  expect(page.querySelector(".profile-refresh")).not.toBeNull();
  expect(page.querySelector('.profile-auth-add-account, input[type="password"]')).toBeNull();
  expect(page.textContent).toContain("ws://test.invalid");
  expect(page.textContent).toContain("Personal");
  [...page.querySelectorAll("button")]
    .find((button) => button.textContent?.trim() === "Connection settings")
    ?.click();
  expect(harness.context.navigate).toHaveBeenCalledWith("connection");
});

it("falls back to initials when no profile avatar route can be built", async () => {
  setAvatarGatewayOrigin(null);
  const profile = {
    ...modelAccountProfile,
    displayName: "Ada Lovelace",
    emails: ["profile-preview@example.test"],
    hasAvatar: false,
  };
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => ({ profile }),
    "users.listModelAccounts": () => ({ profileId: profile.id, accounts: [], links: [] }),
  });
  const { context } = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: profile.id,
    name: profile.displayName,
  });
  context.gateway.connection.gatewayUrl = "file:///profile-preview";
  const page = mountProfilePage(context);
  await waitForFast(() =>
    expect(page.querySelector("openclaw-viewer-avatar")?.textContent?.trim()).toBe("AL"),
  );
  expect(page.querySelector("openclaw-viewer-avatar img")).toBeNull();
});

it("falls back to the text avatar when the hero image fails to load", async () => {
  const request = vi.fn();
  const harness = createConnectedContext(request as GatewayBrowserClient["request"]);
  const agentsState = harness.context.agents.state as unknown as {
    agentsList: {
      defaultId: string;
      agents: Array<{
        id: string;
        identity: { name: string; emoji: string; avatarUrl: string };
      }>;
    };
  };
  agentsState.agentsList = {
    defaultId: "main",
    agents: [
      {
        id: "main",
        identity: {
          name: "Molty",
          emoji: "🦞",
          avatarUrl: "data:image/png;base64,unloadable",
        },
      },
    ],
  };
  const page = mountProfilePage(harness.context);

  await waitForFast(() =>
    expect(page.querySelector(".profile-hero__avatar .identity-avatar--agent")).not.toBeNull(),
  );
  const avatar = page.querySelector(".profile-hero__avatar .identity-avatar--agent")!;
  const image = avatar.querySelector("img");
  expect(image?.getAttribute("src")).toBe("data:image/png;base64,unloadable");
  expect(avatar.classList).not.toContain("is-pending");

  image?.dispatchEvent(new Event("error"));
  await waitForFast(() => expect(avatar.classList).toContain("is-fallback"));

  expect(avatar.querySelector(".identity-avatar__image")).toBe(image);
  expect(avatar.getAttribute("data-avatar-state")).toBe("failed");
  expect(avatar.classList).toContain("is-fallback");
  expect(avatar.classList).not.toContain("is-pending");
  expect(avatar.querySelector(".identity-avatar__text")?.getAttribute("data-avatar")).toBe("🦞");
});

it("fetches a protected hero avatar with the current Control UI credential", async () => {
  const createObjectURL = vi.fn(() => "blob:hero-avatar");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    blob: async () => new Blob(["avatar"], { type: "image/svg+xml" }),
  });
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
  const harness = createConnectedContext(vi.fn() as GatewayBrowserClient["request"]);
  harness.context.gateway.connection.token = "profile-token";
  setAvatarGatewayOrigin(harness.context.gateway.connection.gatewayUrl, ["profile-token"]);
  harness.context.agents.state.agentsList = {
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: [
      {
        id: "main",
        identity: { name: "Molty", emoji: "🦞", avatarUrl: "/avatar/main" },
      },
    ],
  };
  const page = mountProfilePage(harness.context);

  await waitForFast(() => {
    expect(fetchMock).toHaveBeenCalledWith(new URL("/avatar/main", window.location.origin).href, {
      credentials: "include",
      headers: { Authorization: "Bearer profile-token" },
      signal: expect.any(AbortSignal),
    });
    expect(
      page
        .querySelector<HTMLImageElement>(".profile-hero__avatar .identity-avatar__image")
        ?.getAttribute("src"),
    ).toBe("blob:hero-avatar");
  });

  page.unmount();
  setAvatarGatewayOrigin(null);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:hero-avatar");
});

it.each([true, false])(
  "reports a display name save during a preference refresh (refusal=%s)",
  async (refusal) => {
    let save = createDeferred<{ profile: UserProfile }>();
    const profile = { ...modelAccountProfile, displayName: "Garden" };
    const request = mockRpc({
      "users.self": () => ({ profile }),
      "users.prefs.get": () => ({ status: "ok", entries: {} }),
      "users.setDisplayName": () => save.promise,
      "users.listModelAccounts": () => ({ profileId: profile.id, accounts: [], links: [] }),
    });
    const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
      id: profile.id,
      name: "Garden",
    });
    const page = mountProfilePage(harness.context);
    await waitForFast(() => expect(profileName(page)?.disabled).toBe(false));
    const input = profileName(page)!;
    input.value = "Orchard";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    const submit = page.querySelector<HTMLButtonElement>(".identity-name-control button")!;
    submit.click();
    submit.click();
    await waitForFast(() => expect(rpcCalls(request, "users.setDisplayName")).toHaveLength(1));
    harness.emitEvent({
      type: "event",
      event: "users.prefs.changed",
      payload: { profileId: profile.id, keys: ["notifications.web.v1"] },
    });
    if (refusal) {
      save.reject(new Error("Name unavailable"));
    } else {
      profile.displayName = "Orchard";
      save.resolve({ profile });
    }
    await waitForFast(() => expect(rpcCalls(request, "users.self").length).toBeGreaterThan(1));
    await waitForFast(() => expect(profileName(page)?.disabled).toBe(false));
    expect(profileName(page)?.value).toBe("Orchard");
    expect(rpcCalls(request, "users.setDisplayName")).toHaveLength(1);
    if (refusal) {
      expect(page.textContent).toContain("Name unavailable");
      save = createDeferred<{ profile: UserProfile }>();
      page.querySelector<HTMLButtonElement>(".identity-name-control button")!.click();
      await waitForFast(() => expect(rpcCalls(request, "users.setDisplayName")).toHaveLength(2));
      profile.displayName = "Orchard";
      save.resolve({ profile });
      await waitForFast(() => expect(profileName(page)?.disabled).toBe(false));
      expect(page.textContent).not.toContain("Name unavailable");
    } else {
      expect(page.textContent).not.toContain("Name unavailable");
    }
  },
);

it("keeps identity refresh single-flight and allows retry after settlement", async () => {
  const profile = modelAccountProfile;
  const firstIdentity = createDeferred<never>();
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => (request.mock.calls.length === 1 ? firstIdentity.promise : { profile }),
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: profile.id,
    email: profile.emails[0],
    name: profile.displayName ?? undefined,
  });
  const page = mountProfilePage(harness.context);

  await waitForFast(() => expect(rpcCalls(request, "users.self")).toHaveLength(1));
  flush();
  const refresh = refreshButton(page)!;
  expect(refresh.disabled).toBe(true);
  expect(refresh.getAttribute("aria-busy")).toBe("true");
  expect(refresh.getAttribute("aria-label")).toBe(t("common.refreshing"));

  refresh.click();
  refresh.click();
  flush();
  expect(rpcCalls(request, "users.self")).toHaveLength(1);

  firstIdentity.reject(new Error("identity unavailable: OPENAI_API_KEY=sk-1234567890abcdef"));
  await waitForFast(() => expect(refresh.disabled).toBe(false));
  expect(refresh.getAttribute("aria-busy")).toBeNull();
  expect(refresh.getAttribute("aria-label")).toBe(t("common.refresh"));
  expect(page.textContent).toContain("identity unavailable: OPENAI_API_KEY=sk-123...cdef");
  expect(page.textContent).not.toContain("sk-1234567890abcdef");

  refresh.click();
  await waitForFast(() => expect(rpcCalls(request, "users.self")).toHaveLength(2));
  await waitForFast(() => expect(profileName(page)?.value).toBe("Ada"));
});

it("replaces an in-flight identity request after a same-client reconnect", async () => {
  const staleProfile: UserProfile = {
    ...modelAccountProfile,
    displayName: "Stale identity",
  };
  const freshProfile = { ...staleProfile, displayName: "Fresh identity", updatedAt: 3 };
  const staleRequest = createDeferred<{ profile: UserProfile }>();
  const freshRequest = createDeferred<{ profile: UserProfile }>();
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.listModelAccounts": () => ({ profileId: "profile-1", accounts: [], links: [] }),
    "users.self": () =>
      rpcCalls(request, "users.self").length === 1 ? staleRequest.promise : freshRequest.promise,
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: staleProfile.id,
    email: staleProfile.emails[0],
    name: staleProfile.displayName ?? undefined,
  });
  const page = mountProfilePage(harness.context);

  const selfCalls = () => rpcCalls(request, "users.self");
  await waitForFast(() => expect(selfCalls()).toHaveLength(1));
  harness.emitConnected(false);
  flush();
  harness.emitConnected(true);
  await waitForFast(() => expect(selfCalls()).toHaveLength(2));

  freshRequest.resolve({ profile: freshProfile });
  await waitForFast(() => expect(profileName(page)?.value).toBe("Fresh identity"));
  staleRequest.resolve({ profile: staleProfile });
  await staleRequest.promise;
  await Promise.resolve();
  flush();

  expect(profileName(page)?.value).toBe("Fresh identity");
  expect(selfCalls()).toHaveLength(2);
});

it.each([
  { stage: "preprocessing", outcome: "success" },
  { stage: "preprocessing", outcome: "failure" },
  { stage: "mutation", outcome: "success" },
  { stage: "mutation", outcome: "failure" },
])("retires avatar $stage $outcome without disturbing a newer save", async ({ stage, outcome }) => {
  let profile = { ...modelAccountProfile };
  const staleDecode = createDeferred();
  const staleMutation = createDeferred<{ profile: UserProfile; avatarRevision: string }>();
  const currentMutation = createDeferred<{ profile: UserProfile; avatarRevision: string }>();
  const decode = vi.fn<() => Promise<void>>(async () => undefined);
  if (stage === "preprocessing") {
    decode.mockImplementationOnce(() => staleDecode.promise);
  }
  stubProfileAvatarProcessing(decode);
  let avatarRequests = 0;
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => ({ profile }),
    "users.listModelAccounts": () => ({ profileId: profile.id, accounts: [], links: [] }),
    "users.setAvatar": () => {
      avatarRequests += 1;
      return stage === "mutation" && avatarRequests === 1
        ? staleMutation.promise
        : currentMutation.promise;
    },
  });
  const avatarBefore = "/api/users/profile-1/avatar?v=before";
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: profile.id,
    name: profile.displayName ?? undefined,
    avatarUrl: avatarBefore,
  });
  const page = mountProfilePage(harness.context);
  const nameInput = () => profileName(page);
  await waitForFast(() => expect(nameInput()?.disabled).toBe(false));
  selectProfileAvatar(page);
  await waitForFast(() =>
    expect(stage === "preprocessing" ? decode.mock.calls.length : avatarRequests).toBe(1),
  );

  const preview = () =>
    page.querySelector<HTMLImageElement>('.identity-avatar-control img[src^="data:"]');
  expect(preview()?.getAttribute("src") ?? null).toBe(
    stage === "mutation" ? "data:image/png;base64,AQID" : null,
  );
  harness.emitConnected(false);
  harness.emitConnected(true);
  await waitForFast(() => expect(nameInput()?.disabled).toBe(false));
  expect(preview()).toBeNull();
  nameInput()!.value = "Current draft";
  nameInput()!.dispatchEvent(new Event("input", { bubbles: true }));
  selectProfileAvatar(page);
  const expectedAvatarRequests = stage === "preprocessing" ? 1 : 2;
  await waitForFast(() => expect(avatarRequests).toBe(expectedAvatarRequests));

  if (outcome === "failure") {
    (stage === "preprocessing" ? staleDecode : staleMutation).reject(new Error("Retired save"));
  } else if (stage === "preprocessing") {
    staleDecode.resolve();
  } else {
    staleMutation.resolve({
      profile: { ...profile, displayName: "Retired identity" },
      avatarRevision: "retired",
    });
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  flush();

  expect(avatarRequests).toBe(expectedAvatarRequests);
  expect(preview()?.getAttribute("src")).toBe("data:image/png;base64,AQID");
  expect(nameInput()?.disabled).toBe(true);
  expect(nameInput()?.value).toBe("Current draft");
  expect(page.querySelector('[role="alert"]')).toBeNull();
  expect(harness.context.gateway.snapshot.selfUser?.avatarUrl).toBe(avatarBefore);
  expect(rpcCalls(request, "users.self")).toHaveLength(2);

  profile = { ...profile, hasAvatar: true, avatarMime: "image/png", updatedAt: 3 };
  currentMutation.resolve({ profile, avatarRevision: "current" });
  await waitForFast(() => expect(nameInput()?.disabled).toBe(false));
  expect(nameInput()?.value).toBe("Current draft");
  expect(preview()).toBeNull();
  expect(harness.context.gateway.snapshot.selfUser?.avatarUrl).toContain("?v=current");
  expect(rpcCalls(request, "users.self")).toHaveLength(3);
});

it("bootstraps and refreshes the connected user's profile through users.self", async () => {
  let avatarRevision = "avatar-content-hash-png";
  let publishAvatarPresence: (() => void) | undefined;
  let profile: UserProfile = {
    ...modelAccountProfile,
    emails: ["ada@example.test", "ada@work.test"],
  };
  const nameSave = createDeferred<{ profile: UserProfile }>();
  onTestFinished(() => nameSave.resolve({ profile }));
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "users.prefs.get") {
      return { status: "ok", entries: {} };
    }
    if (method === "users.self") {
      return { profile };
    }
    if (method === "users.listModelAccounts") {
      return { profileId: "profile-1", accounts: [], links: [] };
    }
    if (method === "users.setDisplayName") {
      expect(params).toEqual({ profileId: "profile-1", displayName: "Augusta Ada" });
      profile = { ...profile, displayName: "Augusta Ada", updatedAt: 3 };
      return nameSave.promise;
    }
    if (method === "users.setAvatar") {
      profile = {
        ...profile,
        displayName: "Augusta Ada",
        avatarMime: "image/png",
        hasAvatar: true,
        updatedAt: 4,
      };
      publishAvatarPresence?.();
      return { profile, avatarRevision };
    }
    throw new Error(`unexpected method: ${method}`);
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: "profile-1",
    email: "ada@example.test",
    name: "Ada",
  });
  publishAvatarPresence = () =>
    harness.context.gateway.updateSelfUser?.({
      avatarUrl: `/api/users/${profile.id}/avatar?v=${avatarRevision}`,
    });
  const page = mountProfilePage(harness.context);

  await waitForFast(() => expect(page.querySelector("#settings-profile-identity")).not.toBeNull());
  await waitForFast(() =>
    expect(page.querySelector<HTMLInputElement>(".identity-name-control input")?.value).toBe(
      profile.displayName,
    ),
  );
  const viewer = page.querySelector<HTMLElement & { user?: AuthenticatedUser }>(
    "openclaw-viewer-avatar",
  );
  expect(viewer?.user?.id).toBe(profile.id);
  expect(page.textContent).toContain("ada@example.test");
  expect(page.textContent).toContain("ada@work.test");
  expect(request.mock.calls.some(([method]) => method === "users.list")).toBe(false);

  const input = page.querySelector<HTMLInputElement>('.identity-name-control input[type="text"]');
  await waitForFast(() => expect(input?.disabled).toBe(false));
  input!.value = "Augusta Ada";
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  page.querySelector<HTMLButtonElement>('.identity-name-control button[type="submit"]')?.click();

  await waitForFast(() =>
    expect(request.mock.calls.some(([method]) => method === "users.setDisplayName")).toBe(true),
  );
  await waitForFast(() => {
    expect(page.querySelector<HTMLInputElement>('input[type="file"]')?.hidden).toBe(true);
    expect(page.querySelector<HTMLButtonElement>(".identity-avatar-control .btn")?.disabled).toBe(
      true,
    );
    expect(
      page.querySelector<HTMLButtonElement>(".identity-avatar-control .btn")?.textContent,
    ).toBe("Saving…");
  });
  nameSave.resolve({ profile });
  await waitForFast(() =>
    expect(request.mock.calls.filter(([method]) => method === "users.self")).toHaveLength(2),
  );
  flush();
  expect(page.querySelector<HTMLInputElement>(".identity-name-control input")?.value).toBe(
    "Augusta Ada",
  );
  expect(harness.context.gateway.snapshot.selfUser?.name).toBe("Augusta Ada");

  const displayNameInput = page.querySelector<HTMLInputElement>(".identity-name-control input")!;
  await waitForFast(() => expect(displayNameInput.disabled).toBe(false));
  displayNameInput.value = "Unsaved draft";
  displayNameInput.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  const accountContext = page.querySelector("openclaw-model-accounts");
  expect(accountContext?.textContent).not.toContain("Unsaved draft");
  stubProfileAvatarProcessing();
  const processAvatar = vi.spyOn(avatarProcessing, "processProfileAvatar");
  const picker = page.querySelector<HTMLInputElement>('input[type="file"]')!;
  const chooser = page.querySelector<HTMLButtonElement>(".identity-avatar-control .btn")!;
  const clickInput = vi.spyOn(picker, "click");
  chooser.click();
  expect(chooser.type).toBe("button");
  expect(clickInput).toHaveBeenCalledOnce();
  const avatarFile = new File(["avatar"], "avatar.webp", { type: "image/webp" });
  selectProfileAvatar(page, avatarFile);
  expect(processAvatar).toHaveBeenCalledWith(avatarFile);
  expect(picker).toMatchObject({ accept: "image/png,image/jpeg,image/webp", value: "" });
  await waitForFast(() =>
    expect(request.mock.calls.some(([method]) => method === "users.setAvatar")).toBe(true),
  );
  await waitForFast(() =>
    expect(request.mock.calls.filter(([method]) => method === "users.self")).toHaveLength(3),
  );
  flush();
  expect(harness.context.gateway.snapshot.selfUser?.avatarUrl).toContain(
    `/api/users/profile-1/avatar?v=${avatarRevision}`,
  );
  expect(
    (
      page.querySelector("openclaw-viewer-avatar") as
        | (HTMLElement & { user?: AuthenticatedUser })
        | null
    )?.user?.avatarUrl,
  ).toBe(`/api/users/profile-1/avatar?v=${avatarRevision}`);
  expect(page.querySelector<HTMLInputElement>(".identity-name-control input")?.value).toBe(
    "Unsaved draft",
  );

  const avatarRequestCount = request.mock.calls.filter(
    ([method]) => method === "users.setAvatar",
  ).length;
  avatarRevision = "response-content-hash-png";
  publishAvatarPresence = undefined;
  await waitForFast(() => expect(displayNameInput.disabled).toBe(false));
  selectProfileAvatar(page);
  await waitForFast(() =>
    expect(request.mock.calls.filter(([method]) => method === "users.setAvatar")).toHaveLength(
      avatarRequestCount + 1,
    ),
  );
  await waitForFast(() =>
    expect(harness.context.gateway.snapshot.selfUser?.avatarUrl).toContain(
      `/api/users/profile-1/avatar?v=${avatarRevision}`,
    ),
  );
  await waitForFast(() =>
    expect(
      (
        page.querySelector("openclaw-viewer-avatar") as
          | (HTMLElement & { user?: AuthenticatedUser })
          | null
      )?.user?.avatarUrl,
    ).toContain(`/api/users/profile-1/avatar?v=${avatarRevision}`),
  );

  await waitForFast(() => expect(displayNameInput.disabled).toBe(false));
  request.mockClear();
  page.querySelector<HTMLButtonElement>(".profile-refresh")?.click();
  await waitForFast(() =>
    expect(request.mock.calls.some(([method]) => method === "users.self")).toBe(true),
  );
  await waitForFast(() =>
    expect(page.querySelector<HTMLInputElement>(".identity-name-control input")?.disabled).toBe(
      false,
    ),
  );
  expect(page.querySelector<HTMLInputElement>(".identity-name-control input")?.value).toBe(
    "Unsaved draft",
  );
  const processing =
    createDeferred<Awaited<ReturnType<typeof avatarProcessing.processProfileAvatar>>>();
  vi.spyOn(avatarProcessing, "processProfileAvatar").mockReturnValue(processing.promise);
  selectProfileAvatar(page);
  flush();
  request.mockClear();
  page.querySelector<HTMLButtonElement>(".profile-refresh")?.click();
  flush();
  expect(request.mock.calls.some(([method]) => method === "users.self")).toBe(false);
  processing.resolve({ mime: "image/png", avatarBase64: "aA==" });
});

it("keeps model-account actions usable when identity refresh overlaps ChatGPT completion", async () => {
  const profile = { ...modelAccountProfile };
  let links: Array<{ provider: string; authProfileId: string; updatedAt: number }> = [];
  const completion = createDeferred();
  const request = mockRpc({
    "users.prefs.get": async () => ({ status: "ok", entries: {} }),
    "users.self": async () => ({ profile }),
    "users.listModelAccounts": async () => {
      return {
        profileId: profile.id,
        accounts: links.map((link) => ({
          ...link,
          label: "Ada · Personal workspace",
          authType: "oauth",
          selected: true,
        })),
        links,
      };
    },
    "users.authConnect.start": async (params) => {
      expect(params).toEqual({ profileId: "profile-1", provider: "openai", method: "browser" });
      return {
        connectId: "connect-1",
        expiresAtMs: Date.now() + 60_000,
      };
    },
    "users.authConnect.catalog": async () => modelAccountCatalog,
    "users.authConnect.status": async () => ({ status: "pending", step: modelAccountStep }),
    "users.authConnect.answer": async (params) => {
      expect(params).toEqual({
        profileId: "profile-1",
        connectId: "connect-1",
        stepId: "redirect",
        value: "http://localhost:1455/auth/callback?code=abc&state=s",
      });
      await completion.promise;
      links = [{ provider: "openai", authProfileId: "openai:ada", updatedAt: 5 }];
      return { status: "connected", authProfileId: "openai:ada", links };
    },
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: "profile-1",
    email: "ada@example.test",
    name: "Ada",
  });
  const page = mountProfilePage(harness.context);

  await waitForFast(() => expect(page.querySelector(".profile-auth-add-account")).not.toBeNull());
  await startProfileSignIn(page);
  await waitForFast(() =>
    expect(page.querySelector("#profile-account-auth-answer")).not.toBeNull(),
  );
  expect(page.querySelector<HTMLAnchorElement>(".wizard-step__external-link")?.href).toContain(
    "auth.openai.com",
  );

  const redirect = page.querySelector<HTMLInputElement>("#profile-account-auth-answer")!;
  redirect.value = "http://localhost:1455/auth/callback?code=abc&state=s";
  redirect.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  page.querySelector<HTMLButtonElement>('.wizard-step__form button[type="submit"]')!.click();

  await waitForFast(() =>
    expect(rpcCalls(request, "users.authConnect.answer")).not.toHaveLength(0),
  );
  refreshButton(page)!.click();
  await waitForFast(() => expect(rpcCalls(request, "users.self")).toHaveLength(2));
  await waitForFast(() => expect(refreshButton(page)?.disabled).toBe(false));
  completion.resolve();
  await waitForFast(() => expect(page.textContent).toContain("Ada · Personal workspace"));
  expect(page.querySelector("#profile-account-auth-answer")).toBeNull();
  expect(page.querySelector<HTMLButtonElement>(".profile-auth-add-account")?.disabled).toBe(false);
  expect(
    page.querySelector<HTMLButtonElement>(".profile-auth-account-picker .picker-select__trigger")
      ?.disabled,
  ).toBe(false);
});

it("rechecks avatar upload policy after processing and rerenders on config updates", async () => {
  let profile = { ...modelAccountProfile };
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => ({ profile }),
    "users.setDisplayName": () => {
      profile = { ...profile, displayName: "Edited with uploads disabled" };
      return { profile };
    },
    "users.listModelAccounts": () => ({ profileId: profile.id, accounts: [], links: [] }),
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: profile.id,
    name: "Ada",
  });
  const config = createApplicationConfigCapability({ resourceBasePath: "" });
  const page = mountProfilePage({ ...harness.context, config });
  await waitForFast(() =>
    expect(page.querySelector<HTMLButtonElement>(".identity-avatar-control .btn")?.disabled).toBe(
      false,
    ),
  );
  const processed =
    createDeferred<Awaited<ReturnType<typeof avatarProcessing.processProfileAvatar>>>();
  const process = vi
    .spyOn(avatarProcessing, "processProfileAvatar")
    .mockReturnValue(processed.promise);
  selectProfileAvatar(page);
  expect(process).toHaveBeenCalledOnce();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ uploadsEnabled: false }))),
  );
  await config.refresh();
  await waitForFast(() => expect(page.querySelector('input[type="file"]')).toBeNull());
  processed.resolve({ mime: "image/png", avatarBase64: "aA==" });
  await waitForFast(() =>
    expect(page.querySelector(".identity-error")?.textContent).toContain(uploadsDisabledMessage()),
  );
  expect(rpcCalls(request, "users.setAvatar")).toHaveLength(0);
  expect(profileName(page)?.disabled).toBe(false);
  expect(page.querySelector("openclaw-viewer-avatar")).not.toBeNull();
  expect(page.querySelector(".identity-avatar-control .btn")).toBeNull();
  profileName(page)!.value = "Edited with uploads disabled";
  profileName(page)!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  page
    .querySelector<HTMLFormElement>(".identity-name-control")!
    .dispatchEvent(new SubmitEvent("submit", { cancelable: true }));
  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith("users.setDisplayName", {
      profileId: profile.id,
      displayName: "Edited with uploads disabled",
    }),
  );
});

it("replaces a retired profile read when the same ID gains profile qualification", async () => {
  const harness = createConnectedContext(
    vi.fn(async () => ({})) as GatewayBrowserClient["request"],
    { id: modelAccountProfile.id },
  );
  harness.emitHello(gatewayHelloForMethods([], ["operator.read"]));
  const retired = createDeferred<null>();
  const load = vi.fn(harness.context.gateway.loadSelfProfile);
  load.mockReturnValueOnce(retired.promise).mockResolvedValue(modelAccountProfile);
  harness.context.gateway.loadSelfProfile = load;
  const page = mountProfilePage(harness.context);
  flush();
  harness.context.gateway.updateSelfUser?.({
    identity: { type: "profile", id: modelAccountProfile.id },
  });
  retired.resolve(null);
  await retired.promise;
  flush();
  expect(load).toHaveBeenCalledTimes(2);
  expect(profileName(page)?.value).toBe(modelAccountProfile.displayName);
});

it.each([
  { scopes: ["operator.read"], summary: "You can view settings and activity." },
  { scopes: ["operator.write"], summary: "You have permission to send messages and make changes." },
  {
    scopes: ["operator.sessions.read"],
    summary: "You have permission to view your own sessions.",
  },
  { scopes: ["operator.admin"], summary: "You have admin access." },
  {
    scopes: ["operator.approvals"],
    summary: "Your access is limited.",
  },
  {
    scopes: ["operator.read", "operator.sessions.write"],
    summary: "You have permission to work in your own sessions.",
  },
])("explains $scopes with diagnostics collapsed", async ({ scopes, summary }) => {
  const request = vi.fn(async () => ({}));
  const harness = createConnectedContext(request as GatewayBrowserClient["request"]);
  harness.emitHello(gatewayHelloForMethods([], scopes));
  const page = mountProfilePage(harness.context);
  flush();

  const access = page.querySelector("#settings-profile-access");
  expect(access?.querySelector(".settings-row__title")?.textContent).toBe(summary);
  const details = access?.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelector("summary")?.textContent).toBe("Show details");
  expect(details?.querySelector(".settings-row__value")?.textContent).toBe(scopes.join(", "));
  expect(access?.textContent).toContain(
    "Sessions, browsers, and tools may have additional restrictions.",
  );
  expect(access?.textContent).toContain("Ask your admin to review your access.");
  expect(request).not.toHaveBeenCalled();
});

it("distinguishes unreported permissions from an explicit empty grant", async () => {
  const harness = createConnectedContext(
    vi.fn(async () => ({})) as GatewayBrowserClient["request"],
  );
  const page = mountProfilePage(harness.context);
  flush();
  expect(page.querySelector("#settings-profile-access")?.textContent).toContain(
    "Couldn’t confirm your access. Reconnect to try again.",
  );

  harness.emitHello(gatewayHelloForMethods([], []));
  flush();
  expect(page.querySelector("#settings-profile-access")?.textContent).toContain(
    "This connection has no permissions.",
  );
  expect(page.querySelector("#settings-profile-access")?.textContent).not.toContain(
    "could not be confirmed",
  );
});

it("reconnects through the connection owner while retaining the last access summary and editor", async () => {
  const scope = "operator.admin";
  const harness = createConnectedContext(
    vi.fn(async () => ({})) as GatewayBrowserClient["request"],
  );
  harness.emitHello(gatewayHelloForMethods([], [scope]));
  vi.mocked(harness.context.gateway.connect).mockImplementation(() => harness.emitConnected(false));
  const page = mountProfilePage(harness.context);
  flush();
  expect(page.querySelector(".settings-row__value")?.textContent).toBe(scope);

  const reconnect = page.querySelector<HTMLButtonElement>("#settings-profile-access button");
  const personalEditor = page.querySelector("openclaw-personal-instructions");
  expect(personalEditor).not.toBeNull();
  expect(reconnect?.textContent?.trim()).toBe("Reconnect");
  reconnect?.click();
  expect(harness.context.gateway.connect).toHaveBeenCalledExactlyOnceWith();
  flush();
  expect(page.querySelector("#settings-profile-access .settings-row__value")?.textContent).toBe(
    scope,
  );
  expect(page.textContent).toContain("You have admin access.");
  expect(page.querySelector("openclaw-personal-instructions")).toBe(personalEditor);

  harness.emitHello(gatewayHelloForMethods([], ["operator.read"]));
  harness.emitConnected(true);
  flush();
  expect(page.querySelector(".settings-row__value")?.textContent).toBe("operator.read");

  harness.emitHello(gatewayHelloForMethods([], ["operator.sessions.read"]));
  flush();
  expect(page.querySelector(".settings-row__value")?.textContent).toBe("operator.sessions.read");
});

it("reopens ProfilePage with 0 users.self calls and 2 users.channelIdentity calls, and re-reads after save", async () => {
  let currentProfile: UserProfile = { ...modelAccountProfile, displayName: "Ada Lovelace" };
  const request = mockRpc({
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.self": () => ({ profile: currentProfile }),
    "users.listModelAccounts": () => ({ profileId: currentProfile.id, accounts: [], links: [] }),
    "users.setDisplayName": (params) => {
      const nextName = (params as { displayName?: string | null })?.displayName ?? null;
      currentProfile = {
        ...currentProfile,
        displayName: nextName,
        updatedAt: currentProfile.updatedAt + 1,
      };
      return { profile: currentProfile };
    },
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: currentProfile.id,
    email: currentProfile.emails[0],
    name: currentProfile.displayName ?? undefined,
  });
  harness.emitHello(
    gatewayHelloForMethods(
      [
        "users.self",
        "users.prefs.get",
        "users.setDisplayName",
        "users.channelIdentity",
        "users.listModelAccounts",
      ],
      ["operator.read", "operator.write"],
    ),
  );
  const baseUpdateSelfUser = harness.context.gateway.updateSelfUser;
  const selfProfile = createGatewaySelfProfile({
    getSnapshot: () => harness.context.gateway.snapshot,
    getConnection: () => harness.context.gateway.connection,
    publish: (selfUser) => {
      if (selfUser) {
        baseUpdateSelfUser?.({
          name: selfUser.name,
          email: selfUser.email,
          avatarUrl: selfUser.avatarUrl,
        });
      }
    },
  });
  Object.assign(harness.context.gateway, {
    loadSelfProfile: selfProfile.load,
    readSelfProfile: selfProfile.read,
    invalidateSelfProfile: selfProfile.invalidate,
    updateSelfUser: (patch: Parameters<NonNullable<typeof baseUpdateSelfUser>>[0]) => {
      selfProfile.invalidate();
      baseUpdateSelfUser?.(patch);
    },
  });

  // First open: loads users.self once and users.channelIdentity twice.
  const firstMount = mountProfilePage(harness.context);
  await waitForFast(() => {
    const input = firstMount.querySelector<HTMLInputElement>('input[aria-label="Display name"]');
    expect(input?.value).toBe("Ada Lovelace");
    expect(input?.disabled).toBe(false);
  });
  const firstMethods = request.mock.calls.map(([method]) => method);
  expect(firstMethods.filter((m) => m === "users.self")).toHaveLength(1);
  expect(firstMethods.filter((m) => m === "users.channelIdentity")).toHaveLength(2);
  firstMount.unmount();

  // Reopen on the same connection: 0 users.self calls, 2 users.channelIdentity calls.
  request.mockClear();
  const reopen = mountProfilePage(harness.context);
  flush();
  const reopenInput = reopen.querySelector<HTMLInputElement>('input[aria-label="Display name"]');
  expect(reopenInput?.value).toBe("Ada Lovelace");
  expect(reopenInput?.disabled).toBe(false);
  await waitForFast(() =>
    expect(
      request.mock.calls.map(([method]) => method).filter((m) => m === "users.channelIdentity"),
    ).toHaveLength(2),
  );
  const reopenMethods = request.mock.calls.map(([method]) => method);
  expect(reopenMethods.filter((m) => m === "users.self")).toHaveLength(0);
  expect(reopenMethods.filter((m) => m === "users.prefs.get")).toHaveLength(0);
  expect(reopenMethods.filter((m) => m === "users.channelIdentity")).toHaveLength(2);

  // Profile write invalidates the cache and triggers a fresh users.self re-read.
  request.mockClear();
  reopenInput!.value = "Grace Hopper";
  reopenInput!.dispatchEvent(new Event("input", { bubbles: true }));
  reopenInput!.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await waitForFast(() => {
    const methods = request.mock.calls.map(([method]) => method);
    expect(methods).toContain("users.setDisplayName");
    expect(methods.filter((m) => m === "users.self")).toHaveLength(1);
  });
  expect(reopen.querySelector<HTMLInputElement>('input[aria-label="Display name"]')?.value).toBe(
    "Grace Hopper",
  );
});
