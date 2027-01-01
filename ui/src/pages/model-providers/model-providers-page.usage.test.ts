/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import type {
  ModelAuthProfileRenameResult,
  ModelAuthStatusResult,
} from "../../../../src/gateway/server-methods/models-auth-status.types.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import "../../lib/toast-host.tsx";
import {
  expectAbsent,
  expectContent,
  expectPresent,
  profile,
} from "../../test-helpers/model-providers.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createPage,
  mountPage,
  createAuthStatus,
  createApiKeyProviderData,
  createHarness,
  drainPageUpdates,
  expandProvider,
  requestCount,
  waitForProviders,
  advanceUsageRetries,
  focusDocument,
  publishRouteData,
} from "./model-providers-page.test-support.tsx";

useMockCleanup({ clearBody: true, realTimers: true });

describe("ModelProvidersPage usage convergence", () => {
  it.each([
    ["google", "google", "oauth"],
    ["github-copilot", "github-copilot", "token"],
    ["github-copilot", "github-copilot", "oauth"],
    ["minimax", "minimax-portal", "oauth"],
    ["custom", "custom", "api_key"],
  ] as const)(
    "shows separate %s limits without testing accounts (profile owner %s, %s)",
    async (provider, owner, type) => {
      const { context, request, setUsageStatus } = createHarness("main");
      const original = request.getMockImplementation()!;
      const usage = (usedPercent: number) => ({
        updatedAt: 1,
        providers: [
          {
            provider,
            displayName: provider,
            windows: [{ label: "Monthly allowance", usedPercent }],
            ...(type === "api_key"
              ? { billing: [{ type: "spend" as const, amount: 2, unit: "USD" }] }
              : {}),
          },
        ],
      });
      setUsageStatus(usage(100));
      const first = deferred<ReturnType<typeof usage>>();
      const reads: unknown[] = [];
      request.mockImplementation(async (method, params?: { profileId?: string }) => {
        if (method === "models.authStatus") {
          return createAuthStatus([
            {
              provider: owner,
              displayName: provider,
              profiles: [
                profile(`${owner}:first`, { type, accountUsage: true }),
                profile(`${owner}:unbound`, { type: "api_key", status: "static" }),
                profile(`${owner}:second`, { type, accountUsage: true }),
              ],
            },
          ]);
        }
        if (method === "usage.account") {
          reads.push(params);
          return params?.profileId === `${owner}:first` ? first.promise : usage(13);
        }
        return original(method);
      });
      const page = appendPage(context);
      await waitForProviders(page);
      const row = await expandProvider(page, provider);
      const remaining = (id: string) =>
        row
          .querySelector(`[data-profile-id="${owner}:${id}"] [role="meter"]`)
          ?.getAttribute("aria-valuenow");
      try {
        await waitForSolid(() => expect(remaining("second")).toBe("87"));
        expect(remaining("first")).toBeUndefined();
        first.resolve(usage(74));
        await waitForSolid(() => expect(remaining("first")).toBe("26"));
        expect(remaining("second")).toBe("87");
        expect(request).toHaveBeenCalledWith(
          "usage.status",
          { agentId: "main" },
          expect.anything(),
        );
        expect(row.querySelectorAll('[role="meter"]')).toHaveLength(2);
        expect(reads).toEqual([
          { agentId: "main", profileId: `${owner}:first` },
          { agentId: "main", profileId: `${owner}:second` },
        ]);
        expect(requestCount(request, "models.probe")).toBe(0);
      } finally {
        first.resolve(usage(74));
      }
    },
  );

  it.each(["profile", "provider"] as const)(
    "shows %s cost history once beside a saved account",
    async (usageSource) => {
      const { context, request, setUsageStatus } = createHarness("main");
      const original = request.getMockImplementation()!;
      const service = { provider: "metered-service", displayName: "Metered service" };
      const reading = (amount: number) => ({
        ...service,
        windows: [],
        costHistory: {
          unit: "USD",
          periodDays: 1,
          daily: [{ date: "2026-06-01", amount, inputTokens: 5, outputTokens: 2, totalTokens: 7 }],
          models: [],
          categories: [],
        },
      });
      setUsageStatus({
        updatedAt: 1,
        providers: [{ ...reading(usageSource === "profile" ? 3 : 12), usageSource }],
      });
      request.mockImplementation(async (method) => {
        if (method === "models.authStatus") {
          return createAuthStatus([
            { ...service, profiles: [profile("work", { accountUsage: true })] },
          ]);
        }
        if (method === "usage.account") {
          return { updatedAt: 2, providers: [reading(3)] };
        }
        return original(method);
      });
      const page = appendPage(context);
      await waitForProviders(page);
      const row = await expandProvider(page, service.provider);
      await waitForSolid(() =>
        expect(
          row.querySelector('[data-profile-id="work"] .model-providers__account-limits')
            ?.textContent,
        ).toContain("$3.00"),
      );
      expect(row.textContent?.match(/\$3\.00/g)).toHaveLength(1);
      expect(row.textContent?.includes("$12.00")).toBe(usageSource === "provider");
    },
  );

  it.each([
    "replace",
    "remove",
    "mixed keys",
    "web fallback",
    "native fallback",
    "host OAuth",
  ] as const)("keeps the provider reading separate on %s", async (change) => {
    const { context, request, setUsageStatus, publishEvent } = createHarness("main");
    const original = request.getMockImplementation()!;
    const web = change === "web fallback";
    const native = change === "native fallback";
    const hostOAuth = change === "host OAuth";
    const independent = web || native || hostOAuth;
    const provider = hostOAuth ? "minimax" : independent ? "anthropic" : "google";
    const reading = (usedPercent: number) => ({
      provider,
      displayName: provider,
      windows: [{ label: hostOAuth ? "5h" : "Monthly allowance", usedPercent }],
    });
    const initial = {
      ...reading(independent ? 42 : 100),
      usageSource: independent ? ("provider" as const) : ("profile" as const),
    };
    setUsageStatus({ updatedAt: 1, providers: [initial] });
    let changed = false;
    request.mockImplementation(async (method, ...args) => {
      if (method === "models.authStatus") {
        return createAuthStatus([
          {
            provider,
            displayName: provider,
            ...(change === "mixed keys"
              ? { apiKey: { source: "env" as const, envVar: "GEMINI_API_KEY" } }
              : {}),
            profiles:
              changed && change === "remove"
                ? []
                : [
                    ...(native ? [profile("anthropic:setup", { type: "token" })] : []),
                    profile(`${provider}:saved`, {
                      type: hostOAuth ? "api_key" : "oauth",
                      accountUsage: true,
                    }),
                  ],
            ...(changed && change === "replace"
              ? { usage: { providerId: provider, windows: reading(13).windows } }
              : {}),
          },
        ]);
      }
      if (method === "usage.account") {
        if (web) {
          throw new Error("Account quota unavailable");
        }
        return {
          updatedAt: 2,
          providers: [
            reading(changed || change === "mixed keys" || native || hostOAuth ? 13 : 100),
          ],
        };
      }
      return original(method, ...args);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    const row = await expandProvider(page, provider);
    const meters = () =>
      [...row.querySelectorAll('[role="meter"]')].map((m) => m.getAttribute("aria-valuenow"));
    const summary = row.querySelector<HTMLButtonElement>(".provider-row__summary")!;
    if (native || hostOAuth) {
      await waitForSolid(() =>
        expect(meters().toSorted((a, b) => Number(a) - Number(b))).toEqual(["58", "87"]),
      );
      expect(requestCount(request, "usage.account")).toBe(1);
      return;
    }
    if (web) {
      await waitForSolid(() => expect(row.textContent).toContain("Account quota unavailable"));
      expect(meters()).toEqual(["58"]);
      expect(row.querySelector(".model-providers__account-limits [role=meter]")).toBeNull();
      return;
    }
    if (change === "mixed keys") {
      await waitForSolid(() => expect(meters()).toContain("87"));
      expect(meters()).toEqual(["87"]);
      return;
    }
    await waitForSolid(() => expect(meters()).toEqual(["0"]));
    changed = true;
    publishEvent({
      type: "event",
      event: "chat.metadata.changed",
      payload: { agentId: "main", authChanged: true, modelCatalogChanged: false },
    });
    if (change === "remove") {
      const currentRow = () => page.querySelector(`li[data-provider-id="${provider}"]`);
      await waitForSolid(() => expect(requestCount(request, "models.authStatus")).toBe(2));
      await waitForSolid(() =>
        expect(currentRow()?.querySelector("[data-profile-id]")).toBeFalsy(),
      );
      expect(currentRow()?.querySelector('[role="meter"]')).toBeFalsy();
    } else {
      await waitForSolid(() => expect(meters()).toEqual(["87"]));
      summary.click();
      await page.updateComplete;
      expect(summary.textContent).not.toContain("0% left");
    }
    expect(requestCount(request, "usage.status")).toBe(1);
  });

  it.each([
    ["operator.admin", "replacement"],
    ["operator.read", "replacement"],
    ["operator.admin", "first sign-in"],
  ] as const)("restores collapsed profile summaries for %s after %s", async (scope, change) => {
    vi.useFakeTimers();
    focusDocument();
    const { context, request, snapshot, setUsageStatus, publishEvent } = createHarness("main");
    snapshot.hello!.auth!.scopes = [scope];
    let signedIn = change !== "first sign-in";
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, ...args) => {
      if (method === "models.authStatus") {
        if (!signedIn) {
          return createAuthStatus([]);
        }
        return createAuthStatus(
          ["google", "deepseek"].map((provider) => ({
            provider,
            displayName: provider,
            profiles:
              scope === "operator.admin"
                ? [profile(`${provider}:saved`, { type: "oauth", accountUsage: true })]
                : [],
            status: "ok" as const,
          })),
        );
      }
      return original(method, ...args);
    });
    const usage = (usedPercent: number) => ({
      updatedAt: 1,
      providers: [
        {
          provider: "google",
          displayName: "Google",
          usageSource: "profile" as const,
          windows: [{ label: "Monthly allowance", usedPercent }],
        },
      ],
    });
    setUsageStatus(signedIn ? usage(100) : { updatedAt: 1, providers: [] });
    const page = appendPage(context);
    const summary = () =>
      page.querySelector('[data-provider-id="google"] .provider-row__summary')?.textContent ?? "";
    await vi.waitFor(() => expect(requestCount(request, "usage.status")).toBe(1));
    if (signedIn) {
      await vi.waitFor(() => expect(summary()).toContain("0% left"));
    }
    signedIn = true;
    setUsageStatus(usage(99));
    publishEvent({
      type: "event",
      event: "chat.metadata.changed",
      payload: { agentId: "main", authChanged: true, modelCatalogChanged: false },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(summary()).not.toContain("0% left");
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(summary()).toContain("1% left"));
    expect(requestCount(request, "usage.status")).toBe(2);
    expect(requestCount(request, "usage.account")).toBe(0);
  });

  it("keeps a saved token’s balance visible beside a different key’s account reading", async () => {
    const { context, request, setUsageStatus } = createHarness("main");
    const service = { provider: "deepseek", displayName: "DeepSeek" };
    const balance = (amount: number) => ({
      ...service,
      windows: [],
      billing: [{ type: "balance" as const, amount, unit: "USD" }],
    });
    setUsageStatus({
      updatedAt: 1,
      providers: [{ ...balance(12), usageSource: "profile", accountUsage: false }],
    });
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.authStatus") {
        return createAuthStatus([
          {
            ...service,
            profiles: [
              profile("deepseek:token", { type: "token" }),
              profile("deepseek:key", { type: "api_key", status: "static", accountUsage: true }),
            ],
          },
        ]);
      }
      if (method === "usage.account") {
        return { updatedAt: 1, providers: [balance(37)] };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    const row = await expandProvider(page, service.provider);
    await waitForSolid(() =>
      expect(row.querySelector('[data-profile-id="deepseek:key"]')?.textContent).toContain(
        "$37.00",
      ),
    );
    expect(row.textContent).toContain("$12.00");
    expect(requestCount(request, "usage.account")).toBe(1);
  });

  it.each(["save", "publication"] as const)(
    "clears a replaced key's balance on %s",
    async (source) => {
      const { context, request, setUsageStatus, publishEvent } = createHarness("main");
      const original = request.getMockImplementation()!;
      const provider = "deepseek";
      const profileId = "deepseek:saved";
      const profiles = [profileId, "deepseek:other"].map((id) =>
        profile(id, {
          type: "api_key",
          status: "static",
          accountUsage: true,
          ...(id === profileId ? { configuredForProvider: true as const } : {}),
        }),
      );
      const balance = (amount: number) => ({
        updatedAt: 1,
        providers: [
          {
            provider,
            displayName: "DeepSeek",
            windows: [],
            billing: [{ type: "balance" as const, amount, unit: "USD" }],
          },
        ],
      });
      setUsageStatus(balance(12));
      const pending = deferred<ReturnType<typeof balance>>();
      let saved = false;
      request.mockImplementation(async (method, params?: { profileId?: string }) => {
        if (method === "config.get") {
          return {
            hash: "test",
            valid: true,
            config: { models: { providers: { deepseek: { apiKey: profileId } } } },
          };
        }
        if (method === "models.authStatus") {
          return {
            ...createAuthStatus([{ provider, displayName: "DeepSeek", profiles }]),
            providerCapabilities: [{ provider, apiKeySupported: true, quickApiKeySetup: true }],
          };
        }
        if (method === "models.authSetApiKey") {
          saved = true;
          return { provider, profileId };
        }
        if (method === "usage.account") {
          if (params?.profileId !== profileId) {
            return balance(37);
          }
          return saved ? pending.promise : balance(12);
        }
        return original(method);
      });
      const page = appendPage(context);
      await waitForProviders(page);
      const row = await expandProvider(page, provider);
      try {
        await waitForSolid(() =>
          expect(row.querySelector('[data-profile-id="deepseek:saved"]')?.textContent).toContain(
            "$12.00",
          ),
        );
        for (const payload of [
          { agentId: "other", authChanged: true },
          { agentId: "main", authChanged: false, modelCatalogChanged: true },
        ]) {
          publishEvent({ type: "event", event: "chat.metadata.changed", payload });
        }
        await page.updateComplete;
        expect(requestCount(request, "usage.account")).toBe(2);
        if (source === "save") {
          page.view.props.onOpenKeyEditor(provider);
          page.view.props.onKeyDraftChange("fixture-replacement");
          page.view.props.onSaveKey(provider, provider, profileId);
        } else {
          saved = true;
          publishEvent({
            type: "event",
            event: "chat.metadata.changed",
            payload: { agentId: "main", authChanged: true, modelCatalogChanged: false },
          });
        }
        await waitForSolid(() =>
          expect(requestCount(request, "usage.account")).toBe(source === "save" ? 3 : 4),
        );
        expect(row.textContent).not.toContain("$12.00");
        if (source === "save") {
          expect(row.textContent).toContain("$37.00");
        } else {
          await waitForSolid(() => expect(row.textContent).toContain("$37.00"));
        }
        pending.resolve(balance(48));
        await waitForSolid(() => expect(row.textContent).toContain("$48.00"));
        expect(row.querySelector(".provider-row__limits-pane")).toBeNull();
      } finally {
        pending.resolve(balance(48));
      }
    },
  );

  it.each(["refused", "accepted with a status warning", "missing its reply"])(
    "previews only the renamed usage label while a save is held and then %s",
    async (outcome) => {
      const { context, request, snapshot } = createHarness("main");
      snapshot.hello!.features!.methods!.push("codex.accountUsage");
      const original = request.getMockImplementation()!;
      const pending = deferred<ModelAuthProfileRenameResult>();
      const readback = deferred<ModelAuthStatusResult>();
      const profileId = "openai:studio";
      const unavailable = "The saved name is not published to live status yet.";
      let settleReadback = false;
      const inventory = (displayName: string) =>
        createAuthStatus([
          {
            profiles: [
              profile(profileId, { displayName, renameSupported: true }),
              profile("openai:backup", { displayName: "Backup", renameSupported: true }),
            ],
            profileOrder: [profileId, "openai:backup"],
          },
        ]);
      request.mockImplementation(async (method) => {
        if (method === "models.authStatus") {
          return settleReadback ? readback.promise : inventory("Studio");
        }
        if (method === "models.authProfileRename") {
          return pending.promise;
        }
        if (method === "codex.accountUsage") {
          return {
            updatedAt: 1,
            providers: [{ provider: "openai", displayName: "OpenAI", windows: [] }],
          };
        }
        return original(method);
      });
      const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
      const page = appendPage(context);
      await waitForProviders(page);
      const openai = await expandProvider(page, "openai");
      const labels = () =>
        [
          ...openai.querySelectorAll(
            ".model-providers__segment-name .model-providers__account-name",
          ),
        ].map((label) => label.textContent);
      const editor = () =>
        openai.querySelector<HTMLInputElement>('input[aria-label="Account name"]');
      await waitForSolid(() => expect(labels()).toEqual(["Studio", "Backup"]));
      openai.querySelector<HTMLButtonElement>(".model-providers__segment-name")!.click();
      await waitForSolid(() => expectPresent(openai, 'button[aria-label="Rename Studio"]'));
      openai.querySelector<HTMLButtonElement>('button[aria-label="Rename Studio"]')!.click();
      await waitForSolid(() => expect(editor()).not.toBeNull());
      editor()!.value = "  Design  ";
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() => expect(editor()!.value).toBe("  Design  "));
      expect(labels()).toEqual(["Studio", "Backup"]);
      openai
        .querySelector<HTMLButtonElement>('.model-providers__inline-form button[type="submit"]')!
        .click();
      await waitForSolid(() => {
        expect(requestCount(request, "models.authProfileRename")).toBe(1);
        expect(labels()).toEqual(["Design", "Backup"]);
      });

      if (outcome === "refused") {
        const refusal = "Account name is not editable for this agent";
        pending.reject(new GatewayRequestError({ code: "INVALID_REQUEST", message: refusal }));
        await waitForSolid(() => {
          expect(labels()).toEqual(["Studio", "Backup"]);
          expect(editor()).toMatchObject({ value: "  Design  ", readOnly: false });
          expect(toast.textContent).toContain(refusal);
        });
      } else if (outcome === "accepted with a status warning") {
        settleReadback = true;
        pending.resolve({ profileId, displayName: "Design", warning: unavailable });
        readback.resolve({
          ts: 2,
          providers: [],
          unavailable: { code: "PREPARED_MODEL_AUTH_UNAVAILABLE", message: unavailable },
        });
        await waitForSolid(() => {
          expect(editor()).toBeNull();
          expect(labels()).toEqual(["Design", "Backup"]);
          expect(toast.textContent).toContain(unavailable);
        });
      } else {
        const reads = requestCount(request, "models.authStatus");
        settleReadback = true;
        pending.reject(new Error("Rename reply timed out"));
        await waitForSolid(() => {
          expect(requestCount(request, "models.authStatus")).toBe(reads + 1);
          expect(editor()?.readOnly).toBe(true);
        });
        readback.resolve(inventory("Design"));
        await waitForSolid(() => {
          expect(labels()).toEqual(["Design", "Backup"]);
          expect(editor()).toMatchObject({ value: "  Design  ", readOnly: false });
        });
        expect(requestCount(request, "models.authProfileRename")).toBe(1);
      }
    },
  );

  it("refreshes only expired provider usage on activation and retains the displayed plan", async () => {
    vi.useFakeTimers();
    focusDocument();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const harness = createHarness("main");
    const replacement = deferred<unknown>();
    const request = harness.request.getMockImplementation()!;
    harness.request.mockImplementation((method, ...args) =>
      method === "usage.status" ? replacement.promise : request(method, ...args),
    );
    const plans = (plan: string) => ({
      updatedAt: Date.now(),
      providers: [{ provider: "openai", displayName: "OpenAI", plan, windows: [] }],
    });
    const page = createPage(harness.context);
    mountPage(page);
    const loadedAt = Date.now();
    publishRouteData(page, {
      ...createApiKeyProviderData(),
      updatedAt: loadedAt,
      providerUsage: plans("Original"),
    });
    const plan = () => page.querySelector(".provider-row__plan")?.textContent;
    await waitForSolid(() => expect(plan()).toBe("Original"));
    await waitForProviders(page);
    expect(requestCount(harness.request, "usage.status")).toBe(0);
    harness.request.mockClear();

    const activate = () => window.dispatchEvent(new Event("focus"));
    vi.setSystemTime(loadedAt + 300_000 - 1);
    activate();
    expect(harness.request).not.toHaveBeenCalled();

    vi.setSystemTime(loadedAt + 300_000);
    visibility.mockReturnValue("hidden");
    activate();
    expect(harness.request).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    activate();
    activate();
    expect(harness.request.mock.calls.map(([method]) => method)).toEqual(["usage.status"]);
    expect(plan()).toBe("Original");

    replacement.resolve(plans("Updated"));
    await waitForSolid(() => expect(plan()).toBe("Updated"));
    activate();
    expect(harness.request.mock.calls.map(([method]) => method)).toEqual(["usage.status"]);
  });

  it("keeps account quotas during config saves and refreshes them from the page", async () => {
    const { context, request, snapshot, runtimeConfig, notifyRuntimeConfig } =
      createHarness("main");
    snapshot.hello!.features!.methods!.push("codex.accountUsage");
    const original = request.getMockImplementation()!;
    let usedPercent = 10;
    const initial = deferred();
    const slow = deferred();
    const accountRequests: unknown[] = [];
    request.mockImplementation(async (method, params?: unknown) => {
      if (method === "models.authStatus") {
        return createAuthStatus([
          {
            profileOrder: ["openai:one", "openai:key", "openai:two"],
            profiles: [
              profile("openai:one"),
              profile("openai:two", { type: "token", status: "static" }),
              profile("openai:key", { type: "api_key", status: "static" }),
            ],
          },
          { provider: "anthropic", displayName: "Anthropic", profiles: [profile("anthropic:one")] },
        ]);
      }
      if (method === "codex.accountUsage") {
        accountRequests.push(params);
        if (accountRequests.length === 1) {
          throw new Error("Offline");
        }
        if (accountRequests.length === 2) {
          return initial.promise;
        }
        if (accountRequests.length === 4) {
          await slow.promise;
        }
        const hour = 3_600_000;
        const window = {
          label: "5h",
          usedPercent,
          resetAt: Date.now() + 2 * hour,
          durationMs: 5 * hour,
        };
        return {
          updatedAt: Date.now(),
          providers: [
            { provider: "openai", displayName: "OpenAI", windows: [window], updatedAt: Date.now() },
          ],
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    const openai = await expandProvider(page, "openai");
    const anthropic = await expandProvider(page, "anthropic");
    const segments = () => [...openai.querySelectorAll("[data-account-segment]")];
    const bars = openai.querySelector(".model-providers__usage-bars")!;
    const refresh = () =>
      page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await vi.waitFor(() => expectContent(bars, ["Signed-in account: Offline", "Loading…"]));
    expect([...bars.querySelectorAll('[role="status"]')].map((node) => node.textContent)).toEqual([
      "Loading…",
      "Signed-in account: Offline · Refresh to try again.",
    ]);
    bars.querySelectorAll<HTMLButtonElement>(".model-providers__segment-name")[1]!.click();
    const expanded = () =>
      openai.querySelector('[data-profile-id="openai:two"] .model-providers__account-limits');
    await waitForSolid(() => {
      expect(expanded()).not.toBeNull();
      expect(expanded()!.textContent).not.toContain("Loading");
    });
    initial.reject(new Error("Timed out"));
    const retryHint = "Access token: Timed out · Refresh to try again.";
    await vi.waitFor(() => expectContent(bars, [retryHint]));
    expect(expanded()!.textContent).not.toContain("Timed out");
    expect(segments()).toHaveLength(0);
    refresh();
    const expectLimits = (percent: number) => {
      const left = expect.stringContaining(`${percent}% left`);
      expect(segments().map((el) => el.ariaLabel)).toEqual([left, left]);
    };
    await vi.waitFor(() => expect(segments().map((el) => el.textContent)).toEqual(["90%", "—"]));
    slow.resolve();
    await vi.waitFor(() => expectLimits(90));
    expect(segments()[0]!.ariaLabel).not.toContain("Runs out");
    expect(bars.textContent).not.toContain("Refresh to try again");
    expect(expanded()).not.toBeNull();
    expect(expanded()!.textContent).not.toMatch(/Timed out|Loading|90%/u);
    expect(accountRequests.slice(2)).toEqual([
      { agentId: "main", profileId: "openai:one" },
      { agentId: "main", profileId: "openai:two" },
    ]);
    const ids = segments().map((el) => el.getAttribute("data-account-segment"));
    expect(ids).toEqual(["openai:one", "openai:two"]);
    expectAbsent(anthropic, ".model-providers__account-limits");
    expectAbsent(openai, '[data-profile-id="openai:key"] .model-providers__account-limits');
    runtimeConfig.state.configSaving = true;
    notifyRuntimeConfig();
    await page.updateComplete;
    expectLimits(90);
    runtimeConfig.state.configSaving = false;
    notifyRuntimeConfig();
    usedPercent = 90;
    refresh();
    await vi.waitFor(() => expectLimits(10));
    expect(segments()[0]!.ariaLabel).toMatch(
      /· 10% left · Runs out around .+ at this pace · Resets /u,
    );
    expect(accountRequests).toHaveLength(6);
    segments()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("models.authOrderSet", {
        provider: "openai",
        agentId: "main",
        profileIds: ["openai:two", "openai:key", "openai:one"],
      }),
    );
  });

  it.each(["reconnect", "manual refresh", "credential change"] as const)(
    "restarts an exhausted retry cycle on %s",
    async (trigger) => {
      vi.useFakeTimers();
      focusDocument();
      const harness = createHarness("main");
      harness.setUsageStatus({ updatedAt: 1, providers: [], refreshing: true });
      const page = appendPage(harness.context);
      await page.updateComplete;
      await advanceUsageRetries();
      await page.updateComplete;
      expectContent(page.renderRoot, ["Couldn’t finish loading provider usage"]);

      const usageCallsBeforeRestart = requestCount(harness.request, "usage.status");
      expect(usageCallsBeforeRestart).toBe(4);

      if (trigger === "credential change") {
        harness.publishEvent({
          type: "event",
          event: "chat.metadata.changed",
          payload: { agentId: "main", authChanged: true, modelCatalogChanged: false },
        });
        await vi.advanceTimersByTimeAsync(5500);
        expect(requestCount(harness.request, "usage.status")).toBe(5);
        return;
      }
      if (trigger === "manual refresh") {
        page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();
        await page.updateComplete;
        await advanceUsageRetries();
        expect(requestCount(harness.request, "usage.status")).toBeGreaterThan(
          usageCallsBeforeRestart + 1,
        );
        return;
      }

      harness.publishPhase("offline");
      await page.updateComplete;
      harness.publishPhase("connected");
      await page.updateComplete;
      await vi.advanceTimersByTimeAsync(0);

      expect(requestCount(harness.request, "usage.status")).toBe(5);
    },
  );

  it.each(["core reconnect", "usage refresh"] as const)(
    "retires pending %s data before publishing its replacement",
    async (mode) => {
      const h = createHarness("main");
      const replacement = {
        provider: "openai",
        displayName: "OpenAI",
        windows: [{ label: "replacement", usedPercent: 25 }],
      };
      const stale = deferred<unknown>();
      const original = h.request.getMockImplementation()!;
      let firstSignal: AbortSignal | undefined;
      let reads = 0;
      h.request.mockImplementation(
        async (method, _params?: unknown, options?: { signal?: AbortSignal }) => {
          if (method !== "usage.status") {
            return original(method);
          }
          if (++reads === 1 && mode === "usage refresh") {
            firstSignal = options?.signal;
            return stale.promise;
          }
          return { updatedAt: 2, providers: [replacement] };
        },
      );
      const releaseOldCore = mode === "core reconnect" ? h.deferNextAuthStatus() : () => {};
      const page = appendPage(h.context);
      await page.updateComplete;
      if (mode === "core reconnect") {
        h.publishPhase("offline");
        await page.updateComplete;
        h.publishPhase("connected");
        await vi.waitFor(() => expect(reads).toBe(1));
        releaseOldCore();
      } else {
        await vi.waitFor(() => expect(reads).toBe(1));
        const releaseRefresh = h.deferNextAuthStatus();
        page.view.props.onRefresh();
        expect(firstSignal?.aborted).toBe(true);
        stale.resolve({
          updatedAt: 1,
          providers: [{ ...replacement, windows: [{ label: "stale", usedPercent: 1 }] }],
        });
        await Promise.resolve();
        expect(page.view.props.cards.every((card) => !card.usage)).toBe(true);
        releaseRefresh();
      }
      const current = () => page.view.props.cards.find((card) => card.id === "openai")?.usage;
      await vi.waitFor(() => expect(current()).toEqual(replacement));
      await drainPageUpdates(page);
      expect(current()).toEqual(replacement);
      expect(reads).toBe(mode === "core reconnect" ? 1 : 2);
      expect(requestCount(h.request, "sessions.usage")).toBe(0);
    },
  );

  it("gates provider reads on settled route data and retains controls through usage recovery", async () => {
    const harness = createHarness("main");
    const usage = deferred<unknown>();
    const original = harness.request.getMockImplementation()!;
    let usageReads = 0;
    let usageFails = true;
    harness.request.mockImplementation(async (method, ...args) => {
      if (method === "usage.status") {
        if (++usageReads === 1) {
          return usage.promise;
        }
        if (usageFails) {
          throw new Error("Usage temporarily unavailable");
        }
        return { updatedAt: 2, providers: [] };
      }
      if (method === "models.authStatus") {
        return createAuthStatus([{ status: "missing", profiles: [] }]);
      }
      return original(method, ...args);
    });
    const page = createPage(harness.context);
    mountPage(page);
    await page.updateComplete;
    const expectNoProviderReads = () =>
      expect(harness.request.mock.calls.filter(([method]) => method !== "config.get")).toEqual([]);
    expectNoProviderReads();
    harness.publishPhase("offline");
    harness.publishPhase("connected");
    await page.updateComplete;
    expectNoProviderReads();
    page.loaderPending = true;
    publishRouteData(page, createApiKeyProviderData());
    page.routeData = { ...page.routeData!, provider: "openai" };
    await waitForSolid(() => expectPresent(page, '[data-provider-id="openai"]'));
    expect(usageReads).toBe(0);
    expect(requestCount(harness.request, "sessions.usage")).toBe(0);
    const search = page.querySelector<HTMLInputElement>(".model-providers__search input")!;
    const row = page.querySelector('[data-provider-id="openai"]')!;
    const expectRetainedControls = () => {
      expect(requestCount(harness.request, "sessions.usage")).toBe(0);
      expect(page.querySelector('[data-provider-id="openai"]')).toBe(row);
      expect(page.querySelector(".model-providers__search input")).toBe(search);
      expect(document.activeElement).toBe(search);
      expect(row.querySelector(".provider-row__plan")?.textContent).toBe("Pro");
    };
    search.focus();
    page.loaderPending = false;
    await waitForSolid(() => expect(usageReads).toBe(1));
    expect(requestCount(harness.request, "models.authStatus")).toBe(0);
    usage.resolve({
      updatedAt: 1,
      providers: [{ provider: "openai", displayName: "OpenAI", plan: "Pro", windows: [] }],
    });
    await waitForSolid(() =>
      expect(row.querySelector(".provider-row__plan")?.textContent).toBe("Pro"),
    );
    expectRetainedControls();
    page.view.props.onRefresh();
    await waitForSolid(() =>
      expectContent(page.renderRoot, ["Couldn’t load provider usage. Refresh to try again."]),
    );
    expectRetainedControls();
    usageFails = false;
    page.view.props.onRefresh();
    await waitForSolid(() => {
      expect(page.view.props.providerUsageFailed).toBe(false);
      expect(page.view.props.cards.find((card) => card.id === "openai")?.usage).toBeUndefined();
    });
    expectAbsent(page, ".provider-row__plan");
    expect(requestCount(harness.request, "sessions.usage")).toBe(0);
  });
});
