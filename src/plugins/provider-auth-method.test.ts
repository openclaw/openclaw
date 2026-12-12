import { afterEach, describe, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { createNonExitingRuntime } from "../runtime.js";
import { runProviderPluginAuthMethodUnpersisted } from "./provider-auth-method.js";
import type { ProviderAuthContext, ProviderAuthMethod } from "./provider-authentication.types.js";

const { openHostBrowser, detectRemoteEnvironment } = vi.hoisted(() => ({
  openHostBrowser: vi.fn(async () => true),
  detectRemoteEnvironment: vi.fn(() => false),
}));
vi.mock("../infra/browser-open.js", () => ({ openUrl: openHostBrowser }));
vi.mock("../infra/remote-env.js", () => ({ isRemoteEnvironment: detectRemoteEnvironment }));

afterEach(() => vi.clearAllMocks());

const destination = "https://provider.example/oauth?state=fixture-state";
const browserMethod: ProviderAuthMethod = {
  id: "oauth",
  label: "OAuth",
  kind: "oauth",
  run: async (ctx) => {
    await ctx.openUrl(destination);
    return { profiles: [] };
  },
};

const options = {
  config: {},
  runtime: createNonExitingRuntime(),
  method: browserMethod,
};

describe("runProviderPluginAuthMethodUnpersisted", () => {
  it.each([false, true])(
    "delivers destinations to presenting clients (remote=%s)",
    async (isRemote) => {
      const openUrl = vi.fn(async () => undefined);
      await runProviderPluginAuthMethodUnpersisted({
        ...options,
        isRemote,
        prompter: createWizardPrompter({ openUrl }),
        method: {
          ...browserMethod,
          run: async (ctx) => {
            expect(ctx.isRemote).toBe(isRemote);
            return browserMethod.run(ctx);
          },
        },
      });
      expect(openUrl).toHaveBeenCalledExactlyOnceWith(destination);
      expect(openHostBrowser).not.toHaveBeenCalled();
    },
  );

  it.each([false, undefined, true])(
    "preserves host opening for non-presenting CLI prompts (remote=%s)",
    async (isRemote) => {
      await runProviderPluginAuthMethodUnpersisted({
        ...options,
        isRemote,
        prompter: createWizardPrompter(),
      });
      if (isRemote === true) {
        expect(openHostBrowser).not.toHaveBeenCalled();
      } else {
        expect(openHostBrowser).toHaveBeenCalledExactlyOnceWith(destination);
      }
    },
  );

  it("keeps explicit browser overrides authoritative", async () => {
    const openUrl = vi.fn(async () => undefined);
    const presentUrl = vi.fn(async () => undefined);
    await runProviderPluginAuthMethodUnpersisted({
      ...options,
      isRemote: false,
      openUrl,
      prompter: createWizardPrompter({ openUrl: presentUrl }),
    });
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(destination);
    expect(presentUrl).not.toHaveBeenCalled();
    expect(openHostBrowser).not.toHaveBeenCalled();
  });

  it("exposes tryOpenUrl for direct host browser launch reporting only", async () => {
    openHostBrowser.mockResolvedValueOnce(false);
    let openOutcome: boolean | undefined;
    await runProviderPluginAuthMethodUnpersisted({
      ...options,
      isRemote: false,
      prompter: createWizardPrompter(),
      method: {
        ...browserMethod,
        run: async (ctx) => {
          openOutcome = await ctx.tryOpenUrl?.(destination);
          return { profiles: [] };
        },
      },
    });
    expect(openHostBrowser).toHaveBeenCalledExactlyOnceWith(destination);
    expect(openOutcome).toBe(false);

    let remoteTryOpen: ProviderAuthContext["tryOpenUrl"];
    await runProviderPluginAuthMethodUnpersisted({
      ...options,
      isRemote: true,
      prompter: createWizardPrompter(),
      method: {
        ...browserMethod,
        run: async (ctx) => {
          remoteTryOpen = ctx.tryOpenUrl;
          return { profiles: [] };
        },
      },
    });
    expect(remoteTryOpen).toBeUndefined();

    detectRemoteEnvironment.mockReturnValueOnce(true);
    let detectedRemote = false;
    let detectedRemoteTryOpen: ProviderAuthContext["tryOpenUrl"];
    await runProviderPluginAuthMethodUnpersisted({
      ...options,
      prompter: createWizardPrompter(),
      method: {
        ...browserMethod,
        run: async (ctx) => {
          detectedRemote = ctx.isRemote;
          detectedRemoteTryOpen = ctx.tryOpenUrl;
          return { profiles: [] };
        },
      },
    });
    expect(detectedRemote).toBe(true);
    expect(detectedRemoteTryOpen).toBeUndefined();
  });
});
