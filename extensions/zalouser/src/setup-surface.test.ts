import { installChannelDmPolicyContractSuite } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";

// oxfmt-ignore
import {
  checkZaloAuthenticatedMock,
  logoutZaloProfileMock,
  resolveZaloAllowFromEntriesMock,
  resolveZaloGroupsByEntriesMock,
  startZaloQrLoginMock,
} from "./zalo-js.test-mocks.js";
import { zalouserSetupPlugin } from "../setup-plugin-api.js";
import { zalouserSetupWizard } from "./setup-surface.js";

type Prompter = ReturnType<typeof createQueuedWizardPrompter>["prompter"];
const zalouserConfigure = createPluginSetupWizardConfigure(zalouserSetupPlugin);

function runSetup({
  prompts,
  prompter = createPrompter(prompts),
  ...params
}: {
  cfg?: OpenClawConfig;
  prompts?: Parameters<typeof createPrompter>[0];
  prompter?: Prompter;
  accountOverrides?: Record<string, string>;
  options?: Record<string, unknown>;
  forceAllowFrom?: boolean;
} = {}) {
  return runSetupWizardConfigure({
    configure: zalouserConfigure,
    prompter,
    ...params,
  });
}

function createPrompter(params?: {
  login?: boolean;
  note?: Prompter["note"];
  dmPolicy?: "pairing" | "allowlist" | "open";
  groupAccess?: boolean;
  groupPolicy?: "allowlist";
  text?: string;
}) {
  const { prompter } = createQueuedWizardPrompter({
    selectValues: [params?.dmPolicy, params?.groupPolicy].filter(
      (value): value is NonNullable<typeof value> => value !== undefined,
    ),
    confirmValues: [params?.login ?? false, params?.groupAccess ?? false],
    textValues: [params?.text ?? ""],
  });
  return params?.note ? { ...prompter, note: params.note } : prompter;
}

function expectEnabledDefaultSetup(
  result: Awaited<ReturnType<typeof runSetup>>,
  dmPolicy?: "pairing" | "allowlist",
) {
  expect(result).toMatchObject({
    accountId: "default",
    cfg: {
      channels: { zalouser: { enabled: true, ...(dmPolicy ? { dmPolicy } : {}) } },
      plugins: { entries: { zalouser: { enabled: true } } },
    },
  });
}

function runQuickstart(prompts: Parameters<typeof createPrompter>[0]) {
  return runSetup({ prompts, options: { quickstartDefaults: true } });
}

it.each(["configure", "status"] as const)(
  "checks %s without persisting refreshed session credentials",
  async (route) => {
    checkZaloAuthenticatedMock.mockClear();
    if (route === "configure") {
      expectEnabledDefaultSetup(await runSetup());
    } else {
      checkZaloAuthenticatedMock.mockResolvedValueOnce(true);
      await expect(zalouserSetupWizard.status.resolveConfigured({ cfg: {} })).resolves.toBe(true);
    }
    expect(checkZaloAuthenticatedMock).toHaveBeenCalledWith("default", {
      cfg: {},
      credentialPersistence: "read-only",
    });
  },
);

it.each([false, true])("guards first-time QR persistence (allowed=%s)", async (allowed) => {
  checkZaloAuthenticatedMock.mockResolvedValueOnce(false);
  startZaloQrLoginMock.mockClear();
  const guardError = new Error("verified inference changed");
  const beforePersistentEffect = vi.fn(async () => {
    if (!allowed) {
      throw guardError;
    }
  });
  const setup = runSetup({ prompts: { login: true }, options: { beforePersistentEffect } });
  if (allowed) {
    await setup;
    expect(startZaloQrLoginMock).toHaveBeenCalledWith({
      profile: "default",
      cfg: {},
      timeoutMs: 35_000,
      beforeCredentialPersistence: beforePersistentEffect,
    });
  } else {
    await expect(setup).rejects.toBe(guardError);
    expect(startZaloQrLoginMock).not.toHaveBeenCalled();
  }
  expect(beforePersistentEffect).toHaveBeenCalledTimes(1);
});

it("revalidates between logging out and starting replacement QR login", async () => {
  checkZaloAuthenticatedMock.mockResolvedValueOnce(true);
  logoutZaloProfileMock.mockClear();
  startZaloQrLoginMock.mockClear();
  const guardError = new Error("verified inference changed");
  const beforePersistentEffect = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(guardError);
  await expect(runSetup({ options: { beforePersistentEffect } })).rejects.toBe(guardError);

  expect(beforePersistentEffect).toHaveBeenCalledTimes(2);
  expect(logoutZaloProfileMock).toHaveBeenCalledWith("default", { assertCurrent: undefined });
  expect(startZaloQrLoginMock).not.toHaveBeenCalled();
  expect(beforePersistentEffect.mock.invocationCallOrder[0]).toBeLessThan(
    logoutZaloProfileMock.mock.invocationCallOrder[0]!,
  );
  expect(logoutZaloProfileMock.mock.invocationCallOrder[0]).toBeLessThan(
    beforePersistentEffect.mock.invocationCallOrder[1]!,
  );
});

