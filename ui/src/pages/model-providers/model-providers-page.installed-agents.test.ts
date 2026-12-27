/* @vitest-environment jsdom */

import { within } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { WizardNextResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ConfigPatchAck } from "../../lib/config/config-draft-model.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  drainPageUpdates,
  unmountPage,
  createHarness,
  waitForProviders,
  requestCount,
  type ModelProvidersPageTestElement,
} from "./model-providers-page.test-support.tsx";
type Page = ModelProvidersPageTestElement;

useMockCleanup({ clearBody: true });

const agent = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  runtimeId: `acp-${id}`,
  installation: "installed",
  enabled: true,
  ...overrides,
});
const inventory = (enabled = true) => ({ agents: [agent("opencode", "OpenCode", { enabled })] });
const catalogModel = (provider = "acp-opencode") => ({ provider, id: "cedar", name: "Cedar" });
type Request = ReturnType<typeof createHarness>["request"];
type RequestParams = { answer?: { value?: unknown }; refresh?: boolean };

function handleRequests(
  request: Request,
  handlers: Record<string, (params?: RequestParams) => unknown>,
) {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params?: RequestParams) =>
    handlers[method] ? handlers[method](params) : original(method),
  );
}

function createAgentsHarness(listAgents: () => Promise<unknown>) {
  const harness = createHarness("main");
  harness.snapshot.hello!.features!.methods!.push("acpx.agents.list");
  handleRequests(harness.request, {
    "acpx.agents.list": listAgents,
    "models.list": () => ({ models: [catalogModel()] }),
  });
  return harness;
}

function opencodeHarness(enabled: () => boolean = () => true) {
  return createAgentsHarness(async () => inventory(enabled()));
}
const wizard = (page: Page) => page.querySelector(".model-setup-wizard");
const primary = (page: Page) =>
  page.querySelector<HTMLButtonElement>(".model-setup-wizard .btn.primary")!;

function agentRow(page: Page, id: string) {
  return page.querySelector<HTMLElement>(`[data-installed-agent="${id}"]`);
}

async function mountAgents(
  context: ApplicationContext,
  config?: Parameters<typeof waitForProviders>[1],
) {
  const page = appendPage(context);
  await waitForProviders(page, config);
  await waitForSolid(() => expect(agentRow(page, "opencode")).not.toBeNull());
  return page;
}
const toggle = (page: Page, id = "opencode") =>
  agentRow(page, id)!.querySelector<HTMLInputElement>('.settings-toggle__input[role="switch"]')!;
const clickAgent = (page: Page) =>
  agentRow(page, "opencode")!.querySelector<HTMLElement>(".settings-row__title")!.click();
const agentText = (page: Page) => agentRow(page, "opencode")?.textContent;
const refreshButton = (page: Page, scope = "") =>
  page.querySelector<HTMLButtonElement>(`${scope} .model-providers__refresh-button`)!;
const nativeAgents = (enabled: boolean) => ({
  plugins: { entries: { acpx: { config: { nativeAgents: { opencode: enabled } } } } },
});
function consentRequest(
  request: Request,
  answer: (value: unknown) => unknown,
  step: { message?: string; title?: string } = {},
  cancel = false,
) {
  handleRequests(request, {
    "openclaw.setup.runtime.start": () => ({ done: false, status: "running" }),
    "wizard.next": (params) =>
      params?.answer
        ? answer(params.answer.value)
        : {
            done: false,
            status: "running",
            step: { id: "runtime-consent", type: "confirm", message: "Allow runtime?", ...step },
          },
    ...(cancel ? { "wizard.cancel": () => ({ status: "cancelled" }) } : {}),
  });
}

async function openConsent(context: ApplicationContext, message = "Allow runtime?") {
  const page = await mountAgents(context);
  clickAgent(page);
  await waitForSolid(() => expect(wizard(page)?.textContent).toContain(message));
  return page;
}

