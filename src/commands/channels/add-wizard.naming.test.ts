import { expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import type { SetupChannelsOptions } from "../../channels/plugins/setup-wizard-types.js";
import type { OpenClawConfig } from "../../config/types.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { createTestConfigSnapshot } from "../test-runtime-config-helpers.js";
import { runChannelsAddWizardFlow } from "./add-wizard.js";

const persisted = vi.hoisted(() => [] as OpenClawConfig[]);
const inspector = vi.hoisted(() => ({ owner: "plugin" }));
const channels = {
  telegram: {
    name: "Support",
    botToken: { source: "exec" as const, provider: "vault", id: "telegram" },
  },
};

vi.mock("../../flows/channel-setup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flows/channel-setup.js")>()),
  createChannelSetupHooks: () => ({ onPostWriteHook: vi.fn(), runPostWriteHooks: vi.fn() }),
  setupChannels: async (
    cfg: OpenClawConfig,
    _runtime: unknown,
    _prompter: unknown,
    options: SetupChannelsOptions,
  ) => {
    const base = createChannelTestPluginBase({ id: "telegram" });
    options.onSelection?.(["telegram"]);
    options.onResolvedPlugin?.("telegram", {
      ...base,
      config: {
        ...base.config,
        ...(inspector.owner === "plugin"
          ? {
              inspectAccount: (current: OpenClawConfig) => ({
                name: current.channels?.telegram?.name,
              }),
            }
          : {}),
        resolveAccount: () => {
          throw new Error("channels.telegram.botToken: unresolved SecretRef");
        },
        describeAccount: () => {
          throw new Error("needs a resolved account");
        },
      },
      setup: {
        applyAccountConfig: ({ cfg: current }) => current,
        applyAccountName: ({ cfg: current, name }) => ({
          ...current,
          channels: { ...current.channels, telegram: { ...current.channels?.telegram, name } },
        }),
      },
    });
    return cfg;
  },
}));
vi.mock("../../channels/read-only-account-inspect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/read-only-account-inspect.js")>()),
  inspectReadOnlyChannelAccount: async ({ cfg }: { cfg: OpenClawConfig }) =>
    inspector.owner === "bundled" ? { name: cfg.channels?.telegram?.name } : null,
}));
vi.mock("./plugin-config-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-config-persistence.js")>()),
  persistChannelPluginConfig: async ({ cfg }: { cfg: OpenClawConfig }) => {
    persisted.push(cfg);
    return { path: "/tmp/openclaw.json" };
  },
}));

it.each(["plugin", "bundled"])(
  "names an account whose protected token cannot be read during setup (%s inspector)",
  async (owner) => {
    inspector.owner = owner;
    persisted.length = 0;
    const text = vi.fn(async () => "Help desk");
    await runChannelsAddWizardFlow({
      writeSnapshot: { snapshot: createTestConfigSnapshot({ channels }), writeOptions: {} },
      runtime: createNonExitingRuntime(),
      prompter: createWizardPrompter({
        confirm: vi.fn(async ({ message }) => message.startsWith("Name these")),
        text,
      }),
    });
    expect(text).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "Support" }));
    expect(persisted.at(-1)?.channels?.telegram).toEqual({
      ...channels.telegram,
      name: "Help desk",
    });
  },
);
