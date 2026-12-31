import { expect, it } from "vitest";
import { createNativeSessionBindings, nativeBindingResource } from "./native-session-binding.js";

const resource = "agent:main:harness:acp-fixture:chat-1";
const assertCurrent = () => {};

function fixture() {
  type Binding = Awaited<ReturnType<ReturnType<typeof createNativeSessionBindings>["read"]>>;
  const values = new Map<string, Binding>();
  const revisions = new Map<string, number>();
  const open = () =>
    createNativeSessionBindings({
      openKeyedStoreV2: (_options, authority) => ({
        lookup: async (key) => structuredClone(values.get(key)),
        observe: async (key) => ({
          value: structuredClone(values.get(key)),
          comparison: String(revisions.get(key) ?? 0),
        }),
        compareAndApply: async (key, comparison, intent) => {
          authority?.assertCurrent();
          const revision = revisions.get(key) ?? 0;
          if (comparison !== String(revision)) {
            return {
              status: "conflict",
              current: { value: values.get(key), comparison: String(revision) },
            };
          }
          if (intent.action !== "set") {
            throw new Error("Expected a binding write");
          }
          values.set(key, structuredClone(intent.value));
          revisions.set(key, revision + 1);
          return { status: "applied" };
        },
      }),
    });
  return open;
}

it("keeps the legacy resource until the candidate commits and reconciles a lost reply", async () => {
  const request = { expectedRevision: "initial", operationId: "request-1" };
  const openBindings = fixture();
  const bindings = openBindings();
  const active = await bindings.read(resource);
  expect(nativeBindingResource(resource, active.revision)).toBe(resource);
  const reserved = await bindings.reserve(resource, request, assertCurrent);
  expect(reserved.revision).toBe(active.revision);
  expect(reserved.pending).toBeDefined();
  if (!reserved.pending) {
    throw new Error("Missing candidate");
  }
  const candidate = reserved.pending;
  expect(nativeBindingResource(resource, candidate.candidateRevision)).not.toBe(resource);
  expect(await openBindings().reserve(resource, request, assertCurrent)).toEqual(reserved);
  await openBindings().publish(resource, candidate, assertCurrent);
  expect(await bindings.abandon(resource, candidate, assertCurrent)).toBe(false);
  expect(await bindings.reserve(resource, request, assertCurrent)).toEqual({
    revision: candidate.candidateRevision,
    committed: candidate,
  });
  await expect(
    bindings.reserve(resource, { ...request, operationId: "stale-request" }, assertCurrent),
  ).rejects.toThrow("binding changed");
});

it("keeps the active revision on candidate failure and rejects late publication", async () => {
  const openBindings = fixture();
  const bindings = openBindings();
  const reserved = await bindings.reserve(
    resource,
    { expectedRevision: "initial", operationId: "failed-request" },
    assertCurrent,
  );
  if (!reserved.pending) {
    throw new Error("Missing candidate");
  }
  expect(await bindings.abandon(resource, reserved.pending, assertCurrent)).toBe(true);
  expect(await bindings.read(resource)).toEqual({ revision: "initial" });
  await expect(bindings.publish(resource, reserved.pending, assertCurrent)).rejects.toThrow(
    "superseded",
  );
});
