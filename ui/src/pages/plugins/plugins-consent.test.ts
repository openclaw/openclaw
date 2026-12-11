/* @vitest-environment jsdom */

import { createRoot, onCleanup } from "solid-js";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayEventListener } from "../../api/gateway.ts";
import { i18n } from "../../i18n/index.ts";
import { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import type {
  PluginInstallRequest,
  PluginListResult,
  PluginMutationResult,
} from "../../lib/plugins/index.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { pluginInstallOperations } from "./install-progress.ts";
import type { PluginRowMessage } from "./plugin-row-message.tsx";
import { createPluginsConsent } from "./plugins-consent.ts";
import {
  createContext,
  createGateway,
  createPlugin,
  createResult,
} from "./plugins-page.test-support.ts";

beforeEach(() => i18n.setLocale("en"));

function createConsentHarness(
  handler: GatewayRequestHandler,
  refreshConfig: ReturnType<typeof createContext>["runtimeConfig"]["refresh"] = async () =>
    undefined,
) {
  const request = createGatewayRequestMock(handler);
  const client = createTestGatewayClient(request);
  const listeners = new Set<GatewayEventListener>();
  client.addEventListener = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const { gateway: applicationGateway, emit } = createGateway(client);
  applicationGateway.subscribeEvents = (listener) => client.addEventListener(listener);
  const gateway = new GatewayPageBinding(vi.fn(), { getGateway: () => applicationGateway });
  gateway.connect();
  let result = createResult(available);
  let messages = new Map<string, PluginRowMessage>();
  const busy = new Map<string, boolean>();
  const context = createContext(applicationGateway, refreshConfig);
  const applyMutationResult = vi.fn();
  const refreshCatalog = async (): Promise<void> => {
    let next: PluginListResult;
    try {
      next = await client.request<PluginListResult>("plugins.list", {});
    } catch {
      return;
    }
    messages = new Map(Object.entries(consent.reconcileInstallMessages(next)));
    result = next;
  };
  const consent: ReturnType<typeof createPluginsConsent> = createRoot((dispose) => {
    onTestFinished(dispose);
    onCleanup(() => gateway.dispose());
    return createPluginsConsent({
      gateway,
      getContext: () => context,
      getResult: () => result,
      canMutate: () => true,
      isBusy: (key) => busy.get(key) === true,
      setBusy: (key, action) => busy.set(key, Boolean(action)),
      setMessage: (key, message) => (message ? messages.set(key, message) : messages.delete(key)),
      getMessages: () => Object.fromEntries(messages),
      clearPageNotice: () => {},
      closeDetails: () => {},
      applyMutationResult,
      refreshCatalogAfterMutation: refreshCatalog,
      presentMutation: ({ result: pending }) => pending,
      onChange: () => {},
    });
  });
  return {
    consent,
    reconnect: () => {
      emit(client, false);
      emit(client, true);
    },
    context,
    request,
    listeners,
    progress: consent.read().installProgress,
    message: (key: string) => messages.get(key),
    emit: (requestId: string, status = "started") => {
      for (const listener of listeners) {
        listener({
          type: "event",
          event: "plugins.install.progress",
          payload: activity(requestId, status),
        });
      }
    },
    refresh: refreshCatalog,
    applyMutationResult,
  };
}

const available = createPlugin({
  id: "calendar-runtime",
  packageName: "community-calendar",
  installed: false,
  state: "not-installed",
});
const installed = { ...available, installed: true, enabled: true, state: "error" as const };
const installRequest: PluginInstallRequest = {
  source: "clawhub",
  packageName: "community-calendar",
};
const rowKey = "plugin:calendar-runtime";
function serverFailure(
  details?: Record<string, unknown>,
  message = "Try again",
  retryable = false,
) {
  const error = new GatewayRequestError({ code: "UNAVAILABLE", message, details, retryable });
  retainGatewayResponsePayload(error, undefined);
  return error;
}
const activity = (requestId: string, status = "started") => ({
  requestId,
  activityId: "activity",
  stage: "dependencies",
  status,
});

it("correlates concurrent install progress and retires listeners on success and failure", async () => {
  const firstResponse = deferred<PluginMutationResult>();
  const secondResponse = deferred<PluginMutationResult>();
  let nextRequest = 0;
  const { consent, progress, message, emit, listeners, applyMutationResult } = createConsentHarness(
    async (method, _params, options) => {
      if (method === "plugins.install") {
        const index = nextRequest++;
        options?.onSent?.(`request-${index}`);
        return index === 0 ? firstResponse.promise : secondResponse.promise;
      }
      if (method === "plugins.list") {
        return createResult(available);
      }
      throw new Error(`Unexpected request: ${method}`);
    },
  );
  const firstIdentity = "npm:one";
  const secondIdentity = "npm:two";
  const one = consent.install({ source: "npm", spec: "one" }, firstIdentity);
  const two = consent.install({ source: "npm", spec: "two" }, secondIdentity);
  emit("request-1");
  expect(progress.get(firstIdentity)?.activities).toEqual([]);
  expect(progress.get(secondIdentity)?.activities).toEqual([activity("request-1")]);
  emit("request-0");
  emit("request-0", "invented");
  expect(progress.get(firstIdentity)?.activities).toEqual([activity("request-0")]);
  const result: PluginMutationResult = {
    ok: true,
    plugin: createPlugin({ id: "one" }),
    restartRequired: false,
  };
  firstResponse.resolve(result);
  await one;
  expect(applyMutationResult).toHaveBeenCalledWith(result);
  emit("request-0", "completed");
  expect(progress.has(firstIdentity)).toBe(false);
  expect(listeners.size).toBe(1);
  secondResponse.reject(new Error("registry unavailable"));
  await two;
  expect(message(secondIdentity)?.text).toContain("registry unavailable");
  expect(listeners.size).toBe(0);
});

it.each(["transport", "saved"] as const)(
  "retains admitted and %s outcomes across same-client reconnect",
  async (kind) => {
    const response = deferred<PluginMutationResult>();
    const { consent, progress, reconnect } = createConsentHarness(async (method) => {
      if (method === "plugins.install") {
        return response.promise;
      }
      if (method === "plugins.list") {
        return createResult(available);
      }
      throw new Error("Unexpected request: " + method);
    });
    const pending = consent.install(installRequest, rowKey);
    const admitted = progress.get(rowKey);
    expect(admitted).toBeDefined();
    reconnect();
    expect(progress.get(rowKey)).toBe(admitted);
    response.reject(
      kind === "saved"
        ? new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Saved but not activated",
            details: { persistence: { operation: "install", pluginId: available.id } },
          })
        : new Error("Connection lost before the receipt"),
    );
    await pending;
    const finished = progress.get(rowKey);
    expect(finished?.failure).toBeDefined();
    expect(finished?.retry).toBeUndefined();
    reconnect();
    expect(progress.get(rowKey)).toBe(finished);
  },
);

