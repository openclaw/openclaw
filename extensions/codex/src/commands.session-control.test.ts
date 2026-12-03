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

  it.each([false, true])(
    "requires admin authority for full permissions (admin: %s)",
    async (admin) => {
      const sessionKey = "agent:main:test:permissions-yolo";
      const storePath = path.join(tempDir, "permission-sessions.json");
      await seedSession(storePath, sessionKey, { sessionRoot: tempDir });

      const before = getSessionEntry({ sessionKey, storePath, readConsistency: "latest" });
      const setPermissionModeV1 = vi.fn(async () => {});
      await expectCommand(
        admin
          ? "Codex permissions set to full access."
          : "Full Codex permissions require operator.admin. Choose Admin in the permission picker in the OpenClaw app, or use an admin-authenticated CLI.",
        "permissions yolo",
        {},
        {
          config: { session: { store: storePath } },
          sessionKey,
          senderIsOwner: !admin,
          gatewayClientScopes: [admin ? "operator.admin" : "operator.write"],
          runtimeContext: { setPermissionModeV1 },
        },
      );
      const after = getSessionEntry({ sessionKey, storePath, readConsistency: "latest" });
      expect(setPermissionModeV1).toHaveBeenCalledTimes(admin ? 1 : 0);
      if (admin) {
        expect(setPermissionModeV1).toHaveBeenCalledWith({
          permissionMode: "full",
        });
      }
      expect(after?.permissionMode).toBeUndefined();
      expect(after?.sessionRoot).toBe(tempDir);
      if (!admin) {
        expect(after).toEqual(before);
      }
    },
  );
});