it("keeps the loaded inventory visible across a same-client reconnect, but not a new client", async () => {
  const refreshing = deferred<ReturnType<typeof inventory>>();
  const replacement = deferred<ReturnType<typeof inventory>>();
  let replace = false;
  let replacementReads = 0;
  const { context, snapshot, gatewaySource, publishPhase, request } = createAgentsHarness(
    async () => {
      if (!replace) {
        return inventory();
      }
      return ++replacementReads === 1 ? refreshing.promise : replacement.promise;
    },
  );
  const page = appendPage(context);
  try {
    await waitForSolid(() => expect(agentRow(page, "opencode")).not.toBeNull());
    const row = agentRow(page, "opencode");
    replace = true;
    publishPhase("offline");
    await page.updateComplete;
    expect(agentRow(page, "opencode")).toBe(row);
    publishPhase("connected");
    await page.updateComplete;
    expect(agentRow(page, "opencode")).toBe(row);
    gatewaySource.publish({ ...snapshot, client: createTestGatewayClient(request) });
    await page.updateComplete;
    expect(agentRow(page, "opencode")).toBeNull();
    replacement.resolve({ agents: [agent("opencode", "New OpenCode")] });
    await waitForSolid(() => expect(agentText(page)).toContain("New OpenCode"));
    expect(agentRow(page, "opencode")).not.toBe(row);
  } finally {
    refreshing.resolve({ agents: [] });
  }
});

it("enables for the selected agent through the shared consent wizard", async () => {
  const restoreDialog = installDialogPolyfill();
  let enabled = false;
  const { context, request, runtimeConfig, settingsAgentSelection } = opencodeHarness(
    () => enabled,
  );
  settingsAgentSelection.state.selectedId = "writer";
  consentRequest(
    request,
    (value) => {
      enabled = value === true;
      return { done: true, status: "done" };
    },
    {
      title: "Installed agent permissions",
      message: "Allow this runtime to execute code?",
    },
  );
  const page = await openConsent(context, "Allow this runtime to execute code?");
  try {
    await waitForSolid(() =>
      expect(page.querySelector<HTMLDialogElement>("dialog.oc-modal-dialog")?.open).toBe(true),
    );
    expect(toggle(page).checked).toBe(true);
    expect(toggle(page).disabled).toBe(true);
    expect(agentText(page)).toContain("Saving");
    expect(request).toHaveBeenCalledWith(
      "openclaw.setup.runtime.start",
      {
        sessionId: expect.any(String),
        agentId: "writer",
        runtimeId: "acp-opencode",
        configPatch: nativeAgents(true),
      },
      { timeoutMs: null },
    );
    expect(enabled).toBe(false);
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    primary(page).click();
    await waitForSolid(() => expect(wizard(page)?.textContent).toContain("OpenCode is enabled."));
    expect(request).toHaveBeenCalledWith(
      "wizard.next",
      expect.objectContaining({ answer: { stepId: "runtime-consent", value: true } }),
      expect.anything(),
    );
    expect(enabled).toBe(true);
    expect(runtimeConfig.refresh).toHaveBeenCalled();
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    await waitForSolid(() => expect(agentText(page)).not.toContain("Saving"));
    const close = [...wizard(page)!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Close",
    );
    expect(close).toBeDefined();
    close!.click();
    await waitForSolid(() => expect(wizard(page)).toBeNull());
    expect(toggle(page)).toMatchObject({ checked: true });
  } finally {
    unmountPage(page);
    restoreDialog();
  }
});

it.each(["agent", "selection revision", "connection"] as const)(
  "retires an in-flight consent presentation when its %s changes",
  async (change) => {
    const restoreDialog = installDialogPolyfill();
    const answer = deferred<WizardNextResult>();
    const {
      context,
      request,
      runtimeConfig,
      settingsAgentSelection,
      notifySelection,
      publishPhase,
    } = opencodeHarness(() => false);
    consentRequest(request, () => answer.promise, {}, true);
    const page = await openConsent(context);
    try {
      const staleButton = primary(page);
      staleButton.click();
      await waitForSolid(() => expect(staleButton.disabled).toBe(true));
      if (change === "connection") {
        publishPhase("connecting");
      } else {
        if (change === "agent") {
          settingsAgentSelection.state.selectedId = "writer";
        }
        settingsAgentSelection.intentRevision += 1;
        notifySelection();
      }
      await waitForSolid(() => expect(wizard(page)).toBeNull());
      await drainPageUpdates(page);
      const refreshes = vi.mocked(runtimeConfig.refresh).mock.calls.length;
      answer.resolve({ done: true, status: "done" });
      await drainPageUpdates(page);
      staleButton.click();
      expect(wizard(page)).toBeNull();
      expect(page.renderRoot.textContent).not.toContain("OpenCode is enabled.");
      expect(runtimeConfig.refresh).toHaveBeenCalledTimes(refreshes);
      expect(runtimeConfig.patch).not.toHaveBeenCalled();
      expect(requestCount(request, "openclaw.setup.runtime.start")).toBe(1);
      expect(requestCount(request, "wizard.cancel")).toBe(1);
    } finally {
      answer.resolve({ done: true, status: "cancelled" });
      unmountPage(page);
      restoreDialog();
    }
  },
);

