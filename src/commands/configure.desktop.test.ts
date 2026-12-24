import fs from "node:fs/promises";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { resetConfigRuntimeState } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasComputerConsent } from "../gateway/desktop/computer-consent.js";
import * as computer from "../gateway/desktop/computer-process.js";
import { MacGatewayDesktopError } from "../gateway/desktop/mac-gateway-desktop.js";
import * as machine from "../infra/current-machine-identity.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { setupGatewayDesktop } from "../wizard/setup.desktop.js";
import * as shared from "../wizard/setup.shared.js";

const provider = "cua-computer";
const active = { plugins: { entries: { [provider]: { enabled: true } } } };
afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  { gateway: { mode: "remote" } },
  active,
  { plugins: { entries: { [provider]: { enabled: false } } } },
  { desktop: { host: { enabled: true, managed: true } } },
] satisfies OpenClawConfig[])("leaves existing and remote targets alone: %j", async (config) => {
  const prompter = createWizardPrompter();
  expect(await setupGatewayDesktop({ config, configPath: "unused", prompter })).toBe(config);
  expect(prompter.select).not.toHaveBeenCalled();
});

async function fixture(
  config: OpenClawConfig,
  run: (args: {
    attempt: (
      choices: string[],
      scope?: Parameters<typeof setupGatewayDesktop>[0]["scope"],
    ) => Promise<ReturnType<typeof createWizardPrompter>>;
    read: () => Promise<OpenClawConfig>;
    check: ReturnType<typeof vi.fn<typeof computer.checkNativeGatewayDesktop>>;
  }) => Promise<void>,
) {
  await withTempHome(async (home) => {
    if (process.platform === "win32") {
      mockProcessPlatform("linux");
    }
    vi.spyOn(machine, "readProcessMachineIdentity").mockReturnValue("fixture-machine");
    const state = path.join(home, ".openclaw");
    const configPath = path.join(state, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(config));
    resetConfigRuntimeState();
    using check = vi
      .spyOn(computer, "checkNativeGatewayDesktop")
      .mockRejectedValue(new Error("unexpected check"));
    const read = async (): Promise<OpenClawConfig> =>
      JSON.parse(await fs.readFile(configPath, "utf8"));
    await run({
      read,
      check,
      attempt: async (selectValues, scope) => {
        const prompter = createWizardPrompter({}, { selectValues });
        await setupGatewayDesktop({
          config: await read(),
          configPath,
          manage: true,
          prompter,
          scope,
        });
        return prompter;
      },
    });
  });
}

it("keeps skip inert, retries with one consent and saves only verified access, then disables without another test", async () => {
  const config: OpenClawConfig = { tools: { deny: ["exec"] }, gateway: { mode: "local" } };
  await fixture(config, async ({ attempt, read, check }) => {
    const skipped = await attempt(["skip"]);
    expect(skipped.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "skip" }));
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
    check
      .mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:capture"))
      .mockImplementationOnce(async () => {
        expect(await read()).toEqual(config);
      });
    const prompts = await attempt(["allow", "retry"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("Allow screen capture"),
      expect.stringContaining("Gateway desktop"),
    );
    expect(prompts.select).toHaveBeenCalledTimes(2);
    if (process.platform === "linux") {
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining("keyboard events were not tested"),
        expect.any(String),
      );
    }
    expect(await read()).toMatchObject({ ...config, ...active });
    const selection = (await read()).desktop!.computer!;
    expect(await hasComputerConsent(selection)).toBe(true);
    expect(await hasComputerConsent(selection, "other-profile.json")).toBe(false);
    vi.mocked(machine.readProcessMachineIdentity).mockReturnValueOnce("other-machine");
    expect(await hasComputerConsent(selection)).toBe(false);
    const off = await attempt(["off"]);
    expect((await read()).desktop).toEqual({ computer: "off" });
    expect(await hasComputerConsent(selection)).toBe(false);
    expect((await read()).plugins).toEqual(active.plugins);
    expect(check).toHaveBeenCalledTimes(2);
    expect(off.note).toHaveBeenCalledWith(
      expect.stringContaining("OS permissions are unchanged"),
      expect.any(String),
    );
    expect((await read()).tools).toEqual(config.tools);
  });
});

