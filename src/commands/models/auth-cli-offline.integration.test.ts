import "./auth.js";
import "./auth-logout.js";
import "./auth-order.js";
import fs from "node:fs/promises";
import { CANCEL_SYMBOL } from "@clack/prompts";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import {
  setAuthProfileOrder,
  upsertAuthProfileAsync,
  upsertAuthProfileWithLockOrThrow,
} from "../../agents/auth-profiles/profiles.js";
import { loadPersistedAuthProfileState } from "../../agents/auth-profiles/state.js";
import { loadAuthProfileStoreWithoutExternalProfiles } from "../../agents/auth-profiles/store-runtime.js";
import { registerModelsCli } from "../../cli/models-cli.js";
import { createCliTtyMock } from "../../cli/test-runtime-capture.js";
import { captureGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { runRegisteredCli } from "../../test-utils/command-runner.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";

const mocks = vi.hoisted(() => ({ password: vi.fn() }));
vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  password: mocks.password,
}));
// mock-isolation: An offline command must not contact an operator's running Gateway.
vi.mock("./auth-refresh.js", () => ({
  refreshRunningGatewayAuthState: async () => "unavailable",
}));

afterEach(() => vi.restoreAllMocks());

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
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code, errors.mock.calls.flat().join("\n"));
    });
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

it("saves an offline key for the named agent without replacing the shared key", async () => {
  await withOpenClawTestState({ label: "models-auth-offline-agent" }, async (state) => {
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, work: {} } },
      plugins: { enabled: false },
    });
    const profileId = "synthetic:manual";
    await upsertAuthProfileWithLockOrThrow({
      profileId,
      credential: { type: "api_key", provider: "synthetic", key: "shared-key" },
    });
    mocks.password.mockResolvedValueOnce("work-key");
    const ttyMock = createCliTtyMock([process.stdin]);
    ttyMock.set(true);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
    try {
      const program = new Command().enablePositionalOptions();
      registerModelsCli(program);
      const args = [
        "models",
        "auth",
        "paste-api-key",
        "--agent",
        "work",
        "--provider",
        "synthetic",
      ];
      await program.parseAsync(args, { from: "user" });
      const savedKey = (id: string) =>
        loadAuthProfileStoreWithoutExternalProfiles(state.agentDir(id)).profiles[profileId];
      expect(savedKey("main")).toMatchObject({ key: "shared-key" });
      expect(savedKey("work")).toMatchObject({ key: "work-key" });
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

it("reports the inherited order after clearing a local override with --json", async () => {
  await withOpenClawTestState({ label: "models-auth-order-clear-json" }, async (state) => {
    await state.writeConfig({
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      plugins: { enabled: false },
    });
    const agentDir = state.agentDir();
    await upsertAuthProfileAsync({
      agentDir,
      profileId: "synthetic:manual",
      credential: { type: "api_key", provider: "synthetic", key: "synthetic-manual-key" },
    });
    await upsertAuthProfileAsync({
      agentDir,
      profileId: "synthetic:backup",
      credential: { type: "api_key", provider: "synthetic", key: "synthetic-backup-key" },
    });
    const inheritedOrder = ["synthetic:backup", "synthetic:manual"];
    await setAuthProfileOrder({
      provider: "synthetic",
      order: inheritedOrder,
      sharedStoreWrite: true,
    });
    await setAuthProfileOrder({ agentDir, provider: "synthetic", order: ["synthetic:manual"] });
    expect(loadAuthProfileStoreWithoutExternalProfiles(agentDir).order?.synthetic).toEqual([
      "synthetic:manual",
    ]);

    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
    const runJson = async (action: "set" | "clear" | "get") => {
      writeJson.mockClear();
      const args = [
        "models",
        "auth",
        "order",
        action,
        "--provider",
        "synthetic",
        "--json",
        ...(action === "set" ? ["synthetic:manual"] : []),
      ];
      await runRegisteredCli({
        register: (program: Command) => registerModelsCli(program.enablePositionalOptions()),
        argv: args,
      });
      return writeJson.mock.calls.map(([value]) => value);
    };

    const cleared = await runJson("clear");
    const readBack = await runJson("get");
    const localOrder = loadPersistedAuthProfileState(agentDir).order?.synthetic;
    expect(localOrder).toBeUndefined();
    expect(cleared).toEqual([
      expect.objectContaining({ provider: "synthetic", order: inheritedOrder }),
    ]);
    expect(readBack).toEqual([
      expect.objectContaining({ provider: "synthetic", order: inheritedOrder }),
    ]);
  });
});
