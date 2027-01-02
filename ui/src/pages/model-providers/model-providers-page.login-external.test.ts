/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway.ts";
import { click, loginOption, profile } from "../../test-helpers/model-providers.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  chooseLogin,
  loginHarness,
  museCodeCapability,
  openPicker,
  selectProvider,
} from "./model-providers-page.login.test-support.ts";
import {
  appendPage,
  clickLoginChoice,
  createAuthStatus,
  expandProvider,
  focusDocument,
  requestCount,
  startSelectedLogin,
  submitCredential,
  unmountPage,
} from "./model-providers-page.test-support.tsx";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Models provider login", () => {
  const google = { provider: "google", displayName: "Google" };
  function googleLogin(profiles: ReturnType<typeof profile>[]) {
    return loginHarness({
      providers: profiles.length ? createAuthStatus([{ ...google, profiles }]).providers : [],
      capabilities: [
        {
          provider: "google",
          apiKeySupported: true,
          quickApiKeySetup: false,
          loginOptions: [loginOption("google/plan", "google", "Google AI Ultra", "oauth")],
        },
      ],
    });
  }

  it.each(["settled", "pending"] as const)(
    "retries a %s empty summary after the first Google sign-in completes",
    async (state) => {
      vi.spyOn(window, "open").mockReturnValue(null);
      focusDocument();
      const { context, request, answer, setUsageStatus } = googleLogin([]);
      const previous = createDeferred<unknown>();
      const original = request.getMockImplementation()!;
      let saved = false;
      request.mockImplementation(async (method) => {
        if (method === "usage.status" && state === "pending" && !saved) {
          return previous.promise;
        }
        if (saved && method === "models.authStatus") {
          return createAuthStatus(
            [{ ...google, profiles: [profile("google:first", { accountUsage: true })] }],
            2,
          );
        }
        return original(method);
      });
      setUsageStatus({ updatedAt: 1, providers: [] });
      const page = appendPage(context);
      try {
        await openPicker(page);
        await selectProvider(page, "google");
        await waitForSolid(() =>
          expect(page.querySelector<HTMLInputElement>('input[name="wizard-text"]')?.disabled).toBe(
            false,
          ),
        );
        await submitCredential(page);
        await waitForSolid(() => expect(requestCount(request, "usage.status")).toBe(1));
        vi.useFakeTimers();
        saved = true;
        setUsageStatus({
          updatedAt: 2,
          providers: [
            {
              ...google,
              usageSource: "profile",
              windows: [{ label: "Monthly allowance", usedPercent: 99 }],
            },
          ],
        });
        answer.resolve({ done: true, status: "done" });
        const summary = () =>
          page.querySelector('[data-provider-id="google"] .provider-row__summary')?.textContent;
        await vi.waitFor(() => expect(summary()).toBeTruthy());
        if (state === "settled") {
          expect(requestCount(request, "usage.status")).toBe(1);
        }
        previous.resolve({ updatedAt: 1, providers: [] });
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() => expect(summary()).toContain("1% left"));
        expect(requestCount(request, "usage.status")).toBe(2);
        expect(requestCount(request, "models.probe")).toBe(0);
      } finally {
        unmountPage(page);
      }
    },
  );

  it("shows a second account even when the success dialog closes during config refresh", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const first = profile("google:first", { displayName: "First", accountUsage: true });
    const second = profile("google:second", { displayName: "Second", accountUsage: true });
    const { context, request, answer } = googleLogin([first]);
    const original = request.getMockImplementation()!;
    let saved = false;
    request.mockImplementation(async (method, params?: { profileId?: string }) => {
      if (saved && method === "models.authStatus") {
        return createAuthStatus([{ ...google, profiles: [first, second] }], 2);
      }
      if (method === "usage.account") {
        const usedPercent = params?.profileId === second.profileId ? 13 : 74;
        return {
          updatedAt: 1,
          providers: [{ ...google, windows: [{ label: "Monthly allowance", usedPercent }] }],
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    const refresh = createDeferred();
    try {
      await openPicker(page);
      const row = await expandProvider(page, "google");
      click(row, "[data-models-connect-provider]");
      await page.updateComplete;
      await startSelectedLogin(page, "Google AI Ultra");
      const runMutation = context.runtimeConfig.runExternalMutation;
      context.runtimeConfig.runExternalMutation = async (task, options) => {
        const result = await runMutation(task, options);
        await refresh.promise;
        return result;
      };
      await submitCredential(page);
      saved = true;
      answer.resolve({ done: true, status: "done" });
      const close = ".model-setup-wizard--done .model-setup-wizard__footer button";
      await waitForSolid(() => expect(page.querySelector(close)).not.toBeNull());
      click(page, close);
      await page.updateComplete;
      const remaining = (profileId: string) =>
        row
          .querySelector(`[data-profile-id="${profileId}"] [role="meter"]`)
          ?.getAttribute("aria-valuenow");
      await waitForSolid(() => expect(remaining(second.profileId)).toBe("87"));
      expect(remaining(first.profileId)).toBe("26");
      expect(request.mock.calls.some(([name]) => name === "models.probe")).toBe(false);
    } finally {
      refresh.resolve();
      unmountPage(page);
    }
  });

  it("refreshes an existing allowance after signing in again under the same ID", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const account = profile("google:work", { displayName: "Work", accountUsage: true });
    const { context, request, answer } = googleLogin([
      { ...account, status: "expired", reasonCode: "refresh_failed" },
    ]);
    const original = request.getMockImplementation()!;
    let saved = false;
    request.mockImplementation(async (method) => {
      if (saved && method === "models.authStatus") {
        return createAuthStatus([{ ...google, profiles: [account] }], 2);
      }
      if (method === "usage.account") {
        return {
          updatedAt: saved ? 2 : 1,
          providers: [
            { ...google, windows: [{ label: "Monthly allowance", usedPercent: saved ? 13 : 74 }] },
          ],
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    try {
      await openPicker(page);
      const row = await expandProvider(page, "google");
      const remaining = () =>
        row
          .querySelector('[data-profile-id="google:work"] [role="meter"]')
          ?.getAttribute("aria-valuenow");
      await waitForSolid(() => expect(remaining()).toBe("26"));
      click(row, "[data-models-sign-in-again]");
      await page.updateComplete;
      await startSelectedLogin(page, "Google AI Ultra");
      await submitCredential(page);
      saved = true;
      answer.resolve({ done: true, status: "done" });
      await waitForSolid(() => expect(remaining()).toBe("87"));
      expect(requestCount(request, "usage.account")).toBe(2);
    } finally {
      unmountPage(page);
    }
  });

  it("keeps account sign-in separate from replacing another account’s key", async () => {
    const { context, request } = loginHarness({
      providers: createAuthStatus([
        {
          provider: "example",
          profiles: [
            profile("example:key", {
              type: "api_key",
              status: "static",
              source: "config",
              configuredForProvider: true,
              displayName: "Studio",
            }),
            profile("example:work", {
              status: "expired",
              reasonCode: "refresh_failed",
              displayName: "Work",
            }),
          ],
        },
      ]).providers,
    });
    const page = appendPage(context);
    await openPicker(page);
    const row = await expandProvider(page, "example");
    click(row, "[data-models-sign-in-again]");
    await waitForSolid(() =>
      expect(page.querySelector("[data-models-login-choice] button")).not.toBeNull(),
    );
    const picker = page.querySelector(".model-provider-login")!;
    expect(
      [...picker.querySelectorAll(".model-provider-login__methods strong")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Example browser sign-in"]);
    expect(picker.textContent).toContain("Sign in again as Work");
    click(picker, ".oc-dialog__close");
    await page.updateComplete;

    click(row, "[data-models-connect-provider]");
    await page.updateComplete;
    click(page, "[data-models-login-api-key]");
    await waitForSolid(() =>
      expect(page.querySelector("[data-models-key-dialog]")?.textContent).toContain(
        "Replace the API key for Studio · Shared with all agents",
      ),
    );
    page.view.props.onAddProviderKeyChange("synthetic-replacement");
    await page.updateComplete;
    click(page, "[data-models-key-dialog] button.primary");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("models.authSetApiKey", {
        provider: "example",
        agentId: "writer",
        apiKey: "synthetic-replacement",
      }),
    );
  });

  it("warns before replacing a provider settings key through Add account", async () => {
    const { context } = loginHarness({
      providers: createAuthStatus([
        { provider: "example", apiKey: { source: "config" }, profiles: [] },
      ]).providers,
    });
    const page = appendPage(context);
    await openPicker(page);
    const row = await expandProvider(page, "example");
    click(row, "[data-models-connect-provider]");
    await page.updateComplete;
    click(page, "[data-models-login-api-key]");
    await page.updateComplete;
    expect(page.querySelector("[data-models-key-dialog] button.primary")?.textContent?.trim()).toBe(
      "Replace API key",
    );
  });

  it("keeps Ollama Cloud separate from a connected local server", async () => {
    const { context } = loginHarness({
      providers: createAuthStatus([
        { provider: "ollama", profiles: [], apiKey: { source: "config" } },
      ]).providers,
      capabilities: [
        {
          provider: "ollama-cloud",
          groupId: "ollama",
          apiKeySupported: true,
          quickApiKeySetup: true,
          quickApiKeyGroupLabel: "Ollama",
        },
      ],
    });
    const page = appendPage(context);
    await openPicker(page);
    const card = page.querySelector('[data-models-catalog-provider="account:ollama"]');
    expect(card?.querySelector("h3")?.textContent).toBe("Ollama Cloud");
    expect(card?.querySelector(".model-provider-login__copy > span")?.textContent).toBe("API key");
  });

  it("labels a setup key as an API key in the catalog", async () => {
    const { context } = loginHarness({
      capabilities: [
        {
          provider: "example",
          apiKeySupported: true,
          quickApiKeySetup: false,
          loginOptions: [
            loginOption("regional", "example", "Standard", "secret", { requiresSetup: true }),
          ],
        },
      ],
    });
    const page = appendPage(context);
    await openPicker(page);
    const card = page.querySelector('[data-models-catalog-provider="account:example"]');
    expect(card?.querySelector(".model-provider-login__copy > span")?.textContent).toBe("API key");
  });

  it("connects either member of a combined provider card through its own auth owner", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, cancel } = loginHarness({
      capabilities: [
        {
          provider: "gemini",
          apiKeySupported: false,
          quickApiKeySetup: false,
          groupId: "google",
          loginOptions: [
            loginOption("gemini-oauth", "gemini", "Sign in with Google (AI Ultra)", "oauth", {
              groupLabel: "Google AI Ultra plan",
              featured: true,
            }),
          ],
        },
        {
          provider: "google",
          apiKeySupported: true,
          quickApiKeySetup: true,
          quickApiKeyGroupLabel: "Gemini API key",
          groupId: "google",
        },
      ],
    });
    const page = appendPage(context);
    const methods = () =>
      [...page.querySelectorAll(".model-provider-login__methods button strong")].map((label) =>
        label.textContent?.trim(),
      );
    try {
      await openPicker(page);
      const card = page.querySelector('[data-models-catalog-provider="account:google"]');
      expect(card?.querySelector("h3")?.textContent).toBe("Google");
      expect(card?.textContent).toContain("Sign in with Google (AI Ultra)");
      expect(card?.textContent).toContain("API key");
      expect(page.querySelector('[data-models-catalog-provider="account:gemini"]')).toBeNull();

      await selectProvider(page, "google");
      await waitForSolid(() =>
        expect(methods()).toEqual(["Sign in with Google (AI Ultra)", "API key"]),
      );
      page.querySelector<HTMLButtonElement>("[data-models-login-api-key]")!.click();
      await waitForSolid(() => expect(page.view.props.addProviderId).toBe("google"));

      page.view.props.onAddProviderToggle();
      await selectProvider(page, "google");
      await waitForSolid(() => expect(methods()).toHaveLength(2));
      clickLoginChoice(page, "Sign in with Google (AI Ultra)");
      await waitForSolid(() =>
        expect(
          (request.mock.calls as unknown[][]).find(
            ([method]) => method === "models.authLogin",
          )?.[1],
        ).toMatchObject({ authChoice: "gemini-oauth" }),
      );
    } finally {
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("sends each key on a combined card to the provider it names", async () => {
    const opencode = (provider: string) => ({
      provider,
      apiKeySupported: true,
      quickApiKeySetup: true,
      quickApiKeyGroupLabel: "OpenCode",
      groupId: "opencode",
      featured: true as const,
    });
    const { context } = loginHarness({
      capabilities: [opencode("opencode"), opencode("opencode-go")],
    });
    const page = appendPage(context);
    try {
      await openPicker(page);
      expect(page.querySelector('[data-models-catalog-provider="account:opencode-go"]')).toBeNull();
      const search = page.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
      search.value = "OpenCode Go";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() =>
        expect(
          [...page.querySelectorAll("[data-models-catalog-provider]")].map((card) =>
            card.getAttribute("data-models-catalog-provider"),
          ),
        ).toEqual(["account:opencode"]),
      );
      await selectProvider(page, "opencode");
      const keys = () => [
        ...page.querySelectorAll<HTMLButtonElement>("[data-models-login-api-key]"),
      ];
      await waitForSolid(() =>
        expect(keys().map((button) => button.querySelector("strong")?.textContent)).toEqual([
          "OpenCode Zen API key",
          "OpenCode Go API key",
        ]),
      );
      keys()[1]!.click();
      await waitForSolid(() => expect(page.view.props.addProviderId).toBe("opencode-go"));
    } finally {
      unmountPage(page);
    }
  });

  it("resumes once while admission is pending and can resume a later disconnect", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, answer, cancel, publishPhase, notifySelection, snapshot } =
      loginHarness();
    const auth = snapshot.hello?.auth;
    if (!auth) {
      throw new Error("Expected an authenticated Gateway fixture");
    }
    auth.recoveryScope = "provider-sign-in-recovery";
    const admission = createDeferred();
    const runMutation = context.runtimeConfig.runExternalMutation;
    let admissions = 0;
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example browser sign-in");
      await waitForSolid(() =>
        expect(page.querySelector("input[name=wizard-text]")).not.toBeNull(),
      );
      context.runtimeConfig.runExternalMutation = async (task, options) => {
        admissions += 1;
        if (admissions === 1) {
          await admission.promise;
        }
        return runMutation(task, options);
      };
      publishPhase("reconnecting");
      publishPhase("connected");
      await waitForSolid(() => expect(admissions).toBe(1));
      notifySelection();
      notifySelection();
      await waitForSolid(() => expect(admissions).toBe(1));
      admission.resolve();
      const nextCalls = () => request.mock.calls.filter(([method]) => method === "wizard.next");
      await waitForSolid(() => expect(nextCalls()).toHaveLength(2));

      publishPhase("reconnecting");
      publishPhase("connected");
      await waitForSolid(() => expect(nextCalls()).toHaveLength(3));
      expect(admissions).toBe(2);
      answer.resolve({ done: true, status: "done" });
      await waitForSolid(() =>
        expect(page.querySelector(".model-setup-wizard--done")).not.toBeNull(),
      );
    } finally {
      admission.resolve();
      answer.resolve({ done: true, status: "cancelled" });
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("says the sign-in ended, not that it succeeded, when the Gateway no longer has the lost result", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, cancel, publishPhase, snapshot } = loginHarness();
    snapshot.hello!.auth!.recoveryScope = "provider-sign-in-recovery";
    const originalRequest = request.getMockImplementation()!;
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example browser sign-in");
      await waitForSolid(() =>
        expect(page.querySelector("input[name=wizard-text]")).not.toBeNull(),
      );
      request.mockImplementation(async (method, ...args) => {
        if (method === "wizard.next") {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "wizard not found",
            details: { code: "WIZARD_NOT_FOUND" },
          });
        }
        return method === "models.authStatus"
          ? createAuthStatus([
              {
                provider: "example",
                profiles: [{ profileId: "example:default", type: "oauth", status: "ok" }],
              },
            ])
          : originalRequest(method, ...args);
      });
      publishPhase("reconnecting");
      publishPhase("connected");
      await waitForSolid(() =>
        expect(document.body.textContent).toContain("This sign-in session ended."),
      );
      expect(page.querySelector(".model-setup-wizard--done")).toBeNull();
    } finally {
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it.each([
    {
      name: "a failure after the account was saved",
      capability: undefined,
      login: "Example browser sign-in",
      reply: {
        done: true,
        status: "error",
        error:
          "Your sign-in was saved, but the connection update could not be confirmed. Close this dialog and reopen Models to check it.",
      },
    },
    {
      name: "a setup sign-in that selected a model for an agent without one",
      capability: museCodeCapability(),
      login: "Muse Code",
      reply: {
        done: true,
        status: "done",
        modelActivation: { modelRef: "meta/muse-spark-1.3", modelName: "Muse Spark 1.3" },
      },
    },
  ] as const)("shows the terminal result the Gateway kept for a lost reply: $name", async (row) => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, cancel, publishPhase, snapshot } = loginHarness(
      row.capability ? { capabilities: [row.capability] } : {},
    );
    snapshot.hello!.auth!.recoveryScope = "provider-sign-in-recovery";
    const originalRequest = request.getMockImplementation()!;
    const page = appendPage(context);
    const text = (selector: string) => page.querySelector(selector)?.textContent?.trim();
    try {
      if (row.capability) {
        await openPicker(page);
        await selectProvider(page, "meta");
        await startSelectedLogin(page, row.login);
      } else {
        await chooseLogin(page, row.login);
      }
      await waitForSolid(() =>
        expect(page.querySelector("input[name=wizard-text]")).not.toBeNull(),
      );
      request.mockImplementation(async (method, ...args) =>
        method === "wizard.next" ? row.reply : originalRequest(method, ...args),
      );
      publishPhase("reconnecting");
      publishPhase("connected");
      if (row.reply.status === "error") {
        await waitForSolid(() => expect(document.body.textContent).toContain(row.reply.error));
        expect(page.querySelector(".model-setup-wizard--done")).toBeNull();
      } else {
        await waitForSolid(() =>
          expect(text("[data-login-start-chat]")).toBe("Start a new chat with Muse Spark 1.3"),
        );
      }
    } finally {
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("keeps the browser sign-in link visible while its automatic callback read is held", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, answer, cancel } = loginHarness();
    const originalRequest = request.getMockImplementation()!;
    let noteShown = false;
    request.mockImplementation(async (method) => {
      if (method !== "wizard.next") {
        return originalRequest(method);
      }
      if (noteShown) {
        return answer.promise;
      }
      noteShown = true;
      return {
        done: false,
        status: "running",
        step: {
          id: "browser-note",
          type: "note",
          executor: "client",
          message: "Finish signing in in your browser.",
          externalUrl: "https://provider.example/sign-in",
        },
      };
    });
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example browser sign-in");
      await waitForSolid(() => {
        expect(request.mock.calls.filter(([method]) => method === "wizard.next")).toHaveLength(2);
        expect(page.querySelector<HTMLAnchorElement>(".wizard-step__external-link")?.href).toBe(
          "https://provider.example/sign-in",
        );
        const buttons = [
          ...page.querySelectorAll<HTMLButtonElement>("openclaw-modal-dialog button"),
        ];
        expect(
          buttons.find((button) => button.getAttribute("aria-label") === "Cancel sign-in")
            ?.disabled,
        ).toBe(false);
        expect(
          buttons.find((button) => button.textContent?.trim() === "Copy sign-in link")?.disabled,
        ).toBe(false);
      });
      expect(request.mock.calls.filter(([method]) => method === "models.authLogin")).toHaveLength(
        1,
      );
    } finally {
      answer.resolve({ done: true, status: "cancelled" });
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("reads the browser callback for a device-code sign-in that fell back to a pasted address", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, answer, cancel } = loginHarness({
      capabilities: [
        {
          provider: "example",
          apiKeySupported: true,
          quickApiKeySetup: true,
          loginOptions: [
            loginOption("example-code", "example", "Example code sign-in", "device-code", {
              featured: true,
            }),
          ],
        },
      ],
    });
    const originalRequest = request.getMockImplementation()!;
    let pasteShown = false;
    request.mockImplementation(async (method) => {
      if (method !== "wizard.next") {
        return originalRequest(method);
      }
      if (pasteShown) {
        return answer.promise;
      }
      pasteShown = true;
      return {
        done: false,
        status: "running",
        step: {
          id: "paste",
          type: "text",
          message: "Paste the address your browser opens",
          externalUrl: "https://provider.example/sign-in",
        },
      };
    });
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example code sign-in");
      await waitForSolid(
        () => {
          expect(page.querySelector(".wizard-sign-in--paste")).not.toBeNull();
          expect(request.mock.calls.filter(([method]) => method === "wizard.next")).toHaveLength(2);
        },
        { timeout: 3000 },
      );
    } finally {
      answer.resolve({ done: true, status: "cancelled" });
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("keeps a rejected pasted address's reason under the field across automatic callback reads", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, cancel } = loginHarness();
    const originalRequest = request.getMockImplementation()!;
    const step = {
      id: "paste",
      type: "text",
      message: "Paste the address your browser opens",
      externalUrl: "https://provider.example/sign-in",
    };
    const reason = "This address belongs to a different sign-in attempt.";
    request.mockImplementation(async (method: string, params?: unknown) =>
      method === "wizard.next"
        ? {
            done: false,
            status: "running",
            step,
            ...((params as { answer?: unknown } | undefined)?.answer ? { error: reason } : {}),
          }
        : originalRequest(method),
    );
    const reads = () => request.mock.calls.filter(([method]) => method === "wizard.next").length;
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example browser sign-in");
      await waitForSolid(() => expect(page.querySelector(".wizard-sign-in--paste")).not.toBeNull());
      const input = page.querySelector<HTMLInputElement>("input[name=wizard-text]")!;
      input.value = "http://localhost:1455/auth/callback?code=c&state=other";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.form!.requestSubmit();
      await waitForSolid(() =>
        expect(page.querySelector("[role=alert]")?.textContent, "answer reply").toBe(reason),
      );
      const afterAnswer = reads();
      await waitForSolid(() => expect(reads()).toBeGreaterThan(afterAnswer), { timeout: 3000 });
      await waitForSolid(() =>
        expect(page.querySelector("[role=alert]")?.textContent, "after callback read").toBe(reason),
      );
    } finally {
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });

  it("starts a fresh sign-in from a typed failure's Start sign-in again action", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const { context, request, cancel } = loginHarness({
      capabilities: [
        {
          provider: "example",
          apiKeySupported: true,
          quickApiKeySetup: true,
          loginOptions: [
            loginOption("example-code", "example", "Example code sign-in", "device-code", {
              featured: true,
            }),
          ],
        },
      ],
    });
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "wizard.next"
        ? {
            done: true,
            status: "error",
            error: "The sign-in code expired before it was approved.",
            reason: "device_code_expired",
          }
        : originalRequest(method),
    );
    const starts = () => request.mock.calls.filter(([method]) => method === "models.authLogin");
    const page = appendPage(context);
    try {
      await chooseLogin(page, "Example code sign-in");
      const startAgain = () =>
        [...page.querySelectorAll<HTMLButtonElement>("openclaw-modal-dialog button")].find(
          (button) => button.textContent?.trim() === "Start sign-in again",
        );
      await waitForSolid(() => expect(startAgain()).toBeDefined());
      expect(starts()).toHaveLength(1);
      startAgain()!.click();
      await waitForSolid(() => expect(starts()).toHaveLength(2));
    } finally {
      cancel.resolve({ status: "cancelled" });
      unmountPage(page);
    }
  });
});
