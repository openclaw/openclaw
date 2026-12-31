import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeProviderAuthChoices } from "./manifest-setup-normalizers.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import type { ProviderAuthChoiceMetadata } from "./provider-auth-choices.js";
import {
  hasProviderModelSignIn,
  isInstallableProviderLoginChoice,
  isProviderCliLoginChoiceStartable,
  isProviderLoginChoiceStartable,
  resolveModelProviderCapabilities,
  resolveProviderChannelLoginChoice,
  sortProviderLoginChoices,
  sortProvidersForLogin,
} from "./provider-login-options.js";

const declarations = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./provider-auth-choices.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./provider-auth-choices.js")>()),
  resolveManifestDeclaredProviderAuthChoices: declarations.read,
  resolveManifestProviderAuthChoices: declarations.read,
}));

function choice(overrides: Partial<ProviderAuthChoiceMetadata> = {}): ProviderAuthChoiceMetadata {
  return {
    pluginId: "demo",
    providerId: "demo",
    methodId: "device-code",
    choiceId: "demo-device",
    choiceLabel: "Demo Device",
    groupId: "demo",
    groupLabel: "Demo",
    appGuidedAuth: "device-code",
    credentialOnly: true,
    channelLogin: {},
    ...overrides,
  };
}

describe("provider login choices", () => {
  beforeEach(() => declarations.read.mockReturnValue([]));

  it("offers only available text sign-in methods before installation", () => {
    const method = { choiceId: "demo-key", choiceLabel: "Demo", method: "api-key" };
    expect(isInstallableProviderLoginChoice({ ...method, platforms: [process.platform] })).toBe(
      true,
    );
    expect(isInstallableProviderLoginChoice({ ...method, platforms: [] })).toBe(false);
    expect(
      isInstallableProviderLoginChoice({ ...method, assistantVisibility: "manual-only" }),
    ).toBe(false);
    expect(isInstallableProviderLoginChoice({ ...method, method: "" })).toBe(false);
  });

  it("offers guided auth without stored credentials and filters hidden, discovery, or media choices", () => {
    const choices = [
      choice(),
      choice({
        pluginId: "meta",
        providerId: "meta",
        groupId: "meta",
        groupLabel: "Meta",
        choiceId: "muse-code",
        credentialOnly: undefined,
      }),
      choice({ choiceId: "discovery", appGuidedDiscovery: true }),
      choice({
        choiceId: "secret-setup",
        credentialOnly: undefined,
        appGuidedAuth: undefined,
        appGuidedSecret: true,
      }),
      choice({ choiceId: "hidden", assistantVisibility: "manual-only" }),
      choice({ choiceId: "undetected", assistantVisibility: "detected-only" }),
      choice({ choiceId: "media", onboardingScopes: ["image-generation"] }),
    ];
    declarations.read.mockReturnValue(choices);
    const options = resolveModelProviderCapabilities({
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "demo", providers: ["demo"] },
          { id: "meta", providers: ["meta"] },
        ],
      }),
    }).capabilities.flatMap((capability) => capability.loginOptions ?? []);
    expect(options).toMatchObject([
      { id: "demo/demo-device", pluginId: "demo", label: "Demo Device", groupLabel: "Demo" },
      { id: "meta/muse-code", brandId: "meta", kind: "device-code", requiresSetup: true },
    ]);
    expect(options[0]).not.toHaveProperty("requiresSetup");
  });

  it("labels a free start for setup without making chat login ambiguous", () => {
    const signIn = choice({ choiceId: "browser", methodId: "oauth", appGuidedAuth: "oauth" });
    const free = choice({
      choiceId: "free",
      methodId: "free",
      appGuidedAuth: "oauth",
      channelLogin: undefined,
      onboardingFree: true,
    });
    declarations.read.mockReturnValue([signIn, free]);
    const { capabilities } = resolveModelProviderCapabilities({
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: "demo", providers: ["demo"] }],
      }),
    });
    expect(capabilities).toMatchObject([
      { loginOptions: [{ id: "demo/browser" }], freeStart: { id: "demo/free", free: true } },
    ]);
    for (const input of ["demo", "oauth/demo/demo"]) {
      expect(resolveProviderChannelLoginChoice(input)).toMatchObject({
        status: "resolved",
        choice: { choiceId: "browser" },
      });
    }
  });

  it("starts a free choice from setup but not from a login command", () => {
    const free = choice({ appGuidedAuth: "oauth", onboardingFree: true });
    expect(isProviderLoginChoiceStartable(free)).toBe(true);
    expect(isProviderCliLoginChoiceStartable(free)).toBe(false);
    expect(isProviderCliLoginChoiceStartable(choice())).toBe(true);

    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "demo", providers: ["demo"] }],
    });
    const offersSignIn = () => hasProviderModelSignIn({ pluginId: "demo", metadataSnapshot });
    declarations.read.mockReturnValue([free]);
    expect(offersSignIn()).toBe(false);
    declarations.read.mockReturnValue([free, choice()]);
    expect(offersSignIn()).toBe(true);
  });

  it("orders login methods without mutating declarations", () => {
    const choices = Object.freeze([
      choice({
        choiceId: "codex-device",
        choiceLabel: "Codex device code",
        onboardingFeatured: true,
        assistantPriority: -40,
      }),
      choice({ choiceId: "chatgpt", choiceLabel: "Sign in with ChatGPT", assistantPriority: -50 }),
    ]);
    expect(sortProviderLoginChoices(choices).map((option) => option.choiceId)).toEqual([
      "chatgpt",
      "codex-device",
    ]);
    expect(choices.map((entry) => entry.choiceId)).toEqual(["codex-device", "chatgpt"]);
  });

  it("ranks offline providers by their declared group and preserves the runtime selection", () => {
    const copilot = { id: "github-copilot", label: "GitHub Copilot" };
    const alpha = { id: "alpha", label: "Alpha" };
    const openai = { id: "openai", label: "OpenAI" };
    declarations.read.mockReturnValue([
      choice({ providerId: copilot.id, groupId: "copilot", groupLabel: "Copilot" }),
    ]);
    const ordered = sortProvidersForLogin([alpha, copilot, openai], {});
    expect(ordered).toEqual([openai, copilot, alpha]);
    expect(ordered[1]).toBe(copilot);
  });

  it("keeps methods without group labels together and uses their declared priority", () => {
    const method = (
      providerId: string,
      choiceLabel: string,
      assistantPriority: number,
      groupId?: string,
    ) =>
      choice({
        pluginId: providerId,
        providerId,
        groupId,
        groupLabel: undefined,
        methodId: choiceLabel,
        choiceId: choiceLabel,
        choiceLabel,
        assistantPriority,
      });
    const options = sortProviderLoginChoices([
      method("cafe", "Apple", 5),
      method("beta", "Middle", 0, "café"),
      method("cafe", "Zulu", -5),
    ]);
    expect(options.map((option) => option.choiceId)).toEqual(["Zulu", "Apple", "Middle"]);
  });

  it("lists provider families once even when login requires setup", () => {
    declarations.read.mockReturnValue([
      choice(),
      choice({ choiceId: "browser", methodId: "oauth" }),
      choice({ choiceId: "api-key", appGuidedAuth: undefined, appGuidedSecret: true }),
      choice({
        pluginId: "setup",
        providerId: "setup",
        groupId: "setup",
        groupLabel: "Setup",
        credentialOnly: undefined,
      }),
    ]);
    expect(resolveProviderChannelLoginChoice(undefined)).toEqual({
      status: "providers",
      providers: [
        { pluginId: "demo", providerId: "demo", label: "Demo" },
        { pluginId: "setup", providerId: "setup", label: "Setup" },
      ],
    });
    expect(resolveProviderChannelLoginChoice("oauth/demo/demo")).toMatchObject({
      status: "ambiguous",
      choices: [{ choiceId: "demo-device" }, { choiceId: "browser" }],
    });
  });

  it("keeps the API key alongside OAuth for model setup while chat login prefers OAuth", () => {
    declarations.read.mockReturnValue([
      choice(),
      choice({
        choiceId: "demo-key",
        methodId: "api-key",
        appGuidedAuth: undefined,
        appGuidedSecret: true,
      }),
    ]);
    expect(resolveProviderChannelLoginChoice("demo", undefined, "handoff")).toMatchObject({
      status: "resolved",
      choice: { choiceId: "demo-device", mode: "chat" },
    });
    expect(resolveProviderChannelLoginChoice("demo", undefined, "model-setup")).toMatchObject({
      status: "ambiguous",
      choices: [{ choiceId: "demo-device" }, { choiceId: "demo-key" }],
    });
  });

  it("shows cloud and server choices when a family name is also a choice id", () => {
    declarations.read.mockReturnValue([
      choice({
        choiceId: "demo",
        appGuidedAuth: undefined,
        appGuidedDiscovery: true,
        credentialOnly: undefined,
      }),
      choice({
        choiceId: "demo-cloud",
        providerId: "demo-cloud",
        appGuidedAuth: undefined,
        appGuidedSecret: true,
      }),
    ]);
    expect(resolveProviderChannelLoginChoice("demo")).toMatchObject({
      status: "ambiguous",
      choices: [
        { choiceId: "demo", mode: "setup", appGuidedDiscovery: true },
        { choiceId: "demo-cloud", mode: "secret" },
      ],
    });
    expect(resolveProviderChannelLoginChoice("oauth/demo/demo").status).toBe("unsupported");
  });

  it("binds a qualified method to its owner and never falls back from a stale reference", () => {
    declarations.read.mockReturnValue([
      choice(),
      choice({ pluginId: "other", channelLogin: { aliases: ["gone/demo-device"] } }),
    ]);
    expect(resolveProviderChannelLoginChoice("demo/demo-device")).toMatchObject({
      status: "resolved",
      choice: { pluginId: "demo", methodId: "device-code", command: "demo/demo-device" },
    });
    expect(resolveProviderChannelLoginChoice("gone/demo-device").status).toBe("unsupported");
    expect(resolveProviderChannelLoginChoice("DEMO/demo-device").status).toBe("unsupported");
    expect(resolveProviderChannelLoginChoice("demo-device").status).toBe("ambiguous");
  });

  it("offers aliases only for a declared fixed-input method and keeps unsupported chat on handoff", () => {
    declarations.read.mockReturnValue([choice({ channelLogin: { aliases: ["pair"] } })]);
    expect(resolveProviderChannelLoginChoice("pair")).toMatchObject({
      status: "resolved",
      choice: { mode: "chat" },
    });
    expect(
      resolveProviderChannelLoginChoice("pair", { fallbackProviderId: "other" }, "handoff"),
    ).toMatchObject({
      status: "resolved",
      choice: { providerId: "demo", mode: "chat" },
    });
    declarations.read.mockReturnValue([
      choice({ credentialOnly: undefined, channelLogin: undefined }),
    ]);
    expect(resolveProviderChannelLoginChoice("demo/demo-device")).toMatchObject({
      status: "resolved",
      choice: { mode: "setup" },
    });
    const setup = choice({ credentialOnly: undefined, appGuidedAuth: undefined });
    declarations.read.mockReturnValue([
      { ...setup, choiceId: "vllm", methodId: "custom" },
      { ...setup, choiceId: "acme-api-key", methodId: "api-key", appGuidedSecret: true },
    ]);
    declarations.read.mockClear();
    for (const input of ["demo/vllm", "demo/acme-api-key", "missing"]) {
      resolveProviderChannelLoginChoice(input);
    }
    expect(declarations.read).toHaveBeenCalledTimes(3);
    expect(resolveProviderChannelLoginChoice("demo/vllm", undefined, "handoff")).toMatchObject({
      choice: { mode: "setup", appSetupWizardOnly: true },
    });
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "demo", providers: ["demo"] }],
    });
    declarations.read.mockClear();
    const result = resolveProviderChannelLoginChoice(
      "demo",
      { metadataSnapshot: snapshot },
      "handoff",
    );
    expect(result).toMatchObject({
      status: "ambiguous",
      choices: [{ choiceId: "vllm", appSetupWizardOnly: true }, { choiceId: "acme-api-key" }],
    });
    if (result.status === "ambiguous") {
      expect(result.choices[1]).not.toHaveProperty("appSetupWizardOnly");
    }
    expect(declarations.read).toHaveBeenCalledTimes(3);
  });

  it("starts a channelLogin-declared harness sign-in in chat without hiding the API-key handoff", () => {
    declarations.read.mockReturnValue([
      choice({
        pluginId: "meta",
        providerId: "meta",
        groupId: "meta",
        groupLabel: "Meta",
        methodId: "api-key",
        choiceId: "meta-api-key",
        choiceLabel: "Meta API key",
        appGuidedAuth: undefined,
        appGuidedSecret: true,
        credentialOnly: undefined,
        channelLogin: undefined,
      }),
      choice({
        pluginId: "meta",
        providerId: "meta",
        groupId: "meta",
        groupLabel: "Meta",
        methodId: "muse-code",
        choiceId: "muse-code",
        choiceLabel: "Muse Code",
        // Harness-owned sign-ins return no credential profile, so they are
        // not credential-only; the explicit channelLogin declaration alone
        // opts this device-code flow into chat.
        credentialOnly: undefined,
      }),
    ]);
    expect(resolveProviderChannelLoginChoice("meta")).toMatchObject({
      status: "resolved",
      choice: { methodId: "muse-code", mode: "chat" },
    });
    expect(resolveProviderChannelLoginChoice("meta/meta-api-key")).toMatchObject({
      status: "resolved",
      choice: { methodId: "api-key", mode: "setup" },
    });
  });

  it("normalizes valid chat declarations without enabling malformed ones", () => {
    const base = { provider: "demo", method: "device-code", choiceId: "demo-device" };
    expect(
      normalizeProviderAuthChoices([
        { ...base, credentialOnly: true, channelLogin: { aliases: [" pair ", "pair"] } },
      ])?.[0],
    ).toMatchObject({
      credentialOnly: true,
      channelLogin: { aliases: ["pair"] },
    });
    for (const channelLogin of [{ aliases: [4] }, { aliases: [""] }, { unexpected: true }]) {
      expect(
        normalizeProviderAuthChoices([{ ...base, credentialOnly: "true", channelLogin }])?.[0],
      ).not.toHaveProperty("channelLogin");
    }
  });
});
