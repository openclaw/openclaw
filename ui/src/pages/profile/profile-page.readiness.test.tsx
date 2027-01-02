/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { GIT_COAUTHOR_PREFERENCE_KEY } from "../../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  startControlUiInteractionTiming,
} from "../../app/interaction-timing.ts";
import "../../app/user-prefs-request.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createConnectedContext,
  modelAccountProfile,
  mountProfilePage,
} from "./profile-page.test-support.tsx";
import { disconnectedGitHub, mockRpc } from "./profile-rpc.test-support.ts";

it("reveals identity and following settings before preferences finish, then enables controls", async () => {
  const identity = createDeferred<{ profile: typeof modelAccountProfile }>();
  const preferences = createDeferred<{
    status: "ok";
    entries: Record<string, boolean>;
  }>();
  const request = mockRpc({
    "users.self": () => identity.promise,
    "users.prefs.get": () => preferences.promise,
    "users.listModelAccounts": () => ({
      profileId: modelAccountProfile.id,
      accounts: [],
      links: [],
    }),
    "users.github.status": () => disconnectedGitHub,
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: modelAccountProfile.id,
    name: "Ada",
  });
  harness.emitSnapshot({
    phase: "connecting",
    hello: null,
    selfUser: undefined,
    offlineStable: false,
  });
  const page = mountProfilePage(harness.context);
  const refresh = page.querySelector<HTMLButtonElement>(".profile-refresh");
  expect(refresh?.disabled).toBe(true);
  const placeholder = page.querySelector(".profile-hero-space");
  expect(placeholder).not.toBeNull();
  expect(page.textContent).not.toContain("Your access will appear");
  harness.emitSnapshot({ offlineStable: true });
  await waitForSolid(() => expect(page.textContent).toContain("Your access will appear"));
  expect(page.querySelector(".profile-hero-space")).toBe(placeholder);
  harness.emitSnapshot({
    phase: "connected",
    hello: gatewayHelloForMethods([], ["operator.write"]),
    selfProfileFailed: false,
    offlineStable: false,
  });
  const input = () => page.querySelector<HTMLInputElement>(".identity-name-control input");
  const personalInstructions = page.querySelector("openclaw-personal-instructions");
  try {
    await waitForSolid(() => {
      expect(request).not.toHaveBeenCalledWith("users.self", {});
      expect(page.querySelector('.profile-hero:not([aria-hidden="true"])')).toBeNull();
      expect(page.querySelector(".profile-hero__name")).toBeNull();
      expect(page.querySelector(".profile-hero-space")).not.toBeNull();
      expect(page.querySelector("#settings-profile-access")).toBeNull();
      expect(page.querySelector(".settings-loading-skeleton")).not.toBeNull();
      expect(personalInstructions).not.toBeNull();
      expect(page.querySelector("openclaw-model-accounts")).toBeNull();
      expect(page.querySelector('[id="profile.usageStatistics"]')).toBeNull();
    });
    harness.emitSnapshot({ selfProfileRetrying: true });
    await waitForSolid(() =>
      expect(page.querySelector("#settings-profile-access button")).not.toBeNull(),
    );
    harness.emitSnapshot({ selfProfileRetrying: false, selfProfileFailed: true });
    await waitForSolid(() => expect(page.querySelector("#settings-profile-access")).not.toBeNull());
    harness.emitSnapshot({
      selfProfileFailed: false,
      selfUser: { id: modelAccountProfile.id, name: "Ada" },
    });
    await waitForSolid(() => {
      expect(request).toHaveBeenCalledWith("users.self", {});
      expect(page.querySelector(".profile-hero__name")?.textContent).toBe("Ada");
      expect(page.querySelector(".profile-refresh")).toBe(refresh);
      expect(page.querySelector("#settings-profile-access")).toBeNull();
      expect(page.querySelector("openclaw-model-accounts")).toBeNull();
      expect(page.querySelector('[id="profile.usageStatistics"]')).toBeNull();
    });
    identity.resolve({ profile: modelAccountProfile });
    await waitForSolid(() => {
      expect(request).toHaveBeenCalledWith("users.prefs.get", {
        keys: [
          GIT_COAUTHOR_PREFERENCE_KEY,
          "github.prAttribution.enabled",
          "git.coauthor.organization",
        ],
      });
      expect(page.textContent).toContain("ada@example.test");
      expect(page.querySelector("#settings-profile-access")).not.toBeNull();
      expect(page.querySelector("openclaw-model-accounts")).not.toBeNull();
      expect(page.querySelector('a[id="profile.usageStatistics"]')?.textContent).toContain(
        "Usage statistics",
      );
      expect(input()).toMatchObject({ value: "Ada", disabled: true });
      expect(
        [
          ...page.querySelectorAll<HTMLInputElement>(
            '#settings-profile-attribution [role="switch"]',
          ),
        ].map((toggle) => toggle.disabled),
      ).toEqual([true, true]);
    });
    preferences.resolve({
      status: "ok",
      entries: { [GIT_COAUTHOR_PREFERENCE_KEY]: false, "github.prAttribution.enabled": true },
    });
    await waitForSolid(() => {
      expect(input()).toMatchObject({ value: "Ada", disabled: false });
      expect(
        [
          ...page.querySelectorAll<HTMLInputElement>(
            '#settings-profile-attribution [role="switch"]',
          ),
        ].map((toggle) => ({ checked: toggle.checked, disabled: toggle.disabled })),
      ).toEqual([
        { checked: false, disabled: false },
        { checked: true, disabled: false },
      ]);
    });
    harness.emitSnapshot({ phase: "stopped", client: null, selfUser: undefined });
    await waitForSolid(() => {
      expect(page.querySelector(".identity-name-control")).toBeNull();
      expect(page.querySelector("openclaw-personal-instructions")).toBe(personalInstructions);
    });
  } finally {
    page.unmount();
  }
});