it("blocks repeat install when saved-state reads fail, then reconciles aliases", async () => {
  let inventoryFails = true;
  const otherInstall = deferred<never>();
  const otherRequest: PluginInstallRequest = { source: "npm", spec: "another-plugin" };
  const { consent, progress, message, refresh, request } = createConsentHarness(
    async (method, params) => {
      if (method === "plugins.install") {
        if (params === otherRequest) {
          return otherInstall.promise;
        }
        throw new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "Plugin startup failed",
          details: {
            persistence: { operation: "install", pluginId: available.id },
            runtime: { phase: "activate", committed: false },
            installPolicyCode: "install_policy_warning_acknowledgement_required",
            targetName: "community-calendar",
            targetType: "plugin",
            requestMode: "install",
            reason: "Do not retry a saved installation",
          },
        });
      }
      if (method === "plugins.list") {
        if (inventoryFails) {
          throw new Error("Catalog refresh unavailable");
        }
        return createResult(installed);
      }
      throw new Error(`Unexpected request: ${method}`);
    },
    async () => {
      throw new Error("Config refresh unavailable");
    },
  );
  const installCalls = () => request.mock.calls.filter(([method]) => method === "plugins.install");
  const alias = "clawhub:community-calendar";
  await consent.install(installRequest, alias);
  expect(message(rowKey)?.text).toContain("Plugin startup failed");
  expect(message(rowKey)?.text).toContain("Config refresh unavailable");
  expect(message(alias)?.savedInstall).toBe(available.id);
  expect(message(alias)?.installPolicyWarning).toBeUndefined();
  await consent.install(installRequest, alias);
  await consent.install(installRequest, rowKey);
  expect(installCalls()).toHaveLength(1);
  const otherIdentity = "npm:another-plugin";
  const installingOther = consent.install(otherRequest, otherIdentity);
  await waitForSolid(() => expect(progress.has(otherIdentity)).toBe(true));
  expect(progress.get(alias)).toMatchObject({ finishedAt: expect.any(Number), retry: undefined });
  inventoryFails = false;
  await refresh();
  flush();
  expect(progress.has(alias)).toBe(false);
  expect(progress.has(otherIdentity)).toBe(true);
  expect(progress.get(otherIdentity)?.finishedAt).toBeUndefined();
  expect(message(alias)).toBeUndefined();
  expect(message(rowKey)?.text).toContain("Plugin startup failed");
  otherInstall.reject(new Error("Another registry is unavailable"));
  await installingOther;
  flush();
  expect(message(otherIdentity)?.text).toContain("Another registry is unavailable");
  expect(message(otherIdentity)?.text).toContain("Reconnect and check installed plugins");
  expect(progress.get(otherIdentity)).toMatchObject({
    failure: { title: "Installation status unknown" },
    retry: undefined,
    finishedAt: expect.any(Number),
  });
});

