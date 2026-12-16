import { createRouter, definePage } from "@openclaw/uirouter";
import { getQueriesForElement } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { ToolsGitHubStatusResult } from "../../api/types.ts";
import { mountRouterOutlet, settleRouterOutlet } from "../../app/router-outlet.test-support.tsx";
import { createGitHubIdentityView } from "../../lib/reactive/domain-github-identity.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { restorePropertyDescriptor } from "../../test-helpers/property-descriptor.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  authorizationCode,
  availableIdentity,
  availableStatus,
  createMutationRunner,
  setupRequest,
  sharedTarget,
} from "./github-identity-harness.test-support.ts";
import type { GitHubAuthorizationState } from "./github-identity-shared.ts";
import {
  GitHubConnectionError,
  GitHubConnectionSetup,
  GitHubDetails,
  GitHubIdentity,
} from "./github-identity-view.tsx";
import { githubIdentityViewFixture } from "./github-identity.test-support.ts";

const writeText = vi.fn<(text: string) => Promise<void>>();
const fallback = vi.fn(() => true);
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue(undefined);
  fallback.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restorePropertyDescriptor(navigator, "clipboard", clipboardDescriptor);
  restorePropertyDescriptor(document, "execCommand", execCommandDescriptor);
});

describe("GitHub identity view", () => {
  it.each([
    ["failed", "Couldn’t renew GitHub access."],
    ["unavailable", "OpenClaw can’t renew GitHub access. An admin can sign in again."],
  ] as const)(
    "describes %s account renewal separately from current access",
    (refreshState, message) => {
      const view = mountSolid(() => (
        <GitHubDetails identity={{ ...availableIdentity, refreshState }} />
      ));
      expect(view.getByText("Account renewal").closest(".settings-row")?.textContent).toContain(
        message,
      );
    },
  );

  it.each([
    ["personal", false, false, "You need read access to view this GitHub account."],
    ["system", false, false, "You need admin access to change this GitHub account."],
    ["personal", true, false, "Sign in with a personal profile to change My GitHub."],
    ["agent", true, false, "You need admin access to change this GitHub account."],
  ] as const)(
    "explains %s account access without internal scopes",
    (scope, statusReadable, authorizable, message) => {
      const identity = githubIdentityViewFixture({
        connectionReady: true,
        scope,
        statusReadable,
        authorizable,
      });
      const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
      expect(view.getByText(message)).toBeTruthy();
      expect(view.container.textContent).not.toContain("operator.");
    },
  );

  it("keeps a failed sign-in summary separate from the raw detail", () => {
    const identity = githubIdentityViewFixture({
      connectionReady: true,
      authorizable: true,
      statusReadable: true,
      authorization: { phase: "failed", message: "Synthetic provider detail" },
    });
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    const summary = view.getByText("Couldn’t sign in to GitHub. Try again.");
    expect(summary.textContent).not.toContain("Synthetic provider detail");
    const details = view.container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("Synthetic provider detail");
  });

  it.each([
    ["access_denied", "GitHub sign-in was denied. Select Continue with GitHub to start again."],
    [
      "expired",
      "This one-time code is no longer active. Select Continue with GitHub to request a new code.",
    ],
    [
      "incorrect_device_code",
      "GitHub rejected the code for this sign-in. Select Continue with GitHub to request a new code.",
    ],
  ] as const)(
    "explains %s and only starts again on Continue with GitHub",
    async (status, message) => {
      const newCode = {
        ...authorizationCode,
        requestId: "44444444-4444-4444-8444-444444444444",
        userCode: "FAKE-5678",
      };
      const start = vi.fn().mockReturnValueOnce(authorizationCode).mockReturnValueOnce(newCode);
      const poll = vi.fn(() => ({ status }));
      const { identity } = setupRequest(
        { "tools.github.authorize.start": start, "tools.github.authorize.poll": poll },
        { mutation: true },
      );
      const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
      const continueWithGitHub = () => view.getByRole("button", { name: /^Continue with GitHub$/ });
      continueWithGitHub().click();
      await vi.advanceTimersByTimeAsync(authorizationCode.pollAfterMs);
      flush();

      expect(view.getByText(message)).toBeTruthy();
      expect(view.queryByText(authorizationCode.userCode)).toBeNull();
      await vi.advanceTimersByTimeAsync(authorizationCode.expiresInMs);
      expect(start).toHaveBeenCalledTimes(1);
      expect(poll).toHaveBeenCalledTimes(1);

      continueWithGitHub().click();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(start).toHaveBeenCalledTimes(2);
      expect(view.getByText(newCode.userCode)).toBeTruthy();
    },
  );

  it("shows device request and cancellation progress before the server settles", async () => {
    const start = createDeferred<typeof authorizationCode>();
    const cancel = createDeferred<{ cancelled: boolean }>();
    const { identity } = setupRequest({
      "tools.github.authorize.start": () => start.promise,
      "tools.github.authorize.cancel": () => cancel.promise,
    });
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    flush();
    view.getByRole("button", { name: "Continue with GitHub" }).click();
    flush();
    expect(view.getByText("Requesting code…")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Continue with GitHub" })).toBeNull();
    start.resolve(authorizationCode);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByText("ABCD-1234")).toBeTruthy();
    view.getByRole("button", { name: "Cancel" }).click();
    flush();
    expect(view.getByText("Requesting cancellation…")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();
    cancel.resolve({ cancelled: true });
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByRole("button", { name: "Continue with GitHub" })).toBeTruthy();
  });

  it("keeps cancellation uncertainty and details separate while allowing another attempt", async () => {
    const cancel = vi.fn().mockRejectedValueOnce(new Error("Synthetic Gateway detail"));
    cancel.mockResolvedValueOnce({ cancelled: true });
    const { identity } = setupRequest({
      "tools.github.authorize.start": () => authorizationCode,
      "tools.github.authorize.cancel": cancel,
    });
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    await identity.startAuthorization();
    flush();
    view.getByRole("button", { name: "Cancel" }).click();
    await vi.advanceTimersByTimeAsync(0);
    flush();

    expect(view.getByText("Couldn’t confirm cancellation")).toBeTruthy();
    expect(view.getByText("Sign-in may still be active.")).toBeTruthy();
    const details = view.container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("Synthetic Gateway detail");
    expect(view.getByText("Synthetic Gateway detail").closest("details")).toBe(details);

    view.getByRole("button", { name: "Try canceling again" }).click();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(view.getByRole("button", { name: "Continue with GitHub" })).toBeTruthy();
  });

  it("retires the owned status request when its view unmounts", async () => {
    const pending = createDeferred<ReturnType<typeof availableStatus>>();
    const client = createTestGatewayClient(vi.fn().mockReturnValue(pending.promise));
    let identity!: ReturnType<typeof createGitHubIdentityView>;
    const view = mountSolid(() => {
      identity = createGitHubIdentityView();
      return <GitHubIdentity identity={identity} onOpenConnections={vi.fn()} />;
    });
    flush();
    identity.sync({
      client,
      connected: true,
      permissionsReady: true,
      target: sharedTarget(),
      statusReadable: true,
      configurable: true,
      authorizable: true,
      clientRevision: 1,
    });
    let retired = false;
    const reading = identity.verify()?.then(() => {
      retired = true;
    });
    flush();
    view.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(retired).toBe(true);
    pending.resolve(availableStatus("system"));
    await reading;
  });

  it("shows a failed status read and clears it while retrying", async () => {
    const first = createDeferred<ReturnType<typeof availableStatus>>();
    const retry = createDeferred<ReturnType<typeof availableStatus>>();
    const { identity } = setupRequest(
      vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise),
    );
    const view = mountSolid(() => (
      <GitHubIdentity identity={identity} onOpenConnections={vi.fn()} />
    ));
    const reading = identity.verify();
    flush();
    expect(view.getByText("Loading account status…")).toBeTruthy();
    first.reject(new Error("Synthetic GitHub status unavailable"));
    await expect(reading).rejects.toThrow("Synthetic GitHub status unavailable");
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByRole("alert").textContent).toContain("Synthetic GitHub status unavailable");
    expect(view.getByText("Couldn’t load account status. Try again.")).toBeTruthy();
    expect(view.queryByText("No verified account")).toBeNull();
    expect(view.queryByText("Uses the shared agent account")).toBeNull();
    identity.showPatFallback();
    await identity.configure();
    flush();
    expect(view.getByRole("alert").textContent).toContain(
      "Paste a fine-grained personal access token first.",
    );
    view.getByRole("button", { name: "Verify" }).click();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByText("Loading account status…")).toBeTruthy();
    retry.resolve(availableStatus("system"));
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByText("@managed-user")).toBeTruthy();
    expect(view.getByText("Verified")).toBeTruthy();
  });

  it("shows account absence only after a successful status read and retires it on access loss", async () => {
    const pending = createDeferred<ToolsGitHubStatusResult>();
    const { identity, sync } = setupRequest(() => pending.promise, { context: { scope: "agent" } });
    const view = mountSolid(() => (
      <GitHubIdentity identity={identity} onOpenConnections={vi.fn()} />
    ));
    const expectUnknown = () => {
      expect(view.queryByText("No verified account")).toBeNull();
      expect(view.queryByText("Uses the shared agent account")).toBeNull();
    };
    flush();
    expectUnknown();
    expect(view.getByText("Status not loaded")).toBeTruthy();
    const reading = identity.verify();
    flush();
    expectUnknown();
    expect(view.getByText("Loading account status…")).toBeTruthy();
    const empty = {
      ...availableStatus().effective,
      source: "system-detected" as const,
      credentialState: "unavailable" as const,
      account: null,
    };
    pending.resolve({
      agentId: "main",
      selectedScope: "agent",
      selected: { scope: "agent", configured: false, identity: null },
      effective: empty,
    });
    await reading;
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByText("No verified account")).toBeTruthy();
    expect(view.getByText("Uses the shared agent account")).toBeTruthy();
    sync({ statusReadable: false, configurable: false, authorizable: false });
    flush();
    expectUnknown();
    expect(view.getByText("Status not loaded")).toBeTruthy();
  });

  it("shows one shared error when the other identity read is still pending", async () => {
    const personal = createDeferred();
    const system = createDeferred();
    const view = mountSolid(() => (
      <GitHubConnectionError
        error={null}
        completion={personal.promise}
        secondaryCompletion={system.promise}
      />
    ));
    system.reject(new Error("Synthetic shared GitHub failure"));
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getAllByRole("alert")).toHaveLength(1);
    expect(view.getByRole("alert").textContent).toContain("Synthetic shared GitHub failure");
    personal.resolve();
  });

  it("retires saving presentation when a pending PAT command loses its scope", async () => {
    const oldSecret = createDeferred<unknown>();
    const newSecret = createDeferred<unknown>();
    const secrets = [oldSecret, newSecret];
    const { identity, sync } = setupRequest(
      async (method) => {
        if (method === "secrets.store.set") {
          return secrets.shift()!.promise;
        }
        if (method === "tools.github.configure") {
          return { ...availableStatus(), agentId: "replacement" };
        }
        return { ok: true };
      },
      { mutation: true, context: { scope: "agent" } },
    );
    identity.showPatFallback();
    identity.setDraft("token", "synthetic-first-token");
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    const oldSaving = identity.configure();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByRole("button", { name: "Saving…" })).toHaveProperty("disabled", true);
    sync({ agentId: "replacement" });
    await oldSaving;
    await vi.advanceTimersByTimeAsync(0);
    identity.showPatFallback();
    identity.setDraft("token", "synthetic-new-token");
    flush();
    const saving = identity.configure();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.getByRole("button", { name: "Saving…" })).toHaveProperty("disabled", true);
    oldSecret.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(identity.read().status).toBeNull();
    newSecret.resolve({ ok: true });
    await saving;
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(view.queryByRole("button", { name: "Saving…" })).toBeNull();
  });

  it("leaves the GitHub panel while its admitted PAT command remains pending", async () => {
    const stored = createDeferred<unknown>();
    const request = vi.fn(async (method: string) =>
      method === "secrets.store.set" ? stored.promise : availableStatus("system"),
    );
    const client = createTestGatewayClient(request);
    let identity!: ReturnType<typeof createGitHubIdentityView>;
    const router = createRouter({
      routes: [
        definePage({
          id: "github",
          path: "/github",
          component: () => ({
            renderSolid: () => {
              identity = createGitHubIdentityView({
                runExternalMutation: createMutationRunner(client),
              });
              // Profile shows the account summary with its setup beneath it.
              return (
                <>
                  <GitHubIdentity identity={identity} onOpenConnections={vi.fn()} />
                  <GitHubConnectionSetup identity={identity} />
                </>
              );
            },
          }),
        }),
        definePage({
          id: "destination",
          path: "/destination",
          component: () => ({
            renderSolid: () => (
              <section aria-label="Destination body">The replacement route is ready.</section>
            ),
          }),
        }),
      ],
    });
    const view = mountSolid(() => (
      <button onClick={() => void router.navigate("destination", {})}>Open destination</button>
    ));
    const outlet = mountRouterOutlet({ router });
    const routed = getQueriesForElement(outlet);
    onTestFinished(() => {
      stored.resolve({ ok: true });
      outlet.dispose();
      view.unmount();
      router.stop();
    });
    await router.navigate("github", {});
    await settleRouterOutlet(outlet);
    flush();
    identity.sync({
      client,
      connected: true,
      permissionsReady: true,
      target: sharedTarget(),
      statusReadable: true,
      configurable: true,
      authorizable: true,
      clientRevision: 1,
    });
    identity.showPatFallback();
    flush();
    const input = routed.getByLabelText("Fine-grained PAT");
    if (!(input instanceof HTMLInputElement)) {
      throw new Error("Expected PAT input");
    }
    input.value = "synthetic-navigation-token";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    routed.getByRole("button", { name: "Save account" }).click();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    let destination: HTMLElement | undefined;
    try {
      expect(routed.getByRole("button", { name: "Saving…" })).toHaveProperty("disabled", true);
      expect(routed.getByRole("button", { name: "Verify" })).toHaveProperty("disabled", true);
      view.getByRole("button", { name: "Open destination" }).click();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      destination = routed.getByRole("region", { name: "Destination body" });
      expect(destination.textContent).toBe("The replacement route is ready.");
      expect(outlet.querySelector("openclaw-github-identity")).toBeNull();
      expect(routed.queryByLabelText("Fine-grained PAT")).toBeNull();
      expect(routed.queryByRole("button", { name: "Saving…" })).toBeNull();
      expect(request.mock.calls.map(([method]) => method)).toEqual(["secrets.store.set"]);
    } finally {
      stored.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "secrets.store.set",
      "secrets.store.delete",
    ]);
    expect(identity.read().status).toBeNull();
    expect(routed.getByRole("region", { name: "Destination body" })).toBe(destination);
    expect(outlet.querySelector("openclaw-github-identity")).toBeNull();
    expect(routed.queryByLabelText("Fine-grained PAT")).toBeNull();
  });

  it("retires pending authorization-code copying only when its payload changes", async () => {
    const pending = createDeferred();
    writeText.mockReturnValueOnce(pending.promise);
    type AuthorizationCode = Extract<GitHubAuthorizationState, { userCode: string }>;
    let updateAuthorization: (patch: Partial<AuthorizationCode>) => void = () => {};
    const view = mountSolid(() => {
      const [authorization, setAuthorization] = createSignal<AuthorizationCode>({
        ...authorizationCode,
        phase: "code",
        userCode: "first",
        displayExpiresAtMs: 70_000,
      });
      updateAuthorization = (patch) => setAuthorization((value) => ({ ...value, ...patch }));
      const fixture = githubIdentityViewFixture({ authorizable: true, connectionReady: true });
      const identity = {
        ...fixture,
        read: () => ({ ...fixture.read(), authorization: authorization() }),
      };
      return <GitHubConnectionSetup identity={identity} />;
    });
    const button = view.container.querySelector<HTMLButtonElement>(".github-device-code + button")!;
    button.click();
    expect(writeText).toHaveBeenCalledOnce();
    updateAuthorization({ phase: "pending" });
    flush();
    expect(view.container.querySelector(".github-device-code + button")).toBe(button);
    expect(view.getByText("Waiting for approval…")).toBeTruthy();
    updateAuthorization({ userCode: "second" });
    flush();
    const current = view.container.querySelector<HTMLButtonElement>(
      ".github-device-code + button",
    )!;
    expect(current).not.toBe(button);
    expect(current.disabled).toBe(false);
    pending.reject(new Error("Synthetic clipboard rejection"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fallback).not.toHaveBeenCalled();
    expect(current.dataset.copyState).toBeUndefined();
    current.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText.mock.calls.map(([text]) => text)).toEqual(["first", "second"]);
    expect(current.dataset.copyState).toBe("copied");
  });

  it("says the sign-in check will retry automatically while the code stays active", () => {
    const identity = githubIdentityViewFixture({
      connectionReady: true,
      authorizable: true,
      authorizationActive: true,
      authorization: {
        ...authorizationCode,
        phase: "network_error",
        displayExpiresAtMs: Date.now() + authorizationCode.expiresInMs,
      },
    });
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    expect(view.getByText("Couldn’t check GitHub sign-in. Retrying automatically.")).toBeTruthy();
    expect(view.getByText(authorizationCode.userCode)).toBeTruthy();
  });

  it("announces authorization-code copy outcomes in a status region", async () => {
    const authorization: Extract<GitHubAuthorizationState, { userCode: string }> = {
      ...authorizationCode,
      phase: "code",
      displayExpiresAtMs: 70_000,
    };
    const fixture = githubIdentityViewFixture({ authorizable: true, connectionReady: true });
    const identity = { ...fixture, read: () => ({ ...fixture.read(), authorization }) };
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    const statusText = () =>
      [...view.container.querySelectorAll('.github-device-code ~ [role="status"]')].map(
        (node) => node.textContent,
      );
    const button = view.container.querySelector<HTMLButtonElement>(".github-device-code + button")!;
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(statusText()).toEqual(["Copied"]);

    await vi.advanceTimersByTimeAsync(1500);
    writeText.mockRejectedValueOnce(new Error("Synthetic clipboard rejection"));
    fallback.mockReturnValueOnce(false);
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(statusText()).toEqual(["Couldn’t copy. Try again."]);
  });

  it("keeps the focused PAT field across draft and mutation updates", async () => {
    const stored = createDeferred<unknown>();
    const { identity } = setupRequest(
      async (method) => (method === "secrets.store.set" ? stored.promise : { ok: true }),
      {
        context: { scope: "agent" },
        runExternalMutation: async () => ({
          ok: false,
          reason: "unavailable",
          error: "Not dispatched in this view test.",
        }),
      },
    );
    identity.showPatFallback();
    const view = mountSolid(() => <GitHubConnectionSetup identity={identity} />);
    const input = view.container.querySelector<HTMLInputElement>(".settings-secret input")!;
    input.focus();
    input.value = "synthetic-pat";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(identity.read().draft.token).toBe("synthetic-pat");
    expect(view.container.querySelector(".settings-secret input")).toBe(input);
    expect(document.activeElement).toBe(input);
    const saving = identity.configure();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("synthetic-pat");
    expect(view.container.querySelector(".settings-secret input")).toBe(input);
    identity.dispose();
    stored.resolve({ ok: true });
    await saving;
  });
});
