import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { QueuedFollowupReplyBatch } from "../../auto-reply/reply/queue/types.js";
import { createChatSendLateFollowupDisposition } from "./chat-send-late-followup.js";

function createFixture(originatingChannel = "webchat") {
  const info = vi.fn();
  const deliver = vi.fn(async (_batch: { payloads: ReplyPayload[] }) => ({
    kind: "delivered" as const,
  }));
  const disposition = createChatSendLateFollowupDisposition({
    runId: "original-run",
    originatingChannel,
    logGateway: { info } as never,
    deliver,
  });
  const expectDrop = (reason: string, outcome?: string) =>
    expect(info).toHaveBeenCalledWith(
      "webchat late reply disposition",
      expect.objectContaining({ reason, ...(outcome ? { outcome } : {}) }),
    );
  return { expectDrop, deliver, disposition };
}

function batch(runId: string, originatingChannel = "webchat") {
  return {
    kind: "queued-followup" as const,
    completion: { kind: "completed" as const },
    runId,
    originatingChannel,
    payloads: [{ text: runId }],
  };
}

describe("chat.send late queued follow-up disposition", () => {
  it("retains progress and drop warnings without replaying queue acceptance", async () => {
    const { deliver, disposition } = createFixture();
    expect(disposition.deliver.ownsCompletion("webchat")).toBe(false);
    disposition.recordQueued();
    expect(disposition.deliver.ownsCompletion("discord")).toBe(false);
    const retained = [
      { text: "working", mediaUrl: "https://example.test/progress.png" },
      setReplyPayloadMetadata(
        { text: "queue full", isStatusNotice: true },
        { queueAdmissionNotice: true },
      ),
    ];
    const progress = {
      ...batch("followup-run"),
      payloads: [
        setReplyPayloadMetadata(
          { text: "queued", isStatusNotice: true },
          { queueAdmissionNotice: "queued" },
        ),
        setReplyPayloadMetadata(
          { text: "stuck", isStatusNotice: true },
          { queueAdmissionNotice: "stuck" },
        ),
        ...retained,
      ],
      completion: { kind: "progress" as const },
    };
    await disposition.deliver(progress);
    expect(disposition.deliver.ownsCompletion("webchat")).toBe(true);
    await disposition.deliver({
      ...progress,
      payloads: [{ text: "done" }],
      completion: { kind: "completed" },
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        runId: "followup-run",
        clientRunId: "original-run",
        completion: { kind: "completed" },
        payloads: [...retained, { text: "done" }],
      }),
    );
    expect(disposition.deliver.ownsCompletion("webchat")).toBe(false);
  });

  it("revokes pending progress and drops later media at intake when Stop settles the queue", async () => {
    let current: (() => boolean) | undefined;
    const gate = createDeferred<void>();
    const deliver = vi.fn(async (input: { isCurrent: () => boolean }) => {
      current = input.isCurrent;
      await gate.promise;
      return { kind: "delivered" as const };
    });
    const disposition = createChatSendLateFollowupDisposition({
      runId: "source",
      originatingChannel: "webchat",
      logGateway: { info: vi.fn() } as never,
      deliver,
    });
    disposition.recordQueued();
    const progress: QueuedFollowupReplyBatch = {
      ...batch("followup"),
      completion: { kind: "progress", toolResult: true },
      payloads: [{ mediaUrl: "https://example.test/held.png" }],
    };
    const pending = disposition.deliver(progress);
    expect(current?.()).toBe(true);
    disposition.settleStopped();
    expect(current?.()).toBe(false);
    gate.resolve();
    await pending;
    const readMedia = vi.fn(() => progress.payloads);
    await disposition.deliver({
      ...progress,
      get payloads() {
        return readMedia();
      },
    });
    await disposition.deliver(batch("followup"));
    expect(readMedia).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
    expect(() => disposition.deliver.createSourceRetry()).toThrow();
  });

  it("keeps tool summaries out of the WebChat answer and keeps media and prompts", async () => {
    const { deliver, disposition } = createFixture();
    disposition.recordQueued();
    const media = { text: "screenshot (completed)", mediaUrl: "https://example.test/shot.png" };
    const question = { text: "Which branch?", channelData: { askUser: { id: "q-1" } } };
    await disposition.deliver({
      ...batch("followup-run"),
      payloads: [{ text: "run_command (completed): ok" }],
      completion: { kind: "progress", toolResult: true },
    });
    expect(deliver).not.toHaveBeenCalled();
    await disposition.deliver({
      ...batch("followup-run"),
      payloads: [media, question],
      completion: { kind: "progress", toolResult: true },
    });
    await disposition.deliver(batch("followup-run"));
    expect(deliver.mock.calls.map(([call]) => call.payloads)).toEqual([
      [{ mediaUrl: media.mediaUrl }, question],
      [{ mediaUrl: media.mediaUrl }, question, { text: "followup-run" }],
    ]);
  });

  it.each([
    ["discord", "discord", "non-webchat-origin"],
    ["webchat", "discord", "origin-mismatch"],
  ])("records an explicit drop for %s -> %s", async (originatingChannel, batchChannel, reason) => {
    const { expectDrop, deliver, disposition } = createFixture(originatingChannel);
    disposition.recordQueued();
    await disposition.deliver(batch("must not leak", batchChannel));
    expect(deliver).not.toHaveBeenCalled();
    expectDrop(reason, "late-and-dropped");
  });

  it("gives a pending source's only delivery to the retry it hands off to", async () => {
    const { deliver, disposition: source } = createFixture();
    const retry = source.deliver.createSourceRetry();
    source.recordQueued();
    await source.deliver(batch("source-run"));
    await retry(batch("recovery-run"));
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: "recovery-run", clientRunId: "recovery-run" }),
    );
    expect(() => source.deliver.createSourceRetry()).toThrow();
  });

  it("claims delivery before awaiting and records a concurrent duplicate", async () => {
    const { expectDrop, deliver, disposition } = createFixture();
    const delivery = createDeferred<{ kind: "delivered" }>();
    deliver.mockImplementation(() => delivery.promise);
    disposition.recordQueued();
    const first = disposition.deliver(batch("first-followup"));
    await disposition.deliver(batch("duplicate-followup"));
    expect(deliver).toHaveBeenCalledOnce();
    expectDrop("delivery-in-flight");
    delivery.resolve({ kind: "delivered" });
    await first;
  });

  it("settles a failed delivery and rejects every subsequent attempt", async () => {
    const { expectDrop, deliver, disposition } = createFixture();
    deliver.mockRejectedValue(new Error("broadcast failed"));
    disposition.recordQueued();
    await expect(disposition.deliver(batch("failed-followup"))).rejects.toThrow("broadcast failed");
    await disposition.deliver(batch("retry"));
    expectDrop("delivery-failed");
    expectDrop("already-settled");
    expect(deliver).toHaveBeenCalledOnce();
  });
});
