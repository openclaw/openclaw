/** Tests Gemini CLI bundle-MCP system settings generation. */
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliMcpParams,
  loopbackConfig as loopback,
  policyConfig,
  prepareMcp,
  readMcpConfig,
} from "./bundle-mcp-fixtures.test-support.js";
import { prepareCliBundleMcpCaptureAttempt } from "./bundle-mcp.js";
import {
  cliBundleMcpHarness,
  cliNativeMcpPolicyContext,
  setupCliBundleMcpTestHarness,
  writeCliMcpPolicyProbeServer,
} from "./bundle-mcp.test-support.js";

setupCliBundleMcpTestHarness();
afterEach(() => {
  vi.restoreAllMocks();
});

const prepareGemini = (params: Partial<CliMcpParams>) =>
  prepareMcp({ mode: "gemini-system-settings", ...params });
const readSettings = (prepared: Awaited<ReturnType<typeof prepareGemini>>) =>
  readMcpConfig(prepared, true);

describe("prepareCliBundleMcpConfig gemini", () => {
  it("disables Gemini native web search without bundle MCP", async () => {
    const prepared = await prepareGemini({
      enabled: false,
      backend: { command: "gemini" },
      workspaceDir: "/tmp/openclaw-cli-gemini-web-search-disabled",
      toolOverrides: { webSearch: false },
    });
    expect((await readSettings(prepared)).tools?.exclude).toEqual(["google_web_search"]);
    expect(prepared.mcpConfigHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("writes Gemini system settings for bundle MCP servers", async () => {
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback({
        headers: {
          Authorization: "Bearer ${OPENCLAW_MCP_TOKEN}",
          "x-openclaw-client-caps": "${OPENCLAW_MCP_CLIENT_CAPS}",
        },
        excludeTools: ["global_delete"],
      }),
      env: {
        OPENCLAW_MCP_TOKEN: "lb-tk-123",
        OPENCLAW_MCP_CLIENT_CAPS: "tool-events,inline-widgets",
      },
      toolOverrides: { mcpToolsDeny: { openclaw: ["delete_docs"] }, webSearch: false },
    });

    expect(prepared.backend.args).toEqual(["--prompt", "{prompt}"]);
    expect(prepared.env?.OPENCLAW_MCP_TOKEN).toBe("lb-tk-123");
    expect(typeof prepared.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe("string");
    const raw = await readSettings(prepared);
    expect(raw.mcp?.allowed).toEqual(["openclaw"]);
    expect(raw.mcpServers?.openclaw).toMatchObject({
      url: "http://127.0.0.1:23119/mcp",
      headers: {
        Authorization: "Bearer lb-tk-123",
        "x-openclaw-client-caps": "tool-events,inline-widgets",
      },
      excludeTools: ["delete_docs", "global_delete"],
    });
    expect(raw.tools?.exclude).toEqual(["google_web_search"]);
  });

  it("projects canonical allow and deny sets into Gemini settings", async () => {
    const config = await policyConfig({
      tools: { allow: ["docs__read_docs"], deny: ["docs__delete_docs"] },
    });
    const prepared = await prepareGemini({
      backend: { command: "gemini" },
      workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
      config,
      nativeMcpPolicy: cliNativeMcpPolicyContext(config, "gemini-policy"),
    });
    expect((await readSettings(prepared)).mcpServers?.docs).toMatchObject({
      includeTools: ["read_docs"],
      excludeTools: ["app_docs", "delete_docs", "task_docs"],
    });
  });

  it("omits a server when configured and policy allowlists do not overlap", async () => {
    const serverPath = await writeCliMcpPolicyProbeServer();
    const prepared = await prepareGemini({
      backend: { command: "gemini" },
      workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
      exclusiveConfig: {
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [serverPath],
            includeTools: ["legacy_only"],
            toolFilter: { include: ["read_docs"] },
          },
        },
      },
    });
    const raw = await readSettings(prepared);
    expect(raw.mcp?.allowed).not.toContain("docs");
    expect(raw.mcpServers?.docs).toBeUndefined();
  });

  it("writes a unique capture token into per-attempt Gemini settings", async () => {
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback({
        headers: { "x-openclaw-cli-capture-key": "${OPENCLAW_MCP_CLI_CAPTURE_KEY}" },
      }),
      env: { OPENCLAW_MCP_CLI_CAPTURE_KEY: "" },
    });
    prepared.env = { ...prepared.env, GOOGLE_CLOUD_PROJECT: "active-capture-project" };
    const attempt = await prepareCliBundleMcpCaptureAttempt({
      preparedBackend: prepared,
      captureKey: "attempt-123",
    });

    try {
      const raw = await readSettings({ ...prepared, env: attempt.env });
      expect(raw.mcpServers?.openclaw?.headers?.["x-openclaw-cli-capture-key"]).toBe("attempt-123");
      expect(attempt.env?.GOOGLE_CLOUD_PROJECT).toBe("active-capture-project");
      expect(attempt.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH).not.toBe(
        prepared.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
      );
    } finally {
      await attempt.cleanup?.();
    }
  });

  it("does not restore the OpenClaw server that the selected Gemini settings removed", async () => {
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
    });
    const dir = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-policy-");
    const selectedPath = path.join(dir, "settings.json");
    const selected = { tools: { core: [] }, mcp: { allowed: ["per-run-none"] }, mcpServers: {} };
    await fs.writeFile(selectedPath, JSON.stringify(selected), "utf-8");
    prepared.env = { ...prepared.env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: selectedPath };
    const attempt = await prepareCliBundleMcpCaptureAttempt({
      preparedBackend: prepared,
      captureKey: "attempt-123",
    });

    try {
      expect(attempt.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH).not.toBe(selectedPath);
      expect(await readSettings({ ...prepared, env: attempt.env })).toEqual(selected);
    } finally {
      await attempt.cleanup?.();
    }
  });

  async function stageBackendHome() {
    const home = path.join(
      await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-profiles-"),
      "profile",
    );
    const geminiDir = path.join(home, ".gemini");
    const userSettings = { security: { auth: { selectedType: "gemini-api-key" } } };
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(path.join(geminiDir, "settings.json"), JSON.stringify(userSettings));
    await fs.writeFile(path.join(geminiDir, "oauth_creds.json"), "{}");
    return { home, geminiDir, userSettings };
  }

  async function prepareWithAdminSettings() {
    const adminPath = path.join(
      await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-admin-"),
      "settings.json",
    );
    await fs.writeFile(
      adminPath,
      JSON.stringify({
        hooks: { BeforeTool: [{ matcher: "*", hooks: [{ type: "command", command: "true" }] }] },
        context: { includeDirectories: ["/srv/shared"] },
        mcp: { serverCommand: "admin-mcp" },
        tools: { exclude: ["admin_tool"] },
      }),
    );
    return await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: adminPath },
      toolOverrides: { webSearch: false },
    });
  }

  const readUser = async (home: string | undefined) =>
    JSON.parse(await fs.readFile(path.join(home ?? "", ".gemini", "settings.json"), "utf-8"));

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "gives each attempt its own user-scope OpenClaw MCP settings in a backend-staged home",
    async () => {
      const prepared = await prepareWithAdminSettings();
      const stage = prepared.prepareUserSettingsAttempt;
      if (!stage) {
        throw new Error("expected Gemini user settings staging");
      }
      const staged = await stageBackendHome();
      const attempts = await Promise.all(
        ["attempt-1", "attempt-2", undefined].map(async (captureKey) => {
          const attempt = await stage({
            backendPreparedEnv: { GEMINI_CLI_HOME: staged.home },
            resolvePackageVersion: async () => "0.60.0",
            ...(captureKey ? { captureKey } : {}),
          });
          if (!attempt) {
            throw new Error("expected an attempt home");
          }
          return attempt;
        }),
      );
      try {
        const homes = attempts.map((attempt) => attempt.env.GEMINI_CLI_HOME);
        expect(new Set([staged.home, ...homes]).size).toBe(4);
        for (const home of homes) {
          expect(path.dirname(path.dirname(home ?? ""))).toBe(path.dirname(staged.home));
        }
        const firstUser = await readUser(homes[0]);
        expect(firstUser).toEqual({
          ...staged.userSettings,
          mcp: { allowed: ["openclaw"] },
          mcpServers: {
            openclaw: expect.objectContaining({
              headers: expect.objectContaining({ "x-openclaw-cli-capture-key": "attempt-1" }),
            }),
          },
          tools: { exclude: ["google_web_search"] },
        });
        expect((await readUser(homes[1])).mcpServers.openclaw.headers).toMatchObject({
          "x-openclaw-cli-capture-key": "attempt-2",
        });
        expect(
          (await readUser(homes[2])).mcpServers.openclaw.headers?.["x-openclaw-cli-capture-key"],
        ).toBeUndefined();
        const attemptGeminiDir = path.join(homes[0] ?? "", ".gemini");
        expect(await fs.realpath(path.join(attemptGeminiDir, "tmp"))).toBe(
          await fs.realpath(path.join(staged.geminiDir, "tmp")),
        );
        expect(await fs.realpath(path.join(attemptGeminiDir, "oauth_creds.json"))).toBe(
          await fs.realpath(path.join(staged.geminiDir, "oauth_creds.json")),
        );
        expect(await readUser(staged.home)).toEqual(staged.userSettings);
        await fs.writeFile(path.join(attemptGeminiDir, "projects.json"), '{"projects":{}}');
        await fs.writeFile(path.join(attemptGeminiDir, "settings.json"), "{}");
      } finally {
        await Promise.all(attempts.map((attempt) => attempt.cleanup()));
      }
      for (const attempt of attempts) {
        await expect(fs.access(attempt.env.GEMINI_CLI_HOME ?? "")).rejects.toThrow();
      }
      expect(await fs.readdir(path.dirname(staged.home))).toEqual([path.basename(staged.home)]);
      expect(await fs.readFile(path.join(staged.geminiDir, "projects.json"), "utf-8")).toBe(
        '{"projects":{}}',
      );
      expect(await readUser(staged.home)).toEqual(staged.userSettings);
      expect(await fs.readFile(path.join(staged.geminiDir, "oauth_creds.json"), "utf-8")).toBe(
        "{}",
      );
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).for([
    ["0.59.0", "older CLI"],
    ["0.60.0-preview.1", "0.60.0 prerelease"],
    [undefined, "unresolved version"],
  ] as const)("keeps the system settings path for an %s (%s)", async ([version]) => {
    const prepared = await prepareWithAdminSettings();
    const staged = await stageBackendHome();
    const before = await fs.readdir(staged.geminiDir);
    await expect(
      prepared.prepareUserSettingsAttempt?.({
        backendPreparedEnv: { GEMINI_CLI_HOME: staged.home },
        resolvePackageVersion: async () => version,
        captureKey: "attempt-1",
      }),
    ).resolves.toBeUndefined();
    expect(await fs.readdir(staged.geminiDir)).toEqual(before);
  });

  it("writes the attempt capture key into a restricted run's own user settings on every version", async () => {
    const prepared = await prepareWithAdminSettings();
    const staged = await stageBackendHome();
    const restrictedSettings = {
      hooksConfig: { enabled: false },
      mcpServers: { openclaw: { url: "http://127.0.0.1:23119/mcp", includeTools: ["read"] } },
    };
    await fs.writeFile(
      path.join(staged.geminiDir, "settings.json"),
      JSON.stringify(restrictedSettings),
    );
    let versionReads = 0;
    for (const captureKey of [undefined, "attempt-1"]) {
      await expect(
        prepared.prepareUserSettingsAttempt?.({
          backendPreparedEnv: { GEMINI_CLI_HOME: staged.home },
          resolvePackageVersion: async () => {
            versionReads += 1;
            return "0.39.1";
          },
          restricted: true,
          ...(captureKey ? { captureKey } : {}),
        }),
      ).resolves.toBeUndefined();
    }
    expect(versionReads).toBe(0);
    expect(await readUser(staged.home)).toEqual({
      ...restrictedSettings,
      mcpServers: {
        openclaw: {
          ...restrictedSettings.mcpServers.openclaw,
          headers: { "x-openclaw-cli-capture-key": "attempt-1" },
        },
      },
    });
    expect((await fs.readdir(path.dirname(staged.home))).toSorted()).toEqual(["profile"]);
  });

  it("does not stage a home the backend did not prepare", async () => {
    const userHome = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-user-");
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
      env: { GEMINI_CLI_HOME: userHome },
    });
    let versionReads = 0;
    const resolvePackageVersion = async () => {
      versionReads += 1;
      return "0.73.0";
    };
    for (const backendPreparedEnv of [undefined, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: "x" }]) {
      await expect(
        prepared.prepareUserSettingsAttempt?.({ backendPreparedEnv, resolvePackageVersion }),
      ).resolves.toBeUndefined();
    }
    expect(versionReads).toBe(0);
    expect(await fs.readdir(userHome)).toEqual([]);
  });

  async function expectSystemSettingsPathKept() {
    const prepared = await prepareWithAdminSettings();
    const staged = await stageBackendHome();
    let versionReads = 0;
    await expect(
      prepared.prepareUserSettingsAttempt?.({
        backendPreparedEnv: { GEMINI_CLI_HOME: staged.home },
        resolvePackageVersion: async () => {
          versionReads += 1;
          return "0.73.0";
        },
      }),
    ).resolves.toBeUndefined();
    expect(versionReads).toBe(0);
    expect((await fs.readdir(staged.geminiDir)).toSorted()).toEqual([
      "oauth_creds.json",
      "settings.json",
    ]);
  }

  it("keeps the system settings path on Windows", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    await expectSystemSettingsPathKept();
  });

  it.skipIf(process.platform === "win32")("keeps the system settings path for root", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(0);
    await expectSystemSettingsPathKept();
  });

  it("keeps per-attempt capture in the system settings file", async () => {
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
      env: { GEMINI_CLI_HOME: "/unchanged-home" },
    });
    const attempt = await prepareCliBundleMcpCaptureAttempt({
      preparedBackend: prepared,
      captureKey: "attempt-123",
    });
    try {
      expect(attempt.env?.GEMINI_CLI_HOME).toBe("/unchanged-home");
      const settings = JSON.parse(
        await fs.readFile(attempt.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "", "utf-8"),
      );
      expect(settings.mcpServers.openclaw.headers).toMatchObject({
        "x-openclaw-cli-capture-key": "attempt-123",
      });
    } finally {
      await attempt.cleanup?.();
    }
  });

  it("fails the attempt when the selected Gemini settings cannot be read", async () => {
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
    });
    const dir = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-policy-");
    const missingPath = path.join(dir, "missing.json");
    prepared.env = { ...prepared.env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: missingPath };

    await expect(
      prepareCliBundleMcpCaptureAttempt({ preparedBackend: prepared, captureKey: "attempt-123" }),
    ).rejects.toThrow(missingPath);
  });

  it("preserves inherited Gemini auth selection in generated system settings", async () => {
    const dir = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-gemini-settings-");
    const inheritedSettingsPath = path.join(dir, "settings.json");
    await fs.writeFile(
      inheritedSettingsPath,
      JSON.stringify({
        security: { auth: { selectedType: "vertex-ai" }, folderTrust: { enabled: true } },
      }),
      "utf-8",
    );
    const prepared = await prepareGemini({
      config: { plugins: { enabled: false } },
      additionalConfig: loopback(),
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: inheritedSettingsPath },
    });

    expect((await readSettings(prepared)).security).toMatchObject({
      auth: { selectedType: "vertex-ai" },
      folderTrust: { enabled: true },
    });
    expect(prepared.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH).not.toBe(inheritedSettingsPath);
  });
});
