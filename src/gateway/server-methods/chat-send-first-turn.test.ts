import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { listSessionPendingInputs } from "../../config/sessions/session-accessor.js";
import {
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();

it.each(["durable", "memory"] as const)(
  "admits one first turn across concurrent requests and retries in %s storage",
  async (storage) => {
    await using fixture = await createFixture({
      active: false,
      emptyTranscript: true,
      persistDuringDispatch: true,
      storage,
    });
    const requests = ["first-a", "first-b"].map((idempotencyKey) =>
      Object.assign({}, fixture.params, {
        message: "Wake up, my friend!",
        firstTurnOnly: true as const,
        idempotencyKey,
      }),
    );
    const responses = await Promise.all(
      requests.map((params) => fixture.send(vi.fn<RespondFn>(), undefined, params)),
    );
    const started = responses.findIndex((response) => response.mock.calls[0]?.[0] === true);
    expect(started).toBeGreaterThanOrEqual(0);
    expect(responses.filter((response) => response.mock.calls[0]?.[0] === true)).toHaveLength(1);
    const rejected = responses[1 - started]!.mock.calls[0];
    expect(rejected?.[2]?.message).toContain("conversation has already started");
    await fixture.finishDispatch();
    const saved = fixture.readTranscript();
    expect(saved).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ role: "user", content: "Wake up, my friend!" }),
      }),
    );
    const replay = await fixture.send(vi.fn<RespondFn>(), undefined, requests[started]!);
    expect(replay.mock.calls[0]?.[0]).toBe(true);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const later = await fixture.send(vi.fn<RespondFn>(), undefined, {
      ...requests[started]!,
      idempotencyKey: "another-first-turn",
    });
    expect(later.mock.calls[0]?.[0]).toBe(false);
    expect(later.mock.calls[0]?.[2]?.message).toContain("conversation has already started");
    expect(fixture.readTranscript()).toEqual(saved);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  },
);

it.each([
  { active: false, emptyTranscript: false },
  { active: true, emptyTranscript: true },
])("does not start a first turn in an occupied conversation: %j", async (options) => {
  await using fixture = await createFixture(options);
  fixture.params.firstTurnOnly = true;
  const response = await fixture.send();
  expect(response.mock.calls[0]?.[0]).toBe(false);
  expect(response.mock.calls[0]?.[2]?.message).toContain("conversation has already started");
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect(fixture.readTranscript()).toEqual(fixture.activeTranscript);
  expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
});

it("does not repeat a first turn retained during an interrupted dispatch", async () => {
  await using fixture = await createFixture({
    active: false,
    emptyTranscript: true,
    persistDuringDispatch: true,
  });
  fixture.params.firstTurnOnly = true;
  dispatchInboundMessageMock.mockImplementationOnce(async () => {
    markGatewayRestartDraining();
    throw new GatewayDrainingError();
  });
  try {
    expect((await fixture.send()).mock.calls[0]?.[0]).toBe(true);
    await fixture.finishDispatch();
  } finally {
    resetGatewayWorkAdmission();
  }
  expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
  const retained = fixture.readTranscript();
  expect(
    retained.filter(
      (entry) => isRecord(entry) && isRecord(entry.message) && entry.message.role === "user",
    ),
  ).toHaveLength(1);
  const replay = await fixture.send();
  expect(replay.mock.calls[0]?.[1]).not.toMatchObject({ status: "started" });
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  const later = await fixture.send(vi.fn<RespondFn>(), undefined, {
    ...fixture.params,
    idempotencyKey: "new-first-after-interruption",
  });
  expect(later.mock.calls[0]?.[0]).toBe(false);
  expect(later.mock.calls[0]?.[2]?.message).toContain("conversation has already started");
  expect(fixture.readTranscript()).toEqual(retained);
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
});

it("does not grant a read-only client permission to start a first turn", async () => {
  await using fixture = await createFixture({ active: false, emptyTranscript: true });
  fixture.params.firstTurnOnly = true;
  fixture.client.connect.scopes = ["operator.read"];
  const response = await fixture.send(vi.fn<RespondFn>(), {});
  expect(response.mock.calls[0]?.[0]).toBe(false);
  expect(response.mock.calls[0]?.[2]?.message).toContain("scope");
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect(fixture.readTranscript()).toEqual([]);
});