it("keeps a manually enabled provider unchanged until an explicit successful retest", async () => {
  await fixture(active, async ({ attempt, read, check }) => {
    await attempt(["skip"]);
    expect(await read()).toEqual(active);
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:cleanup"));
    await attempt(["test", "skip"]);
    expect(await read()).toEqual(active);
    check.mockResolvedValueOnce();
    await attempt(["test"]);
    const verified = await read();
    expect(await hasComputerConsent(verified.desktop!.computer!)).toBe(true);
    check.mockResolvedValueOnce();
    await attempt(["test"]);
    expect(await read()).toEqual(verified);
    const work = new AsyncWorkScope();
    check.mockImplementationOnce(async () => {
      work.beginClose(new Error("cancelled retest"));
    });
    await expect(work.run(() => attempt(["test"]))).rejects.toThrow("cancelled retest");
    expect(await read()).toEqual(verified);
    expect(await hasComputerConsent(verified.desktop!.computer!)).toBe(true);
  });
});

it("does not start a proof or save a choice without a stable computer identity", async () => {
  await fixture({}, async ({ attempt, read, check }) => {
    vi.mocked(machine.readProcessMachineIdentity).mockReturnValueOnce(null);
    await attempt(["allow", "skip"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual({});
  });
});

it.each(["checking", "saving"])(
  "does not grant desktop access when the CLI stops during %s",
  async (phase) => {
    await fixture({}, async ({ attempt, read, check }) => {
      const work = new AsyncWorkScope();
      const stop = new DOMException("CLI stopping (SIGINT)", "AbortError");
      const write = shared.writeWizardConfigFile;
      using save = vi
        .spyOn(shared, "writeWizardConfigFile")
        .mockImplementation(async (config, options) => {
          work.beginClose(stop);
          return write(config, options);
        });
      check.mockImplementationOnce(async ({ signal }) => {
        expect(signal.aborted).toBe(false);
        if (phase === "checking") {
          work.beginClose(stop);
          signal.throwIfAborted();
        }
      });
      await expect(work.run(() => attempt(["allow"]))).rejects.toThrow("CLI stopping (SIGINT)");
      expect(check).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledTimes(phase === "saving" ? 1 : 0);
      expect(await read()).toEqual({});
    });
  },
);

it.each([
  ["install", "Update OpenClaw on the Gateway Mac"],
  ["accessibility", "Privacy & Security → Accessibility"],
  ["cleanup", "clean desktop shutdown"],
] as const)("preserves safe Mac %s guidance", async (reason, guidance) => {
  await fixture({}, async ({ check, attempt, read }) => {
    check.mockRejectedValueOnce(new MacGatewayDesktopError(reason));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(guidance),
      expect.any(String),
    );
    expect(await read()).toEqual({});
  });
});

it("explains missing Linux test prerequisites without saving access", async () => {
  await fixture({}, async ({ attempt, read, check }) => {
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:window"));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringMatching(/Python 3 with ctypes and GTK 3.*AT-SPI/),
      expect.any(String),
    );
    expect(await read()).toEqual({});
  });
});

it.each([
  { plugins: { deny: [provider] } },
  { tools: { profile: "coding" } },
  { tools: { deny: ["computer"] } },
  {
    agents: { defaults: { model: "fixture/vision" } },
    tools: { byProvider: { fixture: { deny: ["computer"] } } },
  },
  {
    agents: {
      entries: {
        main: {
          model: "fixture/vision",
          tools: { byProvider: { "fixture/vision": { profile: "minimal" } } },
        },
      },
    },
  },
] satisfies OpenClawConfig[])("does not override policy: %j", async (config) => {
  await fixture(config, async ({ attempt, read, check }) => {
    await attempt(["allow"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
  });
});

it("refuses incomplete proof and a revoked hosted wizard", async () => {
  await fixture({}, async ({ attempt, read, check }) => {
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:readback"));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("could not verify"),
      expect.any(String),
    );
    expect(await read()).toEqual({});
    const controller = new AbortController();
    check.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error("access lost"));
    });
    await expect(
      attempt(["allow"], {
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted(),
      }),
    ).rejects.toThrow("access lost");
    expect(await read()).toEqual({});
  });
});
