import "./auth.js";
import "./auth-logout.js";
import "./auth-order.js";
import fs from "node:fs/promises";
import { CANCEL_SYMBOL } from "@clack/prompts";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveAgentModelFallbacksOverride } from "../../agents/agent-scope.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import {
  setAuthProfileOrder,
  upsertAuthProfileAsync,
  upsertAuthProfileWithLockOrThrow,
} from "../../agents/auth-profiles/profiles.js";
import { resolveSessionAuthSelection } from "../../agents/auth-profiles/session-override.js";
import { loadPersistedAuthProfileState } from "../../agents/auth-profiles/state.js";
import { loadAuthProfileStoreWithoutExternalProfiles } from "../../agents/auth-profiles/store-runtime.js";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth-provider.js";
import { registerConfigCli } from "../../cli/config-cli.js";
import { registerModelsCli } from "../../cli/models-cli.js";
import { createCliTtyMock } from "../../cli/test-runtime-capture.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";

const mocks = vi.hoisted(() => ({ password: vi.fn(), readPipedStdin: vi.fn() }));
vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  password: mocks.password,
}));
// mock-isolation: An offline command must not contact an operator's running Gateway.
vi.mock("./auth-refresh.js", () => ({
  refreshRunningGatewayAuthState: async () => "unavailable",
}));

vi.mock("./auth-manual-input.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-manual-input.js")>()),
  readPipedStdin: mocks.readPipedStdin,
}));

beforeEach(() => {
  mocks.password.mockReset();
  mocks.readPipedStdin.mockReset();
});
afterEach(restoreMocksAndEnvs);

function captureAuthCliRuntime() {
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
  const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new ExitError(code, errors.mock.calls.flat().join("\n"));
  });
  return errors;
}

it("keeps offline custody through credential input, writes, order changes, and removal", async () => {
  await withOpenClawTestState({ label: "models-auth-offline" }, async (state) => {
    await state.writeConfig({
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      plugins: { enabled: false },
    });
    const databasePath = state.statePath("state", "openclaw.sqlite");
    const profileId = "synthetic:manual";
    mocks.password.mockImplementation(async () => {
      expect(captureGatewayStateOwner(databasePath)?.role).toBe("agent-embedded");
      return "synthetic-provider-key";
    });
    const ttyMock = createCliTtyMock([process.stdin]);
    ttyMock.set(true);
    captureAuthCliRuntime();
    const run = async (args: string[]) => {
      const program = new Command().enablePositionalOptions();
      registerModelsCli(program);
      await program.parseAsync(["models", "auth", ...args], { from: "user" });
      expect(captureGatewayStateOwner(databasePath)).toBeUndefined();
    };
    const readStore = () => loadAuthProfileStoreWithoutExternalProfiles(state.agentDir());
    try {
      await run(["paste-api-key", "--provider", "synthetic"]);
      expect(readStore().profiles[profileId]).toMatchObject({
        type: "api_key",
        provider: "synthetic",
        key: "synthetic-provider-key",
      });

      mocks.password.mockResolvedValueOnce(CANCEL_SYMBOL);
      await expect(run(["paste-api-key", "--provider", "synthetic"])).rejects.toMatchObject({
        name: "ExitError",
        code: 0,
      });
      expect(captureGatewayStateOwner(databasePath)).toBeUndefined();
      expect(readStore().profiles[profileId]).toMatchObject({ key: "synthetic-provider-key" });

      await run(["order", "set", "--provider", "synthetic", profileId]);
      expect(readStore().order?.synthetic).toEqual([profileId]);
      await upsertAuthProfileAsync({
        agentDir: state.agentDir(),
        profileId: "synthetic:backup",
        credential: { type: "api_key", provider: "synthetic", key: "synthetic-backup-key" },
      });
      const inheritedOrder = ["synthetic:backup", profileId];
      await setAuthProfileOrder({
        provider: "synthetic",
        order: inheritedOrder,
        sharedStoreWrite: true,
      });
      await run(["order", "clear", "--provider", "synthetic"]);
      expect(loadPersistedAuthProfileState(state.agentDir()).order?.synthetic).toBeUndefined();
      expect(readStore().order?.synthetic).toEqual(inheritedOrder);
      expect(defaultRuntime.log).toHaveBeenCalledWith(
        "Auth profile order override cleared; effective order: synthetic:backup, synthetic:manual.",
      );
      await run(["order", "get", "--provider", "synthetic"]);
      expect(defaultRuntime.log).toHaveBeenCalledWith(
        "Auth profile order override: synthetic:backup, synthetic:manual",
      );

      await run(["logout", profileId, "--yes"]);
      expect(readStore().profiles[profileId]).toBeUndefined();
      const saved = JSON.parse(await fs.readFile(state.configPath, "utf8"));
      expect(saved.auth?.profiles?.[profileId]).toBeUndefined();
      expect(defaultRuntime.log).toHaveBeenCalledWith(
        "Removed auth profile: synthetic:manual (synthetic/api_key)",
      );
    } finally {
      ttyMock.restore();
    }
  });
});