it("reports an update-suspended install as blocked without sending it", async () => {
  const { consent, context, message, progress, request } = createConsentHarness(async (method) => {
    throw new Error(`Unexpected request: ${method}`);
  });
  vi.mocked(context.runtimeConfig.runExternalMutation).mockResolvedValueOnce({
    ok: false,
    reason: "suspended",
    error: "Configuration writes are temporarily suspended.",
  });
  const identity = "clawhub:community-calendar";
  await consent.install(installRequest, identity);
  expect(request.mock.calls.some(([method]) => method === "plugins.install")).toBe(false);
  expect(message(identity)).toEqual({
    kind: "error",
    text: "OpenClaw is updating. Try installing the plugin when the update finishes.",
  });
  expect(progress.has(identity)).toBe(false);
});

it.each([
  ["unknown persistence", undefined],
  [
    "invalid configuration",
    { pluginInstallRejected: true, pluginInstallCode: "config_mutation_blocked" },
  ],
  ["incomplete persistence", { pluginInstallRejected: true, persistence: {} }],
] as const)("does not repeat an install after %s", async (_kind, details) => {
  const { consent, progress, request } = createConsentHarness(async () => {
    throw serverFailure(details);
  });
  await consent.install(installRequest, rowKey);
  await consent.install(installRequest, rowKey);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["plugins.install"]);
  expect(progress.get(rowKey)?.retry).toBeUndefined();
  await consent.retryInstall(rowKey);
  expect(request).toHaveBeenCalledTimes(1);
});

it("retries the original unpersisted installation exactly once", async () => {
  const next = deferred<PluginMutationResult>();
  let attempts = 0;
  const { consent, progress, request } = createConsentHarness(async (method) => {
    if (method === "plugins.list") {
      return createResult(installed);
    }
    if (++attempts === 1) {
      throw serverFailure({ pluginInstallRejected: true });
    }
    return next.promise;
  });
  const chatRequest = { ...installRequest, sessionKey: "global", agentId: "research" };
  await consent.install(chatRequest, rowKey);
  expect(progress.get(rowKey)?.retry).toEqual({ kind: "install", request: installRequest });
  const pending = consent.retryInstall(rowKey);
  await consent.retryInstall(rowKey);
  next.resolve({ ok: true, plugin: installed, restartRequired: false });
  await pending;
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["plugins.install", chatRequest],
    ["plugins.install", installRequest],
    ["plugins.list", {}],
  ]);
});

const catalogKey = "install:catalog-id-not-runtime-id";
const savedReceipt = { operation: "install", pluginId: available.id };
const drain = {
  operationId: "install-1",
  generation: 4,
  phase: "drain",
  committed: false,
  pluginIds: ["other", available.id],
};

it("never infers activation recovery from a saved phase or a timeout message", async () => {
  const { consent, request, progress } = createConsentHarness(async (method) => {
    if (method === "plugins.list") {
      return createResult(available);
    }
    throw serverFailure({ persistence: savedReceipt, runtime: drain }, "Activation timed out");
  });
  await consent.install(installRequest, catalogKey);
  await consent.retryInstall(catalogKey);
  expect(progress.get(catalogKey)?.retry).toBeUndefined();
  expect(request.mock.calls.map(([method]) => method)).toEqual(["plugins.install", "plugins.list"]);
});

