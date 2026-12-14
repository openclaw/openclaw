import { expect, it, vi } from "vitest";
import {
  inviteIssuer,
  linkedClaw,
  ownerInvite,
  serviceFor,
  TEST_K_SRV,
} from "./openclaw-id.test-support.js";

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

it("backfills the replacement issuer without restarting an unchanged tunnel", async () => {
  const claw = await linkedClaw();
  const invite = await ownerInvite(claw, { email: "bob@example.test" });
  expect(
    await claw.authority.registerInvite(
      { cap: invite.cap, proofKey: invite.proofKey },
      "local_operator",
    ),
  ).toMatchObject({ ok: true });
  const first = await inviteIssuer();
  const replacement = await inviteIssuer();
  const config = { ...first.config, relayUrl: "https://relay.test/" };
  const { service } = serviceFor(claw.authority, config);
  const path = "/invite-recipients/" + claw.clawId;
  await service.reconcileRuntimePolicy();
  await vi.waitFor(() => expect(first.requests.at(-1)?.path).toBe(path));
  const starts = tunnel.start.mock.calls.length;
  const stops = tunnel.stop.mock.calls.length;
  config.issuerUrl = replacement.config.issuerUrl;
  await service.reconcileRuntimePolicy();
  await vi.waitFor(() => expect(replacement.requests.at(-1)?.path).toBe(path));
  expect(JSON.parse(replacement.requests.at(-1)!.body).recipients).toEqual({
    [invite.inviteId + "." + invite.cap.body.secret_hash]: {
      audience: { kind: "email", value: "bob@example.test" },
      expires: invite.cap.body.expires_at,
    },
  });
  expect(tunnel.start.mock.calls.length).toBe(starts);
  expect(tunnel.stop.mock.calls.length).toBe(stops);
});
