import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { expectCollected } from "../../test-utils/retention.js";
import {
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "../agent-tools.before-tool-call.js";
import { getBeforeToolCallHookContext } from "../before-tool-call-metadata.js";
import { admissionFixture, bindTool, testTool } from "./host-capability.shard.test-support.js";

it("collects closed harness hosts while tool metadata markers stay reachable", async () => {
  const { admittedAttempt, closeAdmissions } = admissionFixture();
  const markers = new Set<symbol>();
  const references: WeakRef<object>[] = [];

  async function completeTurn(session: number, turn: number) {
    const sessionId = `retention-${session}`;
    const { attempt, admission } = await admittedAttempt(`${sessionId}-${turn}`, {
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      config: { tools: { loopDetection: { enabled: true } } },
    });
    const { tool, execute } = testTool();
    const { bound, host } = bindTool(attempt, { ...tool, name: "retention_probe" });
    try {
      const rebuilt = rewrapToolWithBeforeToolCallHook(bound);
      const projected = wrapToolWithBeforeToolCallHook(bound, getBeforeToolCallHookContext(bound));
      for (const view of [bound, rebuilt, projected]) {
        const marker: unknown = Object.getOwnPropertyDescriptor(
          view,
          Symbol.for("openclaw.beforeToolCallWrapped"),
        )?.value;
        assert.ok(typeof marker === "symbol");
        markers.add(marker);
      }
      const config = getBeforeToolCallHookContext(rebuilt)?.config;
      assert.ok(config);
      assert.notEqual(config, attempt.config);
      references.push(new WeakRef(host.capabilities), new WeakRef(config));

      host.close();
      const closed = rewrapToolWithBeforeToolCallHook(rebuilt, { runId: "another-turn" });
      await expect(closed.execute("closed", {})).rejects.toThrow("no longer active");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      host.close();
      admission.close();
    }
  }

  try {
    for (let session = 0; session < 4; session++) {
      for (let turn = 0; turn < 3; turn++) {
        await completeTurn(session, turn);
      }
    }
    await expectCollected(...references);
    expect(markers.size).toBeGreaterThanOrEqual(24);
  } finally {
    closeAdmissions();
  }
});