it("offers setup instructions until a supported coding app is detected", async () => {
  let installation = "missing";
  const { context } = createAgentsHarness(async () => ({
    agents: [agent("opencode", "OpenCode", { installation })],
  }));
  const page = appendPage(context);
  await waitForProviders(page);
  const section = ".model-providers__installed-agents";
  const guide = () => page.querySelector<HTMLAnchorElement>(`${section} a`);
  await waitForSolid(() =>
    expect(guide()?.href).toBe(
      "https://docs.openclaw.ai/tools/acp-agents-setup#set-up-a-coding-app",
    ),
  );

  installation = "installed";
  refreshButton(page, section).click();
  await waitForSolid(() => expect(agentRow(page, "opencode")).not.toBeNull());
  expect(guide()).toBeNull();
});

it("lists every reported agent with its installation status only when advertised", async () => {
  const hidden = createHarness("main");
  const hiddenPage = appendPage(hidden.context);
  await waitForProviders(hiddenPage);
  expect(hiddenPage.querySelector(".model-providers__installed-agents")).toBeNull();
  expect(requestCount(hidden.request, "acpx.agents.list")).toBe(0);
  unmountPage(hiddenPage);

  const { context, request, settingsAgentSelection, notifySelection } = createAgentsHarness(
    async () => ({
      agents: [
        agent("opencode", "OpenCode"),
        agent("qwen", "Qwen Code", { installation: "missing", enabled: false }),
        agent("pi", "Pi", { installation: "unverified" }),
        agent("kilo", "Kilo"),
      ],
    }),
  );
  const page = await mountAgents(context);
  await waitForSolid(() => expect(agentRow(page, "pi")).not.toBeNull());
  expect(agentRow(page, "qwen")).toBeNull();
  expect(page.querySelector(".model-providers__installed-agents")?.textContent).not.toContain(
    "Qwen Code",
  );
  expect(agentRow(page, "pi")?.textContent).toContain("Not verified");
  expect(agentRow(page, "kilo")?.textContent).toContain("Use Kilo");
  expect(page.renderRoot.textContent).not.toContain("Saving");
  expect(requestCount(request, "config.patch")).toBe(0);
  expect(page.querySelector(".model-providers__provider-list")).toBeNull();

  settingsAgentSelection.state.selectedId = "writer";
  notifySelection();
  await page.updateComplete;
  expect(agentRow(page, "opencode")).not.toBeNull();
  expect(requestCount(request, "acpx.agents.list")).toBe(1);
});

