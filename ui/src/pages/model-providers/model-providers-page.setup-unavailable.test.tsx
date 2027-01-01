/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { capability, loginOption } from "../../test-helpers/model-providers.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { loginHarness } from "./model-providers-page.login.test-support.ts";
import { createEmptyModelProvidersRouteData } from "./model-providers-page.test-support.tsx";
import { ModelProvidersPage } from "./model-providers-page.tsx";

// mock-isolation: The entire setup page import must fail before any of its exports can load.
vi.mock("../model-setup/model-setup-page.tsx", async () => {
  throw new Error("Setup chunk unavailable");
});

it.each(
  [true, false].flatMap((firstRun) => ["account", "key"].map((method) => ({ firstRun, method }))),
)(
  "starts $method without the setup page or a completed local scan (firstRun: $firstRun)",
  async ({ method, firstRun }) => {
    const { context, request, snapshot } = loginHarness({
      capabilities: [
        capability("hosted", {
          freeStart: loginOption("hosted/free", "hosted", "Free", "oauth", { free: true }),
          loginOptions: [loginOption("hosted/browser", "hosted", "Hosted account", "oauth")],
        }),
        capability("key", { apiKeySupported: true, quickApiKeySetup: true }),
      ],
    });
    snapshot.hello!.features!.methods!.push("openclaw.setup.detect");
    const scan = Promise.withResolvers<void>();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (name, ...args) => {
      if (name === "openclaw.setup.detect") {
        await scan.promise;
        return {
          candidates: [],
          manualProviders: [],
          workspace: "/synthetic",
          setupComplete: false,
        };
      }
      if (name === "openclaw.setup.options") {
        throw new Error("No early local options");
      }
      return original(name, ...args);
    });
    const view = mountSolid(
      () => (
        <ModelProvidersPage
          routeData={{ ...createEmptyModelProvidersRouteData(context), firstRun }}
        />
      ),
      { wrapper: createSolidApplicationContextProvider(context).wrapper },
    );
    try {
      const trigger = () =>
        view.container.querySelector<HTMLButtonElement>("[data-models-add-provider]");
      await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
      await waitForSolid(() =>
        expect(
          request.mock.calls.filter(([name]) => name === "openclaw.setup.detect"),
        ).toHaveLength(firstRun ? 1 : 0),
      );
      trigger()!.click();
      const id = method === "account" ? "hosted" : "key";
      const select = () =>
        view.container.querySelector<HTMLButtonElement>(
          `[data-models-catalog-provider="account:${id}"] button`,
        );
      await waitForSolid(() => expect(select()?.disabled).toBe(false));
      if (!firstRun) {
        const catalog = view.container.querySelector("[data-models-catalog]")!;
        await waitForSolid(() =>
          expect(catalog.querySelector('[role="alert"]')?.textContent).toContain("Local models"),
        );
        expect(catalog.querySelector('button[aria-label="Retry: Local models"]')).not.toBeNull();
        expect(request.mock.calls.some(([name]) => name === "openclaw.setup.detect")).toBe(false);
      }
      select()!.click();
      if (method === "account") {
        await waitForSolid(() =>
          expect(request.mock.calls.some(([name]) => name === "models.authLogin")).toBe(true),
        );
      } else {
        await waitForSolid(() =>
          expect(view.container.querySelector("[data-models-key-dialog] input")).not.toBeNull(),
        );
      }
    } finally {
      view.unmount();
      scan.resolve();
    }
  },
);
