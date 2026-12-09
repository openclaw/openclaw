import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { resolveHookMappings } from "../hooks-mapping.js";
import { createHooksConfig } from "../hooks-test-helpers.js";
import type { HookAgentDispatchPayload, HooksConfigResolved } from "../hooks.js";
import { createHookRequest, createResponse } from "../server-http.test-harness.js";
import { createHooksRequestHandler } from "./hooks-request-handler.js";

const { readJsonBodyMock } = vi.hoisted(() => ({ readJsonBodyMock: vi.fn() }));

vi.mock("../hooks.js", async () => ({
  ...(await vi.importActual<typeof import("../hooks.js")>("../hooks.js")),
  readJsonBody: readJsonBodyMock,
}));

function fanOutHooksConfig(): HooksConfigResolved {
  const canonical = createHooksConfig();
  const policy = { allowRequestSessionKey: true, allowedSessionKeyPrefixes: ["hook:orders:"] };
  return {
    ...canonical,
    mappings: resolveHookMappings({
      ...policy,
      mappings: [
        {
          id: "orders",
          match: { path: "orders" },
          action: "agent",
          wakeMode: "now",
          name: "Orders",
          forEach: "items",
          sessionKey: "hook:orders:{{items[0].id}}",
          messageTemplate: "Order {{items[0].id}} changed to {{items[0].status}}",
        },
      ],
    }),
    sessionPolicy: { ...canonical.sessionPolicy, ...policy },
  };
}

function handlerSeeing(dispatched: HookAgentDispatchPayload[]) {
  const hooksConfig = fanOutHooksConfig();
  return createHooksRequestHandler({
    scheduler: createTestGatewayScheduler("fake-timers"),
    getHooksConfig: () => hooksConfig,
    bindHost: "127.0.0.1",
    port: 18789,
    logHooks: { ...createSubsystemLogger("hook-run-source-test"), warn: vi.fn(), info: vi.fn() },
    dispatchWakeHook: () => ({ eventOutcome: "queued" as const }),
    dispatchAgentHook: (value: HookAgentDispatchPayload) => {
      dispatched.push(value);
      return {
        ok: true,
        runId: `run:${value.sessionKey}`,
        completion: Promise.resolve({ status: "ok", replyDisposition: "empty" }),
      };
    },
  });
}

async function post(url: string, payload: object): Promise<HookAgentDispatchPayload[]> {
  const dispatched: HookAgentDispatchPayload[] = [];
  readJsonBodyMock.mockResolvedValueOnce({ ok: true, value: payload });
  const response = createResponse();
  await handlerSeeing(dispatched)(createHookRequest({ url }), response.res);
  expect(response.res.statusCode).toBe(200);
  return dispatched;
}

const direct = (message: string, sessionKey = "hook:orders:direct") => ({
  message,
  idempotencyKey: "req-301",
  sessionKey,
});

async function directKey(payload: object) {
  const [dispatched] = await post("/hooks/agent", payload);
  return dispatched?.runSourceKey;
}

const item = (id: string) => ({ id, status: "shipped" });

beforeEach(() => readJsonBodyMock.mockReset());
afterEach(() => vi.useRealTimers());

it("keeps a retried request's run source key and separates different requests", async () => {
  const first = await directKey(direct("restock o1"));
  expect(first).toMatch(/^hook:v1:http:[a-f0-9]{64}$/);
  expect(first).not.toContain("req-301");
  expect(await directKey(direct("restock o1"))).toBe(first);

  expect(await directKey(direct("restock o2"))).not.toBe(first);
  expect(await directKey(direct("restock o1", "hook:orders:other"))).not.toBe(first);
  expect(await directKey({ message: "restock o1", sessionKey: "hook:orders:direct" })).toBe(
    undefined,
  );
});

it("gives each mapped fan-out item its own run source key", async () => {
  const items = ["o1", "o2", "o2"].map(item);
  const keyed = await post("/hooks/orders", { items, idempotencyKey: "req-302" });
  const keys = keyed.map((value) => value.runSourceKey);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
  for (const key of keys) {
    expect(key).toMatch(/^hook:v1:http:[a-f0-9]{64}$/);
  }
  const retried = await post("/hooks/orders", { items, idempotencyKey: "req-302" });
  expect(retried.map((value) => value.runSourceKey)).toEqual(keys);
  expect(keys).not.toContain(await directKey(direct("Order o1 changed to shipped")));

  const unkeyed = await post("/hooks/orders", { items });
  expect(unkeyed).toHaveLength(3);
  expect(unkeyed.map((value) => value.runSourceKey)).toEqual([undefined, undefined, undefined]);
});
