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
  plannedEvents: ReturnType<typeof events>,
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
  } = {},
) {
  const deliveryIdentity = identity(params.queueId, params.partIndex, params.partCount);
  const plannedEvents = params.bodies
    ? createMatrixPlannedEvents({
        identity: deliveryIdentity,
        events: params.bodies.map((body) => ({
          receiptKind: "text" as const,
          content: { msgtype: "m.text", body },
        })),
      })
    : events(deliveryIdentity, params.body);
  return await persistEvents(
    plannedEvents,
    {
      ...planTarget(deliveryIdentity),
      transactionScopeId: params.scope ?? "scope-1",
    },
    params.partialDelivery,
  );
}

function reconciliationContext(queueId = "queue-1") {
  return {
    cfg: {},
    queueId,
    channel: "matrix",
    to: "room:!room:example.org",
    accountId: "default",
    enqueuedAt: 1,
    payloads: [{ text: "durable hello" }],
    retryCount: 0,
  } as const;
}

async function replaceStoredPlan(queueId: string, bytes: Uint8Array) {
  const store = getMatrixRuntime().state.openBlobStore<Record<string, never>>({
    namespace: "outbound-delivery-plans",
    maxEntries: 10_000,
    maxBytesPerEntry: 8 * 1024 * 1024,
    maxBytesPerNamespace: 256 * 1024 * 1024,
    overflowPolicy: "reject-new",
    defaultTtlMs: 24 * 60 * 60 * 1000,
  });
  await store.register(`${createHash("sha256").update(queueId).digest("hex")}.0`, bytes, {});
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
  const plan = await persist({
    queueId: "queue-terminal-fallback",
    partIndex: 0,
    partCount: 2,
    bodies: ["a".repeat(80), "b".repeat(80), "[File not found.]"],
    partialDelivery: "missing-attachment",
  });

  const result = await reconcileMatrixUnknownSend(reconciliationContext("queue-terminal-fallback"));
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(result.status === "unresolved" ? result.error : "").toContain(
    "attachment was not delivered",
  );
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
    plan.events.slice(0, -1).map((event) => event.transactionId),
  );
  for (const event of plan.events.slice(0, -1)) {
    expect(result.status === "unresolved" ? result.error : "").toContain(`$${event.transactionId}`);
  }
});

it("stores a fallback plan in the shape the previous release replays verbatim", async () => {
  const plan = await persist({
    queueId: "queue-rollback-shape",
    partIndex: 0,
    partCount: 2,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });

  expect(plan).not.toHaveProperty("partialDelivery");
  expect(plan.partCount).toBe(2);
  expect(plan.events.at(-1)?.partialDelivery).toBe("missing-attachment");
  expect(plan.events.at(-1)?.receiptKind).toBe("unknown");
  expect(JSON.stringify(plan.events.at(-1)?.content).length).toBeGreaterThan(70 * 1024);
  const previousReleaseRebuild = {
    version: plan.version,
    queueId: plan.queueId,
    accountId: plan.accountId,
    roomId: plan.roomId,
    wireEventType: plan.wireEventType,
    endpointPrefix: plan.endpointPrefix,
    transactionScopeId: plan.transactionScopeId,
    partIndex: plan.partIndex,
    partCount: plan.partCount,
    events: plan.events,
  };
  expect(JSON.stringify(previousReleaseRebuild)).toBe(JSON.stringify(plan));
  await expect(
    loadMatrixDeliveryPlan(planTarget(identity("queue-rollback-shape", 0, 2))),
  ).resolves.toEqual(plan);
});

it("fills unattempted parts when a later part falls back", async () => {
  const first = await persist({
    queueId: "queue-middle-fallback",
    partIndex: 0,
    partCount: 3,
    body: "first attachment caption",
  });
  const fallback = await persist({
    queueId: "queue-middle-fallback",
    partIndex: 1,
    partCount: 3,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });

  expect(fallback.partCount).toBe(3);
  await expect(
    loadMatrixDeliveryPlan(planTarget(identity("queue-middle-fallback", 0, 3))),
  ).resolves.toMatchObject({ partCount: 3 });
  const filler = await loadMatrixDeliveryPlan(planTarget(identity("queue-middle-fallback", 2, 3)));
  expect(filler?.events).toHaveLength(1);
  expect(filler?.events[0]?.partialDelivery).toBe("missing-attachment");
  const result = await reconcileMatrixUnknownSend(reconciliationContext("queue-middle-fallback"));
  expect(result).toMatchObject({ status: "unresolved", retryable: false });
  expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual([
    ...first.events.map((event) => event.transactionId),
    ...fallback.events.slice(0, -1).map((event) => event.transactionId),
  ]);
});

it("converts a legacy plan-level marker on load without wire dispatch", async () => {
  const plan = await persist({
    queueId: "queue-legacy-marker",
    partIndex: 0,
    partCount: 2,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });
  const legacy = {
    ...plan,
    partCount: 2,
    events: plan.events.slice(0, -1),
    partialDelivery: "missing-attachment",
  };
  await replaceStoredPlan("queue-legacy-marker", new TextEncoder().encode(JSON.stringify(legacy)));

  const loaded = await loadMatrixDeliveryPlan(planTarget(identity("queue-legacy-marker", 0, 2)));
  expect(loaded).not.toHaveProperty("partialDelivery");
  expect(loaded?.partCount).toBe(2);
  expect(loaded?.events.at(-1)?.partialDelivery).toBe("missing-attachment");
  expect(client.sendMessage).not.toHaveBeenCalled();
});

