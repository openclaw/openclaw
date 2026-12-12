import fs from "node:fs/promises";
import path from "node:path";
import {
  createRuntimeEnv,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/provider-auth";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import { resolveClaudeTerminalExecutable } from "./session-catalog-executable.js";
import {
  installClaudeSubscriptionRuntime,
  resolveClaudeInstallPlan,
} from "./subscription-install.js";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), run: vi.fn() }));
// mock-isolation: installation fixtures must not download or install host software.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({ fetchWithSsrFGuard: mocks.fetch }));
// mock-isolation: process effects are simulated only inside a temporary home.
vi.mock("openclaw/plugin-sdk/process-runtime", () => ({ runUtf8CommandWithTimeout: mocks.run }));

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.run.mockReset();
});

function context(accepted: boolean): ProviderAuthContext {
  return {
    config: {},
    runtime: createRuntimeEnv(),
    prompter: { ...createTestWizardPrompter(), confirm: vi.fn(async () => accepted) },
    isRemote: true,
    openUrl: async () => {},
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("unexpected OAuth");
      },
    },
  };
}

it.each([
  ["linux", "x64", "bash"],
  ["darwin", "arm64", "bash"],
  ["win32", "arm64", "powershell.exe"],
  ["freebsd", "x64", undefined],
  ["linux", "ia32", undefined],
] as const)("selects only supported native installers for %s/%s", (platform, arch, shell) => {
  expect(resolveClaudeInstallPlan(platform, arch)?.shell).toBe(shell);
});

it.skipIf(process.platform === "win32")(
  "requires consent before download or execution",
  async () => {
    const ctx = context(false);
    await expect(installClaudeSubscriptionRuntime(ctx, { ...process.env })).rejects.toThrow(
      "declined",
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(ctx.prompter.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ initialValue: false }),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "discovers the installed executable without restart and does not activate a model",
  () =>
    withTempDir("claude-install-", async (home) => {
      const env = { HOME: home, PATH: "/usr/bin:/bin" };
      const ctx = context(true);
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", env.PATH);
      const backend = buildAnthropicCliBackend();
      const command = () =>
        backend.normalizeConfig?.(backend.config, { backendId: backend.id }).command;
      expect(command()).toBe("claude");
      expect(
        resolveClaudeTerminalExecutable(env, { pathStrategy: "direct", refresh: true }),
      ).toBeUndefined();
      const release = vi.fn();
      mocks.fetch.mockResolvedValue({ response: new Response("#!/bin/bash\nexit 0\n"), release });
      mocks.run.mockImplementation(async ([shell, installer], options) => {
        expect(path.basename(shell)).toBe("bash");
        expect(await fs.readFile(installer, "utf8")).toContain("#!/bin/bash");
        expect(options).toMatchObject({ baseEnv: env, cwd: home, killProcessTree: true });
        await fs.mkdir(path.join(home, ".local/bin"), { recursive: true });
        await fs.writeFile(path.join(home, ".local/bin/claude"), "#!/bin/sh\nexit 0\n", {
          mode: 0o700,
        });
        return { code: 0, termination: "exit" };
      });
      await installClaudeSubscriptionRuntime(ctx, env);
      expect(command()).toBe(path.join(home, ".local/bin/claude"));
      expect(release).toHaveBeenCalledOnce();
      expect(resolveClaudeTerminalExecutable(env, { pathStrategy: "direct" })?.executable).toBe(
        path.join(home, ".local/bin/claude"),
      );
      expect(ctx.config).toEqual({});
      expect(mocks.fetch).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://claude.ai/install.sh",
          requireHttps: true,
          policy: { hostnameAllowlist: ["claude.ai", "downloads.claude.ai"] },
        }),
      );
      const invocation = mocks.run.mock.calls[0];
      if (!invocation) {
        throw new Error("Expected an installer invocation");
      }
      const installer = invocation[0][1];
      await expect(fs.stat(installer)).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.skipIf(process.platform === "win32")("does not claim readiness after a failed installer", () =>
  withTempDir("claude-install-failure-", async (home) => {
    mocks.fetch.mockResolvedValue({ response: new Response("fixture"), release: vi.fn() });
    mocks.run.mockResolvedValue({ code: 1, termination: "exit" });
    await expect(
      installClaudeSubscriptionRuntime(context(true), { HOME: home, PATH: "/usr/bin:/bin" }),
    ).rejects.toThrow("did not complete");
  }),
);
