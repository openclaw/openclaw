import fs from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import type { ChannelSetupPlugin } from "../../channels/plugins/setup-wizard-types.js";
import { createConfigIO, readConfigFileSnapshot } from "../../config/config.js";
import { hashConfigRaw } from "../../config/io.read-helpers.js";
import { ConfigMutationConflictError } from "../../config/mutation-conflict.js";
import type { ConfigFileSnapshot } from "../../config/types.openclaw.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import * as channelSetup from "../../flows/channel-setup.js";
import { listSecretStoreEntries, readSecretStoreValue } from "../../secrets/store/secret-store.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { restoreAndClearMocks } from "../../test-utils/mock-cleanup.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as setupShared from "../../wizard/setup.shared.js";
import { registerConfigureCommand } from "./register.configure.js";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  confirm: vi.fn(),
  note: vi.fn(),
  outro: vi.fn(),
  createClackPrompter: vi.fn(),
  listPlugins: vi.fn<() => ChannelSetupPlugin[]>(),
  discover:
    vi.fn<typeof import("../../commands/channel-setup/discovery.js").resolveChannelSetupEntries>(),
  health: vi.fn<typeof import("../../commands/health.js").healthCommandNonExiting>(),
  runtime: {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn((code: number) => {
      throw new Error(`exit:${code}`);
    }),
  },
}));

vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));
vi.mock("../terminal-interactivity.js", () => ({ isTerminalInteractive: () => true }));
vi.mock("../../commands/configure.shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/configure.shared.js")>()),
  intro: vi.fn(),
  outro: mocks.outro,
  select: mocks.select,
  confirm: mocks.confirm,
}));
vi.mock("../../wizard/clack-prompter.js", () => ({
  createClackPrompter: mocks.createClackPrompter,
}));
vi.mock("../../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../packages/terminal-core/src/note.js")>()),
  note: mocks.note,
}));
vi.mock("../../commands/onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/onboard-helpers.js")>()),
  probeGatewayReachable: vi.fn(async () => ({ ok: true })),
  waitForGatewayReachable: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../commands/health.js", () => ({ healthCommandNonExiting: mocks.health }));
vi.mock("../../channels/plugins/setup-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/setup-registry.js")>()),
  listActiveChannelSetupPlugins: mocks.listPlugins,
}));
vi.mock("../../commands/channel-setup/discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/channel-setup/discovery.js")>()),
  resolveChannelSetupEntries: mocks.discover,
}));

afterEach(() => {
  restoreAndClearMocks();
  mocks.select.mockReset();
  mocks.confirm.mockReset();
});

