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
      body = JSON.parse(String(init?.body));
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
