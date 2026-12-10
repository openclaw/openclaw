import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { SessionsListResult } from "./session-utils.types.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

it("serves unchanged sidebar rows while another agent's SQLite read is held", async ({
  signal,
}) => {
  const agentId = "main";
  const otherAgent = "other";
  const key = "agent:main:recent";
  const otherKey = "agent:other:dirty";
  testState.agentsConfig = { ownership: "explicit", entries: { main: {}, other: {} } };
  testState.agentConfig = { systemAgent: { agentId } };
  for (const [owner, sessionKey] of [
    [agentId, key],
    [otherAgent, otherKey],
  ] as const) {
    replaceSessionEntrySync(
      { agentId: owner, sessionKey },
      { sessionId: sessionKey, updatedAt: 1, label: sessionKey },
    );
  }

  const token = "sidebar-readiness-token";
  const gateway = await createGatewaySuiteHarness({
    serverOptions: { bind: "loopback", auth: { mode: "token", token } },
  });
  try {
    await gateway.server.startupSettled;
    const ws = await gateway.openWs();
    await connectOk(ws, { token, scopes: ["operator.read"] });
    const query = {
      source: "sidebar",
      rowMode: "sidebar",
      limit: 200,
      includeGlobal: true,
      includeUnknown: true,
      configuredAgentsOnly: true,
      agentId,
    };
    const warm = await rpcReq<SessionsListResult>(ws, "sessions.list", query, signal);
    expect(warm).toMatchObject({ ok: true, payload: { sessions: [{ key }] } });

    const entered = createDeferred();
    const delayed: Array<() => void> = [];
    const postMessage = Worker.prototype.postMessage;
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args
    ) {
      const request: unknown = args[0];
      if (
        isRecord(request) &&
        isRecord(request.input) &&
        request.input.kind === "session-row-facts" &&
        Array.isArray(request.input.sessionKeys) &&
        request.input.sessionKeys.includes(otherKey)
      ) {
        delayed.push(() => postMessage.apply(this, args));
        entered.resolve();
        return;
      }
      postMessage.apply(this, args);
    });
    let otherRead: Promise<unknown> | undefined;
    try {
      sessionChanges.emit({
        agentId: otherAgent,
        sessionKey: otherKey,
        storePath: resolveOpenClawAgentSqlitePath({ agentId: otherAgent }),
        factsInvalidated: true,
      });
      otherRead = rpcReq(ws, "sessions.describe", { key: otherKey }, signal);
      void otherRead.catch(() => {});
      await withinTest(entered.promise, signal);
      const reply = await rpcReq<SessionsListResult>(ws, "sessions.list", query, 1000);
      expect(reply.ok).toBe(true);
      expect(reply.payload).toEqual({ ...warm.payload, ts: reply.payload?.ts });
    } finally {
      post.mockRestore();
      for (const resume of delayed) {
        resume();
      }
      await otherRead;
    }
  } finally {
    await gateway.close();
  }
});
