import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import * as sendingHook from "../../auto-reply/reply/reply-payload-sending-hook.js";
import { buildInboundReplyPayloadSendingBeforeDeliver } from "./deliver-hooks.js";

describe("buildInboundReplyPayloadSendingBeforeDeliver AsyncLocalStorage binding", () => {
  it("runs inside the inbound AsyncLocalStorage scope even when invoked from another scope", async () => {
    const scope = new AsyncLocalStorage<string>();
    const observedScopes: Array<string | undefined> = [];

    const spy = vi
      .spyOn(sendingHook, "runReplyPayloadSendingHook")
      .mockImplementation(async ({ payload }) => {
        observedScopes.push(scope.getStore());
        return payload;
      });

    try {
      const ctx: MsgContext = {
        Surface: "slack",
        Provider: "slack",
        From: "U123",
        To: "C123",
        SessionKey: "agent:main:slack:channel:c123",
      };

      const beforeDeliver = scope.run("inbound-scope", () =>
        buildInboundReplyPayloadSendingBeforeDeliver(ctx, { runId: "run-1" }),
      );

      await scope.run("foreign-runtime-scope", async () => {
        await beforeDeliver({ text: "hello" }, { kind: "final" });
      });

      expect(observedScopes).toEqual(["inbound-scope"]);
    } finally {
      spy.mockRestore();
    }
  });
});
