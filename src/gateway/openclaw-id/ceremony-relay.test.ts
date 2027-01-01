import { expect, it } from "vitest";
import { createCeremonyRelay } from "./ceremony-relay.js";

it.each([null, { suspended: 2, retained: 0 }])(
  "sends only reset counts, including scheduled work %j, without the hostname",
  async (scheduledWork) => {
    const counts = {
      members: 0,
      ownerDevices: 2,
      memberDevices: 0,
      nodes: 0,
      openInvites: 0,
      pendingApprovals: null,
      scheduledWork,
    };
    let body: unknown;
    const relay = createCeremonyRelay("https://discovery.example.test", async (_, init) => {
      if (typeof init?.body !== "string") {
        throw new Error("expected a JSON request body");
      }
      body = JSON.parse(init.body);
      return Response.json({ requestId: "request", code: "ABCD2345" }, { status: 201 });
    });
    await relay.createReset(
      "claw",
      "holder",
      {
        gatewayKeyId: "gateway",
        expiresAtMs: 1000,
        impact: { hostname: "claw.example.test", ...counts },
      },
      new AbortController().signal,
    );
    expect(body).toEqual({ gatewayKeyId: "gateway", expiresAtMs: 1000, impact: counts });
  },
);

it.each([
  [{ ok: false, reason: "denied" }, [{ ok: false, reason: "denied" }, { ok: false }]],
  [{ ok: true }, [{ ok: true }]],
])("sends %j to a Discovery that doesn't know reasons", async (result, sent) => {
  const bodies: unknown[] = [];
  const relay = createCeremonyRelay("https://discovery.example.test", async (_, init) => {
    if (typeof init?.body !== "string") {
      throw new Error("expected a JSON request body");
    }
    const body = JSON.parse(init.body);
    bodies.push(body);
    return "reason" in body
      ? new Response(
          new ReadableStream({
            start: (stream) => stream.error(new Error("cut off")),
          }),
          { status: 400 },
        )
      : new Response(null, { status: 204 });
  });
  await relay.postResult("claw", "holder", "request", result, new AbortController().signal);
  expect(bodies).toEqual(sent);
});