it("registered configure continues with canonical config after the committed-path channel callback", () =>
  withOpenClawTestState(
    {
      layout: "split",
      env: { SETUP_REPLY_PREFIX: "resolved prefix" },
    },
    async (state) => {
      const includePath = state.path("config", "tools.json5");
      await state.writeConfig({
        messages: { responsePrefix: "${SETUP_REPLY_PREFIX}" },
        tools: { $include: "tools.json5" },
        gateway: { mode: "local", port: 19001 },
        agents: {
          ownership: "explicit",
          defaults: { workspace: state.workspaceDir },
          entries: { main: {} },
        },
      });
      const includeRaw = JSON.stringify({ web: { fetch: { enabled: false } } });
      await fs.writeFile(includePath, includeRaw);
      const before = await readConfigFileSnapshot();
      expect(before.valid).toBe(true);
      const events: string[] = [];
      const afterConfigWritten = vi.fn(async () => {
        events.push("callback");
      });
      const plugin: ChannelSetupPlugin = {
        ...createChannelTestPluginBase({ id: "telegram", label: "Fixture channel" }),
        setupWizard: {
          channel: "telegram",
          getStatus: async () => ({ channel: "telegram", configured: false, statusLines: [] }),
          configure: async ({ cfg }) => {
            events.push("channel setup");
            return { cfg: { ...cfg, gateway: { ...cfg.gateway, port: 19002 } }, accountId: "ops" };
          },
          afterConfigWritten,
        },
      };
      const catalogEntry = {
        id: "telegram",
        meta: plugin.meta,
        install: { npmSpec: "@openclaw/test-channel" },
      };
      mocks.listPlugins.mockReturnValue([plugin]);
      mocks.discover.mockReturnValue({
        entries: [catalogEntry],
        installedCatalogEntries: [catalogEntry],
        installableCatalogEntries: [],
        installedCatalogById: new Map([["telegram", catalogEntry]]),
        installableCatalogById: new Map(),
      });
      mocks.select.mockResolvedValueOnce("local").mockResolvedValueOnce("configure");
      mocks.createClackPrompter.mockReturnValue(
        createWizardPrompter({}, { selectValues: ["telegram", "__done__"] }),
      );
      mocks.health.mockImplementation(async () => {
        events.push("health continuation");
      });
      const decoy = state.path("decoy.json");
      const decoyRaw = JSON.stringify({ messages: { responsePrefix: "wrong file" } });
      await fs.writeFile(decoy, decoyRaw);
      let committed: Awaited<ReturnType<typeof setupShared.writeWizardConfigFile>> | undefined;
      let persisted: ConfigFileSnapshot | undefined;
      const writeWizardConfigFile = setupShared.writeWizardConfigFile;
      vi.spyOn(setupShared, "writeWizardConfigFile").mockImplementation(async (...args) => {
        committed = await writeWizardConfigFile(...args);
        persisted = await createConfigIO({
          configPath: committed.path,
          observe: false,
        }).readConfigFileSnapshot();
        events.push("persisted");
        process.env.OPENCLAW_CONFIG_PATH = decoy;
        return committed;
      });
      const program = new Command();
      registerConfigureCommand(program);

      await program.parseAsync(["configure", "--section", "channels", "--section", "health"], {
        from: "user",
      });

      const receipt = expectDefined(committed, "registered configure write receipt");
      const snapshot = expectDefined(persisted, "canonical committed config");
      expect(events).toEqual(["channel setup", "persisted", "callback", "health continuation"]);
      expect(snapshot.valid).toBe(true);
      expect(receipt.nextConfig).toEqual(snapshot.sourceConfig);
      expect(receipt).toMatchObject({ path: state.configPath, persistedHash: snapshot.hash });
      expect(receipt.persistedHash).not.toBe(hashConfigRaw(snapshot.raw));
      expect(receipt.nextConfig.messages?.responsePrefix).toBe("resolved prefix");
      expect(JSON.parse(await fs.readFile(receipt.path, "utf8"))).toMatchObject({
        messages: { responsePrefix: "${SETUP_REPLY_PREFIX}" },
        tools: { $include: "tools.json5" },
        gateway: { port: 19002 },
      });
      expect(await fs.readFile(includePath, "utf8")).toBe(includeRaw);
      expect(afterConfigWritten).toHaveBeenCalledExactlyOnceWith({
        previousCfg: before.sourceConfig,
        cfg: snapshot.runtimeConfig,
        accountId: "ops",
        runtime: mocks.runtime,
      });
      expect(mocks.health).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ config: snapshot.sourceConfig }),
        mocks.runtime,
      );
      expect(await fs.readFile(decoy, "utf8")).toBe(decoyRaw);
      expect(mocks.outro).toHaveBeenCalledWith("Configuration updated.");
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
    },
  ));

const remove = (id: string) =>
  mocks.select.mockResolvedValueOnce("remove").mockResolvedValueOnce({ kind: "channel", id });
const smallChannel = { enabled: false };
const rules = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`-100${index}`, { requireMention: true }]),
  );
const largeTelegram = { enabled: false, groups: rules(30) };

