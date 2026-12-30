import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { makeProviderModelsConfigFixture } from "../agents/test-helpers/provider-model-fixture.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { VERSION } from "../version.js";
import { logGatewayStartup } from "./server-startup-log.js";

const modelMocks = vi.hoisted(() => ({
  resolveThinkingDefault: vi.fn((): "medium" | "off" => "medium"),
}));
function createManifestRecord(
  overrides: Partial<PluginManifestRecord> & Pick<PluginManifestRecord, "id">,
): PluginManifestRecord {
  return {
    channels: [],
    cliBackends: [],
    hooks: [],
    manifestPath: `/tmp/${overrides.id}/openclaw.plugin.json`,
    origin: "global",
    providers: [],
    rootDir: `/tmp/${overrides.id}`,
    skills: [],
    source: `/tmp/${overrides.id}/index.js`,
    ...overrides,
  };
}

vi.mock("../agents/model-thinking-default.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-thinking-default.js")>()),
  resolveThinkingDefault: modelMocks.resolveThinkingDefault,
}));

async function startup(overrides: Partial<Parameters<typeof logGatewayStartup>[0]>) {
  const info = vi.fn<Parameters<typeof logGatewayStartup>[0]["log"]["info"]>();
  const warn = vi.fn();
  await logGatewayStartup({
    cfg: {},
    env: { PATH: "" },
    manifestRecords: [],
    loadedPluginIds: [],
    log: { info, warn },
    isNixMode: false,
    ...overrides,
  });
  return { info, warn };
}

type StartupConfig = Parameters<typeof logGatewayStartup>[0]["cfg"];
function modelCase(
  name: string,
  details: string,
  defaults: NonNullable<StartupConfig["agents"]>["defaults"] = {},
  cfg: StartupConfig = {},
  model = "openai/gpt-5.5",
) {
  return {
    name,
    expected: `agent model: ${model} (${details})`,
    cfg: { ...cfg, agents: { ...cfg.agents, defaults: { ...defaults, model } } },
  };
}