it("prompts DM policy before group access in quickstart", async () => {
  const { prompter, select, confirm } = createQueuedWizardPrompter({ selectValues: ["pairing"] });
  const result = await runSetup({ prompter, options: { quickstartDefaults: true } });

  expectEnabledDefaultSetup(result, "pairing");
  expect(select).toHaveBeenCalledOnce();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(select.mock.invocationCallOrder[0]).toBeLessThan(confirm.mock.invocationCallOrder[1]!);
});

it.each(["DM", "group"] as const)("warns for an empty %s allowlist", async (scope) => {
  const note = vi.fn(async (_message: string, _title?: string) => {});
  const result =
    scope === "DM"
      ? await runQuickstart({ note, dmPolicy: "allowlist" })
      : await runSetup({ prompts: { note, groupAccess: true, groupPolicy: "allowlist" } });
  if (scope === "DM") {
    expectEnabledDefaultSetup(result, "allowlist");
    expect(result.cfg.channels?.zalouser?.allowFrom).toStrictEqual([]);
  } else {
    expect(result.cfg.channels?.zalouser).toMatchObject({ groupPolicy: "allowlist" });
    expect(result.cfg.channels?.zalouser?.groups).toStrictEqual({});
  }
  expect(
    note.mock.calls.some(([message]) =>
      message.includes(`No ${scope} allowlist entries added yet.`),
    ),
  ).toBe(true);
});

it("writes canonical enabled entries for configured groups", async () => {
  resolveZaloGroupsByEntriesMock.mockClear();
  const timeouts = { "plugin.zalouser.session-restore": 7500 };
  const result = await runSetup({
    cfg: { timeouts },
    prompts: {
      groupAccess: true,
      groupPolicy: "allowlist",
      text: "Family, Work",
    },
  });

  expect(result.cfg.channels?.zalouser?.groups).toEqual({
    Family: { enabled: true, requireMention: true },
    Work: { enabled: true, requireMention: true },
  });
  expect(resolveZaloGroupsByEntriesMock).toHaveBeenCalledWith({
    profile: "default",
    entries: ["Family", "Work"],
    cfg: expect.objectContaining({ timeouts }),
  });
});

it("resolves setup DM allowlists without persisting refreshed credentials", async () => {
  resolveZaloAllowFromEntriesMock.mockClear();
  const timeouts = { "plugin.zalouser.session-restore": 7500 };
  await runSetup({
    cfg: { timeouts },
    prompts: { text: "Alice" },
    forceAllowFrom: true,
  });

  expect(resolveZaloAllowFromEntriesMock).toHaveBeenCalledWith({
    profile: "default",
    entries: ["Alice"],
    cfg: expect.objectContaining({ timeouts }),
  });
});

it("allowlists the plugin when a plugin allowlist already exists", async () => {
  const result = await runSetup({
    cfg: { plugins: { allow: ["telegram"] } },
  });

  expect(result.cfg.plugins?.entries?.zalouser?.enabled).toBe(true);
  expect(result.cfg.plugins?.allow).toEqual(["telegram", "zalouser"]);
});

installChannelDmPolicyContractSuite({
  dmPolicy: zalouserSetupWizard.dmPolicy!,
  cases: [
    {
      name: "Zalo Personal named accounts",
      channel: "zalouser",
      accountId: "work",
      accountConfig: { profile: "work" },
      inheritedAllowFrom: ["123456789"],
      defaultAccount: { rootAllowFrom: ["123456789"] },
    },
  ],
});

it.each(["pairing", "open"] as const)(
  "sets %s policy on the quickstart account",
  async (policy) => {
    const note = vi.fn(async (_message: string, _title?: string) => {});

    const result = await runSetup({
      cfg: {
        channels: {
          zalouser: {
            dmPolicy: "disabled",
            accounts: {
              default: { profile: "default", dmPolicy: "disabled" },
              work: {
                profile: "work",
                dmPolicy: "allowlist",
                allowFrom: ["123456789"],
              },
            },
          },
        },
      } as OpenClawConfig,
      prompts: { note, dmPolicy: policy },
      options: { quickstartDefaults: true },
      accountOverrides: { zalouser: "work" },
    });

    expect(
      note.mock.calls.some(([message]) =>
        message.includes("Current: dmPolicy=allowlist, allowFrom=123456789"),
      ),
    ).toBe(true);
    expect(result.cfg.channels?.zalouser?.accounts?.default?.dmPolicy).toBe("disabled");
    expect(result.cfg.channels?.zalouser?.accounts?.work).toMatchObject({
      dmPolicy: policy,
      allowFrom: policy === "open" ? ["123456789", "*"] : ["123456789"],
    });
  },
);
