import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getMatrixRuntime } from "../runtime.js";
import { installMatrixTestRuntime, resetMatrixTestStores } from "../test-runtime.js";
import {
  cleanupMatrixDeliveryPlans,
  createMatrixPlannedEvents,
  loadMatrixDeliveryPlan,
  persistMatrixDeliveryPlan,
  reconcileMatrixUnknownSend,
  resolveMatrixDurableDeliveryIdentity,
} from "./delivery-plan.js";
function dispatch(roomId: string, transactionId: string, version = "v3") {
  return {
    roomId,
    eventType: "m.room.message" as const,
    transactionId,
    requestPath: `/_matrix/client/${version}/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${transactionId}`,
  };
}

const client = {
  getTransactionScopeId: vi.fn(async () => "scope-1"),
  getMessageWireEventType: vi.fn(async () => "m.room.message" as const),
  sendMessage: vi.fn(
    async (
      roomId: string,
      _content: unknown,
      transactionId?: string,
      beforeWireDispatch?: (wire: ReturnType<typeof dispatch>) => Promise<void>,
    ) => {
      const resolvedTransactionId = transactionId ?? "missing";
      await beforeWireDispatch?.(dispatch(roomId, resolvedTransactionId));
      return `$${resolvedTransactionId}`;
    },
  ),
};

vi.mock("./send/client.js", () => ({
  withResolvedMatrixSendClient: async (
    _opts: unknown,
    run: (resolved: typeof client) => Promise<unknown>,
  ) => await run(client),
}));

vi.mock("./send/targets.js", () => ({
  resolveMatrixRoomId: vi.fn(async () => "!room:example.org"),
}));

let stateDir = "";

function identity(queueId = "queue-1", partIndex = 0, partCount = 1) {
  const resolved = resolveMatrixDurableDeliveryIdentity({ queueId, partIndex, partCount });
  if (!resolved) {
    throw new Error("expected durable Matrix identity");
  }
  return resolved;
}

function events(deliveryIdentity = identity(), body = "durable hello") {
  return createMatrixPlannedEvents({
    identity: deliveryIdentity,
    events: [
      {
        receiptKind: "text",
        content: { msgtype: "m.text", body },
      },
    ],
  });
}

function stagedTransactionId(deliveryIdentity: ReturnType<typeof identity>, eventIndex: number) {
  const digest = createHash("sha256")
    .update(deliveryIdentity.queueId)
    .update("\0")
    .update(String(deliveryIdentity.partIndex))
    .update("\0")
    .update(String(eventIndex))
    .update("\0missing-attachment")
    .digest("base64url");
  return `oc_${digest}`;
}

function planTarget(deliveryIdentity = identity()) {
  return {
    identity: deliveryIdentity,
    accountId: "default",
    roomId: "!room:example.org",
    transactionScopeId: "scope-1",
    wireEventType: "m.room.message" as const,
  };
}

function persistEvents(
  plannedEvents: ReadonlyArray<ReturnType<typeof events>[number]>,
  target = planTarget(),
  partialDelivery?: "missing-attachment",
) {
  const transactionId = plannedEvents[0]!.transactionId;
  return persistMatrixDeliveryPlan({
    ...target,
    events: plannedEvents,
    dispatch: dispatch(target.roomId, transactionId),
    ...(partialDelivery ? { partialDelivery } : {}),
  });
}