async function runConfigure(...sections: string[]) {
  const program = new Command();
  registerConfigureCommand(program);
  await program.parseAsync(
    ["configure", ...sections.flatMap((section) => ["--section", section])],
    { from: "user" },
  );
}

it("registered configure saves a removal that empties most of the config", () =>
  withOpenClawTestState({ layout: "split" }, async (state) => {
    await state.writeConfig({
      gateway: { mode: "local", port: 19001 },
      channels: { telegram: largeTelegram },
    });
    mocks.select.mockResolvedValueOnce("local");
    remove("telegram");
    mocks.confirm.mockResolvedValueOnce(true);

    await runConfigure("channels", "health");

    expect(JSON.parse(await fs.readFile(state.configPath, "utf8")).channels).toBeUndefined();
    expect(mocks.health).toHaveBeenCalledOnce();
  }));

it.each([
  { second: "larger removal", answer: "remove", channels: undefined },
  { second: "account deletion", answer: "configure", channels: { telegram: largeTelegram } },
])(
  "registered configure checks the $second after a removal in the same run",
  ({ answer, channels }) =>
    withOpenClawTestState({ layout: "split" }, async (state) => {
      await state.writeConfig({
        gateway: { port: 19001 },
        channels: { slack: smallChannel, telegram: largeTelegram },
      });
      vi.spyOn(channelSetup, "setupChannels").mockImplementation(async (cfg) => ({
        ...cfg,
        channels: {},
      }));
      for (const choice of [
        "local",
        "channels",
        "remove",
        { kind: "channel", id: "slack" },
        { kind: "done" },
        "channels",
        answer,
        ...(answer === "remove" ? [{ kind: "channel", id: "telegram" }, "__continue"] : []),
      ]) {
        mocks.select.mockResolvedValueOnce(choice);
      }
      mocks.confirm.mockResolvedValue(true);

      if (channels) {
        await expect(runConfigure()).rejects.toThrow("exit:1");
      } else {
        await runConfigure();
      }

      const written = JSON.parse(await fs.readFile(state.configPath, "utf8"));
      expect(written.channels).toEqual(channels);
      expect(written.gateway).toEqual({ mode: "local", port: 19001 });
    }),
);

it.each([
  { change: "a port", gateway: { port: 19002 } },
  { change: "a remote mode", gateway: { mode: "remote" } },
  { change: "an account in the removed channel", telegram: { accounts: { ops: {} } } },
  {
    change: "a remote mode and a larger channel",
    gateway: { mode: "remote" },
    channels: { slack: { enabled: false, channels: rules(60) } },
  },
  { change: "a syntax error", suffix: "," },
])("registered configure keeps $change saved during a large removal", (saved) =>
  withOpenClawTestState({ layout: "split" }, async (state) => {
    const gateway = { mode: "local", port: 19001 };
    await state.writeConfig({ gateway, channels: { telegram: largeTelegram } });
    mocks.select.mockResolvedValueOnce("local");
    remove("telegram");
    let current = "";
    mocks.confirm.mockImplementationOnce(async () => {
      await state.writeConfig({
        gateway: { ...gateway, ...saved.gateway },
        channels: { telegram: { ...largeTelegram, ...saved.telegram }, ...saved.channels },
      });
      await fs.appendFile(state.configPath, saved.suffix ?? "");
      current = await fs.readFile(state.configPath, "utf8");
      return true;
    });

    await expect(runConfigure("channels", "health")).rejects.toThrow("exit:1");

    expect(await fs.readFile(state.configPath, "utf8")).toBe(current);
    expect(mocks.health).not.toHaveBeenCalled();
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("run the command again"),
      "Config",
    );
  }),
);