it("keeps pending discovery silent and lets Check again recover failed models", async () => {
  const { context, request, snapshot } = createAgentsHarness(async () => ({
    agents: [
      agent("qwen", "Qwen Code"),
      agent("kilocode", "Kilo Code"),
      agent("opencode", "OpenCode"),
    ],
  }));
  snapshot.hello!.features!.methods!.push("openclaw.setup.detect", "openclaw.setup.options");
  let recovered = false;
  handleRequests(request, {
    "config.get": () => ({
      config: { agents: { defaults: { model: "acp-opencode/cedar" } } },
      hash: "saved-primary",
      valid: true,
    }),
    "openclaw.setup.options": () => ({
      candidates: [],
      manualProviders: [],
      prepareOptions: [],
      workspace: "fixture",
      setupComplete: true,
    }),
    "models.list": (params) => {
      recovered ||= params?.refresh === true;
      return recovered
        ? {
            models: [{ ...catalogModel("acp-qwen"), available: true }],
            providerOutcomes: [{ provider: "acp-qwen", status: "ready" }],
          }
        : {
            models: [],
            pendingProviders: ["acp-opencode"],
            providerOutcomes: [
              { provider: "acp-qwen", status: "auth-rejected" },
              { provider: "acp-kilocode", status: "unavailable" },
            ],
          };
    },
  });
  const page = appendPage(context);
  await waitForProviders(page);
  await waitForSolid(() => {
    expect(agentRow(page, "qwen")?.textContent).toMatch(/sign-in required/i);
    expect(agentRow(page, "kilocode")?.textContent).toMatch(/installed/i);
    expect(agentRow(page, "kilocode")?.textContent).not.toMatch(/models unavailable/i);
    expect(agentText(page)).not.toMatch(/discovering models/i);
    expect(agentText(page)).toMatch(/installed/i);
    expect(agentText(page)).not.toMatch(/sign.in/i);
    expect(page.view.props.catalogDiscovering).toBe(true);
    expect(page.view.props.cards).toHaveLength(0);
    expect(page.querySelector("[data-models-catalog-search]")).not.toBeNull();
    expect(
      page.querySelector<HTMLButtonElement>('[data-models-catalog-provider="anthropic"] button')
        ?.disabled,
    ).toBe(false);
  });
  expect(toggle(page).hasAttribute("aria-disabled")).toBe(false);
  refreshButton(page, ".model-providers__installed-agents").click();
  await waitForSolid(() => {
    expect(agentRow(page, "qwen")?.textContent).toMatch(/models available/i);
    expect(agentRow(page, "qwen")?.textContent).not.toMatch(/sign-in required/i);
  });
});

it("names the app's own sign-in command when its catalog needs sign-in", async () => {
  const { context, request } = createAgentsHarness(async () => ({
    agents: [
      agent("antigravity", "Google Antigravity", { signInCommand: "/opt/agy/agy acp --login" }),
      agent("qwen", "Qwen Code"),
    ],
  }));
  handleRequests(request, {
    "models.list": () => ({
      models: [],
      providerOutcomes: [
        { provider: "acp-antigravity", status: "auth-rejected" },
        { provider: "acp-qwen", status: "auth-rejected" },
      ],
    }),
  });
  const page = appendPage(context);
  await waitForProviders(page);
  await waitForSolid(() => {
    expect(agentRow(page, "antigravity")?.textContent).toMatch(/sign-in required/i);
    expect(agentRow(page, "antigravity")?.textContent).toContain(
      "Run /opt/agy/agy acp --login in a terminal on the computer running OpenClaw",
    );
    expect(agentRow(page, "qwen")?.textContent).toContain("Open Qwen Code");
  });
});

it("signs an app's own CLI in from its row through the setup dialog", async () => {
  const restoreDialog = installDialogPolyfill();
  const { context, request } = createAgentsHarness(async () => ({
    agents: [
      agent("antigravity", "Google Antigravity", { signInCommand: "/opt/agy/agy acp --login" }),
      agent("qwen", "Qwen Code"),
    ],
  }));
  let signedIn = false;
  const signInUrl = "https://accounts.google.com/o/oauth2/auth?state=fixture";
  handleRequests(request, {
    "models.list": () => ({
      models: signedIn ? [{ ...catalogModel("acp-antigravity"), available: true }] : [],
      providerOutcomes: [
        { provider: "acp-antigravity", status: signedIn ? "ready" : "auth-rejected" },
        { provider: "acp-qwen", status: "auth-rejected" },
      ],
    }),
    "openclaw.setup.runtime.start": () => ({ done: false, status: "running" }),
    "wizard.next": (params) => {
      if (params?.answer) {
        signedIn = params.answer.value === "pasted-code";
        return { done: true, status: "done" };
      }
      return {
        done: false,
        status: "running",
        step: {
          id: "cli-sign-in",
          type: "text",
          message: "Paste the code",
          externalUrl: signInUrl,
        },
      };
    },
  });
  const page = appendPage(context);
  try {
    await waitForProviders(page);
    const signIn = () =>
      agentRow(page, "antigravity")?.querySelector<HTMLButtonElement>(
        ".model-providers__installed-agent-sign-in",
      );
    await waitForSolid(() => expect(signIn()?.textContent).toBe("Sign in to Google Antigravity"));
    expect(
      agentRow(page, "qwen")?.querySelector(".model-providers__installed-agent-sign-in"),
    ).toBeNull();
    signIn()!.click();
    await waitForSolid(() =>
      expect(wizard(page)?.querySelector(`a[href="${signInUrl}"]`)).not.toBeNull(),
    );
    expect(request).toHaveBeenCalledWith(
      "openclaw.setup.runtime.start",
      expect.objectContaining({
        runtimeId: "acp-antigravity",
        configPatch: {
          plugins: { entries: { acpx: { config: { nativeAgents: { antigravity: true } } } } },
        },
      }),
      { timeoutMs: null },
    );
    const input = wizard(page)!.querySelector<HTMLInputElement>("input[name='wizard-text']")!;
    input.value = "pasted-code";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const finish = () => wizard(page)!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await waitForSolid(() => expect(finish().disabled).toBe(false));
    finish().click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "wizard.next",
        expect.objectContaining({ answer: { stepId: "cli-sign-in", value: "pasted-code" } }),
        expect.anything(),
      ),
    );
    await waitForSolid(() =>
      expect(wizard(page)?.textContent).toContain("Google Antigravity is enabled."),
    );
    [...wizard(page)!.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Close")!
      .click();
    await waitForSolid(() =>
      expect(agentRow(page, "antigravity")?.textContent).toMatch(/models available/i),
    );
    expect(signIn()).toBeNull();
  } finally {
    restoreDialog();
  }
});

