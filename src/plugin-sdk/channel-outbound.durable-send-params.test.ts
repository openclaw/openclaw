import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  withContext: vi.fn(),
}));

// mock-isolation: the SDK entry points are the subject; the core send only records its params.
vi.mock("../channels/message/runtime.js", () => ({
  sendDurableMessageBatchCore: mocks.send,
  withDurableMessageSendContextCore: mocks.withContext,
}));

import { sendDurableMessageBatch, withDurableMessageSendContext } from "./channel-outbound.js";

const publicParams = {
  channel: "reef",
  to: "reef:peer",
  payloads: [{ text: "hello" }],
};

function asPluginInput(extra: Record<string, unknown>) {
  return { ...publicParams, ...extra } as unknown as Parameters<typeof sendDurableMessageBatch>[0];
}

describe("durable send entry points keep the transcript echo flag in core", () => {
  beforeEach(() => {
    mocks.send.mockReset().mockResolvedValue({ status: "sent" });
    mocks.withContext.mockReset().mockImplementation(async (_params, run) => await run({}));
  });

  it("drops the core-only idle-deadline flag before a plugin send", async () => {
    await sendDurableMessageBatch(asPluginInput({ preserveIdleDeadline: true }));

    expect(mocks.send).toHaveBeenCalledOnce();
    const forwarded = mocks.send.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("preserveIdleDeadline");
    expect(forwarded).toMatchObject(publicParams);
  });

  it("drops it before a plugin send context", async () => {
    const run = vi.fn(async () => "ran");
    await expect(
      withDurableMessageSendContext(asPluginInput({ preserveIdleDeadline: true }), run),
    ).resolves.toBe("ran");

    expect(run).toHaveBeenCalledOnce();
    const forwarded = mocks.withContext.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("preserveIdleDeadline");
    expect(forwarded).toMatchObject(publicParams);
  });
});