it.each(["delayed", "rejected"] as const)(
  "settles app_open as ok at identity publication even when preferences are %s",
  async (prefsMode) => {
    const identity = createDeferred<{ profile: typeof modelAccountProfile }>();
    const preferences = createDeferred<{
      status: "ok";
      entries: Record<string, boolean>;
    }>();
    const recorded: Array<{ interaction?: string; outcome?: string; durationMs?: number }> = [];
    const request = mockRpc({
      "users.self": () => identity.promise,
      "users.prefs.get": () => preferences.promise,
      "users.listModelAccounts": () => ({
        profileId: modelAccountProfile.id,
        accounts: [],
        links: [],
      }),
      "users.github.status": () => disconnectedGitHub,
      [CONTROL_UI_INTERACTIONS_METHOD]: (params: unknown) => {
        if (params && typeof params === "object" && "samples" in params) {
          const samples = (params as { samples?: typeof recorded }).samples;
          if (Array.isArray(samples)) {
            recorded.push(...samples);
          }
        }
        return { accepted: 1 };
      },
    });
    const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
      id: modelAccountProfile.id,
      name: "Ada",
    });
    harness.emitHello(gatewayHelloForMethods([CONTROL_UI_INTERACTIONS_METHOD], ["operator.write"]));
    const stopTiming = startControlUiInteractionTiming(
      harness.context.gateway,
      {
        getState: () => ({ location: { pathname: "/profile" } }),
        subscribe: () => () => {},
      },
      "",
      () => true,
    );
    const page = mountProfilePage(harness.context);
    try {
      await waitForSolid(() => {
        expect(request).toHaveBeenCalledWith("users.self", {});
      });
      identity.resolve({ profile: modelAccountProfile });
      await waitForSolid(() => {
        expect(request).toHaveBeenCalledWith("users.prefs.get", {
          keys: [
            GIT_COAUTHOR_PREFERENCE_KEY,
            "github.prAttribution.enabled",
            "git.coauthor.organization",
          ],
        });
      });
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      if (prefsMode === "rejected") {
        preferences.reject(new Error("Preferences unavailable"));
        await waitForSolid(() => {
          expect(page.textContent).toContain("Preferences unavailable");
        });
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      }
      // Trigger a flush via visibility hide while preferences are still pending (delayed) or after rejection.
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(
        recorded
          .filter((s) => s.interaction === "app_open")
          .map((s) => `${String(s.interaction)}:${String(s.outcome)}`),
      ).toEqual(["app_open:ok"]);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
      preferences.resolve({ status: "ok", entries: {} });
      stopTiming();
      page.unmount();
    }
  },
);

it("keeps profile app_open across a superseded identity read when preferences change mid-flight", async () => {
  const firstIdentity = createDeferred<{ profile: typeof modelAccountProfile }>();
  const secondIdentity = createDeferred<{ profile: typeof modelAccountProfile }>();
  let selfCallCount = 0;
  const recorded: Array<{ interaction?: string; outcome?: string }> = [];
  const request = mockRpc({
    "users.self": () => {
      selfCallCount += 1;
      return selfCallCount === 1 ? firstIdentity.promise : secondIdentity.promise;
    },
    "users.prefs.get": () => ({ status: "ok", entries: {} }),
    "users.listModelAccounts": () => ({
      profileId: modelAccountProfile.id,
      accounts: [],
      links: [],
    }),
    "users.github.status": () => disconnectedGitHub,
    [CONTROL_UI_INTERACTIONS_METHOD]: (params: unknown) => {
      if (params && typeof params === "object" && "samples" in params) {
        const samples = (params as { samples?: typeof recorded }).samples;
        if (Array.isArray(samples)) {
          recorded.push(...samples);
        }
      }
      return { accepted: 1 };
    },
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], {
    id: modelAccountProfile.id,
    name: "Ada",
  });
  harness.emitHello(gatewayHelloForMethods([CONTROL_UI_INTERACTIONS_METHOD], ["operator.write"]));
  const stopTiming = startControlUiInteractionTiming(
    harness.context.gateway,
    {
      getState: () => ({ location: { pathname: "/profile" } }),
      subscribe: () => () => {},
    },
    "",
    () => true,
  );
  const page = mountProfilePage(harness.context);
  try {
    await waitForSolid(() => {
      expect(selfCallCount).toBe(1);
    });
    // A preference-changed event while users.self #1 is pending supersedes the initial read.
    harness.emitEvent({
      type: "event",
      event: "users.prefs.changed",
      payload: { profileId: modelAccountProfile.id },
    });
    await waitForSolid(() => {
      expect(selfCallCount).toBe(2);
    });
    firstIdentity.resolve({ profile: modelAccountProfile });
    secondIdentity.resolve({ profile: modelAccountProfile });
    await waitForSolid(() => {
      expect(page.textContent).toContain("ada@example.test");
    });
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(
      recorded
        .filter((s) => s.interaction === "app_open")
        .map((s) => `${String(s.interaction)}:${String(s.outcome)}`),
    ).toEqual(["app_open:ok"]);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
    firstIdentity.resolve({ profile: modelAccountProfile });
    secondIdentity.resolve({ profile: modelAccountProfile });
    stopTiming();
    page.unmount();
  }
});