it("offers an optional app update and a separate refresh when models are unavailable", async () => {
  const config = deferred<unknown>();
  const { context, request } = createAgentsHarness(async () => ({
    agents: [
      agent("antigravity", "Google Antigravity", {
        signInCommand: "/opt/agy/agy acp --login",
        updateCommand: "/opt/agy/agy update",
      }),
    ],
  }));
  handleRequests(request, {
    "config.get": () => config.promise,
    "models.list": () => ({
      models: [],
      providerOutcomes: [{ provider: "acp-antigravity", status: "unavailable" }],
    }),
  });
  const loading = context.runtimeConfig.ensureLoaded();
  await waitForSolid(() => expect(context.runtimeConfig.state.configLoading).toBe(true));
  const page = appendPage(context);
  await waitForSolid(() => {
    expect(agentRow(page, "antigravity")?.textContent).toContain(
      "OpenClaw couldn’t list models for Google Antigravity. Use the refresh button beside Installed agents to check again. Optional app update: run /opt/agy/agy update in a terminal on the computer running OpenClaw.",
    );
    expect(agentRow(page, "antigravity")?.textContent).not.toMatch(/sign.in/i);
  });
  expect(context.runtimeConfig.state.configLoading).toBe(true);
  expect(page.querySelector(".model-providers__provider-list")).toBeNull();
  const refresh = refreshButton(page, ".model-providers__installed-agents");
  expect(refresh.disabled).toBe(false);
  const reads = requestCount(request, "models.list");
  refresh.click();
  await waitForSolid(() => expect(requestCount(request, "models.list")).toBeGreaterThan(reads));
  config.resolve({ config: {}, hash: "empty", valid: true });
  await loading;
  await waitForProviders(page);
});

it("saves the enabled flag and keeps it over a list read that started earlier", async () => {
  let enabled = true;
  const staleRead = deferred<unknown>();
  let reads = 0;
  const { context, runtimeConfig, publishEvent } = createAgentsHarness(async () => {
    reads += 1;
    return reads === 2 ? staleRead.promise : inventory(enabled);
  });
  const page = await mountAgents(context);
  publishEvent({ type: "event", event: "config.changed", payload: {} });
  await waitForSolid(() => {
    expect(reads).toBe(2);
    expect(runtimeConfig.state.configLoading).toBe(false);
  });

  vi.mocked(runtimeConfig.patch).mockImplementation(async () => {
    enabled = false;
    return true;
  });
  clickAgent(page);

  await waitForSolid(() => {
    expect(reads).toBe(3);
    expect(toggle(page)).toMatchObject({ checked: false });
    expect(toggle(page).hasAttribute("aria-disabled")).toBe(false);
  });
  expect(runtimeConfig.patch).toHaveBeenCalledWith(
    expect.objectContaining({ raw: nativeAgents(false) }),
  );
  staleRead.resolve(inventory());
  await staleRead.promise;
  await page.updateComplete;
  expect(toggle(page).checked).toBe(false);
});