it.each(["scalar", "object", "inherited"] as const)(
  "refuses before input and recovers privately with a %s model",
  async (shape) => {
    await withOpenClawTestState({ label: "models-auth-private" }, async (state) => {
      const tty = shape === "scalar";
      if (!tty) {
        vi.stubEnv("SYNTHETIC_CONFIG_KEY", "synthetic-config-key");
      }
      const fallbacks = shape === "scalar" ? [] : ["synthetic/backup"];
      const model =
        shape === "scalar"
          ? "synthetic/model-a"
          : shape === "object"
            ? { primary: "synthetic/model-a", fallbacks }
            : undefined;
      const apiKey = tty
        ? "synthetic-config-key"
        : { source: "env" as const, provider: "default", id: "SYNTHETIC_CONFIG_KEY" };
      const config: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: { model: { primary: "synthetic/model-a", fallbacks: ["synthetic/backup"] } },
          entries: {
            main: { workspace: state.workspaceDir, model: "synthetic/main-model" },
            work: { ...(model ? { model } : {}), params: { temperature: 0.3 } },
          },
        },
        models: {
          providers: {
            synthetic: {
              baseUrl: "http://127.0.0.1:9/v1",
              api: "openai-completions",
              auth: "api-key",
              apiKey,
              models: ["model-a", "backup", "main-model"].map((id) => ({
                id,
                name: id,
                reasoning: false,
                input: ["text" as const],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 4096,
                maxTokens: 256,
              })),
            },
          },
        },
        plugins: { enabled: false },
      };
      await state.writeConfig(config);
      if (tty) {
        await upsertAuthProfileWithLockOrThrow({
          profileId: "synthetic:work-private",
          credential: { type: "api_key", provider: "synthetic", key: "synthetic-shared-key" },
        });
      }
      const beforeConfig = await fs.readFile(state.configPath, "utf8");
      const shared = loadPersistedAuthProfileStore();
      const local = loadPersistedAuthProfileStore(state.agentDir("work"));
      const ttyMock = createCliTtyMock([process.stdin]);
      ttyMock.set(tty);
      mocks.password.mockResolvedValue("synthetic-private-key");
      mocks.readPipedStdin.mockResolvedValue("synthetic-private-key");
      const errors = captureAuthCliRuntime();
      const run = async (args: string[]) => {
        const program = new Command().enablePositionalOptions();
        registerModelsCli(program);
        registerConfigCli(program);
        await program.parseAsync(args, { from: "user" });
      };
      const paste = [
        "models",
        "auth",
        "paste-api-key",
        "--provider",
        "synthetic",
        "--agent",
        "work",
      ];
      try {
        await expect(run(paste)).rejects.toMatchObject({ code: 1 });
        expect(mocks.password).not.toHaveBeenCalled();
        expect(mocks.readPipedStdin).not.toHaveBeenCalled();
        expect(await fs.readFile(state.configPath, "utf8")).toBe(beforeConfig);
        expect(loadPersistedAuthProfileStore()).toEqual(shared);
        expect(loadPersistedAuthProfileStore(state.agentDir("work"))).toEqual(local);
        const profileId = tty ? "synthetic:work-private-2" : "synthetic:work-private";
        const primary = `synthetic/model-a@${profileId}`;
        const output = errors.mock.calls.flat().join("\n");
        expect(output).toContain('Provider "synthetic"');
        expect(output).toContain('agent "work"');
        expect(output).toContain(
          `openclaw models auth paste-api-key --agent 'work' --provider 'synthetic' --profile-id '${profileId}'`,
        );
        await run([...paste, "--profile-id", profileId]);
        if (shape === "inherited") {
          const batch = JSON.stringify([
            { path: "agents.entries.work.model.primary", value: primary },
            { path: "agents.entries.work.model.fallbacks", value: ["synthetic/backup"] },
          ]);
          expect(output).toContain(`openclaw config set --batch-json '${batch}'`);
          await run(["config", "set", "--batch-json", batch]);
        } else {
          expect(output).toContain(
            `openclaw config set 'agents.entries.work.model.primary' '${primary}'`,
          );
          await run(["config", "set", "agents.entries.work.model.primary", primary]);
        }
        const saved: OpenClawConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
        expect(saved.models).toEqual(config.models);
        expect(saved.agents?.defaults).toEqual(config.agents?.defaults);
        expect(saved.agents?.entries?.main).toEqual(config.agents?.entries?.main);
        expect(saved.agents?.entries?.work?.params).toEqual({ temperature: 0.3 });
        expect(resolveAgentModelFallbacksOverride(saved, "work")).toEqual(fallbacks);
        expect(loadPersistedAuthProfileStore()).toEqual(shared);
        const selection = await resolveSessionAuthSelection({
          cfg: saved,
          provider: "synthetic",
          modelId: "model-a",
          agentId: "work",
          agentDir: state.agentDir("work"),
          isNewSession: true,
        });
        expect(selection).toMatchObject({ profileId, source: "user" });
        await expect(
          resolveApiKeyForProviderCore({
            cfg: saved,
            provider: "synthetic",
            agentDir: state.agentDir("work"),
            profileId: selection?.profileId,
          }),
        ).resolves.toMatchObject({ apiKey: "synthetic-private-key", profileId });
      } finally {
        ttyMock.restore();
      }
    });
  },
);