it.each(["restart", "failure", "uninstall"] as const)(
  "preserves only the saved reload across contention and respects %s outcomes",
  async (outcome) => {
    const reload = deferred<unknown>();
    const { consent, request, context, progress, message, applyMutationResult } =
      createConsentHarness(async (method) => {
        if (method === "plugins.install") {
          throw serverFailure(
            { persistence: savedReceipt, runtime: drain, retryActivation: true },
            "Did not finish draining",
          );
        }
        if (method === "plugins.reload") {
          return reload.promise;
        }
        if (method === "plugins.list") {
          return createResult(installed);
        }
        throw new Error("Unexpected method: " + method);
      });
    await consent.install(installRequest, catalogKey);
    expect(progress.get(catalogKey)?.retry).toEqual({ kind: "reload", pluginId: available.id });
    if (outcome === "uninstall") {
      pluginInstallOperations(context.gateway).reconcilePluginInventory(
        "removed",
        "catalog-id-not-runtime-id",
        available.id,
      );
      await consent.retryInstall(catalogKey);
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "plugins.install",
        "plugins.list",
      ]);
      return;
    }
    request.mockRejectedValueOnce(serverFailure({ mutationAccepted: false }, "Lease held", true));
    await consent.retryInstall(catalogKey);
    expect(progress.get(catalogKey)?.retry).toEqual({ kind: "reload", pluginId: available.id });
    const pending = consent.retryInstall(catalogKey);
    expect(consent.getActiveInstall(rowKey)?.finishedAt).toBeUndefined();
    expect(consent.getActiveInstall(rowKey)).toBeDefined();
    await consent.retryInstall(catalogKey);
    await consent.install(installRequest, catalogKey);
    await consent.mutateInstalledPlugin(available.id, "enable");
    if (outcome === "failure") {
      reload.reject(
        serverFailure(
          { mutationAccepted: false, retryActivation: true, runtime: drain },
          "Reload status unknown",
          true,
        ),
      );
    } else {
      reload.resolve({
        ok: true,
        pluginIds: [available.id],
        runtime: { operationId: "reload", generation: 5, pluginIds: [available.id] },
        restartRequired: true,
        warnings: ["Review plugin settings."],
      });
    }
    await pending;
    await consent.retryInstall(catalogKey);
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["plugins.install", installRequest],
      ["plugins.list", {}],
      ["plugins.reload", { plugins: [{ pluginId: available.id }] }],
      ["plugins.list", {}],
      ["plugins.reload", { plugins: [{ pluginId: available.id }] }],
      ["plugins.list", {}],
    ]);
    expect(applyMutationResult).not.toHaveBeenCalled();
    if (outcome === "failure") {
      expect(progress.get(catalogKey)?.failure?.detail).toContain("Reload status unknown");
      expect(progress.get(catalogKey)?.retry).toBeUndefined();
      expect(message(catalogKey)?.kind).toBe("error");
    } else {
      expect(progress.has(catalogKey)).toBe(false);
      expect(message(catalogKey)).toMatchObject({
        kind: "warning",
        text: "Review plugin settings.\nGateway restart required.",
      });
    }
  },
);

it.each([false, true])(
  "dispatches accepted setup only to its original connection (reconnected: %s)",
  async (reconnected) => {
    const review = {
      reviewToken: "a".repeat(64),
      plugins: [
        {
          pluginId: "calendar-runtime",
          name: "Calendar",
          setup: {
            serviceId: "prepare",
            description: "Prepare local data.",
            downloads: [],
            resources: [],
            configChanges: [],
          },
        },
      ],
    };
    let installs = 0;
    const harness = createConsentHarness(async (method, params) => {
      if (method === "plugins.install") {
        installs++;
        if (installs === 1) {
          throw serverFailure({ installSetup: review, pluginInstallRejected: true });
        }
        expect(params).toEqual({ ...installRequest, acknowledgeSetup: review.reviewToken });
        return { ok: true, plugin: installed, restartRequired: false };
      }
      if (method === "plugins.list") {
        return createResult(installs > 1 ? installed : available);
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    await harness.consent.install(installRequest, rowKey);
    expect(harness.consent.read().consent?.setupReview).toEqual(review);
    expect(harness.progress.has(rowKey)).toBe(false);
    if (reconnected) {
      harness.reconnect();
    }
    harness.consent.confirm();
    await waitForSolid(() => expect(installs).toBe(reconnected ? 1 : 2));
  },
);