async function persist(
  params: {
    queueId?: string;
    partIndex?: number;
    partCount?: number;
    scope?: string;
    body?: string;
    bodies?: string[];
    partialDelivery?: "missing-attachment";
    receiptKind?: "text" | "media" | "voice";
  } = {},
) {
  const deliveryIdentity = identity(params.queueId, params.partIndex, params.partCount);
  const plannedEvents = createMatrixPlannedEvents({
    identity: deliveryIdentity,
    events: (params.bodies ?? [params.body ?? "durable hello"]).map((body) => ({
      receiptKind: params.receiptKind ?? ("text" as const),
      content: { msgtype: "m.text", body },
    })),
  });
  if (params.partialDelivery) {
    plannedEvents.forEach((event, index) => {
      event.transactionId = stagedTransactionId(deliveryIdentity, index);
    });
  }
  const { plan } = await persistEvents(
    plannedEvents,
    {
      ...planTarget(deliveryIdentity),
      transactionScopeId: params.scope ?? "scope-1",
    },
    params.partialDelivery,
  );
  return plan;
}

function reconciliationContext(queueId = "queue-1", partCount = 1) {
  return {
    cfg: {},
    queueId,
    channel: "matrix",
    to: "room:!room:example.org",
    accountId: "default",
    enqueuedAt: 1,
    payloads: [
      {
        text: "durable hello",
        ...(partCount > 1
          ? {
              mediaUrls: Array.from(
                { length: partCount },
                (_, index) => `https://example.org/${index}.pdf`,
              ),
            }
          : {}),
      },
    ],
    retryCount: 0,
  } as const;
}

function deliveryPlanStore() {
  return getMatrixRuntime().state.openBlobStore<Record<string, never>>({
    namespace: "outbound-delivery-plans",
    maxEntries: 10_000,
    maxBytesPerEntry: 8 * 1024 * 1024,
    maxBytesPerNamespace: 256 * 1024 * 1024,
    overflowPolicy: "reject-new",
    defaultTtlMs: 24 * 60 * 60 * 1000,
  });
}

async function replaceStoredPlan(queueId: string, bytes: Uint8Array) {
  await deliveryPlanStore().register(
    `${createHash("sha256").update(queueId).digest("hex")}.0`,
    bytes,
    {},
  );
}

async function seedPlan(plan: Awaited<ReturnType<typeof persist>>) {
  await deliveryPlanStore().register(
    `${createHash("sha256").update(plan.queueId).digest("hex")}.${plan.partIndex}`,
    new TextEncoder().encode(JSON.stringify(plan)),
    {},
  );
  return plan;
}

function expectUnresolved(queueId: string, error: string, retryable = false) {
  return expect(reconcileMatrixUnknownSend(reconciliationContext(queueId))).resolves.toMatchObject({
    status: "unresolved",
    retryable,
    error: expect.stringContaining(error),
  });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-matrix-plan-"));
  installMatrixTestRuntime({ stateDir });
  client.getTransactionScopeId.mockReset().mockResolvedValue("scope-1");
  client.getMessageWireEventType.mockReset().mockResolvedValue("m.room.message");
  client.sendMessage.mockClear();
});