describe("gateway startup log", () => {
  it.each([false, true])(
    "logs the concrete owner's primary instead of its utility (ambient owner: %s)",
    async (ambientOwner) => {
      const { info } = await startup({
        cfg: {
          meta: { migrations: { utilityModelSeparation: true } },
          agents: {
            ownership: "explicit",
            ...(ambientOwner ? { defaults: { systemAgent: { agentId: "worker" } } } : {}),
            entries: {
              worker: {
                utilityModel: "helper@local:utility",
                models: { "local-utility/small": { alias: "helper" } },
              },
              ...(ambientOwner ? { other: {} } : {}),
            },
          },
          models: {
            providers: Object.fromEntries(
              ["local-utility", "ordinary"].flatMap((provider) =>
                Object.entries(
                  makeProviderModelsConfigFixture<"openai-completions">({
                    id: provider === "local-utility" ? "small" : "large",
                    provider,
                    api: "openai-completions",
                    baseUrl: "http://127.0.0.1:9/v1",
                  }).providers,
                ),
              ),
            ),
          },
        },
      });
      expect(info.mock.calls[0]?.[0]).toContain("agent model: ordinary/large");
    },
  );

  beforeEach(() => {
    modelMocks.resolveThinkingDefault.mockClear();
    modelMocks.resolveThinkingDefault.mockReturnValue("medium");
  });

  it.each([VERSION, "2020.1.1"])(
    "reports PATH CLI skew best effort (CLI version: %s)",
    async (version) => {
      await withTestDir({ prefix: "startup-cli-skew-" }, async (root) => {
        await fs.writeFile(
          path.join(root, process.platform === "win32" ? "openclaw.cmd" : "openclaw"),
          "",
          { mode: 0o755 },
        );
        await fs.writeFile(
          path.join(root, "package.json"),
          JSON.stringify({ name: "openclaw", version }),
        );
        const { info, warn } = await startup({ env: { PATH: root } });
        expect(info).toHaveBeenCalledWith(
          "Older local CLI/SDK versions can bypass Gateway state mutation routing. Use matching CLI/SDK and Gateway versions; direct state writes from another process while this Gateway owns state are unsupported.",
        );
        if (version === VERSION) {
          expect(warn).not.toHaveBeenCalled();
          return;
        }
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(
            `PATH CLI ${version} at ${root} differs from this Gateway ${VERSION} at `,
          ),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("openclaw update"));
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "attributes a converted install's PATH symlink to its selected release",
    async () => {
      await withTestDir({ prefix: "startup-cli-forward-" }, async (home) => {
        const bin = path.join(home, "bin");
        const bootstrap = path.join(home, "lib", "node_modules", "openclaw");
        const prefix = path.join(home, "git-install");
        const release = path.join(prefix, "releases", "current", "openclaw");
        await fs.mkdir(bin);
        await fs.mkdir(bootstrap, { recursive: true });
        await fs.mkdir(path.join(release, "dist"), { recursive: true });
        await fs.writeFile(
          path.join(bootstrap, "package.json"),
          '{"name":"openclaw","version":"2026.12.1"}',
        );
        await fs.writeFile(path.join(bootstrap, "openclaw.mjs"), "", { mode: 0o755 });
        await fs.writeFile(path.join(bootstrap, "release-launcher-forward.mjs"), "");
        await fs.symlink("../lib/node_modules/openclaw/openclaw.mjs", path.join(bin, "openclaw"));
        await fs.writeFile(
          path.join(release, "package.json"),
          JSON.stringify({ name: "openclaw", version: VERSION }),
        );
        await fs.writeFile(path.join(release, "dist", "index.js"), "");
        await fs.symlink("releases/current/openclaw", path.join(prefix, "openclaw"));
        const launcher = path.join(prefix, "openclaw-launcher.mjs");
        const marker = path.join(bootstrap, ".openclaw-launcher");
        await fs.writeFile(launcher, "");
        const warnings = async () =>
          (await startup({ env: { PATH: bin } })).warn.mock.calls
            .flat()
            .filter((line) => typeof line === "string" && line.startsWith("PATH CLI "));
        await fs.writeFile(marker, launcher + "\n");
        expect(await warnings()).toEqual([]);
        await fs.writeFile(
          path.join(release, "package.json"),
          '{"name":"openclaw","version":"2026.12.8"}',
        );
        expect(await warnings()).toEqual([expect.stringContaining("PATH CLI 2026.12.8 at ")]);
        await fs.writeFile(marker, path.join(prefix, "missing", "openclaw-launcher.mjs") + "\n");
        expect(await warnings()).toEqual([expect.stringContaining("PATH CLI 2026.12.1 at ")]);
        await fs.rm(marker);
        expect(await warnings()).toEqual([expect.stringContaining("PATH CLI 2026.12.1 at ")]);
      });
    },
  );

  it("warns when dangerous config flags are enabled", async () => {
    const { warn } = await startup({
      cfg: { tools: { exec: { applyPatch: { workspaceOnly: false } } } },
    });

    expect(warn.mock.calls).toContainEqual([
      "security warning: dangerous config flags enabled: tools.exec.applyPatch.workspaceOnly=false. Run `openclaw security audit`.",
    ]);
  });

  it("warns when security audit suppressions are configured", async () => {
    const { warn } = await startup({
      cfg: { security: { audit: { suppressions: [{ checkId: "plugins.code_safety" }] } } },
    });

    expect(warn.mock.calls).toContainEqual([
      "security warning: security.audit.suppressions configured (1); audit output is filtered. Run `openclaw security audit --json` to review suppressedFindings.",
    ]);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("dangerous config flags enabled");
  });

  it("warns when a configured channel has no owning plugin", async () => {
    const { warn } = await startup({
      cfg: { channels: { "missing-chat": { enabled: true, token: "configured" } } },
    });

    expect(warn.mock.calls).toContainEqual([
      "configured channel warning: channels.missing-chat is configured but no channel plugin is installed or loadable (no-channel-owner). Run `openclaw doctor --fix` or install the channel plugin before relying on this channel.",
    ]);
  });

  it("logs one suppression notice without an ambient configured-channel warning", async () => {
    const manifestRecords = [
      createManifestRecord({
        id: "discord",
        channels: ["discord"],
        packageChannel: {
          id: "discord",
          configuredState: { env: { allOf: ["DISCORD_FAKE_TEST_TRIGGER"] } },
        },
        enabledByDefault: false,
      }),
    ];
    const { warn } = await startup({
      cfg: { plugins: { entries: { discord: { enabled: true } } } },
      env: { DISCORD_FAKE_TEST_TRIGGER: "configured" },
      manifestRecords,
      ambientEnvTriggers: "suppress",
    });

    expect(warn.mock.calls).toContainEqual([
      "gateway suppressed ambient channel auto-configuration for 1 channel: discord. Configure channels.<id> (openclaw channels add <id>) to enable the channel, or pass --ambient-channels to allow ambient env credentials.",
    ]);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("channels.discord is configured");
  });

  it("sanitizes configured channel ids in startup warnings", async () => {
    const unsafeChannelId = `slack${String.fromCharCode(0x1b)}[31m`;
    const manifestRecords = [
      createManifestRecord({
        id: "slack",
        channels: [unsafeChannelId],
        enabledByDefault: false,
      }),
    ];
    const { warn } = await startup({
      cfg: { channels: { [unsafeChannelId]: { enabled: true, botToken: "configured" } } },
      manifestRecords,
    });

    const warnings = warn.mock.calls.flat().join("\n");
    expect(warnings).toContain("channels.slack: channel is configured");
    expect(warnings).not.toContain(String.fromCharCode(0x1b));
  });

  it("does not warn when startup activation enables the configured channel owner", async () => {
    const manifestRecords = [
      createManifestRecord({
        id: "openclaw-modern-chat",
        channels: ["legacy-chat"],
        enabledByDefault: false,
      }),
    ];
    const { warn } = await startup({
      cfg: { channels: { "legacy-chat": { enabled: true, token: "configured" } } },
      manifestRecords,
      activationSourceConfig: {
        plugins: { entries: { "openclaw-modern-chat": { enabled: true } } },
      },
    });

    expect(warn.mock.calls.flat().join("\n")).not.toContain("configured channel warning");
  });

  it.each([
    modelCase("configured model modes", "thinking=high, fast=on", {
      models: { "openai/gpt-5.5": { params: { fastMode: true, thinking: "high" } } },
      reasoningDefault: "stream",
    }),
    modelCase(
      "provider thinking default",
      "thinking=off, fast=on",
      {},
      {
        agents: { entries: { main: { fastModeDefault: true } } },
      },
    ),
    {
      name: "missing model on a named profile",
      expected:
        "agent model: not configured (choose one in Settings → Models or run `openclaw --profile lab models set <provider/model>`)",
      cfg: {},
      env: { PATH: "", OPENCLAW_PROFILE: "lab" },
    },
    {
      name: "missing model on the default profile",
      expected:
        "agent model: not configured (choose one in Settings → Models or run `openclaw models set <provider/model>`)",
      cfg: {},
      env: { PATH: "" },
    },
    {
      name: "missing model when default is explicitly selected over an ambient profile",
      expected:
        "agent model: not configured (choose one in Settings → Models or run `openclaw --profile default models set <provider/model>`)",
      cfg: {},
      env: { PATH: "", OPENCLAW_PROFILE: "default" },
    },
  ])(
    "logs $name in startup model details",
    async ({
      name,
      expected,
      cfg,
      env,
    }: {
      name: string;
      expected: string;
      cfg: StartupConfig;
      env?: Record<string, string | undefined>;
    }) => {
      if (name === "provider thinking default") {
        modelMocks.resolveThinkingDefault.mockReturnValueOnce("off");
      }
      const { info } = await startup({ cfg, ...(env ? { env } : {}) });
      expect(info.mock.calls[0]?.[0]).toBe(expected);
      if (!env) {
        expect(stripAnsi(String(info.mock.calls[0]?.[1]?.consoleMessage))).toBe(expected);
      }
    },
  );
});
