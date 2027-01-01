import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { buildAuthHealthSummary } from "../../agents/auth-health.js";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { createOpenAiCodexOauthHealthSummary } from "./models-auth-status.health.test-support.js";
import { modelsAuthStatusHandlers } from "./models-auth-status.js";
import type { ModelAuthStatusResult } from "./models-auth-status.types.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type RespondOptions = GatewayRequestHandlerOptions & { respond: ReturnType<typeof vi.fn> };

export function registerModelAuthStatusUsageRefreshTests({
  mocks,
  readAuthStatus,
  warmOAuthUsage,
  createOptions,
}: {
  mocks: {
    buildAuthHealthSummary: Mock<typeof buildAuthHealthSummary>;
    loadProviderUsageSummary: Mock<() => Promise<UsageSummary>>;
    refreshRuntimeAuthProfileStoreSources: Mock;
    refreshActiveProviderAuthRuntimeSnapshot: Mock;
    loadDeferredCatalog: Mock;
  };
  readAuthStatus: (params?: Record<string, unknown>) => Promise<ModelAuthStatusResult>;
  warmOAuthUsage: () => Promise<void>;
  createOptions: (params?: Record<string, unknown>, scopes?: string[]) => RespondOptions;
}) {
  const handler = expectDefined(
    modelsAuthStatusHandlers["models.authStatus"],
    "auth-status handler",
  );
  const firstRespondCall = (options: RespondOptions) => options.respond.mock.calls[0];
  const windows = (usedPercent: number) => [{ label: "5h", usedPercent }];
  const usage = (error?: string): UsageSummary => ({
    updatedAt: 1,
    providers: [
      {
        provider: "openai",
        displayName: "OpenAI",
        windows: error ? [] : windows(20),
        ...(error ? { error } : {}),
      },
    ],
  });
  const expireUsage = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  describe("usage refresh", () => {
    beforeEach(async () => {
      mocks.buildAuthHealthSummary.mockReturnValue(createOpenAiCodexOauthHealthSummary());
      await warmOAuthUsage();
    });
    it("exposes measured account identity only in the admin auth projection", async () => {
      mocks.loadProviderUsageSummary.mockResolvedValue({
        updatedAt: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            windows: windows(25),
            authProfileId: "openai:work",
            accountEmail: "work@example.test",
          },
        ],
      });
      expireUsage();
      const admin = createOptions({ refreshUsage: true });
      await handler(admin);
      expect(firstRespondCall(admin)?.[1]?.providers[0]?.usage).toMatchObject({
        authProfileId: "openai:work",
        accountEmail: "work@example.test",
      });
      const reader = createOptions({}, ["operator.read"]);
      await handler(reader);
      const readerUsage = firstRespondCall(reader)?.[1]?.providers[0]?.usage;
      expect(readerUsage?.usageSource).toBe("profile");
      expect(readerUsage).not.toHaveProperty("authProfileId");
      expect(readerUsage).not.toHaveProperty("accountEmail");
    });

    it.each([false, true])(
      "shares refreshes while ordinary reads stay nonblocking (await usage: %s)",
      async (waits) => {
        if (waits) {
          expireUsage();
        }
        const fresh = createDeferred<UsageSummary>();
        mocks.loadProviderUsageSummary.mockImplementation(() => fresh.promise);
        const params = waits ? { refreshUsage: true } : { refresh: true };
        const requests = [createOptions(params), createOptions(params)];
        const pending = Promise.all(requests.map((options) => Promise.resolve(handler(options))));
        expect((await readAuthStatus()).providers[0]?.usage?.windows[0]?.usedPercent).toBe(10);
        if (!waits) {
          await pending;
        } else {
          for (const options of requests) {
            expect(options.respond).not.toHaveBeenCalled();
          }
        }
        fresh.resolve(usage());
        await pending;
        for (const options of requests) {
          const [ok, payload, error] = expectDefined(firstRespondCall(options), "usage response");
          expect([ok, error]).toEqual([true, undefined]);
          expect(payload).toMatchObject({
            providers: expect.arrayContaining([
              expect.objectContaining({
                usage: expect.objectContaining({ windows: windows(waits ? 20 : 10) }),
              }),
            ]),
          });
        }
        expect(mocks.loadProviderUsageSummary).toHaveBeenCalledTimes(2);
        if (waits) {
          expect(mocks.refreshRuntimeAuthProfileStoreSources).not.toHaveBeenCalled();
          expect(mocks.refreshActiveProviderAuthRuntimeSnapshot).not.toHaveBeenCalled();
          expect(mocks.loadDeferredCatalog).not.toHaveBeenCalled();
        }
        await vi.waitFor(
          async () => {
            expect((await readAuthStatus()).providers[0]?.usage?.windows[0]?.usedPercent).toBe(20);
          },
          { interval: 1 },
        );
        expect(mocks.loadProviderUsageSummary).toHaveBeenCalledTimes(2);
      },
    );

    it("reports when usage was read and keeps that time for a retained reading", async () => {
      const openai = (extra: Partial<UsageSummary["providers"][number]>) => ({
        provider: "openai",
        displayName: "OpenAI",
        windows: windows(30),
        ...extra,
      });
      expireUsage();
      mocks.loadProviderUsageSummary.mockResolvedValue({
        updatedAt: 1_000,
        providers: [openai({ updatedAt: 1_000 })],
      });
      const fresh = createOptions({ refreshUsage: true });
      await handler(fresh);
      expect(firstRespondCall(fresh)?.[1]?.providers[0]?.usage).toMatchObject({
        updatedAt: 1_000,
        windows: windows(30),
      });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
      const calls = mocks.loadProviderUsageSummary.mock.calls.length;
      mocks.loadProviderUsageSummary.mockResolvedValue({
        updatedAt: 2_000,
        providers: [openai({ windows: [], error: "Timeout" })],
      });
      await handler(createOptions({ refresh: true }));
      await vi.waitFor(() =>
        expect(mocks.loadProviderUsageSummary.mock.calls.length).toBeGreaterThan(calls),
      );
      await vi.waitFor(async () => {
        expect((await readAuthStatus()).providers[0]?.usage).toMatchObject({
          updatedAt: 1_000,
          windows: windows(30),
        });
      });
    });

    it("reports a usage-only provider failure instead of returning empty quota", async () => {
      expireUsage();
      mocks.loadProviderUsageSummary.mockResolvedValue(usage("HTTP 503"));
      const options = createOptions({ refreshUsage: true });
      await handler(options);
      expect(firstRespondCall(options)).toEqual([
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringContaining("Provider usage refresh failed for openai"),
        }),
      ]);
      expect((await readAuthStatus()).providers[0]?.usage?.windows).toEqual(windows(10));
    });
  });
}
