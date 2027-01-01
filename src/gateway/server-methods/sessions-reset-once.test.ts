import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { performGatewaySessionReset } from "../session-reset-service.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "../session-utils-store.js";

afterEach(() => resetPluginRuntimeStateForTest());

it("clears a chat once per reset request", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    const cfg = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    await state.writeConfig(cfg);
    await captureRuntimeConfigAsyncReader()();
    const sessionKey = "agent:main:reset-once";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: "reset-once", updatedAt: 1, lifecycleRevision: "before-reset" },
    );
    const revisionAfter = async (requestId: string) => {
      const result = await performGatewaySessionReset({
        key: sessionKey,
        requestId,
        agentId: "main",
        reason: "reset",
        commandSource: "test",
        operatorRoleActor: { kind: "system" },
        workerPlacementContext: {},
      });
      expect(result).toMatchObject({ ok: true });
      const { entry } = await loadGatewaySessionEntryReadOnlyAsync(
        sessionKey,
        { agentId: "main" },
        cfg,
      );
      return entry?.lifecycleRevision;
    };
    const first = await revisionAfter("first");
    expect(first).not.toBe("before-reset");
    expect(await revisionAfter("first")).toBe(first);
    const second = await revisionAfter("second");
    expect(second).not.toBe(first);
    expect(await revisionAfter("first")).toBe(second);
    const spaced = await revisionAfter("first ");
    expect(spaced).not.toBe(second);
    expect(await revisionAfter("first ")).toBe(spaced);
    const long = await revisionAfter("long".repeat(4_000));
    expect(long).not.toBe(spaced);
    expect(await revisionAfter("long".repeat(4_000))).toBe(long);
  });
});
