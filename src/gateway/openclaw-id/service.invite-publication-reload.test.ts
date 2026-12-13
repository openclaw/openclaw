import { afterEach, expect, it, vi } from "vitest";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { linkedClaw, ownerInvite, serviceFor, TEST_K_SRV } from "./openclaw-id.test-support.js";

const tunnel = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
// mock-isolation: the native tunnel child stays outside this service reconciliation test.
vi.mock("./tunnel-runtime.js", () => ({
  startTunnelRuntime: async (params: { settings: unknown }) => {
    tunnel.start();
    return {
      settings: params.settings,
      supervisor: { status: () => ({ state: "running", endpointKey: TEST_K_SRV }) },
      pushMembership: vi.fn(),
      stop: async () => {
        tunnel.stop();
      },
    };
  },
}));

afterEach(() => vi.restoreAllMocks());

it("backfills the replacement issuer without restarting an unchanged tunnel", async () => {
  const claw = await linkedClaw();
  const invite = await ownerInvite(claw, { email: "bob@example.test" });
  expect(
    await claw.authority.registerInvite(
      { cap: invite.cap, proofKey: invite.proofKey },
      "local_operator",
    ),
  ).toMatchObject({ ok: true });
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    requests.push(new Request(url, init));
    return new Response(null, { status: 204 });
  });
  const config: GatewayOpenClawIdConfig = {
    enabled: true,
    relayUrl: "https://relay.test/",
    issuerUrl: "https://first-issuer.example.test/api/auth",
  };
  const { service } = serviceFor(claw.authority, config);
  try {
    await service.reconcileRuntimePolicy();
    await vi.waitFor(() =>
      expect(
        requests.some(
          (request) =>
            request.url === `https://first-issuer.example.test/invite-recipients/${claw.clawId}`,
        ),
      ).toBe(true),
    );
    const starts = tunnel.start.mock.calls.length;
    const stops = tunnel.stop.mock.calls.length;
    config.issuerUrl = "https://replacement-issuer.example.test/api/auth";
    await service.reconcileRuntimePolicy();
    await vi.waitFor(() =>
      expect(
        requests.some(
          (request) =>
            request.url ===
            `https://replacement-issuer.example.test/invite-recipients/${claw.clawId}`,
        ),
      ).toBe(true),
    );
    const publication = requests.findLast((request) =>
      request.url.startsWith("https://replacement-issuer.example.test/"),
    );
    expect((await publication!.json()).recipients).toEqual({
      [invite.inviteId + "." + invite.cap.body.secret_hash]: {
        audience: { kind: "email", value: "bob@example.test" },
        expires: invite.cap.body.expires_at,
      },
    });
    expect(tunnel.start.mock.calls.length).toBe(starts);
    expect(tunnel.stop.mock.calls.length).toBe(stops);
  } finally {
    await service.stop();
  }
});
