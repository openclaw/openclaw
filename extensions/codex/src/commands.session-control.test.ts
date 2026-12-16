import path from "node:path";
import { getSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { describe, expect, it, vi } from "vitest";
import { createCodexCommand } from "./commands.js";
import {
  createExplicitCodexStoreContext,
  seedCodexCommandSession as seedSession,
} from "./commands.session.test-support.js";
import {
  createDeps,
  runCommand,
  useCodexCommandTestState,
  writeTestBinding,
} from "./commands.test-support.js";

async function expectCommand(text: string, ...args: Parameters<typeof runCommand>) {
  expect(await runCommand(...args)).toEqual({ text });
}

let tempDir: string;
describe("codex session control commands", () => {
  useCodexCommandTestState({
    onSetup: (stateDir) => {
      tempDir = stateDir;
    },
  });
  it("allows only permission controls beside an active turn", () => {
    const policy = createCodexCommand({ deps: createDeps() }).activeRunSafe;
    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") {
      throw new Error("expected argument-scoped active-run policy");
    }
    for (const [args, expected] of [
      ["permissions default", true],
      ["PERMISSIONS status", true],
      ["permissions", true],
      ["model gpt-5.5", false],
      ["fast on", false],
      ["resume thread-1", false],
      ["", false],
    ] as const) {
      expect(policy(args)).toBe(expected);
    }
  });

  it("uses the admitted explicit store for model and permission reads and writes", async () => {
    const sessionKey = "agent:main:test:explicit-control-store";
    const { storePath, configuredStorePath, context } = createExplicitCodexStoreContext(
      tempDir,
      sessionKey,
    );
    for (const [targetStore, model, permissionMode] of [
      [storePath, "model_<@U123>_[trusted](https://evil)", "full"],
      [configuredStorePath, "configured-model", "guarded"],
    ] as const) {
      await seedSession(targetStore, sessionKey, {
        model,
        permissionMode,
        agentHarnessId: "codex",
      });
    }
    await writeTestBinding(
      { kind: "session", agentId: "main", sessionId: "session-1", sessionKey },
      { cwd: "/repo", threadId: "thread-explicit-store", model: "native-model" },
    );

    const modelStatus = await runCommand("model", {}, context);
    const permissionStatus = await runCommand("permissions status", {}, context);
    await runCommand("model gpt-5.5", {}, context);
    const setPermissionModeV1 = vi.fn(async () => {});
    await runCommand(
      "permissions default",
      {},
      { ...context, runtimeContext: { setPermissionModeV1 } },
    );
    expect(setPermissionModeV1).toHaveBeenCalledWith({
      permissionMode: "guarded",
    });

    expect(modelStatus.text).toBe(
      "Codex model: model\uff3f&lt;\uff20U123&gt;\uff3f\uff3btrusted\uff3d\uff08https://evil\uff09",
    );
    expect(permissionStatus.text).toBe("Codex permissions: full access.");
    expect(getSessionEntry({ storePath, sessionKey })).toMatchObject({
      modelOverride: "gpt-5.5",
      permissionMode: "full",
    });
    const configuredEntry = getSessionEntry({ storePath: configuredStorePath, sessionKey });
    expect(configuredEntry).toMatchObject({
      model: "configured-model",
      permissionMode: "guarded",
    });
    expect(configuredEntry?.modelOverride).toBeUndefined();
  });

  it.each([
    { entry: "admin Gateway client", scopes: ["operator.admin"], grant: true, allowed: true },
    { entry: "write Gateway client", scopes: ["operator.write"], grant: true, allowed: false },
    // A verified channel owner's admitted grant travels with setPermissionModeV1; sessions.patch
    // decides full access from it.
    { entry: "verified channel owner", scopes: undefined, grant: true, allowed: true },
    { entry: "channel owner without a grant", scopes: undefined, grant: false, allowed: false },
  ])(
    "requires an admin grant for full permissions ($entry)",
    async ({ scopes, grant, allowed }) => {
      const sessionKey = "agent:main:test:permissions-yolo";
      const storePath = path.join(tempDir, "permission-sessions.json");
      await seedSession(storePath, sessionKey, { sessionRoot: tempDir });

      const before = getSessionEntry({ sessionKey, storePath, readConsistency: "latest" });
      const setPermissionModeV1 = vi.fn(async () => {});
      await expectCommand(
        allowed
          ? "Codex permissions set to full access. The change applies from the next turn."
          : "Full Codex permissions require operator.admin. Choose Admin in the permission picker in the OpenClaw app, or use an admin-authenticated CLI.",
        "permissions yolo",
        {},
        {
          config: { session: { store: storePath } },
          sessionKey,
          senderIsOwner: true,
          ...(scopes ? { gatewayClientScopes: scopes } : {}),
          ...(grant ? { runtimeContext: { setPermissionModeV1 } } : {}),
        },
      );
      const after = getSessionEntry({ sessionKey, storePath, readConsistency: "latest" });
      expect(setPermissionModeV1).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) {
        expect(setPermissionModeV1).toHaveBeenCalledWith({ permissionMode: "full" });
      }
      expect(after?.permissionMode).toBeUndefined();
      expect(after?.sessionRoot).toBe(tempDir);
      if (!allowed) {
        expect(after).toEqual(before);
      }
    },
  );

  it("refuses a permission change from an owner whose channel cannot verify them", async () => {
    const sessionKey = "agent:main:test:permissions-unverified";
    const storePath = path.join(tempDir, "permission-sessions.json");
    await seedSession(storePath, sessionKey, { sessionRoot: tempDir });
    const before = getSessionEntry({ sessionKey, storePath, readConsistency: "latest" });
    // Only a verified entry carries the admitted grant that builds setPermissionModeV1.
    await expectCommand(
      "I did not change Codex permissions. This channel cannot confirm who you are. Use Control UI, Discord or Telegram for this. If you are not the Gateway owner, ask an admin to link your channel account to your Gateway profile first.",
      "permissions default",
      {},
      { config: { session: { store: storePath } }, sessionKey, senderIsOwner: true },
    );
    expect(getSessionEntry({ sessionKey, storePath, readConsistency: "latest" })).toEqual(before);
  });
});
