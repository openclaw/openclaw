import {
  createPluginSetupWizardStatus,
  createQueuedWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { DEFAULT_ACCOUNT_ID, type OpenClawConfig } from "openclaw/plugin-sdk/setup";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { whatsappSetupPlugin } from "./channel.setup.js";
import { whatsappSetupWizard } from "./setup-surface.js";
import {
  createSeparatePhoneHarness,
  createWhatsAppLinkingHarness,
  createWhatsAppOwnerAllowlistHarness,
  expectNoWhatsAppLoginFollowup,
  expectWhatsAppLoginFollowup,
  expectWhatsAppOwnerAllowlistSetup,
  runFinalizeWithHarness,
  whatsappConfig,
  workConfig,
} from "./setup-test-helpers.js";

const hoisted = vi.hoisted(() => ({
  hasWebCredsSync: vi.fn(() => false),
  loginModuleState: { loaded: false },
  loginWeb: vi.fn(async () => {}),
  readWebAuthState: vi.fn<(authDir: string) => Promise<"linked" | "not-linked" | "unstable">>(
    async () => "not-linked",
  ),
  resolveWhatsAppAuthDir: vi.fn<
    (params: { cfg: OpenClawConfig; accountId: string }) => { authDir: string }
  >(() => ({
    authDir: "/tmp/openclaw-whatsapp-test",
  })),
}));

vi.mock("./login.js", () => {
  hoisted.loginModuleState.loaded = true;
  return { loginWeb: hoisted.loginWeb };
});

vi.mock("./creds-files.js", async () => {
  const actual = await vi.importActual<typeof import("./creds-files.js")>("./creds-files.js");
  return {
    ...actual,
    hasWebCredsSync: hoisted.hasWebCredsSync,
  };
});

vi.mock("./accounts.js", async () => {
  const actual = await vi.importActual<typeof import("./accounts.js")>("./accounts.js");
  return { ...actual, resolveWhatsAppAuthDir: hoisted.resolveWhatsAppAuthDir };
});

vi.mock("./auth-store.js", async () => {
  const actual = await vi.importActual<typeof import("./auth-store.js")>("./auth-store.js");
  return { ...actual, readWebAuthState: hoisted.readWebAuthState };
});

const whatsappGetStatus = createPluginSetupWizardStatus({
  id: "whatsapp",
  meta: { label: "WhatsApp" },
  setupWizard: whatsappSetupWizard,
} as never);

describe("whatsapp setup wizard", () => {
  beforeEach(() => {
    hoisted.hasWebCredsSync.mockReset().mockReturnValue(false);
    hoisted.loginWeb.mockReset().mockImplementation(async (...args: unknown[]) => {
      const loginOptions = args[4] as
        | { beforeCredentialPersistence?: () => Promise<void> }
        | undefined;
      await loginOptions?.beforeCredentialPersistence?.();
    });
    hoisted.readWebAuthState.mockReset().mockResolvedValue("not-linked");
    hoisted.resolveWhatsAppAuthDir
      .mockReset()
      .mockReturnValue({ authDir: "/tmp/openclaw-whatsapp-test" });
  });

  it("applies owner allowlist when forceAllowFrom is enabled", async () => {
    const harness = createWhatsAppOwnerAllowlistHarness();

    const result = await runFinalizeWithHarness({ harness, forceAllowFrom: true });

    expect(hoisted.loginWeb).not.toHaveBeenCalled();
    expectWhatsAppOwnerAllowlistSetup(result.cfg, harness);
    const prompt = harness.text.mock.calls.at(0)?.[0] as
      | { validate?: (value: string) => string | undefined }
      | undefined;
    if (!prompt?.validate) {
      throw new Error("expected owner number validator");
    }
    expect(prompt.validate("abc")).toBe("Invalid number: abc");
    expect(prompt.validate("whatsapp:")).toBe("Invalid number: whatsapp:");
    expect(prompt.validate("+1 (555) 555-0123")).toBeUndefined();
  });

  it.each([
    ["not-linked", "not linked"],
    ["unstable", "auth stabilizing"],
  ] as const)("labels the selected account when %s", async (state, label) => {
    hoisted.readWebAuthState.mockResolvedValue(state);
    if (state === "unstable") {
      hoisted.resolveWhatsAppAuthDir.mockReturnValue({ authDir: "/tmp/work" });
    }
    const status = await whatsappGetStatus({
      cfg: workConfig(),
      accountOverrides: { whatsapp: "work" },
    });

    expect(status).toMatchObject({ configured: false, statusLines: [`WhatsApp (work): ${label}`] });
  });

  it("uses configured defaultAccount for omitted-account setup status", async () => {
    hoisted.resolveWhatsAppAuthDir.mockImplementation(({ accountId }: { accountId: string }) => ({
      authDir: accountId === "work" ? "/tmp/work" : "/tmp/default",
    }));
    hoisted.readWebAuthState.mockImplementation(async (authDir: string) =>
      authDir === "/tmp/work" ? "linked" : "not-linked",
    );

    const status = await whatsappGetStatus({
      cfg: workConfig({
        defaultAccount: "work",
        accounts: {
          default: { authDir: "/tmp/default" },
          work: { authDir: "/tmp/work" },
        },
      }),
      accountOverrides: {},
    });

    expect(status).toMatchObject({ configured: true, statusLines: ["WhatsApp (work): linked"] });
    expect(hoisted.readWebAuthState).toHaveBeenCalledWith("/tmp/default");
    expect(hoisted.readWebAuthState).toHaveBeenCalledWith("/tmp/work");
  });

  it("runs WhatsApp login when not linked and user confirms linking", async () => {
    const harness = createWhatsAppLinkingHarness();
    const runtime = createRuntimeSpies();
    expect(hoisted.loginModuleState.loaded).toBe(false);
    const beforePersistentEffect = vi.fn(async () => {
      expect(hoisted.loginModuleState.loaded).toBe(true);
    });

    await runFinalizeWithHarness({
      harness,
      runtime,
      options: { beforePersistentEffect },
    });

    expect(beforePersistentEffect).toHaveBeenCalledTimes(1);
    expect(hoisted.loginWeb).toHaveBeenCalledWith(false, undefined, runtime, DEFAULT_ACCOUNT_ID, {
      beforeCredentialPersistence: expect.any(Function),
    });
  });

  it("propagates the persistent-effect guard before WhatsApp login persists state", async () => {
    const harness = createWhatsAppLinkingHarness();
    const runtime = createRuntimeSpies();
    const guardError = new Error("verified inference changed");
    const beforePersistentEffect = vi.fn(async () => {
      throw guardError;
    });

    await expect(
      runFinalizeWithHarness({
        harness,
        runtime,
        options: { beforePersistentEffect },
      }),
    ).rejects.toBe(guardError);

    expect(beforePersistentEffect).toHaveBeenCalledTimes(1);
    expect(hoisted.loginWeb).toHaveBeenCalledTimes(1);
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it("rejects delayed credential persistence when the inference route changes during login", async () => {
    const harness = createWhatsAppLinkingHarness();
    const runtime = createRuntimeSpies();
    const guardError = new Error("verified inference route changed");
    let routeOwner = "original";
    const beforePersistentEffect = vi.fn(async () => {
      if (routeOwner !== "original") {
        throw guardError;
      }
    });
    hoisted.loginWeb.mockImplementationOnce(async (...args: unknown[]) => {
      const loginOptions = args[4] as
        | { beforeCredentialPersistence?: () => Promise<void> }
        | undefined;
      routeOwner = "replacement";
      await loginOptions?.beforeCredentialPersistence?.();
    });

    await expect(
      runFinalizeWithHarness({
        harness,
        runtime,
        options: { beforePersistentEffect },
      }),
    ).rejects.toBe(guardError);

    expect(beforePersistentEffect).toHaveBeenCalledTimes(1);
    expect(hoisted.loginWeb).toHaveBeenCalledTimes(1);
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it.each([true, false])("shows login followup only when unlinked (linked: %s)", async (linked) => {
    hoisted.hasWebCredsSync.mockReturnValue(linked);
    const harness = createSeparatePhoneHarness(["separate", "disabled"]);

    await runFinalizeWithHarness({ harness });

    expect(hoisted.loginWeb).not.toHaveBeenCalled();
    if (linked) {
      expectNoWhatsAppLoginFollowup(harness);
    } else {
      expectWhatsAppLoginFollowup(harness);
    }
  });

  it.each([
    {
      name: "personal phone admits only the linked number",
      phone: "personal",
      cfg: {},
      expected: { selfChatMode: true, dmPolicy: "allowlist", allowFrom: undefined },
    },
    {
      name: "personal phone keeps named people but drops everyone",
      phone: "personal",
      cfg: whatsappConfig({ dmPolicy: "open", allowFrom: ["*", "15555550123"] }),
      expected: { selfChatMode: true, dmPolicy: "allowlist", allowFrom: ["15555550123"] },
    },
    {
      name: "separate number pairs new people",
      phone: "separate",
      cfg: {},
      expected: { selfChatMode: false, dmPolicy: "pairing", allowFrom: undefined },
    },
    {
      name: "separate number leaves no owner behind an empty allowlist",
      phone: "separate",
      cfg: whatsappConfig({ selfChatMode: true, dmPolicy: "allowlist" }),
      expected: { selfChatMode: false, dmPolicy: "pairing", allowFrom: undefined },
    },
    {
      name: "separate number keeps direct messages disabled",
      phone: "separate",
      cfg: whatsappConfig({ dmPolicy: "disabled" }),
      expected: { selfChatMode: false, dmPolicy: "disabled", allowFrom: undefined },
    },
    {
      name: "separate number keeps an allowlist that names people",
      phone: "separate",
      cfg: whatsappConfig({ dmPolicy: "allowlist", allowFrom: ["15555550123"] }),
      expected: { selfChatMode: false, dmPolicy: "allowlist", allowFrom: ["15555550123"] },
    },
  ])("asks a linking client only whose phone it is: $name", async ({ phone, cfg, expected }) => {
    const harness = createQueuedWizardPrompter({ selectValues: [phone] });

    const result = await runFinalizeWithHarness({
      harness,
      cfg,
      options: { deferDeviceLinkToClient: true },
    });

    expect(hoisted.loginWeb).not.toHaveBeenCalled();
    expect(harness.select).toHaveBeenCalledOnce();
    for (const prompt of [harness.confirm, harness.text, harness.note]) {
      expect(prompt).not.toHaveBeenCalled();
    }
    const whatsapp = result.cfg.channels?.whatsapp;
    expect([whatsapp?.selfChatMode, whatsapp?.dmPolicy, whatsapp?.allowFrom]).toEqual([
      expected.selfChatMode,
      expected.dmPolicy,
      expected.allowFrom,
    ]);
  });

  it("keeps config distinct from indeterminate linkage", async () => {
    hoisted.readWebAuthState.mockResolvedValueOnce("unstable");
    const account = { authDir: "/tmp/work" } as never;

    expect(whatsappSetupPlugin.config.isConfigured?.(account, {} as never)).toBe(true);
    await expect(whatsappSetupPlugin.config.isLinked?.(account, {} as never)).resolves.toBe(
      "unknown",
    );
  });
});
