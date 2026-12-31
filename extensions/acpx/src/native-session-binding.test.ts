import {
  createPluginStateKeyedStoreV2ForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createNativeSessionBindings, nativeBindingResource } from "./native-session-binding.js";

const resource = "agent:main:harness:acp-fixture:chat-1";
const assertCurrent = () => {};
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;

beforeEach(async () => {
  resetPluginStateStoreForTests();
  state = await createOpenClawTestState({ prefix: "acpx-bindings-", applyEnv: true });
});
afterEach(async () => {
  resetPluginStateStoreForTests();
  await state.cleanup();
});

function openBindings() {
  const runtime = createPluginRuntimeMock();
  runtime.state.openKeyedStoreV2 = (options, authority = { assertCurrent }) =>
    createPluginStateKeyedStoreV2ForTests("acpx", { ...options, env: state.env }, authority);
  return createNativeSessionBindings(runtime.state);
}

it("keeps the legacy resource until the candidate commits and reconciles a lost reply", async () => {
  const request = { expectedRevision: "initial", operationId: "request-1" };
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