it("replays a legacy fallback when conversion writes are rejected", async () => {
  const plan = await persist({
    queueId: "queue-legacy-full-store",
    partIndex: 0,
    partCount: 2,
    bodies: ["answer", "[File not found.]"],
    partialDelivery: "missing-attachment",
  });
  const legacy = {
    ...plan,
    events: plan.events.slice(0, -1),
    partialDelivery: "missing-attachment",
  };
  await replaceStoredPlan(
    "queue-legacy-full-store",
    new TextEncoder().encode(JSON.stringify(legacy)),
  );
  const runtime = getMatrixRuntime();
  const openBlobStore = runtime.state.openBlobStore.bind(runtime.state);
  const spy = vi.spyOn(runtime.state, "openBlobStore").mockImplementation((options) => {
    const store = openBlobStore(options);
    return {
      ...store,
      register: async () => {
        throw new Error("store full");
      },
      registerIfAbsent: async () => {
        throw new Error("store full");
      },
    };
  });
  try {
    const result = await reconcileMatrixUnknownSend(
      reconciliationContext("queue-legacy-full-store"),
    );
    expect(result).toMatchObject({ status: "unresolved", retryable: false });
    expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
      plan.events.slice(0, -1).map((event) => event.transactionId),
    );
  } finally {
    spy.mockRestore();
  }
});

it("keeps the fallback plan when filler writes are rejected", async () => {
  const runtime = getMatrixRuntime();
  const openBlobStore = runtime.state.openBlobStore.bind(runtime.state);
  let registrations = 0;
  const spy = vi.spyOn(runtime.state, "openBlobStore").mockImplementation((options) => {
    const store = openBlobStore(options);
    return {
      ...store,
      registerIfAbsent: async (...args: Parameters<typeof store.registerIfAbsent>) => {
        registrations += 1;
        if (registrations === 2) {
          throw new Error("store full");
        }
        return await store.registerIfAbsent(...args);
      },
    };
  });
  try {
    const plan = await persist({
      queueId: "queue-filler-full-store",
      partIndex: 0,
      partCount: 2,
      bodies: ["answer", "[File not found.]"],
      partialDelivery: "missing-attachment",
    });
    expect(plan.partCount).toBe(2);
    await expect(
      loadMatrixDeliveryPlan(planTarget(identity("queue-filler-full-store", 0, 1))),
    ).resolves.toMatchObject({ partCount: 1 });
    await expect(
      persistEvents(
        plan.events.slice(0, -1),
        planTarget(identity("queue-filler-full-store", 0, 2)),
        "missing-attachment",
      ),
    ).resolves.toMatchObject({ partCount: 2 });
    const result = await reconcileMatrixUnknownSend(
      reconciliationContext("queue-filler-full-store"),
    );
    expect(result).toMatchObject({ status: "unresolved", retryable: false });
    expect(client.sendMessage.mock.calls.map((call) => call[2])).toEqual(
      plan.events.slice(0, -1).map((event) => event.transactionId),
    );
  } finally {
    spy.mockRestore();
  }
});

it("terminalizes counts when a later filler write is rejected", async () => {
  const runtime = getMatrixRuntime();
  const openBlobStore = runtime.state.openBlobStore.bind(runtime.state);
  let registrations = 0;
  const spy = vi.spyOn(runtime.state, "openBlobStore").mockImplementation((options) => {
    const store = openBlobStore(options);
    return {
      ...store,
      registerIfAbsent: async (...args: Parameters<typeof store.registerIfAbsent>) => {
        registrations += 1;
        if (registrations > 2) {
          throw new Error("store full");
        }
        return await store.registerIfAbsent(...args);
      },
    };
  });
  try {
    await persist({
      queueId: "queue-late-filler-full-store",
      partIndex: 0,
      partCount: 3,
      bodies: ["answer", "[File not found.]"],
      partialDelivery: "missing-attachment",
    });
    await expect(
      loadMatrixDeliveryPlan(planTarget(identity("queue-late-filler-full-store", 0, 1))),
    ).resolves.toMatchObject({ partCount: 1 });
    await expect(
      loadMatrixDeliveryPlan(planTarget(identity("queue-late-filler-full-store", 1, 3))),
    ).resolves.toBeNull();
  } finally {
    spy.mockRestore();
  }
});

it("rejects a shortened part count without a terminal fallback", async () => {
  const plan = await persist({ queueId: "queue-shrunk", partIndex: 0, partCount: 1 });
  await expect(
    persistEvents(plan.events, planTarget(identity("queue-shrunk", 0, 2))),
  ).rejects.toThrow("no longer matches the prepared event batch");
});

it("fails closed when a missing-attachment plan is not a stored prefix", async () => {
  await persist({
    queueId: "queue-orphan-fallback",
    partIndex: 1,
    partCount: 2,
    partialDelivery: "missing-attachment",
  });

  await expectUnresolved("queue-orphan-fallback", "incomplete event plan");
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
        }),
      );
    }
    await persist({ queueId: "queue-keep" });

    const result = await reconcileMatrixUnknownSend(reconciliationContext("queue-many"));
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
            kind: "text",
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