afterEach(async () => {
  await resetMatrixTestStores();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

it("persists one exact plan and rejects a different plan for the same queue part", async () => {
  const plan = await persist();
  const deliveryIdentity = identity();
  expect(plan.events[0]).toMatchObject({
    receiptKind: "text",
    content: { msgtype: "m.text", body: "durable hello" },
  });
  expect(plan.events[0]?.transactionId).toMatch(/^oc_/);
  await expect(loadMatrixDeliveryPlan(planTarget(deliveryIdentity))).resolves.toEqual(plan);

  const changedEvents = events(deliveryIdentity, "changed");
  await expect(persistEvents(changedEvents, planTarget(deliveryIdentity))).rejects.toThrow(
    "no longer matches the prepared event batch",
  );
});

it.each([{ queueId: "different-queue" }, { partIndex: 1 }])(
  "rejects a stored plan whose identity differs from its lookup key: %j",
  async (changedIdentity) => {
    const plan = await persist({ partCount: 2 });
    await replaceStoredPlan(
      plan.queueId,
      new TextEncoder().encode(JSON.stringify({ ...plan, ...changedIdentity })),
    );
    await expect(loadMatrixDeliveryPlan(planTarget(identity("queue-1", 0, 2)))).rejects.toThrow(
      "Matrix durable delivery plan",
    );
  },
);

it("fails closed when a persisted plan contains invalid UTF-8", async () => {
  const queueId = "queue-invalid-utf8";
  const deliveryIdentity = identity(queueId);
  const plan = await persist({ queueId });
  const json = JSON.stringify(plan);
  const markerOffset = json.indexOf("durable hello");
  if (markerOffset < 0) {
    throw new Error("expected test plan body marker");
  }
  const invalidByteOffset = markerOffset + "durable".length;
  const bytes = Buffer.concat([
    Buffer.from(json.slice(0, invalidByteOffset)),
    Buffer.from([0xff]),
    Buffer.from(json.slice(invalidByteOffset)),
  ]);

  await replaceStoredPlan(queueId, bytes);
  await expectUnresolved(queueId, "invalid JSON");
  expect(client.sendMessage).not.toHaveBeenCalled();
  await expect(loadMatrixDeliveryPlan(planTarget(deliveryIdentity))).resolves.toBeNull();
});

it("preserves the unknown-error fallback for non-error send failures", async () => {
  await persist();
  client.sendMessage.mockRejectedValueOnce({ code: "M_UNKNOWN" });

  await expect(reconcileMatrixUnknownSend(reconciliationContext())).resolves.toMatchObject({
    status: "unresolved",
    error: "unknown error",
    retryable: true,
  });
});

it.each([false, true])(
  "preserves ordered typed receipt parts and the final event identity (duplicate ID: %s)",
  async (duplicateId) => {
    const deliveryIdentity = identity("queue-multi-event");
    const relation = {
      rel_type: "m.thread" as const,
      event_id: "$thread",
      "m.in_reply_to": { event_id: "$reply" },
    };
    const plannedEvents = createMatrixPlannedEvents({
      identity: deliveryIdentity,
      events: [
        {
          receiptKind: "media",
          content: { msgtype: "m.image", body: "caption", "m.relates_to": relation },
        },
        {
          receiptKind: "text",
          content: { msgtype: "m.text", body: "follow-up", "m.relates_to": relation },
        },
      ],
    });
    await persistEvents(plannedEvents, planTarget(deliveryIdentity));
    client.sendMessage
      .mockResolvedValueOnce("$media-event")
      .mockResolvedValueOnce(duplicateId ? "$media-event" : "$text-event");
    const messageIds = duplicateId ? ["$media-event"] : ["$media-event", "$text-event"];

    await expect(
      reconcileMatrixUnknownSend({
        ...reconciliationContext("queue-multi-event"),
        effectiveReplyToId: "$reply",
        threadId: "$thread",
      }),
    ).resolves.toMatchObject({
      status: "sent",
      messageId: messageIds.at(-1),
      receipt: {
        primaryPlatformMessageId: "$media-event",
        platformMessageIds: messageIds,
        replyToId: "$reply",
        threadId: "$thread",
        parts: messageIds.map((platformMessageId, index) => ({
          platformMessageId,
          kind: index === 0 ? "media" : "text",
          index,
          replyToId: "$reply",
          threadId: "$thread",
        })),
      },
    });
  },
);

it("fails closed without provider I/O when any expected part plan is missing", async () => {
  const incompleteIdentity = identity("queue-incomplete", 0, 2);
  await persist({ queueId: "queue-incomplete", partIndex: 0, partCount: 2 });

  await expectUnresolved("queue-incomplete", "incomplete event plan");
  expect(client.sendMessage).not.toHaveBeenCalled();
  await expect(loadMatrixDeliveryPlan(planTarget(incompleteIdentity))).resolves.toBeNull();
});

it("replays a terminal missing-attachment fallback without the unattempted parts", async () => {
  const plan = await seedPlan(
    await persist({
      queueId: "queue-terminal-fallback",
      partIndex: 0,
      partCount: 2,
      bodies: ["a".repeat(80), "b".repeat(80), "[File not found.]"],
      partialDelivery: "missing-attachment",
    }),
  );

  const result = await reconcileMatrixUnknownSend(
    reconciliationContext("queue-terminal-fallback", 2),
  );
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(result.status === "unresolved" ? result.error : "").toContain(
    "attachment was not delivered",
  );
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
    plan.events.map((event) => event.transactionId),
  );
  for (const event of plan.events) {
    expect(result.status === "unresolved" ? result.error : "").toContain(`$${event.transactionId}`);
  }
});

it("does not write a partial-delivery plan in this build", async () => {
  const plan = await persist({
    queueId: "queue-writer-held",
    partIndex: 0,
    partCount: 2,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });

  expect(plan.partialDelivery).toBe("missing-attachment");
  expect(plan.events).toHaveLength(2);
  await expect(
    loadMatrixDeliveryPlan(planTarget(identity("queue-writer-held", 0, 2))),
  ).resolves.toBeNull();
});

it("replays a stored partial plan with later working parts and settles partial", async () => {
  const fallback = await seedPlan(
    await persist({
      queueId: "queue-mixed-fallback",
      partIndex: 0,
      partCount: 2,
      bodies: ["answer", "[File not found.]"],
      partialDelivery: "missing-attachment",
    }),
  );
  const working = await persist({
    queueId: "queue-mixed-fallback",
    partIndex: 1,
    partCount: 2,
    body: "report.pdf",
    receiptKind: "media",
  });

  const loaded = await loadMatrixDeliveryPlan(planTarget(identity("queue-mixed-fallback", 0, 2)));
  expect(loaded).toEqual(fallback);
  const result = await reconcileMatrixUnknownSend(reconciliationContext("queue-mixed-fallback", 2));
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual([
    ...fallback.events.map((event) => event.transactionId),
    ...working.events.map((event) => event.transactionId),
  ]);
  for (const event of [...fallback.events, ...working.events]) {
    expect(result.status === "unresolved" ? result.error : "").toContain(`$${event.transactionId}`);
  }
});

it("loads a stored partial plan without rewriting it", async () => {
  const plan = await persist({
    queueId: "queue-reader-no-write",
    partIndex: 0,
    partCount: 1,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });
  await seedPlan(plan);
  const key = `${createHash("sha256").update(plan.queueId).digest("hex")}.0`;
  const before = await deliveryPlanStore().lookup(key);

  await expect(
    loadMatrixDeliveryPlan(planTarget(identity("queue-reader-no-write", 0, 1))),
  ).resolves.toEqual(plan);
  const after = await deliveryPlanStore().lookup(key);
  expect(after?.bytes).toEqual(before?.bytes);
});

it("replays a partial prefix after a later part falls back", async () => {
  const first = await persist({
    queueId: "queue-middle-fallback",
    partIndex: 0,
    partCount: 3,
    body: "first attachment caption",
    receiptKind: "media",
  });
  const fallback = await seedPlan(
    await persist({
      queueId: "queue-middle-fallback",
      partIndex: 1,
      partCount: 3,
      bodies: ["answer", "[File not found.]"],
      partialDelivery: "missing-attachment",
    }),
  );

  const result = await reconcileMatrixUnknownSend(
    reconciliationContext("queue-middle-fallback", 3),
  );
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual([
    ...first.events.map((event) => event.transactionId),
    ...fallback.events.map((event) => event.transactionId),
  ]);
});

it("fails closed on a draft event-level partial marker", async () => {
  const plan = await persist({
    queueId: "queue-draft-marker",
    partIndex: 0,
    partCount: 1,
    bodies: ["answer"],
    partialDelivery: "missing-attachment",
  });
  const draft = {
    ...plan,
    partialDelivery: undefined,
    events: plan.events.map((event) =>
      Object.assign({}, event, { partialDelivery: "missing-attachment" }),
    ),
  };
  await replaceStoredPlan("queue-draft-marker", new TextEncoder().encode(JSON.stringify(draft)));

  await expectUnresolved("queue-draft-marker", "plan is invalid");
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("fails closed when stored part counts disagree", async () => {
  await seedPlan(
    await persist({
      queueId: "queue-count-mismatch",
      partIndex: 0,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );
  await persist({ queueId: "queue-count-mismatch", partIndex: 1, partCount: 3 });

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-count-mismatch", 3)),
  ).resolves.toMatchObject({
    status: "unresolved",
    error: expect.stringContaining("incomplete event plan"),
  });
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("rejects a shortened part count without a terminal fallback", async () => {
  const plan = await persist({ queueId: "queue-shrunk", partIndex: 0, partCount: 1 });
  await expect(loadMatrixDeliveryPlan(planTarget(identity("queue-shrunk", 0, 2)))).rejects.toThrow(
    "no longer matches the active delivery target",
  );
  await expect(
    persistEvents(plan.events, planTarget(identity("queue-shrunk", 0, 2))),
  ).rejects.toThrow("no longer matches the active delivery target");
});

it("fails closed when the stored part count differs from the attachment count", async () => {
  await persist({
    queueId: "queue-short-recovery",
    partIndex: 0,
    partCount: 1,
    receiptKind: "media",
  });
  await persist({
    queueId: "queue-long-recovery",
    partIndex: 0,
    partCount: 2,
    receiptKind: "media",
  });
  await persist({
    queueId: "queue-long-recovery",
    partIndex: 1,
    partCount: 2,
    receiptKind: "media",
  });
  await seedPlan(
    await persist({
      queueId: "queue-partial-count-mismatch",
      partIndex: 0,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );

  for (const [queueId, mediaUrls] of [
    ["queue-short-recovery", ["https://example.org/a.pdf", "https://example.org/b.pdf"]],
    ["queue-long-recovery", ["https://example.org/a.pdf"]],
    ["queue-partial-count-mismatch", ["https://example.org/a.pdf"]],
  ] as const) {
    await expect(
      reconcileMatrixUnknownSend({
        ...reconciliationContext(queueId),
        payloads: [{ text: "caption", mediaUrls: [...mediaUrls] }],
      }),
    ).resolves.toMatchObject({
      status: "unresolved",
      retryable: false,
      error: expect.stringContaining("incomplete event plan"),
    });
  }
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("fails closed when an attachment part contains no media event", async () => {
  await persist({ queueId: "queue-text-attachment", partIndex: 0, partCount: 2, body: "caption" });
  await persist({
    queueId: "queue-text-attachment",
    partIndex: 1,
    partCount: 2,
    body: "report.pdf",
    receiptKind: "media",
  });

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-text-attachment", 2)),
  ).resolves.toMatchObject({ status: "unresolved", retryable: false });
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("fails closed when a missing-attachment plan is not a stored prefix", async () => {
  await seedPlan(
    await persist({
      queueId: "queue-orphan-fallback",
      partIndex: 1,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-orphan-fallback", 2)),
  ).resolves.toMatchObject({
    status: "unresolved",
    error: expect.stringContaining("incomplete event plan"),
  });
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("replays a one-part stored partial plan and settles partial", async () => {
  const plan = await seedPlan(
    await persist({
      queueId: "queue-one-part-fallback",
      partIndex: 0,
      partCount: 1,
      bodies: ["answer", "[File not found.]"],
      partialDelivery: "missing-attachment",
    }),
  );

  const result = await reconcileMatrixUnknownSend({
    ...reconciliationContext("queue-one-part-fallback"),
    payloads: [{ text: "answer", mediaUrls: ["https://example.org/missing.pdf"] }],
  });
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
    plan.events.map((event) => event.transactionId),
  );
});

it("fails closed for partial text-only payloads and replays complete ordinary multipart text", async () => {
  await seedPlan(
    await persist({
      queueId: "queue-text-partial-prefix",
      partIndex: 0,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );
  await seedPlan(
    await persist({
      queueId: "queue-text-partial-one",
      partIndex: 0,
      partCount: 1,
      partialDelivery: "missing-attachment",
    }),
  );
  const first = await persist({
    queueId: "queue-text-two-parts",
    partIndex: 0,
    partCount: 2,
    body: "first chunk",
  });
  const second = await persist({
    queueId: "queue-text-two-parts",
    partIndex: 1,
    partCount: 2,
    body: "second chunk",
  });

  for (const queueId of ["queue-text-partial-prefix", "queue-text-partial-one"]) {
    await expectUnresolved(queueId, "incomplete event plan");
  }
  expect(client.sendMessage).not.toHaveBeenCalled();

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-text-two-parts")),
  ).resolves.toMatchObject({
    status: "sent",
    messageId: `$${second.events[0]!.transactionId}`,
  });
  expect(client.sendMessage.mock.calls.map((call) => call[1])).toEqual([
    first.events[0]!.content,
    second.events[0]!.content,
  ]);
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual([
    first.events[0]!.transactionId,
    second.events[0]!.transactionId,
  ]);
});

it("replays a staged partial plan stored with a different key order", async () => {
  const plan = await persist({
    queueId: "queue-reordered-fallback",
    partIndex: 0,
    partCount: 2,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });
  const reordered = {
    ...Object.fromEntries(Object.entries(plan).toReversed()),
    events: plan.events.map((event) => Object.fromEntries(Object.entries(event).toReversed())),
  };
  await replaceStoredPlan(plan.queueId, new TextEncoder().encode(JSON.stringify(reordered)));

  const result = await reconcileMatrixUnknownSend(
    reconciliationContext("queue-reordered-fallback", 2),
  );
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(result.status === "unresolved" ? result.error : "").toContain(
    "attachment was not delivered",
  );
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
    plan.events.map((event) => event.transactionId),
  );
});

it("fails closed when a staged partial plan replay selects a different endpoint", async () => {
  await seedPlan(
    await persist({
      queueId: "queue-partial-route",
      partIndex: 0,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );
  client.sendMessage.mockImplementationOnce(
    async (roomId, _content, transactionId, beforeWireDispatch) => {
      await beforeWireDispatch?.(dispatch(roomId, transactionId ?? "missing", "v4"));
      return "$must-not-send";
    },
  );

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-partial-route", 2)),
  ).resolves.toMatchObject({
    status: "unresolved",
    retryable: false,
    error: expect.stringContaining("no longer matches the prepared event batch"),
  });
});

it("accepts a stored ordinary plan with a different key order", async () => {
  const plan = await persist({ queueId: "queue-reordered" });
  const reordered = Object.fromEntries(Object.entries(plan).toReversed());
  await replaceStoredPlan(plan.queueId, new TextEncoder().encode(JSON.stringify(reordered)));

  await expect(
    persistEvents(plan.events, planTarget(identity("queue-reordered"))),
  ).resolves.toEqual({ plan });
});

it("fails closed when a stored partial prefix has a gap", async () => {
  await seedPlan(
    await persist({
      queueId: "queue-gap-fallback",
      partIndex: 0,
      partCount: 3,
      partialDelivery: "missing-attachment",
    }),
  );
  await persist({
    queueId: "queue-gap-fallback",
    partIndex: 2,
    partCount: 3,
    body: "report.pdf",
    receiptKind: "media",
  });

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-gap-fallback", 3)),
  ).resolves.toMatchObject({
    status: "unresolved",
    retryable: false,
    error: expect.stringContaining("incomplete event plan"),
  });
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("fails closed when a stored part is duplicated under another key", async () => {
  const plan = await seedPlan(
    await persist({
      queueId: "queue-duplicate-fallback",
      partIndex: 0,
      partCount: 2,
      partialDelivery: "missing-attachment",
    }),
  );
  await deliveryPlanStore().register(
    `${createHash("sha256").update(plan.queueId).digest("hex")}.1`,
    new TextEncoder().encode(JSON.stringify(plan)),
    {},
  );

  await expect(
    reconcileMatrixUnknownSend(reconciliationContext("queue-duplicate-fallback", 2)),
  ).resolves.toMatchObject({
    status: "unresolved",
    retryable: false,
    error: expect.stringContaining("plan key is invalid"),
  });
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("fails closed when the SDK selects a different Matrix endpoint path", async () => {
  await persist({ queueId: "queue-route" });
  client.sendMessage.mockImplementationOnce(
    async (roomId, _content, transactionId, beforeWireDispatch) => {
      await beforeWireDispatch?.(dispatch(roomId, transactionId ?? "missing", "v4"));
      return "$must-not-send";
    },
  );

  await expectUnresolved("queue-route", "no longer matches the prepared event batch");
});

it.each(["scope-1", "old-scope"])(
  "reconciles 129 parts and cleans only their queue after a sent or terminal result (scope: %s)",
  async (scope) => {
    const partCount = 129;
    const plans: Array<Awaited<ReturnType<typeof persist>>> = [];
    for (let partIndex = partCount - 1; partIndex >= 0; partIndex -= 1) {
      plans.unshift(
        await persist({
          queueId: "queue-many",
          partIndex,
          partCount,
          scope,
          body: `part ${partIndex}`,
          receiptKind: "media",
        }),
      );
    }
    await persist({ queueId: "queue-keep" });

    const result = await reconcileMatrixUnknownSend(reconciliationContext("queue-many", partCount));
    if (scope === "scope-1") {
      const messageIds = plans.map((plan) => `$${plan.events[0]!.transactionId}`);
      expect(result).toMatchObject({
        status: "sent",
        messageId: messageIds.at(-1),
        receipt: {
          primaryPlatformMessageId: messageIds[0],
          platformMessageIds: messageIds,
          parts: messageIds.map((platformMessageId, index) => ({
            platformMessageId,
            kind: "media",
            index,
          })),
        },
      });
      expect(client.sendMessage.mock.calls.map((call) => call.slice(0, 3))).toEqual(
        plans.map((plan) => [plan.roomId, plan.events[0]!.content, plan.events[0]!.transactionId]),
      );
      await cleanupMatrixDeliveryPlans({ queueId: "queue-many" });
    } else {
      expect(result).toMatchObject({
        status: "unresolved",
        retryable: false,
        error: expect.stringContaining("no longer matches the active delivery target"),
      });
      expect(client.sendMessage).not.toHaveBeenCalled();
    }

    for (const plan of plans) {
      await expect(loadMatrixDeliveryPlan({ ...plan, identity: plan })).resolves.toBeNull();
    }
    await expect(
      loadMatrixDeliveryPlan(planTarget(identity("queue-keep"))),
    ).resolves.not.toBeNull();
  },
);

it.each([false, true])(
  "preserves blank queue handling with a populated store: %s",
  async (populated) => {
    if (populated) {
      await persist({ queueId: "queue-keep" });
      await expect(cleanupMatrixDeliveryPlans({ queueId: " " })).rejects.toThrow(
        "requires a queue id",
      );
    } else {
      await expect(cleanupMatrixDeliveryPlans({ queueId: " " })).resolves.toBeUndefined();
    }

    await expectUnresolved(
      " ",
      populated ? "requires a queue id" : "no persisted event plan",
      populated,
    );
    expect(client.sendMessage).not.toHaveBeenCalled();
    if (populated) {
      await expect(
        loadMatrixDeliveryPlan(planTarget(identity("queue-keep"))),
      ).resolves.not.toBeNull();
    }
  },
);
