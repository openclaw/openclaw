import { describe, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { getChannelSetupPlugin } from "../channels/plugins/setup-registry.js";
import type { ChannelSetupDmPolicy } from "../channels/plugins/setup-wizard-types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnvAsync } from "../test-utils/env.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { maybeConfigureCommandOwner, maybeConfigureDmPolicies } from "./channel-setup.prompts.js";

vi.mock(import("../channels/plugins/setup-registry.js"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, getChannelSetupPlugin: vi.fn(original.getChannelSetupPlugin) };
});

describe("maybeConfigureDmPolicies", () => {
  it("localizes DM policy guidance and options", async () => {
    const note = vi.fn<WizardPrompter["note"]>(async () => {});
    const select = vi.fn(async () => "pairing") as unknown as WizardPrompter["select"];
    const prompter = {
      confirm: vi.fn(async () => true),
      note,
      select,
    } as unknown as WizardPrompter;
    const policy: ChannelSetupDmPolicy = {
      label: "Telegram",
      channel: "telegram" as ChannelSetupDmPolicy["channel"],
      policyKey: "channels.telegram.dmPolicy",
      allowFromKey: "channels.telegram.allowFrom",
      getCurrent: () => "pairing",
      setPolicy: (cfg: OpenClawConfig) => cfg,
    };

    await withEnvAsync({ OPENCLAW_LOCALE: "zh-CN" }, async () => {
      await maybeConfigureDmPolicies({
        cfg: {},
        selection: ["telegram" as never],
        prompter,
        resolveAdapter: () => ({ dmPolicy: policy }) as never,
      });
    });

    expect(note.mock.calls[0]?.[0]).toContain("默认：配对");
    expect(note.mock.calls[0]?.[1]).toBe("Telegram DM 访问");
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Telegram DM 策略",
        options: expect.arrayContaining([
          expect.objectContaining({ label: "配对（推荐）", value: "pairing" }),
        ]),
      }),
    );
  });
});

it.each([
  ["accepted", true],
  ["declined", false],
] as const)(
  "offers a signed-in administrator an explicit operator-account link (%s)",
  async (_name, acceptLink) => {
    const owner = "account:discord:team-bot:123456789012345678";
    const confirm = vi
      .fn<WizardPrompter["confirm"]>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(acceptLink);
    const prompter = createWizardPrompter({
      select: vi.fn(async () => "setup") as WizardPrompter["select"],
      text: vi.fn(async () => "discord:123456789012345678"),
      confirm,
    });
    const onLink = vi.fn();
    const next = await maybeConfigureCommandOwner({
      cfg: {},
      channels: [{ id: "discord", label: "Discord", accountId: "team-bot" }],
      prompter,
      operatorProfile: { label: "Ada", onLink },
    });

    expect(next.commands?.ownerAllowFrom).toEqual([owner]);
    expect(confirm.mock.calls.map(([{ initialValue }]) => initialValue)).toEqual([false, true]);
    const linkPrompt = confirm.mock.calls[1]?.[0].message;
    expect(linkPrompt).toContain(owner);
    expect(linkPrompt).toContain("Ada");
    expect(onLink.mock.calls).toEqual(
      acceptLink
        ? [[{ channelId: "discord", accountId: "team-bot", senderId: "123456789012345678" }]]
        : [],
    );
  },
);

it("does not offer a link without a signed-in person profile", async () => {
  const prompter = createWizardPrompter({
    select: vi.fn(async () => "setup") as WizardPrompter["select"],
    text: vi.fn(async () => "123456789012345678"),
    confirm: vi.fn(async () => true),
  });
  await maybeConfigureCommandOwner({
    cfg: {},
    channels: [{ id: "discord", label: "Discord", accountId: "default" }],
    prompter,
  });
  expect(prompter.confirm).toHaveBeenCalledOnce();
});

it.each([
  { name: "fills in the only allowed account", allowFrom: ["42"], expected: "42" },
  { name: "does not guess between accounts", allowFrom: ["42", "43"], expected: undefined },
  { name: "does not fill in a wildcard", allowFrom: ["*"], expected: undefined },
  {
    name: "does not fill in an access group",
    allowFrom: ["accessGroup:operators"],
    expected: undefined,
  },
  { name: "does not fill in a prefixed ID", allowFrom: ["tg:42"], expected: undefined },
])("$name for the operator ID", async ({ allowFrom, expected }) => {
  vi.mocked(getChannelSetupPlugin).mockReturnValueOnce({
    config: { resolveAllowFrom: () => allowFrom },
  } as unknown as ReturnType<typeof getChannelSetupPlugin>);
  const text = vi.fn<WizardPrompter["text"]>(async () => "42");
  await maybeConfigureCommandOwner({
    cfg: {},
    channels: [{ id: "telegram", label: "Telegram", accountId: "default" }],
    prompter: createWizardPrompter({
      select: vi.fn(async () => "setup") as WizardPrompter["select"],
      text,
      confirm: vi.fn(async () => false),
    }),
  });
  expect(text.mock.calls[0]?.[0].initialValue).toBe(expected);
});
