import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  expectProofIdle,
  gateway,
  registerProofModelScript,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";

export function testInlineWorkerReply(agent: string, reason: string) {
  it(`does not retain a detached reply when the trusted coordinator ${reason}`, async () => {
    const marker = "PROVENANCE_SOURCE_sendonly";
    const sessionKey = `agent:${agent}:dashboard:sendonly`;
    const coordinatorInputs = new Set<string>();
    let worker: string | undefined;
    let delivered = false;
    let receipt: unknown;
    registerProofModelScript(marker, ({ prompt, modelInput, result, tools }) => {
      if (!tools.length) {
        return { text: "Send only" };
      }
      if (prompt.includes(`${marker}_TASK`)) {
        delivered = true;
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
    expect(await waitForProofRun(runId)).toMatchObject({ status: "ok" });
    await expectProofIdle();
    expect(delivered).toBe(true);
    expect(receipt).toMatchObject({
      status: "accepted",
      delivery: { status: "skipped" },
      replyWait: { status: "unavailable", reason: expect.stringContaining("inline") },
    });
    expect([...coordinatorInputs].every((text) => text.includes(`${marker}_START`))).toBe(true);
  }, 60_000);
}