it("disables at the config acknowledgement without erasing remembered consent", async () => {
  const config = (enabled: boolean) => ({
    agents: { entries: { main: { nativeRuntimeConsent: ["acp-opencode"] } } },
    ...nativeAgents(enabled),
  });
  const acknowledgement = deferred<ConfigPatchAck>();
  const configRead = deferred<unknown>();
  const agentRead = deferred<unknown>();
  let holdReads = false;
  const { context, request, deferNextAuthStatus } = createAgentsHarness(async () =>
    holdReads ? agentRead.promise : inventory(),
  );
  handleRequests(request, {
    "config.get": () =>
      holdReads ? configRead.promise : { config: config(true), hash: "before", valid: true },
    "config.patch": () => acknowledgement.promise,
  });
  const runtimeConfig = createRuntimeConfigCapability(context.gateway);
  const page = await mountAgents({ ...context, runtimeConfig }, config(true));
  const releaseAuthStatus = deferNextAuthStatus();
  const releaseReads = () => {
    agentRead.resolve(inventory());
    configRead.resolve({ config: config(false), hash: "saved", valid: true });
    releaseAuthStatus();
  };
  try {
    holdReads = true;
    clickAgent(page);
    await waitForSolid(() => {
      expect(agentText(page)).toContain("Saving");
      expect(toggle(page).checked).toBe(false);
      expect(toggle(page).hasAttribute("aria-disabled")).toBe(true);
      expect(toggle(page).disabled).toBe(false);
    });
    acknowledgement.resolve({ config: config(false), hash: "saved" });

    await waitForSolid(() => {
      expect(agentText(page)).not.toContain("Saving");
      expect(toggle(page).checked).toBe(false);
    });
    expect(currentConfigObject(runtimeConfig.state)).toEqual(config(false));
    expect(requestCount(request, "openclaw.setup.runtime.start")).toBe(0);
    expect(request).toHaveBeenCalledWith(
      "config.patch",
      expect.objectContaining({
        raw: JSON.stringify(nativeAgents(false)),
      }),
    );

    releaseReads();
    await waitForSolid(() => expect(refreshButton(page).disabled).toBe(false));
    expect(toggle(page).checked).toBe(false);
  } finally {
    acknowledgement.resolve({ config: config(false), hash: "saved" });
    releaseReads();
    runtimeConfig.dispose();
  }
});

it.each([true, false])(
  "reconciles rejected save with enabled=%s and keeps the error visible",
  async (enabledAfter) => {
    let enabled = true;
    const patch = deferred<boolean>();
    const { context, runtimeConfig, publishEvent } = opencodeHarness(() => enabled);
    const page = await mountAgents(context);
    vi.mocked(runtimeConfig.patch).mockImplementation(async () => {
      const accepted = await patch.promise;
      enabled = enabledAfter;
      publishEvent({ type: "event", event: "config.changed", payload: {} });
      runtimeConfig.state.lastError = "Config changed on disk.";
      return accepted;
    });

    const row = agentRow(page, "opencode");
    clickAgent(page);
    await waitForSolid(() => {
      expect(toggle(page).checked).toBe(false);
      expect(toggle(page).hasAttribute("aria-disabled")).toBe(true);
    });
    expect(agentRow(page, "opencode")).toBe(row);
    patch.resolve(false);

    await waitForSolid(() =>
      expect(agentRow(page, "opencode")?.querySelector('[role="alert"]')?.textContent).toContain(
        "Config changed on disk.",
      ),
    );
    const switchInput = toggle(page);
    await waitForSolid(() => expect(switchInput.checked).toBe(enabledAfter));
    expect(agentRow(page, "opencode")).toBe(row);
  },
);

it("does not publish a disable failure into another selected agent", async () => {
  const patch = deferred<boolean>();
  const { context, runtimeConfig, settingsAgentSelection, notifySelection } = opencodeHarness();
  const page = await mountAgents(context);
  vi.mocked(runtimeConfig.patch).mockReturnValueOnce(patch.promise);
  clickAgent(page);
  await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
  settingsAgentSelection.state.selectedId = "writer";
  settingsAgentSelection.intentRevision += 1;
  notifySelection();
  await waitForSolid(() => {
    expect(agentText(page)).not.toContain("Saving");
    expect(toggle(page).checked).toBe(true);
  });
  runtimeConfig.state.lastError = "Original agent save failed.";
  patch.resolve(false);
  await drainPageUpdates(page);
  expect(page.renderRoot.textContent).not.toContain("Original agent save failed.");
  expect(agentText(page)).not.toContain("Saving");
});