it("registered configure stops a removal when an included config target changes", () =>
  withOpenClawTestState({ layout: "split" }, async (state) => {
    await state.writeConfig({
      gateway: { mode: "local", port: 19001 },
      channels: { telegram: smallChannel },
    });
    const before = await fs.readFile(state.configPath, "utf8");
    remove("telegram");
    mocks.confirm.mockResolvedValueOnce(true);
    const write = vi
      .spyOn(setupShared, "writeWizardConfigFile")
      .mockRejectedValueOnce(
        new ConfigMutationConflictError("included config target changed", { retryable: false }),
      );

    await expect(runConfigure("channels")).rejects.toThrow("exit:1");

    expect(write).toHaveBeenCalledOnce();
    expect(mocks.note).not.toHaveBeenCalledWith(
      expect.stringContaining("run the command again"),
      "Config",
    );
    expect(await fs.readFile(state.configPath, "utf8")).toBe(before);
  }));

it("registered configure applies a small removal to a port saved meanwhile", () =>
  withOpenClawTestState({ layout: "split" }, async (state) => {
    const config = {
      gateway: { mode: "local", port: 19001 },
      channels: { telegram: smallChannel },
    };
    await state.writeConfig(config);
    remove("telegram");
    mocks.confirm.mockImplementationOnce(async () => {
      await state.writeConfig({ ...config, gateway: { mode: "local", port: 19002 } });
      return true;
    });

    await runConfigure("channels");

    const written = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    expect(written.channels).toBeUndefined();
    expect(written.gateway).toEqual({ mode: "local", port: 19002 });
  }));

it.each([false, true])("registered configure checks writability (read-only: %s)", (readOnly) =>
  withOpenClawTestState(
    { layout: "split", env: { OPENCLAW_CONFIG_READONLY: readOnly ? "1" : "0" } },
    async (state) => {
      await state.writeConfig({
        gateway: { mode: "local", port: 19001 },
        agents: {
          ownership: "explicit",
          defaults: { workspace: state.workspaceDir },
          entries: { main: {} },
        },
      });
      const plugin: ChannelSetupPlugin = {
        ...createChannelTestPluginBase({ id: "telegram", label: "Fixture channel" }),
        setupWizard: {
          channel: "telegram",
          getStatus: async () => ({ channel: "telegram", configured: false, statusLines: [] }),
          configure: async ({ cfg }) => ({
            cfg: { ...cfg, channels: { telegram: { botToken: "123456789:configure-token" } } },
          }),
        },
      };
      const catalogEntry = { id: "telegram", meta: plugin.meta, install: { npmSpec: "x" } };
      mocks.listPlugins.mockReturnValue([plugin]);
      mocks.discover.mockReturnValue({
        entries: [catalogEntry],
        installedCatalogEntries: [catalogEntry],
        installableCatalogEntries: [],
        installedCatalogById: new Map([["telegram", catalogEntry]]),
        installableCatalogById: new Map(),
      });
      mocks.select.mockResolvedValueOnce("configure");
      mocks.createClackPrompter.mockReturnValue(
        createWizardPrompter({}, { selectValues: ["telegram", "__done__"] }),
      );
      const program = new Command();
      registerConfigureCommand(program);

      const before = await fs.readFile(state.configPath, "utf8");
      const configure = program.parseAsync(["configure", "--section", "channels"], {
        from: "user",
      });
      if (readOnly) {
        await expect(configure).rejects.toThrow("OPENCLAW_CONFIG_READONLY=1");
        expect(await fs.readFile(state.configPath, "utf8")).toBe(before);
        expect(await listSecretStoreEntries({ scope: { kind: "team" } })).toEqual([]);
        return;
      }
      await configure;

      const raw = await fs.readFile(state.configPath, "utf8");
      const ref = coerceSecretRef(JSON.parse(raw).channels?.telegram?.botToken);
      expect(ref).toMatchObject({ source: "store", id: expect.stringMatching(/^CHANNEL_SETUP_/) });
      expect(raw).not.toContain("configure-token");
      expect(await readSecretStoreValue({ scope: { kind: "team" }, name: ref!.id })).toEqual({
        ok: true,
        value: "123456789:configure-token",
      });
    },
  ),
);
