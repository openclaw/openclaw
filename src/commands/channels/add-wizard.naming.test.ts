import { expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import type { SetupChannelsOptions } from "../../channels/plugins/setup-wizard-types.js";
import type { OpenClawConfig } from "../../config/types.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { createTestConfigSnapshot } from "../test-runtime-config-helpers.js";
import { runChannelsAddWizardFlow } from "./add-wizard.js";

const persisted = vi.hoisted(() => [] as OpenClawConfig[]);
const inspector = vi.hoisted(() => ({
  owner: "plugin" as "plugin" | "bundled",
  account: {} as Record<string, unknown>,
}));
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
        ...(inspector.owner === "plugin" ? { inspectAccount: () => inspector.account } : {}),
        resolveAccount: () => {
          if (inspector.account.tokenStatus === "configured_unavailable") {
            throw new Error("channels.telegram.botToken: unresolved SecretRef");
          }
          return {};
        },
        describeAccount: () => ({ accountId: "default", name: "Support" }),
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
  inspectReadOnlyChannelAccount: async () =>
    inspector.owner === "bundled" ? inspector.account : null,
}));
vi.mock("./plugin-config-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-config-persistence.js")>()),
  persistChannelPluginConfig: async ({ cfg }: { cfg: OpenClawConfig }) => {
    persisted.push(cfg);
    return { path: "/tmp/openclaw.json" };
  },
}));

const locked = { configured: true, tokenStatus: "configured_unavailable" };
const readable = { configured: true, tokenStatus: "available" };

it.each([
  ["locked token, plugin inspector", "plugin", { ...locked, name: "Support" }, "Support"],
  ["locked token, bundled inspector", "bundled", { ...locked, name: "Support" }, "Support"],
  ["locked token, no current name", "plugin", locked, undefined],
  ["readable token, status-only inspector", "plugin", readable, "Support"],
] as const)("names an account during setup (%s)", async (_label, owner, account, initialValue) => {
  inspector.owner = owner;
  inspector.account = account;
  persisted.length = 0;
  const text = vi.fn(async () => "Help desk");
  await runChannelsAddWizardFlow({
    writeSnapshot: {
      snapshot: createTestConfigSnapshot({ channels, gateway: { mode: "remote" } }),
      writeOptions: {},
    },
    runtime: createNonExitingRuntime(),
    prompter: createWizardPrompter({
      confirm: vi.fn(async ({ message }) => message.startsWith("Name these")),
      text,
    }),
  });
  expect(text).toHaveBeenCalledWith(expect.objectContaining({ initialValue }));
  expect(persisted.at(-1)?.channels?.telegram).toEqual({
    ...channels.telegram,
    name: "Help desk",
  });
});
