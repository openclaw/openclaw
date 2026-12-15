import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  expectProofIdle,
  gateway,
  gatewayContext,
  registerProofModelScript,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";

export function testInlineWorkerReply(agent: string, reason: string, revoke = false) {
  it(`does not retain a detached reply when the trusted coordinator ${reason}`, async () => {
    const marker = "PROVENANCE_SOURCE_sendonly";
    const sessionKey = `agent:${agent}:dashboard:sendonly`;
    const coordinatorInputs = new Set<string>();
    const release = Promise.withResolvers<void>();
    let worker: string | undefined;
    let delivered = false;
    let receipt: unknown;
    registerProofModelScript(marker, async ({ prompt, modelInput, result, tools }) => {
      if (!tools.length) {
        return { text: "Send only" };
      }
      if (prompt.includes(`${marker}_TASK`)) {
        delivered = true;
        if (revoke) {
          await release.promise;
        }
        return { text: `${marker}_PRIVATE_RESULT` };
      }
      coordinatorInputs.add(modelInput);
      if (!worker) {
        if (typeof result?.sessionKey !== "string") {
          return { tool: { name: "sessions_create", args: { agentId: "main", asUser: true } } };
        }
        worker = result.sessionKey;
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: worker,
              message: `${marker}_TASK`,
              timeoutSeconds: 0,
              mode: "followup",
            },
          },
        };
      }
      receipt ??= result;
      return { text: "Sent" };
    });
    const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message: `${marker}_START`,
      idempotencyKey: randomUUID(),
    });
    const original = getRuntimeConfig();
    try {
      expect(await waitForProofRun(runId)).toMatchObject({ status: "ok" });
      if (revoke) {
        expect(receipt).toMatchObject({ status: "accepted", delivery: { status: "pending" } });
        const config = structuredClone(original);
        const agentConfig = config.agents!.entries![agent]!;
        agentConfig.tools = { ...agentConfig.tools, deny: ["message", "sessions_history"] };
        setRuntimeConfigSnapshot(config);
        expect(gatewayContext.getRuntimeConfig().agents?.entries?.[agent]?.tools?.deny).toContain(
          "sessions_history",
        );
      } else {
        expect(receipt).toMatchObject({
          status: "accepted",
          delivery: { status: "skipped" },
          replyWait: { status: "unavailable", reason: expect.stringContaining("inline") },
        });
      }
      release.resolve();
      await expectProofIdle();
      expect(delivered).toBe(true);
    } finally {
      release.resolve();
      if (revoke) {
        setRuntimeConfigSnapshot(original);
      }
    }
    expect([...coordinatorInputs].every((text) => text.includes(`${marker}_START`))).toBe(true);
  }, 60_000);
}