it("keeps the list readable but locked without admin access", async () => {
  const { context, snapshot, gatewaySource, runtimeConfig } = opencodeHarness();
  snapshot.hello!.auth = { role: "operator", scopes: ["operator.read"] };
  gatewaySource.publish({ ...snapshot });
  const page = await mountAgents(context);

  clickAgent(page);

  expect(toggle(page).disabled).toBe(true);
  expect(page.querySelector(".model-providers__installed-agents")?.textContent).toContain(
    "You can view Models, but only admins can change them.",
  );
  expect(runtimeConfig.patch).not.toHaveBeenCalled();
});

it("releases the initial provider gate after inventory failure and recovers on retry", async () => {
  const initial = deferred<unknown>();
  let reads = 0;
  const { context, request } = createAgentsHarness(async () =>
    ++reads === 1 ? initial.promise : inventory(),
  );
  const page = appendPage(context);
  await waitForSolid(() => expect(requestCount(request, "acpx.agents.list")).toBe(1));
  expect(agentRow(page, "opencode")).toBeNull();
  expect(page.querySelector("[data-models-catalog]")).toBeNull();
  initial.reject(new Error("Inventory unavailable"));
  await waitForProviders(page);
  await waitForSolid(() => expect(page.querySelector("[data-models-catalog]")).not.toBeNull());
  const section = page.querySelector<HTMLElement>(".model-providers__installed-agents")!;
  const message = "Couldn’t complete the request. Try again. Inventory unavailable";
  await waitForSolid(() =>
    expect(section.querySelector('[role="alert"]')?.textContent).toBe(message),
  );
  within(section).getByRole("button", { name: "Retry" }).click();
  await waitForSolid(() => expect(agentRow(page, "opencode")).not.toBeNull());
  expect(section.querySelector('[role="alert"]')).toBeNull();
});

it("retains inventory and its refresh control through a failed refresh and retry", async () => {
  const refreshing = deferred<unknown>();
  let reads = 0;
  const retry = deferred<unknown>();
  const { context } = createAgentsHarness(async () => {
    reads += 1;
    return reads === 2 ? refreshing.promise : reads === 3 ? retry.promise : inventory();
  });
  const page = await mountAgents(context);
  const section = page.querySelector<HTMLElement>(".model-providers__installed-agents")!;
  const row = agentRow(page, "opencode");
  const refresh = refreshButton(page, ".model-providers__installed-agents");
  expect(refresh.getAttribute("aria-label")).toBe("Check again");
  refresh.focus();
  refresh.click();
  await waitForSolid(() => expect(refresh.disabled).toBe(true));
  expect(refresh.getAttribute("aria-label")).toBe("Checking…");
  expect(agentRow(page, "opencode")).toBe(row);
  refreshing.reject(new Error("Inventory refresh failed"));
  const message = "Couldn’t complete the request. Try again. Inventory refresh failed";
  await waitForSolid(() =>
    expect(section.querySelector('[role="alert"]')?.textContent).toBe(message),
  );
  expect(refreshButton(page, ".model-providers__installed-agents")).toBe(refresh);
  expect(refresh.getAttribute("aria-label")).toBe("Check again");
  expect(agentRow(page, "opencode")).toBe(row);
  within(section).getByRole("button", { name: "Retry" }).click();
  await waitForSolid(() => expect(refresh.disabled).toBe(true));
  expect(refresh.getAttribute("aria-label")).toBe("Checking…");
  expect(section.querySelector('[role="alert"]')).toBeNull();
  expect(agentRow(page, "opencode")).toBe(row);
  retry.resolve({ agents: [agent("opencode", "OpenCode refreshed")] });
  await waitForSolid(() => expect(refresh.disabled).toBe(false));
  expect(refresh.getAttribute("aria-label")).toBe("Check again");
  expect(section.querySelector('[role="alert"]')).toBeNull();
  expect(agentRow(page, "opencode")).toBe(row);
  expect(agentText(page)).toContain("OpenCode refreshed");
});