it("rechecks a config pin added while the offline key prompt is open", async () => {
  await withOpenClawTestState({ label: "models-auth-prompt-change" }, async (state) => {
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { main: {}, work: { model: "synthetic/model-a" } },
      },
      plugins: { enabled: false },
    };
    await state.writeConfig(config);
    const errors = captureAuthCliRuntime();
    const ttyMock = createCliTtyMock([process.stdin]);
    ttyMock.set(true);
    mocks.password.mockImplementationOnce(async () => {
      await state.writeConfig({
        ...config,
        models: {
          providers: {
            synthetic: {
              baseUrl: "http://127.0.0.1:9/v1",
              models: [],
              auth: "api-key",
              apiKey: "synthetic-config-key",
            },
          },
        },
      });
      return "synthetic-unused-key";
    });
    try {
      const program = new Command().enablePositionalOptions();
      registerModelsCli(program);
      await expect(
        program.parseAsync(
          ["models", "auth", "paste-api-key", "--provider", "synthetic", "--agent", "work"],
          { from: "user" },
        ),
      ).rejects.toMatchObject({ code: 1 });
      expect(mocks.password).toHaveBeenCalledOnce();
      expect(errors.mock.calls.flat().join("\n")).toContain("shared key from config");
      expect(loadPersistedAuthProfileStore(state.agentDir("work"))?.profiles ?? {}).toEqual({});
    } finally {
      ttyMock.restore();
    }
  });
});

it("reports billing changes when the CLI sets or clears one agent's priority", async () => {
  await withOpenClawTestState({ label: "model-auth-order-billing-cli" }, async (state) => {
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries: {
          main: { workspace: state.workspaceDir, model: "fixture/model-a" },
          secondary: { model: "fixture/model-a" },
        },
      },
      auth: {
        profiles: {
          "fixture:plan": { provider: "fixture", mode: "token" },
          "fixture:key": { provider: "fixture", mode: "api_key" },
        },
      },
      plugins: { enabled: false },
    });
    await upsertAuthProfileWithLockOrThrow({
      profileId: "fixture:plan",
      credential: { type: "token", provider: "fixture", token: "synthetic-plan-token" },
    });
    await upsertAuthProfileWithLockOrThrow({
      profileId: "fixture:key",
      credential: { type: "api_key", provider: "fixture", key: "synthetic-metered-key" },
    });
    const output = vi.fn();
    const priorConsole = loggingState.rawConsole;
    loggingState.rawConsole = { log: output, info: output, warn: output, error: output };
    setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "compact" });
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
    vi.spyOn(defaultRuntime, "error").mockImplementation(output);
    const run = async (operation: "set" | "clear", ...profiles: string[]) => {
      output.mockClear();
      const program = new Command().enablePositionalOptions();
      registerModelsCli(program);
      await program.parseAsync(
        [
          "models",
          "auth",
          "order",
          operation,
          "--provider",
          "fixture",
          "--agent",
          "main",
          ...profiles,
        ],
        { from: "user" },
      );
      return output.mock.calls
        .flat()
        .map(String)
        .filter((line) => line.includes("Billing route changed"));
    };
    try {
      const order = ["fixture:key", "fixture:plan"];
      const set = await run("set", ...order);
      const repeated = await run("set", ...order);
      const cleared = await run("clear");
      const plan = "fixture/model-a via subscription/OAuth profile fixture:plan";
      const key = "fixture/model-a via metered API-key profile fixture:key";
      expect(set).toContainEqual(expect.stringContaining(plan + " -> " + key));
      expect(cleared).toContainEqual(expect.stringContaining(key + " -> " + plan));
      for (const warnings of [set, cleared]) {
        expect(warnings).toHaveLength(2);
        expect(warnings.join("\n")).not.toContain("agent secondary");
      }
      expect(repeated).toEqual([]);
    } finally {
      setLoggerOverride(null);
      loggingState.rawConsole = priorConsole;
    }
  });
});
