import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import {
  SR01_KEY,
  sr01BindAppend,
  sr01CallId,
  sr01Read,
  sr01ReturnContinuation,
  sr01ToolReturn,
  type SR01Bus,
} from "../../../src/infra/sqlite-append-witness.js";
import { armStorageWriterSink } from "./writer-witness-sink.js";

it.each(["host-only", "sink-error", "overflow"] as const)(
  "retains no complete writer attribution for %s",
  async (mode) => {
    const dir = await mkdtemp(path.join(tmpdir(), "sr01-"));
    const file = await open(path.join(dir, "synthetic.jsonl"), "wx+", 0o600);
    try {
      const st = await file.stat({ bigint: true });
      const plan = {
        attempt: "F",
        session: "S",
        call: "call_fixture|fc_item_1",
        account: "default",
        room: "room",
        nonce: "privateNonce",
        mainFile: "123456789:1",
      };
      const signal = AbortSignal.timeout(5000);
      const cap = await armStorageWriterSink({
        plan,
        file,
        sink: { dev: String(st.dev), ino: String(st.ino) },
        signal,
      });
      const value = getEnvironmentData(SR01_KEY) as SR01Bus;
      const msg = {
        role: "toolResult",
        toolName: "message",
        isError: false,
        toolCallId: plan.call,
        __openclaw: { runId: "actual-run" },
        details: {
          message: {
            direction: "outbound",
            accountId: "default",
            id: randomUUID(),
            text: plan.nonce,
            conversation: { kind: "channel", id: "room" },
          },
        },
      };
      try {
        sr01ToolReturn({ ...msg, toolCallId: "call_fixture|fc_item_2" }, () => ({
          session: "S",
          run: "actual-run",
        }));
        expect(sr01Read(value, 1)).toBeUndefined();
        sr01ToolReturn(msg, () => ({ session: "S", run: "actual-run" }));
        expect(sr01ReturnContinuation({ ...msg }, "actual-run")).toBeUndefined();
        const wire = JSON.stringify(msg);
        const end = sr01ReturnContinuation(
          msg,
          "actual-run",
        )?.(() => {
          const envelope = { type: "message", id: "E" };
          expect(
            sr01BindAppend(
              "S",
              envelope,
              { ...msg, toolCallId: "call_fixture|fc_item_2" },
              randomUUID(),
              wire,
            ),
          ).toBeUndefined();
          expect(
            sr01BindAppend(
              "S",
              envelope,
              { ...msg, details: { message: { ...msg.details.message, id: randomUUID() } } },
              randomUUID(),
              wire,
            ),
          ).toBeUndefined();
          expect(
            sr01BindAppend(
              "S",
              envelope,
              msg,
              randomUUID(),
              JSON.stringify({ ...msg, content: [] }),
            ),
          ).toBeUndefined();
          return sr01BindAppend("S", envelope, msg, randomUUID(), wire);
        });
        expect(end).toBeTypeOf("function");
        if (mode === "sink-error")
          vi.spyOn(file, "write").mockRejectedValue(new Error("private error text"));
        for (let i = 0; i < (mode === "overflow" ? 150 : 1); i++) end?.("unknown");
        expect(cap.readiness()).toEqual([]);
      } finally {
        const done = await cap.finish();
        expect(await done.settledIO).toBe(false);
        expect(done.transportComplete).toBe(false);
      }
      const data = JSON.stringify(sr01Read(value, 1));
      expect(data).not.toContain(plan.nonce);
      expect(data).not.toContain("private error text");
      expect(sr01Read(value, 1)).toMatchObject({ kind: "tool-return", call: plan.call });
      expect(sr01Read(value, 2)).toMatchObject({
        kind: "host-bind",
        call: plan.call,
        run: "actual-run",
        returnDigest: sr01Read(value, 1)?.digest,
        appendDigest: sr01Read(value, 1)?.expectedAppendDigest,
      });
    } finally {
      vi.restoreAllMocks();
      await file.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("bounds the entire raw Responses pairing without normalizing either component", () => {
  const full = "call_" + "a".repeat(59) + "|fc_" + "b".repeat(61);
  expect(sr01CallId(full)).toBe(true);
  expect(sr01CallId("call_mock_message")).toBe(true);
  for (const invalid of [
    full + "b",
    "call_a|",
    "call_a|fc_one|fc_two",
    "call_a|fc_one ",
    " call_a|fc_one",
  ])
    expect(sr01CallId(invalid)).toBe(false);
});
